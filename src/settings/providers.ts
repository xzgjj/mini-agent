/**
 * Built-in provider catalogue, aligned with DeepSeek Harness's `llm-pi-ai`
 * provider directory (pi-ai 0.82.1 catalogue, snapshot 2026-12).
 *
 * Only providers this runtime can actually speak to are listed:
 * `openai-completions` (OpenAI `/chat/completions` wire format) and
 * `anthropic-messages` (`/v1/messages`). Vendors that need cloud IAM, a
 * deployment id or an OAuth app (Amazon Bedrock, Google Vertex, Azure OpenAI,
 * OpenAI Codex, GitHub Copilot, Cloudflare account routes) are intentionally
 * absent: advertising them without their auth flow would be a lie in the
 * settings page.
 *
 * Model rows carry the vendor's own ceilings; `contextWindow` caps the request
 * budget, `maxTokens` the per-request output.
 */
export type ProviderApi = 'openai-completions' | 'anthropic-messages'

export interface ModelPreset {
  id: string
  label: string
  contextWindow: number
  maxTokens: number
  /**
   * Declared input modalities. Only `image` changes the request shape, and only
   * when the route says so: a model absent from this table is *unknown*, which
   * the runtime tries rather than pretends to be text-only.
   */
  inputModalities?: readonly ('text' | 'image')[]
}

export interface ProviderPreset {
  id: string
  label: string
  /** Wire protocol this route speaks. */
  api: ProviderApi
  /** Native auth ref, identical to DSH's env name for that vendor. */
  apiKeyEnv: string
  baseURL: string
  defaultModel: string
  models: ModelPreset[]
  /** Custom providers can be removed; built-ins cannot. */
  custom: boolean
  /** Removed from the model page, still offered by the add-provider catalogue. */
  disabled?: boolean
}

export const BUILTIN_PROVIDERS: Readonly<Record<string, ProviderPreset>> = {
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    api: 'openai-completions',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    baseURL: 'https://api.deepseek.com',
    defaultModel: 'deepseek-flash',
    custom: false,
    models: [
      // 实测 2026-12-06：flash 收 image_url 并正确描述画面；v4-pro 会把它当
      // unsupported image（prompt 只剩文字 token），所以只有 flash 声明视觉。
      { id: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash', contextWindow: 1_000_000, maxTokens: 256_000, inputModalities: ['text', 'image'] },
      { id: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro', contextWindow: 1_000_000, maxTokens: 256_000, inputModalities: ['text'] },
    ],
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    api: 'openai-completions',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseURL: 'https://api.openai.com',
    defaultModel: 'gpt-4o-mini',
    custom: false,
    models: [
      { id: 'gpt-4o-mini', label: 'GPT-4o mini', contextWindow: 128_000, maxTokens: 16_384, inputModalities: ['text', 'image'] },
      { id: 'gpt-4o', label: 'GPT-4o', contextWindow: 128_000, maxTokens: 16_384, inputModalities: ['text', 'image'] },
      { id: 'gpt-4.1', label: 'GPT-4.1', contextWindow: 1_047_576, maxTokens: 32_768, inputModalities: ['text', 'image'] },
      { id: 'gpt-4.1-mini', label: 'GPT-4.1 mini', contextWindow: 1_047_576, maxTokens: 32_768, inputModalities: ['text', 'image'] },
    ],
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    api: 'anthropic-messages',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    baseURL: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-5',
    custom: false,
    models: [
      { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', contextWindow: 1_000_000, maxTokens: 64_000, inputModalities: ['text', 'image'] },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', contextWindow: 1_000_000, maxTokens: 128_000, inputModalities: ['text', 'image'] },
      { id: 'claude-opus-4-8', label: 'Claude Opus 4.8', contextWindow: 1_000_000, maxTokens: 128_000, inputModalities: ['text', 'image'] },
      { id: 'claude-opus-5', label: 'Claude Opus 5', contextWindow: 1_000_000, maxTokens: 128_000, inputModalities: ['text', 'image'] },
    ],
  },
  google: {
    id: 'google',
    label: 'Google Gemini',
    api: 'openai-completions',
    apiKeyEnv: 'GEMINI_API_KEY',
    // Gemini 的 OpenAI 兼容入口，协议与 /chat/completions 一致。
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
    custom: false,
    models: [
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', contextWindow: 1_048_576, maxTokens: 65_536, inputModalities: ['text', 'image'] },
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', contextWindow: 1_048_576, maxTokens: 65_536, inputModalities: ['text', 'image'] },
      { id: 'gemini-3-flash-preview', label: 'Gemini 3 Flash Preview', contextWindow: 1_048_576, maxTokens: 65_536, inputModalities: ['text', 'image'] },
      { id: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash', contextWindow: 1_048_576, maxTokens: 8_192, inputModalities: ['text', 'image'] },
    ],
  },
  moonshotai: {
    id: 'moonshotai',
    label: 'Moonshot AI',
    api: 'openai-completions',
    apiKeyEnv: 'MOONSHOT_API_KEY',
    baseURL: 'https://api.moonshot.ai/v1',
    defaultModel: 'kimi-k3',
    custom: false,
    models: [
      { id: 'kimi-k3', label: 'Kimi K3', contextWindow: 1_048_576, maxTokens: 131_072 },
      { id: 'kimi-k2-thinking', label: 'Kimi K2 Thinking', contextWindow: 262_144, maxTokens: 262_144 },
      { id: 'kimi-k2-thinking-turbo', label: 'Kimi K2 Thinking Turbo', contextWindow: 262_144, maxTokens: 262_144 },
      { id: 'kimi-k2-0905-preview', label: 'Kimi K2 0905', contextWindow: 262_144, maxTokens: 262_144 },
      { id: 'kimi-k2.5', label: 'Kimi K2.5', contextWindow: 262_144, maxTokens: 262_144 },
    ],
  },
  'moonshotai-cn': {
    id: 'moonshotai-cn',
    label: 'Moonshot AI (CN)',
    api: 'openai-completions',
    apiKeyEnv: 'MOONSHOT_API_KEY',
    baseURL: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k3',
    custom: false,
    models: [
      { id: 'kimi-k3', label: 'Kimi K3', contextWindow: 1_048_576, maxTokens: 131_072 },
      { id: 'kimi-k2-thinking', label: 'Kimi K2 Thinking', contextWindow: 262_144, maxTokens: 262_144 },
      { id: 'kimi-k2-turbo-preview', label: 'Kimi K2 Turbo', contextWindow: 262_144, maxTokens: 262_144 },
      { id: 'kimi-k2.5', label: 'Kimi K2.5', contextWindow: 262_144, maxTokens: 262_144 },
    ],
  },
  zai: {
    id: 'zai',
    label: 'Z.AI (智谱)',
    api: 'openai-completions',
    apiKeyEnv: 'ZAI_API_KEY',
    baseURL: 'https://api.z.ai/api/coding/paas/v4',
    defaultModel: 'glm-5.2',
    custom: false,
    models: [
      { id: 'glm-5.2', label: 'GLM-5.2', contextWindow: 1_000_000, maxTokens: 131_072 },
      { id: 'glm-5-turbo', label: 'GLM-5-Turbo', contextWindow: 200_000, maxTokens: 131_072 },
      { id: 'glm-5.1', label: 'GLM-5.1', contextWindow: 200_000, maxTokens: 131_072 },
      { id: 'glm-4.7', label: 'GLM-4.7', contextWindow: 204_800, maxTokens: 131_072 },
      { id: 'glm-4.5-air', label: 'GLM-4.5-Air', contextWindow: 131_072, maxTokens: 98_304 },
    ],
  },
  'zai-coding-cn': {
    id: 'zai-coding-cn',
    label: 'Z.AI Coding (CN)',
    api: 'openai-completions',
    apiKeyEnv: 'ZAI_CODING_CN_API_KEY',
    baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4',
    defaultModel: 'glm-5.2',
    custom: false,
    models: [
      { id: 'glm-5.2', label: 'GLM-5.2', contextWindow: 1_000_000, maxTokens: 131_072 },
      { id: 'glm-5.1', label: 'GLM-5.1', contextWindow: 200_000, maxTokens: 131_072 },
      { id: 'glm-4.7', label: 'GLM-4.7', contextWindow: 204_800, maxTokens: 131_072 },
      { id: 'glm-4.5-air', label: 'GLM-4.5-Air', contextWindow: 131_072, maxTokens: 98_304 },
    ],
  },
  minimax: {
    id: 'minimax',
    label: 'MiniMax',
    api: 'anthropic-messages',
    apiKeyEnv: 'MINIMAX_API_KEY',
    baseURL: 'https://api.minimax.io/anthropic',
    defaultModel: 'MiniMax-M3',
    custom: false,
    models: [
      { id: 'MiniMax-M3', label: 'MiniMax-M3', contextWindow: 1_000_000, maxTokens: 128_000 },
      { id: 'MiniMax-M2.7', label: 'MiniMax-M2.7', contextWindow: 204_800, maxTokens: 131_072 },
      { id: 'MiniMax-M2.7-highspeed', label: 'MiniMax-M2.7 HighSpeed', contextWindow: 204_800, maxTokens: 131_072 },
    ],
  },
  'minimax-cn': {
    id: 'minimax-cn',
    label: 'MiniMax (CN)',
    api: 'anthropic-messages',
    apiKeyEnv: 'MINIMAX_CN_API_KEY',
    baseURL: 'https://api.minimaxi.com/anthropic',
    defaultModel: 'MiniMax-M3',
    custom: false,
    models: [
      { id: 'MiniMax-M3', label: 'MiniMax-M3', contextWindow: 1_000_000, maxTokens: 128_000 },
      { id: 'MiniMax-M2.7', label: 'MiniMax-M2.7', contextWindow: 204_800, maxTokens: 131_072 },
    ],
  },
  xai: {
    id: 'xai',
    label: 'xAI',
    api: 'openai-completions',
    apiKeyEnv: 'XAI_API_KEY',
    baseURL: 'https://api.x.ai/v1',
    defaultModel: 'grok-4.3',
    custom: false,
    models: [
      { id: 'grok-4.3', label: 'Grok 4.3', contextWindow: 1_000_000, maxTokens: 30_000, inputModalities: ['text', 'image'] },
      { id: 'grok-4.5', label: 'Grok 4.5', contextWindow: 500_000, maxTokens: 500_000, inputModalities: ['text', 'image'] },
      { id: 'grok-build-0.1', label: 'Grok Build 0.1', contextWindow: 256_000, maxTokens: 256_000 },
    ],
  },
  groq: {
    id: 'groq',
    label: 'Groq',
    api: 'openai-completions',
    apiKeyEnv: 'GROQ_API_KEY',
    baseURL: 'https://api.groq.com/openai/v1',
    defaultModel: 'openai/gpt-oss-120b',
    custom: false,
    models: [
      { id: 'openai/gpt-oss-120b', label: 'GPT OSS 120B', contextWindow: 131_072, maxTokens: 65_536 },
      { id: 'openai/gpt-oss-20b', label: 'GPT OSS 20B', contextWindow: 131_072, maxTokens: 65_536 },
      { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B', contextWindow: 131_072, maxTokens: 32_768 },
      { id: 'meta-llama/llama-4-scout-17b-16e-instruct', label: 'Llama 4 Scout 17B', contextWindow: 131_072, maxTokens: 8_192 },
    ],
  },
  mistral: {
    id: 'mistral',
    label: 'Mistral',
    api: 'openai-completions',
    apiKeyEnv: 'MISTRAL_API_KEY',
    // Mistral 的 OpenAI 兼容入口。
    baseURL: 'https://api.mistral.ai/v1',
    defaultModel: 'mistral-large-latest',
    custom: false,
    models: [
      { id: 'mistral-large-latest', label: 'Mistral Large 3', contextWindow: 262_144, maxTokens: 262_144 },
      { id: 'mistral-medium-2508', label: 'Mistral Medium 3.1', contextWindow: 262_144, maxTokens: 262_144 },
      { id: 'devstral-latest', label: 'Devstral 2', contextWindow: 262_144, maxTokens: 262_144 },
    ],
  },
  together: {
    id: 'together',
    label: 'Together AI',
    api: 'openai-completions',
    apiKeyEnv: 'TOGETHER_API_KEY',
    baseURL: 'https://api.together.ai/v1',
    defaultModel: 'Qwen/Qwen3.7-Max',
    custom: false,
    models: [
      { id: 'Qwen/Qwen3.7-Max', label: 'Qwen3.7 Max', contextWindow: 1_000_000, maxTokens: 500_000 },
      { id: 'Qwen/Qwen3.6-Plus', label: 'Qwen3.6 Plus', contextWindow: 1_000_000, maxTokens: 500_000 },
      { id: 'MiniMaxAI/MiniMax-M3', label: 'MiniMax-M3', contextWindow: 524_288, maxTokens: 250_000 },
      { id: 'deepseek-ai/DeepSeek-V4-Pro', label: 'DeepSeek V4 Pro', contextWindow: 512_000, maxTokens: 384_000 },
      { id: 'nvidia/nemotron-3-ultra-550b-a55b', label: 'Nemotron 3 Ultra 550B', contextWindow: 512_300, maxTokens: 512_300 },
    ],
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    api: 'openai-completions',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    baseURL: 'https://openrouter.ai/api/v1',
    defaultModel: 'openrouter/auto',
    custom: false,
    models: [
      { id: 'openrouter/auto', label: 'Auto Router', contextWindow: 2_000_000, maxTokens: 30_000 },
      { id: 'openai/gpt-5.4', label: 'OpenAI: GPT-5.4', contextWindow: 1_050_000, maxTokens: 128_000 },
      { id: 'x-ai/grok-4.20', label: 'xAI: Grok 4.20', contextWindow: 2_000_000, maxTokens: 4_096 },
      { id: 'anthropic/claude-sonnet-4.5', label: 'Anthropic: Claude Sonnet 4.5', contextWindow: 1_000_000, maxTokens: 64_000 },
      { id: 'google/gemini-2.5-pro', label: 'Google: Gemini 2.5 Pro', contextWindow: 1_048_576, maxTokens: 65_536 },
    ],
  },
  nvidia: {
    id: 'nvidia',
    label: 'NVIDIA NIM',
    api: 'openai-completions',
    apiKeyEnv: 'NVIDIA_API_KEY',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    defaultModel: 'z-ai/glm-5.2',
    custom: false,
    models: [
      { id: 'z-ai/glm-5.2', label: 'GLM-5.2', contextWindow: 1_000_000, maxTokens: 131_072 },
      { id: 'nvidia/nemotron-3-ultra-550b-a55b', label: 'Nemotron 3 Ultra 550B', contextWindow: 1_000_000, maxTokens: 65_536 },
      { id: 'minimaxai/minimax-m3', label: 'MiniMax-M3', contextWindow: 1_000_000, maxTokens: 16_384 },
      { id: 'moonshotai/kimi-k2.6', label: 'Kimi K2.6', contextWindow: 262_144, maxTokens: 262_144 },
    ],
  },
  cerebras: {
    id: 'cerebras',
    label: 'Cerebras',
    api: 'openai-completions',
    apiKeyEnv: 'CEREBRAS_API_KEY',
    baseURL: 'https://api.cerebras.ai/v1',
    defaultModel: 'gpt-oss-120b',
    custom: false,
    models: [
      { id: 'gpt-oss-120b', label: 'GPT OSS 120B', contextWindow: 131_072, maxTokens: 40_960 },
      { id: 'zai-glm-4.7', label: 'Z.AI GLM-4.7', contextWindow: 131_072, maxTokens: 40_960 },
      { id: 'gemma-4-31b', label: 'Gemma 4 31B IT', contextWindow: 131_072, maxTokens: 40_960 },
    ],
  },
  huggingface: {
    id: 'huggingface',
    label: 'Hugging Face Router',
    api: 'openai-completions',
    apiKeyEnv: 'HF_TOKEN',
    baseURL: 'https://router.huggingface.co/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V4-Flash',
    custom: false,
    models: [
      { id: 'deepseek-ai/DeepSeek-V4-Flash', label: 'DeepSeek V4 Flash', contextWindow: 1_048_576, maxTokens: 384_000 },
      { id: 'deepseek-ai/DeepSeek-V4-Pro', label: 'DeepSeek V4 Pro', contextWindow: 1_048_576, maxTokens: 393_216 },
      { id: 'XiaomiMiMo/MiMo-V2.5-Pro', label: 'MiMo-V2.5-Pro', contextWindow: 1_048_576, maxTokens: 131_072 },
      { id: 'MiniMaxAI/MiniMax-M3', label: 'MiniMax-M3', contextWindow: 524_288, maxTokens: 128_000 },
      { id: 'Qwen/Qwen3-Coder-30B-A3B-Instruct', label: 'Qwen3-Coder 30B', contextWindow: 262_144, maxTokens: 65_536 },
    ],
  },
  'ant-ling': {
    id: 'ant-ling',
    label: 'Ant Ling',
    api: 'openai-completions',
    apiKeyEnv: 'ANT_LING_API_KEY',
    baseURL: 'https://api.ant-ling.com/v1',
    defaultModel: 'Ling-2.6-1T',
    custom: false,
    models: [
      { id: 'Ling-2.6-1T', label: 'Ling 2.6 1T', contextWindow: 262_144, maxTokens: 65_536 },
      { id: 'Ling-2.6-flash', label: 'Ling 2.6 Flash', contextWindow: 262_144, maxTokens: 65_536 },
      { id: 'Ring-2.6-1T', label: 'Ring 2.6 1T', contextWindow: 262_144, maxTokens: 65_536 },
    ],
  },
  fireworks: {
    id: 'fireworks',
    label: 'Fireworks',
    api: 'openai-completions',
    apiKeyEnv: 'FIREWORKS_API_KEY',
    baseURL: 'https://api.fireworks.ai/inference/v1',
    defaultModel: 'accounts/fireworks/models/deepseek-v4-pro',
    custom: false,
    models: [
      { id: 'accounts/fireworks/models/deepseek-v4-pro', label: 'DeepSeek V4 Pro', contextWindow: 1_000_000, maxTokens: 384_000 },
      { id: 'accounts/fireworks/models/deepseek-v4-flash', label: 'DeepSeek V4 Flash', contextWindow: 1_000_000, maxTokens: 384_000 },
      { id: 'accounts/fireworks/models/glm-5p2', label: 'GLM 5.2', contextWindow: 1_048_575, maxTokens: 131_072 },
      { id: 'accounts/fireworks/models/minimax-m3', label: 'MiniMax-M3', contextWindow: 512_000, maxTokens: 512_000 },
    ],
  },
  xiaomi: {
    id: 'xiaomi',
    label: 'Xiaomi MiMo',
    api: 'openai-completions',
    apiKeyEnv: 'XIAOMI_API_KEY',
    baseURL: 'https://api.xiaomimimo.com/v1',
    defaultModel: 'mimo-v2.6-pro',
    custom: false,
    models: [
      { id: 'mimo-v2.6-pro', label: 'MiMo-V2.6-Pro', contextWindow: 262_144, maxTokens: 65_536, inputModalities: ['text', 'image'] },
      { id: 'mimo-v2.6-flash', label: 'MiMo-V2.6-Flash', contextWindow: 262_144, maxTokens: 65_536, inputModalities: ['text', 'image'] },
      { id: 'mimo-v2.6-pro-ultraspeed', label: 'MiMo-V2.6-Pro Ultraspeed', contextWindow: 262_144, maxTokens: 65_536, inputModalities: ['text', 'image'] },
    ],
  },
  'qwen-token-plan-cn': {
    id: 'qwen-token-plan-cn',
    label: 'Qwen Token Plan (CN)',
    api: 'openai-completions',
    apiKeyEnv: 'QWEN_TOKEN_PLAN_CN_API_KEY',
    baseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen3.7-max',
    custom: false,
    models: [
      { id: 'qwen3.7-max', label: 'Qwen3.7 Max', contextWindow: 1_000_000, maxTokens: 131_072 },
      { id: 'qwen3.6-plus', label: 'Qwen3.6 Plus', contextWindow: 1_000_000, maxTokens: 65_536 },
      { id: 'qwen3.6-flash', label: 'Qwen3.6 Flash', contextWindow: 1_000_000, maxTokens: 65_536 },
      { id: 'glm-5.2', label: 'GLM-5.2', contextWindow: 1_000_000, maxTokens: 131_072 },
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', contextWindow: 1_000_000, maxTokens: 384_000 },
    ],
  },
  'qwen-token-plan': {
    id: 'qwen-token-plan',
    label: 'Qwen Token Plan',
    api: 'openai-completions',
    apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY',
    baseURL: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen3.7-max',
    custom: false,
    models: [
      { id: 'qwen3.7-max', label: 'Qwen3.7 Max', contextWindow: 1_000_000, maxTokens: 131_072 },
      { id: 'qwen3.6-plus', label: 'Qwen3.6 Plus', contextWindow: 1_000_000, maxTokens: 65_536 },
      { id: 'qwen3.6-flash', label: 'Qwen3.6 Flash', contextWindow: 1_000_000, maxTokens: 65_536 },
    ],
  },
}
