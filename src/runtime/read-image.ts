/**
 * `read_image`: turn one workspace image into a content block.
 *
 * The tool result carries a text handle **and** an image block; returning only
 * a path string is the exact failure this tool exists to prevent. Unsupported
 * containers fail through the normal tool error channel with
 * `IMAGE_UNSUPPORTED_FORMAT`.
 */
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'

import { RuntimeError } from './errors.ts'
import { buildImageBlocks } from './image-pipeline.ts'
import { ImageStore, sniffImage } from './image-store.ts'
import { resolveInside } from './paths.ts'
import type { ToolContext, ToolExecution, ToolSchema } from './types.ts'

export const READ_IMAGE_TOOL: ToolSchema = {
  type: 'function',
  function: {
    name: 'read_image',
    description: 'Attach one PNG/JPEG/WebP/GIF image from the workspace so you can see it. Format is detected from bytes, not the extension.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Image path, relative to the workspace.' },
      },
      required: ['path'],
    },
  },
}

/** Read, commit and attach one image; the result holds at most one image block. */
export async function executeReadImage(
  args: Record<string, unknown>,
  ctx: ToolContext,
  store: ImageStore = new ImageStore(),
): Promise<ToolExecution> {
  const path = typeof args['path'] === 'string' ? args['path'].trim() : ''
  if (path === '') throw new RuntimeError('TOOL', 'path must be a non-empty string')
  const absolute = resolveInside(ctx.cwd, path, ctx.readRoots)
  const bytes = await readFile(absolute).catch(error => {
    throw new RuntimeError('TOOL', `cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`)
  })
  if (sniffImage(bytes) === null) {
    throw new RuntimeError('IMAGE_UNSUPPORTED_FORMAT', `${path} is not png/jpeg/webp/gif (magic bytes say so)`)
  }
  const prepared = await buildImageBlocks([{ bytes, name: basename(absolute) }], {
    store,
    acceptsImages: ctx.acceptsImages === true,
    onUnsupported: 'throw',
  })
  const handle = prepared.blocks.find((block): block is { type: 'text'; text: string } => block.type === 'text')
  return { content: handle?.text ?? '', blocks: prepared.blocks, isError: false }
}
