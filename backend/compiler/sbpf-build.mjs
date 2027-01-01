// Direct sBPF build of a PNG: the executable, a manifest and a listing, with
// no Rust toolchain. The manifest pins the backend (name and version) so a
// verifier rebuilds with exactly the same code generator.
import {createHash} from 'node:crypto'
import {compile} from './index.mjs'
import {emitSbpf, sbpfListing, SBPF_BACKEND} from './sbpf/index.mjs'

const sha = b => createHash('sha256').update(b).digest('hex')

/** PNG bytes -> {so (Buffer), manifest, listing, ir, image}. Throws CompileError like compile(). */
export function compileSbpf(pngBytes) {
  const base = compile(pngBytes)
  const out = emitSbpf(base.ir)
  const so = Buffer.from(out.elf)
  const {generatedRsSha256, crateSha256, ...rest} = base.manifest
  void generatedRsSha256; void crateSha256
  const manifest = {
    ...rest,
    backend: SBPF_BACKEND,
    build: `node backend/cli.mjs compile <png> --out <dir> --backend sbpf (${SBPF_BACKEND.name} ${SBPF_BACKEND.version}); no Rust, no LLVM`,
    executableSha256: sha(so),
    executableBytes: so.length,
    instructions: out.instructions,
    routines: out.routines,
  }
  const listing = base.listing + '\nsBPF v3 machine code (direct backend)\n' + sbpfListing(out.text, out.notes)
  return {so, manifest, listing, ir: base.ir, image: base.image}
}
