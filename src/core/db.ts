import { Database } from 'bun:sqlite'
import {
  MergerDispatchRecord,
  MergerResolvedFrom,
  MergerVerdict,
  NormalizedEvent,
  RawDeliveryRecord,
} from '../types'

const CORROBORATED_VERDICTS: readonly MergerVerdict[] = ['MERGED', 'REJECTED', 'BLOCKED']

export class DobbyHooksDatabase {
  readonly sqlite: Database

  constructor(path: string) {
    this.sqlite = new Database(path, { create: true })
    this.sqlite.exec('PRAGMA journal_mode = WAL;')
    this.sqlite.exec('PRAGMA foreign_keys = ON;')
    this.migrate()
  }

  private migrate() {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS raw_deliveries (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        source TEXT NOT NULL,
        external_id TEXT,
        event_name TEXT NOT NULL,
        headers_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        received_at TEXT NOT NULL,
        signature_valid INTEGER NOT NULL,
        processing_status TEXT NOT NULL,
        error_message TEXT
      );

      CREATE TABLE IF NOT EXISTS normalized_events (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        source TEXT NOT NULL,
        event_key TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        actor_login TEXT,
        repo_full_name TEXT,
        subject_title TEXT,
        subject_url TEXT,
        visibility TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        raw_delivery_id TEXT,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        dispatched_at TEXT,
        dispatch_status TEXT NOT NULL DEFAULT 'pending',
        FOREIGN KEY(raw_delivery_id) REFERENCES raw_deliveries(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS poller_cursors (
        cursor_key TEXT PRIMARY KEY,
        cursor_value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_normalized_events_pending
      ON normalized_events(dispatch_status, occurred_at);

      CREATE INDEX IF NOT EXISTS idx_normalized_events_pr_lookup
      ON normalized_events(type, repo_full_name, occurred_at);

      CREATE TABLE IF NOT EXISTS merger_dispatches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        normalized_event_id TEXT NOT NULL,
        repo_full_name TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        head_sha TEXT NOT NULL,
        attempted_at TEXT NOT NULL,
        completed_at TEXT,
        status TEXT NOT NULL,
        exit_code INTEGER,
        stdout TEXT,
        stderr TEXT,
        UNIQUE(repo_full_name, pr_number, head_sha)
      );

      CREATE INDEX IF NOT EXISTS idx_merger_dispatches_lookup
      ON merger_dispatches(repo_full_name, pr_number, head_sha);
    `)

    this.addColumnIfMissing('merger_dispatches', 'verdict', 'TEXT')
    this.addColumnIfMissing('merger_dispatches', 'failing_gate', 'INTEGER')
    this.addColumnIfMissing('merger_dispatches', 'merger_comment_id', 'TEXT')
    this.addColumnIfMissing('merger_dispatches', 'merger_comment_url', 'TEXT')
    this.addColumnIfMissing('merger_dispatches', 'merge_commit_sha', 'TEXT')
    this.addColumnIfMissing('merger_dispatches', 'resolved_from', 'TEXT')
    this.addColumnIfMissing('merger_dispatches', 'resolution_note', 'TEXT')
    this.addColumnIfMissing('merger_dispatches', 'sweep_retry_count', 'INTEGER NOT NULL DEFAULT 0')
    this.addColumnIfMissing('merger_dispatches', 'last_swept_at', 'TEXT')
  }

  private addColumnIfMissing(table: string, column: string, sqlType: string) {
    const cols = this.sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    if (cols.some((c) => c.name === column)) return
    this.sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${sqlType}`)
  }

  insertRawDelivery(record: RawDeliveryRecord) {
    this.sqlite
      .prepare(`
        INSERT INTO raw_deliveries (
          id, provider, source, external_id, event_name, headers_json, payload_json,
          received_at, signature_valid, processing_status, error_message
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.id,
        record.provider,
        record.source,
        record.externalId,
        record.eventName,
        record.headersJson,
        record.payloadJson,
        record.receivedAt,
        Number(record.signatureValid),
        record.processingStatus,
        record.errorMessage,
      )
  }

  insertNormalizedEvent(event: NormalizedEvent) {
    this.sqlite
      .prepare(`
        INSERT OR IGNORE INTO normalized_events (
          id, provider, source, event_key, type, actor_login, repo_full_name,
          subject_title, subject_url, visibility, occurred_at, raw_delivery_id, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        event.id,
        event.provider,
        event.source,
        event.eventKey,
        event.type,
        event.actorLogin,
        event.repoFullName,
        event.subjectTitle,
        event.subjectUrl,
        event.visibility,
        event.occurredAt,
        event.rawDeliveryId,
        JSON.stringify(event.payload),
      )
  }

  getPendingEvents(limit: number) {
    return this.sqlite
      .prepare(`
        SELECT id, provider, source, event_key, type, actor_login, repo_full_name,
               subject_title, subject_url, visibility, occurred_at, raw_delivery_id,
               payload_json, created_at, dispatched_at, dispatch_status
        FROM normalized_events
        WHERE dispatch_status = 'pending'
        ORDER BY occurred_at ASC
        LIMIT ?
      `)
      .all(limit)
      .map((row) => ({
        ...row,
        payload: JSON.parse(String((row as Record<string, unknown>).payload_json)),
      }))
  }

  markEventsDispatched(ids: string[]) {
    if (ids.length === 0) return

    const stmt = this.sqlite.prepare(`
      UPDATE normalized_events
      SET dispatch_status = 'dispatched', dispatched_at = ?
      WHERE id = ?
    `)

    const tx = this.sqlite.transaction((eventIds: string[]) => {
      const ts = new Date().toISOString()
      for (const id of eventIds) {
        stmt.run(ts, id)
      }
    })

    tx(ids)
  }

  getCursor(key: string): string | null {
    const row = this.sqlite
      .prepare('SELECT cursor_value FROM poller_cursors WHERE cursor_key = ?')
      .get(key) as { cursor_value?: string } | null
    return row?.cursor_value ?? null
  }

  setCursor(key: string, value: string) {
    this.sqlite
      .prepare(`
        INSERT INTO poller_cursors (cursor_key, cursor_value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(cursor_key)
        DO UPDATE SET cursor_value = excluded.cursor_value, updated_at = excluded.updated_at
      `)
      .run(key, value, new Date().toISOString())
  }

  listPullRequestEventsForRepo(repoFullName: string, limit: number) {
    return this.sqlite
      .prepare(`
        SELECT id, provider, source, event_key, type, actor_login, repo_full_name,
               subject_title, subject_url, visibility, occurred_at, raw_delivery_id,
               payload_json, created_at
        FROM normalized_events
        WHERE repo_full_name = ?
          AND type LIKE 'github.pull_request.%'
        ORDER BY occurred_at DESC
        LIMIT ?
      `)
      .all(repoFullName, limit)
      .map((row: any) => ({
        ...row,
        payload: JSON.parse(String(row.payload_json)),
      }))
  }

  resetStaleRunningDispatches(note: string): number {
    const now = new Date().toISOString()
    const result = this.sqlite
      .prepare(
        `UPDATE merger_dispatches
         SET status = 'failed',
             completed_at = ?,
             stderr = COALESCE(stderr, '') || ?
         WHERE status = 'running'`,
      )
      .run(now, note)
    return Number(result.changes ?? 0)
  }

  /**
   * Returns true only if a prior dispatch for this (repo, pr, sha) reached a
   * CORROBORATED verdict (MERGED / REJECTED / BLOCKED). Rows with
   * verdict in (NO_ACTION, UNKNOWN, NULL) are considered retry-eligible and
   * do NOT block a new attempt.
   */
  hasCorroboratedMergerDispatch(repoFullName: string, prNumber: number, headSha: string): boolean {
    const placeholders = CORROBORATED_VERDICTS.map(() => '?').join(',')
    const row = this.sqlite
      .prepare(
        `SELECT 1 AS ok FROM merger_dispatches
         WHERE repo_full_name = ? AND pr_number = ? AND head_sha = ?
           AND verdict IN (${placeholders})
         LIMIT 1`,
      )
      .get(repoFullName, prNumber, headSha, ...CORROBORATED_VERDICTS)
    return row !== null && row !== undefined
  }

  getExistingMergerDispatch(
    repoFullName: string,
    prNumber: number,
    headSha: string,
  ): { id: number; verdict: MergerVerdict | null } | null {
    const row = this.sqlite
      .prepare(
        `SELECT id, verdict FROM merger_dispatches
         WHERE repo_full_name = ? AND pr_number = ? AND head_sha = ?
         LIMIT 1`,
      )
      .get(repoFullName, prNumber, headSha) as { id: number; verdict: string | null } | null
    if (!row) return null
    return { id: Number(row.id), verdict: (row.verdict as MergerVerdict | null) ?? null }
  }

  /**
   * Insert a new attempt row, or resurrect an existing non-corroborated row
   * in place. Returns the attempt id. Returns null only if a prior row
   * exists with a corroborated verdict (caller should skip).
   */
  openMergerDispatchAttempt(params: {
    normalizedEventId: string
    repoFullName: string
    prNumber: number
    headSha: string
  }): number | null {
    const attemptedAt = new Date().toISOString()
    const existing = this.getExistingMergerDispatch(
      params.repoFullName,
      params.prNumber,
      params.headSha,
    )
    if (existing && existing.verdict && CORROBORATED_VERDICTS.includes(existing.verdict)) {
      return null
    }
    if (existing) {
      this.sqlite
        .prepare(
          `UPDATE merger_dispatches
           SET normalized_event_id = ?,
               attempted_at = ?,
               completed_at = NULL,
               status = 'running',
               exit_code = NULL,
               stdout = NULL,
               stderr = NULL,
               verdict = NULL,
               failing_gate = NULL,
               merger_comment_id = NULL,
               merger_comment_url = NULL,
               merge_commit_sha = NULL,
               resolved_from = NULL,
               resolution_note = NULL
           WHERE id = ?`,
        )
        .run(params.normalizedEventId, attemptedAt, existing.id)
      return existing.id
    }
    const result = this.sqlite
      .prepare(
        `INSERT INTO merger_dispatches (
          normalized_event_id, repo_full_name, pr_number, head_sha, attempted_at, status
        ) VALUES (?, ?, ?, ?, ?, 'running')`,
      )
      .run(
        params.normalizedEventId,
        params.repoFullName,
        params.prNumber,
        params.headSha,
        attemptedAt,
      )
    return Number(result.lastInsertRowid)
  }

  /**
   * Back-compat shim — older callers used this name for the insert path.
   */
  insertMergerDispatchAttempt(params: {
    normalizedEventId: string
    repoFullName: string
    prNumber: number
    headSha: string
  }): number | null {
    return this.openMergerDispatchAttempt(params)
  }

  completeMergerDispatch(params: {
    id: number
    status: MergerDispatchRecord['status']
    exitCode: number | null
    stdout: string | null
    stderr: string | null
    verdict: MergerVerdict
    failingGate: number | null
    mergerCommentId: string | null
    mergerCommentUrl: string | null
    mergeCommitSha: string | null
    resolvedFrom: MergerResolvedFrom
    resolutionNote: string | null
  }) {
    this.sqlite
      .prepare(
        `UPDATE merger_dispatches
         SET completed_at = ?,
             status = ?,
             exit_code = ?,
             stdout = ?,
             stderr = ?,
             verdict = ?,
             failing_gate = ?,
             merger_comment_id = ?,
             merger_comment_url = ?,
             merge_commit_sha = ?,
             resolved_from = ?,
             resolution_note = ?
         WHERE id = ?`,
      )
      .run(
        new Date().toISOString(),
        params.status,
        params.exitCode,
        params.stdout,
        params.stderr,
        params.verdict,
        params.failingGate,
        params.mergerCommentId,
        params.mergerCommentUrl,
        params.mergeCommitSha,
        params.resolvedFrom,
        params.resolutionNote,
        params.id,
      )
  }

  getMergerDispatchById(id: number): {
    id: number
    normalizedEventId: string
    repoFullName: string
    prNumber: number
    headSha: string
    attemptedAt: string
    verdict: MergerVerdict | null
    resolutionNote: string | null
    sweepRetryCount: number
  } | null {
    const row = this.sqlite
      .prepare(
        `SELECT id, normalized_event_id, repo_full_name, pr_number, head_sha,
                attempted_at, verdict, resolution_note, sweep_retry_count
         FROM merger_dispatches WHERE id = ?`,
      )
      .get(id) as any
    if (!row) return null
    return {
      id: Number(row.id),
      normalizedEventId: String(row.normalized_event_id),
      repoFullName: String(row.repo_full_name),
      prNumber: Number(row.pr_number),
      headSha: String(row.head_sha),
      attemptedAt: String(row.attempted_at),
      verdict: (row.verdict as MergerVerdict | null) ?? null,
      resolutionNote: row.resolution_note ? String(row.resolution_note) : null,
      sweepRetryCount: Number(row.sweep_retry_count ?? 0),
    }
  }

  listSweepCandidates(params: {
    maxRetries: number
    limit: number
  }): Array<{ id: number; prNumber: number; repoFullName: string; headSha: string; sweepRetryCount: number }> {
    return this.sqlite
      .prepare(
        `SELECT id, pr_number, repo_full_name, head_sha, sweep_retry_count
         FROM merger_dispatches
         WHERE verdict IN ('UNKNOWN', 'NO_ACTION')
           AND status != 'running'
           AND sweep_retry_count < ?
         ORDER BY COALESCE(last_swept_at, attempted_at) ASC
         LIMIT ?`,
      )
      .all(params.maxRetries, params.limit)
      .map((row: any) => ({
        id: Number(row.id),
        prNumber: Number(row.pr_number),
        repoFullName: String(row.repo_full_name),
        headSha: String(row.head_sha),
        sweepRetryCount: Number(row.sweep_retry_count ?? 0),
      }))
  }

  touchSweepAttempt(id: number) {
    this.sqlite
      .prepare(
        `UPDATE merger_dispatches
         SET sweep_retry_count = sweep_retry_count + 1,
             last_swept_at = ?
         WHERE id = ?`,
      )
      .run(new Date().toISOString(), id)
  }

  setDispatchRunning(id: number) {
    this.sqlite
      .prepare(`UPDATE merger_dispatches SET status = 'running', completed_at = NULL WHERE id = ?`)
      .run(id)
  }

  close() {
    this.sqlite.close()
  }
}
