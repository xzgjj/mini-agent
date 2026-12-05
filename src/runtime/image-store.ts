/**
 * Content-addressed image store (`$DSH_MIN_HOME/images`).
 *
 * Identity is the sha256 of the bytes, so the same attachment is stored once
 * even when a turn references it repeatedly, and a tool result can name the
 * exact object it committed. Files are written through a temp file + rename:
 * a crash never leaves a half image under a valid hash.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { RuntimeError } from './errors.ts'

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/** Magic-byte sniffing; the extension is never trusted. */
export function sniffImage(bytes: Uint8Array): ImageMediaType | null {
  if (matches(bytes, PNG_MAGIC)) return 'image/png'
  if (matches(bytes, JPEG_MAGIC)) return 'image/jpeg'
  if (matches(bytes, RIFF_MAGIC, 0) && matches(bytes, WEBP_MAGIC, 8)) return 'image/webp'
  if (matches(bytes, GIF87_MAGIC) || matches(bytes, GIF89_MAGIC)) return 'image/gif'
  return null
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const JPEG_MAGIC = [0xff, 0xd8, 0xff]
const RIFF_MAGIC = [...'RIFF'].map(char => char.charCodeAt(0))
const WEBP_MAGIC = [...'WEBP'].map(char => char.charCodeAt(0))
const GIF87_MAGIC = [...'GIF87a'].map(char => char.charCodeAt(0))
const GIF89_MAGIC = [...'GIF89a'].map(char => char.charCodeAt(0))

/** File extension for one supported media type. */
export function extensionOf(mediaType: ImageMediaType): string {
  switch (mediaType) {
    case 'image/png': return 'png'
    case 'image/jpeg': return 'jpg'
    case 'image/webp': return 'webp'
    case 'image/gif': return 'gif'
  }
}

export interface StoredImage {
  /** sha256 hex; also the on-disk name. */
  readonly id: string
  readonly path: string
  readonly bytes: number
  readonly mediaType: ImageMediaType
}

export interface ImageStoreOptions {
  /** Override for tests; defaults to `$DSH_MIN_HOME/images`. */
  root?: string
}

export class ImageStore {
  readonly root: string

  constructor(options: ImageStoreOptions = {}) {
    this.root = options.root ?? join(process.env['DSH_MIN_HOME'] ?? join(homedir(), '.dsh-min'), 'images')
  }

  /** Store bytes once and return their content address. */
  async put(bytes: Uint8Array): Promise<StoredImage> {
    const mediaType = sniffImage(bytes)
    if (mediaType === null) throw new RuntimeError('IMAGE_UNSUPPORTED_FORMAT', 'unsupported image format (png/jpeg/webp/gif only)')
    const id = createHash('sha256').update(bytes).digest('hex')
    const path = this.pathOf(id, mediaType)
    await mkdir(this.root, { recursive: true })
    const temp = `${path}.${String(process.pid)}.tmp`
    await writeFile(temp, bytes)
    await rename(temp, path)
    return { id, path, bytes: bytes.length, mediaType }
  }

  /** Read a stored image back; `null` when the object is missing or torn. */
  async get(id: string): Promise<{ bytes: Buffer; mediaType: ImageMediaType } | null> {
    if (!/^[a-f0-9]{64}$/u.test(id)) return null
    for (const mediaType of ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const) {
      try {
        const bytes = await readFile(this.pathOf(id, mediaType))
        if (createHash('sha256').update(bytes).digest('hex') !== id) return null
        return { bytes, mediaType }
      } catch {
        // Try the next extension; the id does not encode the container.
      }
    }
    return null
  }

  /** Remove one object (used by tests and future retention policies). */
  async remove(id: string): Promise<void> {
    for (const mediaType of ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const) {
      await rm(this.pathOf(id, mediaType), { force: true })
    }
  }

  pathOf(id: string, mediaType: ImageMediaType): string {
    return join(this.root, `${id}.${extensionOf(mediaType)}`)
  }
}

function matches(bytes: Uint8Array, magic: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + magic.length) return false
  return magic.every((value, index) => bytes[offset + index] === value)
}
