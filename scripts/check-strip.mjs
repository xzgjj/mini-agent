/**
 * Strip-only import smoke.
 *
 * `tsc --noEmit` accepts TypeScript that Node's default type stripping rejects
 * (parameter properties, enums, namespaces). Importing the real CLI entry here
 * turns that class of drift into a CI failure instead of a user-facing crash.
 */
await import('../src/cli/main.ts')
console.log('strip-import: 通过')
