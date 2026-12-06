/**
 * Vision bridge: let a text-only route "see" through another configured model.
 *
 * The image gate is right to refuse pixels on a text-only route, but leaving
 * only a sha256 makes the picture unusable for that turn. When any *other*
 * configured route declares `image`, one extra call describes the picture and
 * the description is inserted as text — an external pair of eyes instead of a
 * dropped attachment.
 *
 * Failures degrade to the ordinary placeholder: a bridge that cannot run must
 * never fail the main turn.
 */
import { resolveProviderKey } from '../settings/config.ts'
import type { ImageCapability, ResolvedConfig, Providers } from '../settings/config.ts'
import { createProvider } from '../runtime/factory.ts'
import { buildImageBlocks, type ImageInput } from '../runtime/image-pipeline.ts'
import { ImageStore } from '../runtime/image-store.ts'
import type { ContentBlock } from '../runtime/types.ts'

export interface VisionRoute {
  provider: string
  model: string
  api: 'openai-completions' | 'anthropic-messages'
  baseUrl: string
  label: string
  /** 该路由在模型页被移除（`disabled`），只临时借来代看。 */
  hidden?: boolean
}

/** One configured route that accepts pixels, preferring the current provider. */
export interface VisionChoice {
  route: VisionRoute
  apiKey: string
}

/** Prompt for the bridging call; deliberately terse and language-stable. */
const VISION_PROMPT =
  '用中文客观描述这张图片：主体、场景、画面里的文字（逐字抄下）、颜色与构图。只输出描述，不要评价，也不要猜文件名。'

/**
 * Pick a vision-capable route distinct from the active one.
 *
 * `providers` is the merged catalogue (built-ins + custom). A route is usable
 * only when it declares `image` and a credential resolves; the current route is
 * skipped because it is the one that cannot see. Routes removed from the model
 * page are still considered, but only after every enabled route: a hidden row
 * with a real key is better eyes than no eyes at all.
 */
export async function pickVisionRoute(
  config: Pick<ResolvedConfig, 'providers' | 'model'>,
  resolveKey: (provider: string, providers: Providers) => Promise<string> = (provider, providers) => resolveProviderKey(provider, providers),
): Promise<VisionChoice | null> {
  const choices = await pickVisionRoutes(config, resolveKey)
  return choices[0] ?? null
}

/**
 * Every usable vision route, best first.
 *
 * One catalogue row can be stale (a provider may reject a model id), so the
 * bridge walks this list and stops at the first route that answers.
 */
export async function pickVisionRoutes(
  config: Pick<ResolvedConfig, 'providers' | 'model'>,
  resolveKey: (provider: string, providers: Providers) => Promise<string> = (provider, providers) => resolveProviderKey(provider, providers),
): Promise<VisionChoice[]> {
  const entries = Object.entries(config.providers)
  const rank = (provider: string, preset: { disabled?: boolean }): number =>
    Number(preset.disabled === true) * 2 + Number(provider !== config.model.provider)
  // 可见且同厂商的其它模型先试 → 可见的别家 → 隐藏的同厂商 → 隐藏的别家。
  entries.sort(([leftId, left], [rightId, right]) => rank(leftId, left) - rank(rightId, right))
  const choices: VisionChoice[] = []
  for (const [provider, preset] of entries) {
    // 一个厂商可能有好几个能吃图的模型：全部按目录顺序入列，跳过当前模型。
    for (const model of preset.models) {
      if (!declaredImage(model.inputModalities)) continue
      if (provider === config.model.provider && model.id === config.model.model) continue
      const apiKey = await safeKey(resolveKey, provider, config.providers)
      if (apiKey === '') continue
      choices.push({ route: routeOf(provider, preset, model), apiKey })
    }
  }
  return choices
}

function routeOf(provider: string, preset: { api: 'openai-completions' | 'anthropic-messages'; baseURL: string; disabled?: boolean }, model: { id: string; label?: string }): VisionRoute {
  return {
    provider,
    model: model.id,
    api: preset.api,
    baseUrl: preset.baseURL,
    label: model.label ?? model.id,
    ...(preset.disabled === true ? { hidden: true } : {}),
  }
}

async function safeKey(
  resolveKey: (provider: string, providers: Providers) => Promise<string>,
  provider: string,
  providers: Providers,
): Promise<string> {
  try {
    return await resolveKey(provider, providers)
  } catch {
    return ''
  }
}

function declaredImage(modalities: readonly ('text' | 'image')[] | undefined): boolean {
  return modalities?.includes('image') === true
}

/**
 * Describe every image once through the chosen route.
 *
 * Returns `null` when no route exists, the call fails, or the answer is empty;
 * callers then keep the text-only placeholder that names the stored copy.
 */
export async function describeImages(options: {
  config: ResolvedConfig
  inputs: readonly ImageInput[]
  store?: ImageStore
  signal?: AbortSignal
}): Promise<{ text: string; route: VisionRoute } | null> {
  if (options.inputs.length === 0) return null
  if (process.env['DSH_MIN_VISION_BRIDGE'] === '0') return null
  const choices = await pickVisionRoutes(options.config)
  if (choices.length === 0) return null
  const built = await buildImageBlocks(options.inputs, {
    acceptsImages: true,
    store: options.store ?? new ImageStore(),
  })
  // 没有像素就不要请求：纯文本的「描述这张图」只会换来幻觉。
  if (built.images.length === 0) return null
  const content: ContentBlock[] = [{ type: 'text', text: VISION_PROMPT }, ...built.blocks]
  const timeout = AbortSignal.timeout(45_000)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
  // 一条路由失败（模型下线、临时 5xx）就换下一条，最后仍失败才退回占位。
  for (const choice of choices.slice(0, 3)) {
    const provider = createProvider({
      provider: choice.route.provider,
      api: choice.route.api,
      baseUrl: choice.route.baseUrl,
      apiKey: choice.apiKey,
      model: choice.route.model,
      maxTokens: 2048,
      reasoningEffort: 'off',
    })
    try {
      const response = await provider.stream([{ role: 'user', content }], [], {}, signal)
      const text = response.content.trim()
      if (text !== '') return { text, route: choice.route }
    } catch {
      // 换下一条候选；诊断信息不进主回合。
    }
  }
  return null
}

/** Capability helper shared by the RPC layer and the bridge tests. */
export function needsVisionBridge(capability: ImageCapability): boolean {
  return capability === 'no'
}

