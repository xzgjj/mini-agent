/**
 * MCP tools as a ToolSource. A failed server degrades to zero tools and a
 * visible status instead of taking down the whole agent.
 */
import { RuntimeError } from '../runtime/errors.ts'
import { raceApproval } from '../runtime/approval.ts'
import type { ToolDescriptor, ToolSource } from '../runtime/tool-runtime.ts'
import type { ToolContext, ToolExecution, ToolSchema } from '../runtime/types.ts'
import type { McpServerConfig } from '../settings/config.ts'
import { McpStdioClient, mcpPublicName, type McpTool } from './client.ts'

export class McpToolSource implements ToolSource {
  readonly id: string
  readonly kind = 'mcp' as const
  private readonly server: string
  private readonly client: McpStdioClient
  private readonly timeoutMs: number
  private tools: McpTool[] = []
  private failure: string | undefined
  private disposed = false

  private constructor(server: string, config: McpServerConfig, cwd: string) {
    this.server = server
    this.id = `mcp:${server}`
    this.client = new McpStdioClient(config, cwd)
    this.timeoutMs = config.toolCallTimeoutMs
  }

  /** Connect and discover; connection failures become a degraded source. */
  static async connect(server: string, config: McpServerConfig, cwd: string): Promise<McpToolSource> {
    const source = new McpToolSource(server, config, cwd)
    try {
      await source.client.start()
      source.tools = await source.client.listTools()
      const names = new Set<string>()
      for (const tool of source.tools) {
        const publicName = mcpPublicName(server, tool.name)
        if (names.has(publicName)) throw new RuntimeError('CONFIG', `MCP server "${server}" lists duplicate tool "${tool.name}"`)
        names.add(publicName)
      }
    } catch (error) {
      source.failure = error instanceof Error ? error.message : String(error)
      await source.client.close()
    }
    return source
  }

  async list(): Promise<readonly ToolDescriptor[]> {
    if (this.failure !== undefined || this.disposed) return []
    return this.tools.map((tool): ToolDescriptor => ({
      schema: mcpSchema(this.server, tool),
      source: this.id,
      readOnly: tool.readOnly === true,
    }))
  }

  status(): { state: 'ready' | 'degraded'; detail?: string } {
    return this.failure === undefined
      ? { state: 'ready' }
      : { state: 'degraded', detail: `MCP ${this.server}: ${this.failure}` }
  }

  async execute(name: string, rawArgs: string, context: ToolContext): Promise<ToolExecution> {
    if (this.failure !== undefined) throw new RuntimeError('PROVIDER', `MCP ${this.server} unavailable: ${this.failure}`)
    const tool = this.tools.find(item => mcpPublicName(this.server, item.name) === name)
    if (tool === undefined) throw new RuntimeError('TOOL', `unknown MCP tool "${name}"`)
    if (tool.readOnly !== true && context.permission !== 'allow') {
      if (context.permission === 'plan' || context.permission === 'deny') {
        throw new RuntimeError('PERMISSION', `${name} is unavailable in ${context.permission} mode`)
      }
      const confirm = context.confirm
      const allowed = confirm === undefined
        ? undefined
        : await raceApproval(() => confirm({ tool: name, summary: `MCP ${this.server}: ${tool.name}` }), context.signal)
      if (allowed !== true) throw new RuntimeError('PERMISSION', `${name} was not approved`)
    }
    const args = parseArgs(rawArgs, name)
    const result = await this.client.callTool(tool.name, args, this.timeoutMs, context.signal)
    const structured = result.structured === undefined
      ? ''
      : `\n\nStructured content:\n${clip(JSON.stringify(result.structured, null, 2))}`
    return { content: `${result.content}${structured}`, isError: result.isError }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.client.close()
  }
}

function mcpSchema(server: string, tool: McpTool): ToolSchema {
  const parameters = tool.inputSchema !== null && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
    ? tool.inputSchema as Record<string, unknown>
    : { type: 'object', properties: {} }
  return {
    type: 'function',
    function: {
      name: mcpPublicName(server, tool.name),
      description: `[MCP ${server}] ${tool.description ?? tool.name}`,
      parameters,
    },
  }
}

function parseArgs(rawArgs: string, tool: string): Record<string, unknown> {
  if (rawArgs.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(rawArgs)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('arguments must be an object')
    return parsed as Record<string, unknown>
  } catch (error) {
    throw new RuntimeError('TOOL', `${tool} arguments are not a JSON object: ${String(error)}`)
  }
}

function clip(text: string, limit = 20_000): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n[truncated ${String(text.length - limit)} chars]`
}

/** Connect all configured servers in parallel; each failure stays local. */
export async function createMcpSources(
  servers: Readonly<Record<string, McpServerConfig>>,
  cwd: string,
): Promise<McpToolSource[]> {
  return await Promise.all(Object.entries(servers).map(([name, config]) => McpToolSource.connect(name, config, cwd)))
}
