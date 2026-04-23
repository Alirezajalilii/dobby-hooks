import { Logger } from '../../core/logger'

export class GitHubApiClient {
  constructor(
    private readonly token: string,
    private readonly logger: Logger,
  ) {}

  async get<T>(path: string, searchParams?: URLSearchParams): Promise<T> {
    const url = new URL(`https://api.github.com${path}`)
    if (searchParams) url.search = searchParams.toString()

    const response = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'User-Agent': 'dobby-hooks/0.1.0',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    })

    if (!response.ok) {
      const body = await response.text()
      this.logger.error('GitHub API request failed', {
        path,
        status: response.status,
        body,
      })
      throw new Error(`GitHub API request failed for ${path} with status ${response.status}`)
    }

    return response.json() as Promise<T>
  }
}
