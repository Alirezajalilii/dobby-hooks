import { loadConfig } from '../src/config'
import { DobbyHooksDatabase } from '../src/core/db'
import { loadDotEnv } from '../src/core/env'

loadDotEnv('.env')

const markDispatched = process.argv.includes('--mark-dispatched')
const limitArg = process.argv.find((arg) => arg.startsWith('--limit='))
const limit = limitArg ? Number(limitArg.split('=')[1]) : undefined

const config = loadConfig()
const db = new DobbyHooksDatabase(config.app.databasePath)
const events = db.getPendingEvents(limit || config.app.pendingEventsDefaultLimit)

console.log(JSON.stringify({ count: events.length, events }, null, 2))

if (markDispatched) {
  db.markEventsDispatched(events.map((event: any) => String(event.id)))
}

db.close()
