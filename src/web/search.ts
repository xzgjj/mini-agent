/**
 * `deepseek-official`: native web search through the Anthropic-compatible
 * Messages API (DSH calls this "DeepSeek 服务端搜索", provider id
 * `deepseek-official`).
 *
 * The model is only allowed to trigger the server-side `web_search_20250305`
 * tool; results are read from structured `web_search_tool_result` blocks. Prose
 * is never scraped for URLs, and a response without a result block is an error
 * rather than a silent empty answer.
 */
import { RuntimeError } from '../runtime/errors.ts'
import { VERSION } from '../runtime/version.ts'
import type { ProviderSearchResult, WebSearchProvider } from './seam.ts'

const DEEPSEEK_SEARCH_BASE_URL = 'https://api.deepseek.com/anthropic/v1'
const DEEPSEEK_SEARCH_MODEL = 'deepseek-v4-flash'
const DEEPSEEK_OFFICIAL_PROVIDER_ID = 'deepseek-official'
const DEEPSEEK_SEARCH_API_VERSION = '2023-06-01'
const SEARCH_MAX_TOKENS = 4_096
const SEARCH_MAX_USES = 5
const USER_AGENT = `mini-agent/${VERSION}`

interface Source {
  url: string
  title?: string
  snippet?: string
  publishedAt?: string
}

interface DeepSeekOfficialOptions {
  apiKey: string
  baseUrl?: string
  model?: string
  maxUses?: number
  /** Injectable for tests; defaults to global fetch. */
  fetch?: typeof fetch
}

interface TextBlock {
  type: 'text'
  text?: string
  citations?: { url?: string; cited_text?: string }[]
}

interface SearchResultItem {
  type: 'web_search_result'
  url: string
  title?: string
  page_age?: string
}

interface SearchResultBlock {
  type: 'web_search_tool_result'
  content?: SearchResultItem[]
}

type ContentBlock = TextBlock | SearchResultBlock | { type: string }

interface AnthropicResponse {
  content?: ContentBlock[]
  error?: { message?: string } | string
  message?: string
}

/** Provider payloads are untrusted: only strings survive, `null` becomes absent. */
function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Map a DeepSeek Messages response to sources. `text` block citations supply
 * snippets because `web_search_result` items usually carry none. Every field is
 * type-checked: the API sends `null` for missing titles/page ages.
 */
export function mapSearchResponse(response: AnthropicResponse): ProviderSearchResult {
  const blocks = Array.isArray(response.content) ? response.content : []
  const resultBlocks = blocks.filter((block): block is SearchResultBlock => block?.type === 'web_search_tool_result')
  if (resultBlocks.length === 0) {
    throw new RuntimeError('PROVIDER', 'DeepSeek returned no web_search_tool_result blocks; native search did not run')
  }
  const snippets = new Map<string, string>()
  for (const block of blocks) {
    if (block.type !== 'text') continue
    const citations = Array.isArray((block as TextBlock).citations) ? (block as TextBlock).citations ?? [] : []
    for (const cite of citations) {
      const url = text(cite.url)
      const cited = text(cite.cited_text)
      if (url !== '' && cited !== '' && !snippets.has(url)) snippets.set(url, cited)
    }
  }
  const seen = new Set<string>()
  const sources: Source[] = []
  for (const block of resultBlocks) {
    const items = Array.isArray(block.content) ? block.content : []
    for (const item of items) {
      const url = text(item.url)
      if (item.type !== 'web_search_result' || url === '' || seen.has(url)) continue
      seen.add(url)
      const snippet = snippets.get(url)
      const title = text(item.title)
      const pageAge = text(item.page_age)
      sources.push({
        url,
        ...(title === '' ? {} : { title }),
        ...(snippet === undefined ? {} : { snippet }),
        ...(pageAge === '' ? {} : { publishedAt: pageAge }),
      })
    }
  }
  return { sources }
}

/** One search = one auxiliary model turn with native web search enabled. */
export class DeepSeekOfficialProvider implements WebSearchProvider {
  readonly id = DEEPSEEK_OFFICIAL_PROVIDER_ID
  private readonly options: DeepSeekOfficialOptions
  private readonly fetcher: typeof fetch

  constructor(options: DeepSeekOfficialOptions) {
    this.options = options
    this.fetcher = options.fetch ?? fetch
  }

  available(): boolean {
    return this.options.apiKey !== ''
  }

  unavailableReason(): string {
    return 'needs DEEPSEEK_API_KEY'
  }

  async search(request: { query: string; signal?: AbortSignal }): Promise<ProviderSearchResult> {
    const query = request.query
    if (query.trim() === '') throw new RuntimeError('TOOL', 'web_search needs a non-empty query')
    const baseUrl = (this.options.baseUrl ?? DEEPSEEK_SEARCH_BASE_URL).replace(/\/+$/u, '')
    const body = {
      model: this.options.model ?? DEEPSEEK_SEARCH_MODEL,
      max_tokens: SEARCH_MAX_TOKENS,
      messages: [{ role: 'user', content: [{ type: 'text', text: `Perform a web search for the query: ${query}` }] }],
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: this.options.maxUses ?? SEARCH_MAX_USES }],
    }
    let response: Response
    try {
      response = await this.fetcher(`${baseUrl}/messages`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'x-api-key': this.options.apiKey,
          authorization: `Bearer ${this.options.apiKey}`,
          'anthropic-version': DEEPSEEK_SEARCH_API_VERSION,
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify(body),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
    } catch (error) {
      if (request.signal?.aborted === true) throw new RuntimeError('CANCELED', 'web search canceled')
      throw new RuntimeError('PROVIDER', `web search request failed: ${String(error)}`)
    }
    if (!response.ok) {
      throw new RuntimeError('PROVIDER', `web search HTTP ${String(response.status)}${await errorDetail(response)}`)
    }
    try {
      return mapSearchResponse((await response.json()) as AnthropicResponse)
    } catch (error) {
      if (error instanceof RuntimeError) throw error
      throw new RuntimeError('PROVIDER', `web search returned an unprocessable body: ${String(error)}`)
    }
  }
}

async function errorDetail(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as AnthropicResponse
    const detail = typeof payload.error === 'string' ? payload.error : payload.error?.message ?? payload.message
    return detail === undefined || detail === '' ? '' : `: ${detail}`
  } catch {
    return ''
  }
}


