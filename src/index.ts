import { loadConfig } from './config'
import { DobbyHooksDatabase } from './core/db'
import { loadDotEnv } from './core/env'
import { Logger } from './core/logger'
import { MergerDispatcher } from './dispatch/merger'
import { GitHubPoller } from './providers/github/poller'
import { createServer } from './server'

loadDotEnv('.env')

const checkConfigOnly = process.argv.includes('--check-config')

try {
  const config = loadConfig()
  const logger = new Logger(config.app.logLevel)
  const db = new DobbyHooksDatabase(config.app.databasePath)

  if (checkConfigOnly) {
    logger.info('Configuration loaded successfully', {
      host: config.app.host,
      port: config.app.port,
      dbPath: config.app.databasePath,
      webhookPath: config.github.webhookPath,
      pollingEnabled: config.github.enablePolling,
      watchedRepos: config.github.watchedRepos,
      mergerEnabled: config.merger.enabled,
      mergerTouranRepo: config.merger.touranRepo,
    })
    process.exit(0)
  }

  const server = createServer(config, db, logger)
  const poller = new GitHubPoller(config, db, logger)
  poller.start()

  const mergerDispatcher = new MergerDispatcher(config.merger, db, logger)
  mergerDispatcher.start()

  logger.info('dobby-hooks server started', {
    url: `http://${server.hostname}:${server.port}${config.github.webhookPath}`,
    healthz: `http://${server.hostname}:${server.port}/healthz`,
  })

  const shutdown = () => {
    logger.info('Shutting down dobby-hooks')
    mergerDispatcher.stop()
    poller.stop()
    server.stop()
    db.close()
    process.exit(0)
  }

  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
} catch (error) {
  console.error(error)
  process.exit(1)
}
