import { DobbyHooksDatabase } from '../../core/db'
import { Logger } from '../../core/logger'
import { AppConfig } from '../../types'
import { GitHubApiClient } from './api'
import {
  normalizeGitHubNotification,
  normalizeGitHubRepoCommit,
  normalizeGitHubUserEvent,
} from './normalize'

export class GitHubPoller {
  private intervalId: Timer | null = null
  private running = false

  constructor(
    private readonly config: AppConfig,
    private readonly db: DobbyHooksDatabase,
    private readonly logger: Logger,
  ) {}

  start() {
    if (!this.config.github.enablePolling) {
      this.logger.info('GitHub polling is disabled')
      return
    }

    if (!this.config.github.token || !this.config.github.username) {
      this.logger.warn('GitHub polling not started because token or username is missing')
      return
    }

    const api = new GitHubApiClient(this.config.github.token, this.logger)

    const run = async () => {
      if (this.running) return
      this.running = true
      try {
        await this.pollNotifications(api)
        await this.pollUserEvents(api)
        await this.pollRepoCommits(api)
      } catch (error) {
        this.logger.error('GitHub polling cycle failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      } finally {
        this.running = false
      }
    }

    void run()
    this.intervalId = setInterval(run, this.config.app.pollIntervalSeconds * 1000)
    this.logger.info('GitHub polling started', {
      intervalSeconds: this.config.app.pollIntervalSeconds,
    })
  }

  stop() {
    if (this.intervalId) clearInterval(this.intervalId)
  }

  private async pollNotifications(api: GitHubApiClient) {
    const cursorKey = 'github:notifications'
    const since = this.db.getCursor(cursorKey) ?? new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString()
    const params = new URLSearchParams({
      all: 'true',
      participating: 'false',
      per_page: '50',
      since,
    })

    const threads = await api.get<any[]>('/notifications', params)
    let maxTimestamp = since

    for (const thread of threads) {
      this.db.insertNormalizedEvent(normalizeGitHubNotification(thread))
      if (thread.updated_at && thread.updated_at > maxTimestamp) {
        maxTimestamp = thread.updated_at
      }
    }

    this.db.setCursor(cursorKey, maxTimestamp)
    this.logger.info('GitHub notifications polled', { count: threads.length, since })
  }

  private async pollUserEvents(api: GitHubApiClient) {
    const username = this.config.github.username
    if (!username) return

    const cursorKey = 'github:user-events'
    const since = this.db.getCursor(cursorKey) ?? new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString()
    const params = new URLSearchParams({ per_page: '50' })
    const events = await api.get<any[]>(`/users/${username}/events/public`, params)

    let maxTimestamp = since

    for (const event of events) {
      if (event.created_at && event.created_at < since) continue
      this.db.insertNormalizedEvent(normalizeGitHubUserEvent(event))
      if (event.created_at && event.created_at > maxTimestamp) {
        maxTimestamp = event.created_at
      }
    }

    this.db.setCursor(cursorKey, maxTimestamp)
    this.logger.info('GitHub public user events polled', { count: events.length, since })
  }

  private async pollRepoCommits(api: GitHubApiClient) {
    const username = this.config.github.username
    if (!username || this.config.github.watchedRepos.length === 0) return

    for (const repo of this.config.github.watchedRepos) {
      const cursorKey = `github:repo-commits:${repo}`
      const since = this.db.getCursor(cursorKey) ?? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
      const params = new URLSearchParams({
        author: username,
        since,
        per_page: '50',
      })

      const commits = await api.get<any[]>(`/repos/${repo}/commits`, params)
      let maxTimestamp = since

      for (const commit of commits) {
        this.db.insertNormalizedEvent(normalizeGitHubRepoCommit(repo, commit))
        const commitDate = commit.commit?.author?.date
        if (commitDate && commitDate > maxTimestamp) {
          maxTimestamp = commitDate
        }
      }

      this.db.setCursor(cursorKey, maxTimestamp)
      this.logger.info('GitHub repo commits polled', { repo, count: commits.length, since })
    }
  }
}
