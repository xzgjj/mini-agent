/**
 * Image request budgets (三档预算).
 *
 * Hard limits come from DSH (`20 MiB` cumulative base64, 10 images per
 * request). The long-edge and per-image byte values are empirical and live in
 * `ImageLimits`, so a deployment can tighten them without touching the policy:
 * the plan always drops the **oldest** image first, never the newest.
 */

export interface ImageLimits {
  /** Cumulative base64 characters allowed in one request. */
  readonly maxTotalBase64Bytes: number
  /** Raw bytes allowed for one normalized image. */
  readonly maxImageBytes: number
  /** Images attached to one request. */
  readonly maxImagesPerRequest: number
  /** Normalization target for the long edge (empirical). */
  readonly longEdge: number
}

export const IMAGE_LIMITS: ImageLimits = Object.freeze({
  maxTotalBase64Bytes: 20 * 1024 * 1024,
  /**
   * Applied to the **encoded** base64 length, not raw bytes. 6 MiB encoded is
   * roughly a 4.5 MiB file: big enough for a 2.5 MB screenshot without a codec,
   * still bounded well under the 20 MiB cumulative cap.
   */
  maxImageBytes: 6 * 1024 * 1024,
  maxImagesPerRequest: 10,
  longEdge: 1_568,
})

export interface BudgetItem {
  readonly id: string
  /** Encoded length that will enter the request body. */
  readonly base64Bytes: number
  /** Logical timestamp; ties are broken by input order. */
  readonly at: number
}

export type OffloadReason = 'per-image' | 'count' | 'total'

export interface BudgetDrop {
  readonly id: string
  readonly reason: OffloadReason
}

export interface OffloadPlan {
  readonly keep: readonly string[]
  readonly drop: readonly BudgetDrop[]
}

/**
 * Decide which images survive one request.
 *
 * Oversized single images are dropped outright; otherwise the oldest surviving
 * image is dropped until both the count and the cumulative byte caps hold.
 */
export function planOffload(items: readonly BudgetItem[], limits: ImageLimits = IMAGE_LIMITS): OffloadPlan {
  const ordered = items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => left.item.at - right.item.at || left.index - right.index)
  const dropped = new Set<string>()
  const drop: BudgetDrop[] = []
  for (const { item } of ordered) {
    if (item.base64Bytes <= limits.maxImageBytes) continue
    dropped.add(item.id)
    drop.push({ id: item.id, reason: 'per-image' })
  }
  const survivors = (): BudgetItem[] => ordered.map(entry => entry.item).filter(item => !dropped.has(item.id))
  let total = survivors().reduce((sum, item) => sum + item.base64Bytes, 0)
  while (survivors().length > limits.maxImagesPerRequest) {
    const oldest = survivors()[0]
    if (oldest === undefined) break
    dropped.add(oldest.id)
    total -= oldest.base64Bytes
    drop.push({ id: oldest.id, reason: 'count' })
  }
  while (total > limits.maxTotalBase64Bytes) {
    const oldest = survivors()[0]
    if (oldest === undefined) break
    dropped.add(oldest.id)
    total -= oldest.base64Bytes
    drop.push({ id: oldest.id, reason: 'total' })
  }
  return { keep: survivors().map(item => item.id), drop }
}
