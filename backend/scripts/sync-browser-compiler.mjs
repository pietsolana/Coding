// Copies the dependency-free compiler modules into dist/compiler/ so the
// studio can check compiler eligibility offline. Run after editing them:
//   node backend/scripts/sync-browser-compiler.mjs
// backend/tests/browser-compiler.test.mjs fails if the copies drift.
import {copyFileSync, mkdirSync} from 'node:fs'
export const SHARED = ['core.mjs', 'trace.mjs', 'lower.mjs', 'machine.mjs', 'errors.mjs', 'palette.mjs',
  // Direct sBPF backend (pixels -> machine code in the browser, dist/bytes.js)
  'sbpf/index.mjs', 'sbpf/codegen.mjs', 'sbpf/asm.mjs', 'sbpf/elf.mjs', 'sbpf/vm.mjs']
const from = new URL('../compiler/', import.meta.url), to = new URL('../../dist/compiler/', import.meta.url)
if (import.meta.url === new URL(process.argv[1], 'file:').href || process.argv[1]?.endsWith('sync-browser-compiler.mjs')) {
  mkdirSync(new URL('sbpf/', to), {recursive: true})
  for (const f of SHARED) copyFileSync(new URL(f, from), new URL(f, to))
  console.log('Synced', SHARED.join(', '), 'to dist/compiler/')
}
