/**
 * Product version: the one literal every surface reports.
 *
 * It lives in `runtime` because that is the only layer every other layer may
 * import (see `ci-config.importBoundaries`): `src/version.ts` re-exports it for
 * the CLI, and the MCP client handshake / HTTP user agents read it from here
 * instead of carrying their own copy. `test/unit/version.test.ts` pins it to
 * `package.json`, so a release bump cannot drift.
 */
export const VERSION = '0.5.0'
