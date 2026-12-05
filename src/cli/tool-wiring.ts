/**
 * Composition root for the tool surface.
 *
 * `runtime/tool-runtime.ts` is kernel code: it merges `ToolSource`s and never
 * learns where they came from. Assembling the external ones (web provider, MCP
 * stdio servers, configured CLI programs) belongs to the CLI layer, which is
 * the only place allowed to read configuration and spawn external processes.
 *
 * Failure discipline: sources are started before the runtime exists, so a
 * failure halfway through must dispose whatever already started — otherwise a
 * broken MCP server leaks a child process on every invocation.
 */
import { CliToolSource } from '../runtime/cli-source.ts'
import type { ToolSource } from '../runtime/tool-runtime.ts'
import { createToolRuntime, type ToolRuntime } from '../runtime/tool-runtime.ts'
import type { ResolvedConfig } from '../settings/config.ts'
import { createMcpSources } from '../mcp/source.ts'
import { createWebToolSource } from '../web/runtime.ts'

/** Build web + MCP + CLI + built-in sources for one process. */
export async function buildToolRuntime(config: ResolvedConfig, cwd: string): Promise<ToolRuntime> {
  const sources: ToolSource[] = []
  try {
    if (config.mcpServers !== undefined && Object.keys(config.mcpServers).length > 0) {
      sources.push(...await createMcpSources(config.mcpServers, cwd))
    }
    if (config.cliTools !== undefined) sources.push(new CliToolSource(config.cliTools))
  } catch (error) {
    await Promise.all(sources.map(async source => { await source.dispose() }))
    throw error
  }
  const web = createWebToolSource(config.web, { chatApiKey: config.apiKey, cwd })
  return await createToolRuntime({ web, sources })
}
