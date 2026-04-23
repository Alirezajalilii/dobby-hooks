import { randomUUID } from 'node:crypto'
import { DobbyHooksDatabase } from './core/db'
import { Logger } from './core/logger'
import { AppConfig } from './types'
import { normalizeGitHubWebhookEvent } from './providers/github/normalize'
import { verifyGitHubSignature } from './providers/github/verify'

export function createServer(config: AppConfig, db: DobbyHooksDatabase, logger: Logger) {
  return Bun.serve({
    hostname: config.app.host,
    port: config.app.port,
    fetch: async (request) => {
      const url = new URL(request.url)

      if (request.method === 'GET' && url.pathname === '/healthz') {
        return Response.json({ ok: true, service: 'dobby-hooks' })
      }

      if (request.method === 'GET' && url.pathname === '/internal/events/pending') {
        const limit = Number(url.searchParams.get('limit') || config.app.pendingEventsDefaultLimit)
        const markDispatched = url.searchParams.get('markDispatched') === '1'
        const events = db.getPendingEvents(limit)
        if (markDispatched) {
          db.markEventsDispatched(events.map((event: any) => String(event.id)))
        }
        return Response.json({
          ok: true,
          count: events.length,
          events,
          markedDispatched: markDispatched,
        })
      }

      if (request.method === 'POST' && url.pathname === config.github.webhookPath) {
        const receivedAt = new Date().toISOString()
        const rawBody = await request.text()
        const signature = request.headers.get('x-hub-signature-256')
        const eventName = request.headers.get('x-github-event') || 'unknown'
        const externalDeliveryId = request.headers.get('x-github-delivery') || randomUUID()
        const deliveryId = `${externalDeliveryId}-${Date.now()}`
        const signatureValid = verifyGitHubSignature(config.github.webhookSecret, rawBody, signature)

        if (!signatureValid) {
          db.insertRawDelivery({
            id: deliveryId,
            provider: 'github',
            source: 'webhook',
            externalId: externalDeliveryId,
            eventName,
            headersJson: JSON.stringify(Object.fromEntries(request.headers.entries())),
            payloadJson: rawBody,
            receivedAt,
            signatureValid,
            processingStatus: 'rejected',
            errorMessage: 'Invalid GitHub signature',
          })

          logger.warn('Rejected GitHub webhook due to invalid signature', { eventName, deliveryId })
          return Response.json({ ok: false, error: 'invalid signature' }, { status: 401 })
        }

        let payload: any
        try {
          payload = JSON.parse(rawBody)
        } catch (error) {
          db.insertRawDelivery({
            id: deliveryId,
            provider: 'github',
            source: 'webhook',
            externalId: externalDeliveryId,
            eventName,
            headersJson: JSON.stringify(Object.fromEntries(request.headers.entries())),
            payloadJson: rawBody,
            receivedAt,
            signatureValid,
            processingStatus: 'error',
            errorMessage: 'Invalid JSON body',
          })
          return Response.json({ ok: false, error: 'invalid json' }, { status: 400 })
        }

        db.insertRawDelivery({
          id: deliveryId,
          provider: 'github',
          source: 'webhook',
          externalId: externalDeliveryId,
          eventName,
          headersJson: JSON.stringify(Object.fromEntries(request.headers.entries())),
          payloadJson: rawBody,
          receivedAt,
          signatureValid,
          processingStatus: 'accepted',
          errorMessage: null,
        })

        const normalizedEvents = normalizeGitHubWebhookEvent({
          eventName,
          deliveryId,
          payload,
          receivedAt,
        })
        normalizedEvents.forEach((event) => db.insertNormalizedEvent(event))

        logger.info('Accepted GitHub webhook', {
          eventName,
          deliveryId,
          normalizedEvents: normalizedEvents.length,
          repository: payload.repository?.full_name ?? null,
        })

        return Response.json({ ok: true, deliveryId, normalizedEvents: normalizedEvents.length })
      }

      return Response.json({ ok: false, error: 'not found' }, { status: 404 })
    },
  })
}
