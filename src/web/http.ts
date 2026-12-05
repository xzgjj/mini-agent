/**
 * `http` fetch provider: the local, dependency-free fetcher in `fetch.ts`.
 *
 * This is DSH's default fetch provider. SSRF guards, per-hop redirect checks,
 * HTML-to-text and the 1 MiB ceiling all stay in `fetch.ts`; this file only
 * adapts the result to the web seam vocabulary.
 */
import { fetchPage } from './fetch.ts'
import type { WebFetchProvider, WebFetchResult } from './seam.ts'

const HTTP_FETCH_PROVIDER_ID = 'http'

export class HttpFetchProvider implements WebFetchProvider {
  readonly id = HTTP_FETCH_PROVIDER_ID

  available(): boolean {
    return true
  }

  async fetch(request: { url: string; signal?: AbortSignal }): Promise<WebFetchResult> {
    const page = await fetchPage(request.url, request.signal)
    return {
      url: page.url,
      statusCode: page.status,
      body: { kind: page.contentType.includes('html') ? 'html' : 'text', content: page.text },
      truncated: page.truncated,
    }
  }
}

