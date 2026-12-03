/**
 * Unified tool surface. Built-in tools, native web tools and (later) MCP/CLI
 * tools register as sources; callers ask for permission-filtered schemas and
 * execute by stable name. This is the only tool dispatch point in the agent.
 */
import { RuntimeError } from './errors.ts'
import { DEFAULT_TOOLS, EXIT_PLAN_TOOL, executeTool } from './tools.ts'
import { CliToolSource } from './cli-source.ts'
import { createMcpSources } from '../mcp/source.ts'
import { fetchPage } from '../web/fetch.ts'
import type { WebSearchProvider } from '../web/search.ts'
import type { CliToolConfig, McpServerConfig } from '../settings/config.ts'
import type { PermissionMode, ToolCall, ToolContext, ToolExecution, ToolSchema } from './types.ts'

export type ToolSourceKind = 'builtin' | 'web' | 'mcp' | 'cli'

export interface ToolDescriptor {
  schema: ToolSchema
  source: string
  readOnly: boolean
  /** Only advertised in plan mode (the plan-exit handshake). */
  planOnly?: boolean
}

export interface ToolSource {
  readonly id: string
  readonly kind: ToolSourceKind
  list(): Promise<readonly ToolDescriptor[]>
  execute(name: string, rawArgs: string, context: ToolContext): Promise<ToolExecution>
  /** Optional health/configuration signal for `/tools` and diagnostics. */
  status?(): { state: 'ready' | 'degraded'; detail?: string }
  dispose(): Promise<void>
}

interface ToolSourceStatus {
  id: string
  kind: ToolSourceKind
  tools: number
  state: 'ready' | 'degraded'
  detail?: string
}

const WEB_SEARCH_TOOL: ToolSchema = {
  type: 'function',
  function: {
    name: 'web_search',
    description: 'Search the public web. Returns candidate sources; verify important claims with web_fetch before citing.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query.' },
        max_results: { type: 'integer', minimum: 1, maximum: 10, description: 'Source count, default 8.' },
      },
      required: ['query'],
    },
  },
}

const WEB_FETCH_TOOL: ToolSchema = {
  type: 'function',
  function: {
    name: 'web_fetch',
    description: 'Fetch a public http(s) page and return readable text. Private/loopback hosts and non-text bodies are refused.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Absolute http(s) URL.' },
      },
      required: ['url'],
    },
  },
}

/** Built-ins keep their existing implementation; this source only describes them. */
class BuiltinToolSource implements ToolSource {
  readonly id = 'builtin'
  readonly kind = 'builtin' as const

  async list(): Promise<readonly ToolDescriptor[]> {
    const descriptors = DEFAULT_TOOLS.map((schema): ToolDescriptor => ({
      schema,
      source: this.id,
      readOnly: schema.function.name === 'read',
    }))
    descriptors.push({ schema: EXIT_PLAN_TOOL, source: this.id, readOnly: false, planOnly: true })
    return descriptors
  }

  async execute(name: string, rawArgs: string, context: ToolContext): Promise<ToolExecution> {
    return await executeTool(name, rawArgs, context)
  }

  async dispose(): Promise<void> {}
}

/** Web tools are read-only and bounded; no key means a clear AUTH result. */
export class WebToolSource implements ToolSource {
  readonly id = 'web'
  readonly kind = 'web' as const
  private readonly search: WebSearchProvider | undefined

  constructor(search: WebSearchProvider | undefined) {
    this.search = search
  }

  async list(): Promise<readonly ToolDescriptor[]> {
    return [
      { schema: WEB_SEARCH_TOOL, source: this.id, readOnly: true },
      { schema: WEB_FETCH_TOOL, source: this.id, readOnly: true },
    ]
  }

  async execute(name: string, rawArgs: string, context: ToolContext): Promise<ToolExecution> {
    if (name === 'web_search') return await this.runSearch(rawArgs, context)
    if (name === 'web_fetch') return await this.runFetch(rawArgs, context)
    throw new RuntimeError('TOOL', `unknown web tool "${name}"`)
  }

  async dispose(): Promise<void> {}

  status(): { state: 'ready' | 'degraded'; detail?: string } {
    return this.search === undefined
      ? { state: 'degraded', detail: 'web_search 缺少 DEEPSEEK_API_KEY；web_fetch 仍可用' }
      : { state: 'ready' }
  }

  private async runSearch(rawArgs: string, context: ToolContext): Promise<ToolExecution> {
    const args = parseObject(rawArgs, 'web_search')
    const query = typeof args['query'] === 'string' ? args['query'].trim() : ''
    if (query === '') throw new RuntimeError('TOOL', 'web_search needs a non-empty query')
    if (this.search === undefined) {
      throw new RuntimeError('AUTH', 'web_search needs DEEPSEEK_API_KEY (login --provider deepseek, or DSH_MIN_API_KEY)')
    }
    const max = typeof args['max_results'] === 'number' && Number.isInteger(args['max_results']) ? args['max_results'] : 8
    const result = await this.search.search(query, context.signal)
    const sources = result.sources.slice(0, Math.min(Math.max(max, 1), 10))
    if (sources.length === 0) return { content: `No web results for "${query}".`, isError: false }
    const lines = [`Search results for "${query}":`]
    sources.forEach((source, index) => {
      lines.push(`${String(index + 1)}. ${source.title ?? source.url}`)
      lines.push(`   ${source.url}`)
      if (source.snippet !== undefined) lines.push(`   ${source.snippet}`)
      if (source.publishedAt !== undefined) lines.push(`   (${source.publishedAt})`)
    })
    lines.push('Search results are candidates; call web_fetch to verify before treating them as facts.')
    return { content: lines.join('\n'), isError: false }
  }

  private async runFetch(rawArgs: string, context: ToolContext): Promise<ToolExecution> {
    const args = parseObject(rawArgs, 'web_fetch')
    const url = typeof args['url'] === 'string' ? args['url'].trim() : ''
    if (url === '') throw new RuntimeError('TOOL', 'web_fetch needs a url')
    const page = await fetchPage(url, context.signal)
    const header = `Fetched ${page.url} (HTTP ${String(page.status)}, ${page.contentType || 'unknown type'})${page.truncated ? ' [truncated]' : ''}`
    return { content: `${header}\n\n${page.text}`, isError: false }
  }
}

function parseObject(rawArgs: string, tool: string): Record<string, unknown> {
  if (rawArgs.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(rawArgs)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('arguments must be a JSON object')
    }
    return parsed as Record<string, unknown>
  } catch (error) {
    throw new RuntimeError('TOOL', `${tool} arguments are not a JSON object: ${String(error)}`)
  }
}

/** Merge sources, filter for permission, and dispatch by name. */
export class ToolRuntime {
  private readonly sources: ToolSource[]
  private descriptors: ToolDescriptor[] = []
  private byName = new Map<string, ToolDescriptor>()

  constructor(sources: readonly ToolSource[]) {
    this.sources = [...sources]
  }

  async refresh(): Promise<void> {
    const all: ToolDescriptor[] = []
    const names = new Map<string, string>()
    for (const source of this.sources) {
      for (const descriptor of await source.list()) {
        const name = descriptor.schema.function.name
        const previous = names.get(name)
        if (previous !== undefined) throw new RuntimeError('CONFIG', `duplicate tool "${name}" from ${previous} and ${source.id}`)
        names.set(name, source.id)
        all.push(descriptor)
      }
    }
    this.descriptors = all
    this.byName = new Map(all.map(descriptor => [descriptor.schema.function.name, descriptor]))
  }

  /** Permission projection: read-only modes never see mutating tools. */
  schemas(permission: PermissionMode): readonly ToolSchema[] {
    if (permission === 'plan') {
      return this.descriptors.filter(d => d.readOnly || d.planOnly === true).map(d => d.schema)
    }
    if (permission === 'deny') return this.descriptors.filter(d => d.readOnly).map(d => d.schema)
    return this.descriptors.filter(d => d.planOnly !== true).map(d => d.schema)
  }

  async execute(call: ToolCall, context: ToolContext): Promise<ToolExecution> {
    const descriptor = this.byName.get(call.name)
    if (descriptor === undefined) throw new RuntimeError('TOOL', `unknown tool "${call.name}"`)
    const source = this.sources.find(item => item.id === descriptor.source)
    if (source === undefined) throw new RuntimeError('INTERNAL', `tool source "${descriptor.source}" disappeared`)
    return await source.execute(call.name, call.arguments, context)
  }

  describe(): readonly ToolSourceStatus[] {
    return this.sources.map(source => {
      const status = source.status?.()
      return {
        id: source.id,
        kind: source.kind,
        tools: this.descriptors.filter(descriptor => descriptor.source === source.id).length,
        state: status?.state ?? 'ready',
        ...(status?.detail === undefined ? {} : { detail: status.detail }),
      }
    })
  }

  async dispose(): Promise<void> {
    await Promise.all(this.sources.map(source => source.dispose()))
  }
}

/** Build the default built-in + web + MCP + CLI surface. */
export async function createToolRuntime(options: {
  webSearch?: WebSearchProvider
  mcpServers?: Readonly<Record<string, McpServerConfig>>
  cliTools?: Readonly<Record<string, CliToolConfig>>
  cwd?: string
}): Promise<ToolRuntime> {
  const cwd = options.cwd ?? process.cwd()
  const mcp = options.mcpServers === undefined ? [] : await createMcpSources(options.mcpServers, cwd)
  const cli = options.cliTools === undefined ? [] : [new CliToolSource(options.cliTools)]
  const runtime = new ToolRuntime([new BuiltinToolSource(), new WebToolSource(options.webSearch), ...mcp, ...cli])
  try {
    await runtime.refresh()
    return runtime
  } catch (error) {
    await runtime.dispose()
    throw error
  }
}
