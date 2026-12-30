import { SchemaVersionMismatch, withBoss } from './pg-boss.server'

type QueueActionResult = { ok: true } | { error: string }

/** Pauses the queue through `boss.pauseQueue()`, or resumes it through `boss.resumeQueue()`. */
export async function runQueueAction (dbUrl: string, schema: string, name: string, intent: 'pause' | 'resume'): Promise<QueueActionResult> {
  try {
    await withBoss(dbUrl, schema, (boss) => intent === 'pause' ? boss.pauseQueue(name) : boss.resumeQueue(name))
    return { ok: true }
  } catch (error) {
    if (error instanceof SchemaVersionMismatch) return { error: error.message }
    return { error: `Failed to ${intent} the queue: ${error instanceof Error ? error.message : String(error)}` }
  }
}
