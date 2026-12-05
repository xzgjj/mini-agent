/**
 * Provider factory: one seam where the wire protocol is chosen.
 *
 * The loop, TUI and RPC only know `stream(messages, tools, callbacks, signal)`,
 * so adding a protocol never leaks `if (api === …)` into their code.
 */
import { AnthropicProvider } from './anthropic.ts'
import { OpenAIProvider } from './provider.ts'
import type { ProviderConfig } from './types.ts'

/** Anything that can run one model step. */
export type ChatProvider = {
  readonly config: ProviderConfig
  stream: OpenAIProvider['stream']
}

/** Build the provider for a resolved route. */
export function createProvider(config: ProviderConfig, options: { fetchImpl?: typeof fetch } = {}): ChatProvider {
  return config.api === 'anthropic-messages' ? new AnthropicProvider(config, options) : new OpenAIProvider(config, options)
}
