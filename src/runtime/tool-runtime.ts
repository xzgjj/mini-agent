/**
 * Unified tool surface. Built-in tools, native web tools and (later) MCP/CLI
 * tools register as sources; callers ask for permission-filtered schemas and
 * execute by stable name. This is the only tool dispatch point in the agent.
 */
import { RuntimeError } from './errors.ts'
import { DEFAULT_TOOLS, EXIT_PLAN_TOOL, executeTool } from './tools.ts'
import type { PermissionMode, ToolCall, ToolContext, ToolExecution, ToolSchema } from './types.ts'

export type ToolSourceKind = 'builtin' | 'web' | 'mcp' | 'cli' | 'subagent'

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

/** Built-ins keep their existing implementation; this source only describes them. */
class BuiltinToolSource implements ToolSource {
  readonly id = 'builtin'
  readonly kind = 'builtin' as const

  async list(): Promise<readonly ToolDescriptor[]> {
    const descriptors = DEFAULT_TOOLS.map((schema): ToolDescriptor => ({
      schema,
      source: this.id,
      readOnly: schema.function.name === 'read' || schema.function.name === 'read_image',
    }))
    descriptors.push({ schema: EXIT_PLAN_TOOL, source: this.id, readOnly: false, planOnly: true })
    return descriptors
  }

  async execute(name: string, rawArgs: string, context: ToolContext): Promise<ToolExecution> {
    return await executeTool(name, rawArgs, context)
  }

  async dispose(): Promise<void> {}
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

  /** Register one more source after startup (subagent is wired once messages exist). */
  async add(source: ToolSource): Promise<void> {
    this.sources.push(source)
    try {
      await this.refresh()
    } catch (error) {
      this.sources.pop()
      await this.refresh().catch(() => {})
      throw error
    }
  }

  /** Drop one source by id; a missing id is a no-op so re-init stays idempotent. */
  async remove(id: string): Promise<void> {
    const index = this.sources.findIndex(source => source.id === id)
    if (index < 0) return
    const [source] = this.sources.splice(index, 1)
    if (source !== undefined) await source.dispose()
    await this.refresh()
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

  /** True when the registered descriptor declares no side effects. */
  isReadOnly(name: string): boolean {
    return this.byName.get(name)?.readOnly === true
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

/**
 * Assemble the tool surface from already-created sources.
 *
 * The kernel deliberately does not read configuration or spawn MCP processes:
 * `cli/tool-wiring.ts` (the composition root) prepares external sources and
 * passes them in. That keeps `runtime/` free of `mcp/**` and `settings/**`.
 */
export async function createToolRuntime(options: {
  /** Composed web source (`src/web/tools.ts`); absent means no web tools. */
  web?: ToolSource
  /** MCP, CLI and any future external sources, already connected. */
  sources?: readonly ToolSource[]
}): Promise<ToolRuntime> {
  const web = options.web === undefined ? [] : [options.web]
  const runtime = new ToolRuntime([new BuiltinToolSource(), ...web, ...(options.sources ?? [])])
  try {
    await runtime.refresh()
    return runtime
  } catch (error) {
    await runtime.dispose()
    throw error
  }
}
