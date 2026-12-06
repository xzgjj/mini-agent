/**
 * Six-step image pipeline: sniff → store → normalize → budget → assemble → gate.
 *
 * Missing any step makes the image invisible to the model. The pipeline never
 * throws for a merely unusable image: it leaves a text placeholder instead, so
 * a turn degrades rather than fails. Only an unsupported container in strict
 * mode (the `read_image` tool) surfaces `IMAGE_UNSUPPORTED_FORMAT`.
 */
import { RuntimeError } from './errors.ts'
import { IMAGE_LIMITS, planOffload, type BudgetDrop, type ImageLimits } from './image-budget.ts'
import {
  allImagesOmittedText,
  offloadedImageText,
  requestImageHandleText,
  textOnlyImageText,
} from './image-gate.ts'
import { sniffImage, type ImageMediaType, type ImageStore } from './image-store.ts'
import type { ContentBlock } from './types.ts'

/** Normalization seam: real codecs (sharp, native) implement this port. */
export interface ImageCodec {
  normalize(input: {
    readonly bytes: Uint8Array
    readonly mediaType: ImageMediaType
    readonly longEdge: number
    readonly maxBytes: number
  }): Promise<{ bytes: Uint8Array; mediaType: ImageMediaType }>
}

/** Zero-dependency default: the bytes already fit, so nothing is re-encoded. */
export const passthroughCodec: ImageCodec = {
  async normalize(input) {
    return { bytes: input.bytes, mediaType: input.mediaType }
  },
}

export interface ImageInput {
  readonly bytes: Uint8Array
  readonly name: string
  /** Logical arrival time; the budget drops the oldest first. */
  readonly at?: number
}

export interface PreparedImage {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly mediaType: ImageMediaType
  readonly data: string
  readonly base64Bytes: number
}

export interface PipelineOptions {
  readonly store: ImageStore
  readonly acceptsImages: boolean
  readonly limits?: ImageLimits
  readonly codec?: ImageCodec
  readonly now?: () => number
  /** `throw` is for `read_image`; attachments skip an unsupported file. */
  readonly onUnsupported?: 'throw' | 'skip'
}

export interface PipelineResult {
  readonly blocks: ContentBlock[]
  readonly images: readonly PreparedImage[]
  readonly drop: readonly BudgetDrop[]
}

/** Quality/size ladder used when a codec is present (large edge first). */
export function planQualityLadder(longEdge: number): readonly { longEdge: number; quality: number }[] {
  return [
    { longEdge, quality: 0.85 },
    { longEdge: Math.round(longEdge * 0.82), quality: 0.8 },
    { longEdge: Math.round(longEdge * 0.66), quality: 0.7 },
    { longEdge: Math.round(longEdge * 0.5), quality: 0.6 },
  ]
}

/** Build the request content blocks for one turn's images. */
export async function buildImageBlocks(
  inputs: readonly ImageInput[],
  options: PipelineOptions,
): Promise<PipelineResult> {
  if (inputs.length === 0) return { blocks: [], images: [], drop: [] }
  if (!options.acceptsImages) {
    // Declared text-only: pixels never enter the request, but the bytes still
    // land in the content-addressed store. Dropping them outright is what made
    // the model answer "I only got a sha256" with nothing left to recover.
    const blocks: ContentBlock[] = []
    for (const input of inputs) {
      if (sniffImage(input.bytes) === null) {
        blocks.push({ type: 'text', text: `[image skipped: unsupported format "${input.name}"]` })
        continue
      }
      const stored = await options.store.put(input.bytes)
      blocks.push({ type: 'text', text: textOnlyImageText({ name: input.name, sha256: stored.id, path: stored.path }) })
    }
    return { blocks, images: [], drop: [] }
  }
  const limits = options.limits ?? IMAGE_LIMITS
  const prepared = await prepareAll(inputs, options, limits)
  // Step 4: three budgets, oldest image first.
  const plan = planOffload(prepared.entries.map((entry, index) => ({
    id: entry.originalSha,
    base64Bytes: entry.image.base64Bytes,
    at: entry.at + index / 1_000_000,
  })), limits)
  return assemble(prepared.entries, prepared.skipped, plan, inputs.length)
}

interface PreparedEntry {
  readonly image: PreparedImage
  readonly at: number
  readonly originalSha: string
}

/** Sniff, store, normalize and encode each input; unsupported ones become notes. */
async function prepareAll(
  inputs: readonly ImageInput[],
  options: PipelineOptions,
  limits: ImageLimits,
): Promise<{ entries: PreparedEntry[]; skipped: ContentBlock[] }> {
  const codec = options.codec ?? passthroughCodec
  const clock = options.now ?? Date.now
  const entries: PreparedEntry[] = []
  const skipped: ContentBlock[] = []
  for (const input of inputs) {
    const mediaType = sniffImage(input.bytes)
    if (mediaType === null) {
      if (options.onUnsupported === 'throw') {
        throw new RuntimeError('IMAGE_UNSUPPORTED_FORMAT', `${input.name} is not png/jpeg/webp/gif (magic bytes say so)`)
      }
      skipped.push({ type: 'text', text: `[image skipped: unsupported format "${input.name}"]` })
      continue
    }
    entries.push(await prepareOne(input, mediaType, options, codec, limits, clock()))
  }
  return { entries, skipped }
}

async function prepareOne(
  input: ImageInput,
  mediaType: ImageMediaType,
  options: PipelineOptions,
  codec: ImageCodec,
  limits: ImageLimits,
  at: number,
): Promise<PreparedEntry> {
  const original = await options.store.put(input.bytes)
  const normalized = await codec.normalize({ bytes: input.bytes, mediaType, longEdge: limits.longEdge, maxBytes: limits.maxImageBytes })
  const unchanged = normalized.bytes === input.bytes && normalized.mediaType === mediaType
  const committed = unchanged ? original : await options.store.put(normalized.bytes)
  const data = Buffer.from(normalized.bytes).toString('base64')
  return {
    image: { id: original.id, name: input.name, path: committed.path, mediaType: normalized.mediaType, data, base64Bytes: data.length },
    at,
    originalSha: original.id,
  }
}

/** Turns the budget plan into text handles plus the images that survived. */
function assemble(
  entries: readonly PreparedEntry[],
  skipped: readonly ContentBlock[],
  plan: ReturnType<typeof planOffload>,
  total: number,
): PipelineResult {
  const kept = new Set(plan.keep)
  const blocks: ContentBlock[] = [...skipped]
  const images: PreparedImage[] = []
  for (const entry of entries) {
    if (!kept.has(entry.originalSha)) {
      blocks.push({ type: 'text', text: offloadedImageText(entry.image.name, entry.originalSha, entry.image.path) })
      continue
    }
    images.push(entry.image)
    blocks.push({ type: 'text', text: requestImageHandleText({ name: entry.image.name, sha256: entry.originalSha, path: entry.image.path }) })
    blocks.push({ type: 'image', source: { type: 'base64', mediaType: entry.image.mediaType, data: entry.image.data } })
  }
  if (images.length === 0) blocks.push({ type: 'text', text: allImagesOmittedText(total) })
  return { blocks, images, drop: plan.drop }
}
