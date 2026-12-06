/**
 * Image capability gate and its three literal placeholders.
 *
 * The model never silently loses an image: a text-only route, a budget drop and
 * an all-empty request each leave a line the model can read. The strings are
 * contract text (SPEC-P24 §8) and must not be reworded casually.
 */

/** True when the route declared image input; absent means text-only. */
export function acceptsImages(declared: readonly string[] | undefined): boolean {
  return declared?.includes('image') === true
}

/** Handle block that always accompanies a pixel block. */
export function requestImageHandleText(input: {
  name: string
  sha256: string
  path: string
  version?: number
}): string {
  const version = input.version === undefined ? '' : ` version=${String(input.version)}`
  return `[image "${input.name}" sha256:${input.sha256}${version}; stored at "${input.path}"]`
}

/** Placeholder for a route that only accepts text. */
export function textOnlyImageText(input: { name: string; sha256: string; path: string }): string {
  return `[image "${input.name}" sha256:${input.sha256}; this route declares text-only input, so no pixels were sent. Stored at "${input.path}" — switch to a model that accepts images, or read the copy outside this turn.]`
}

/** Placeholder for an image removed by a request budget. */
export function offloadedImageText(name: string, sha256: string, normalizedPath: string): string {
  return `[image omitted to fit request image limits; image "${name}" (sha256:${sha256}). Normalized copy: "${normalizedPath}".]`
}

/** Last line when every image was omitted, so the model still knows one existed. */
export function allImagesOmittedText(count: number): string {
  return `[all images were omitted; the user sent ${String(count)} image(s), but none could be attached to this request.]`
}
