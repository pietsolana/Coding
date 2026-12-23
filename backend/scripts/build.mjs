// Builds a compiled crate ({path: text}) into an sBPF executable with the
// pinned toolchain. Linux runs build-sbf.sh directly; Windows runs it in WSL
// (distro from PIET_WSL_DISTRO, default Ubuntu).
import {spawn} from 'node:child_process'
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync} from 'node:fs'
import {join, dirname, resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'

const SCRIPT = fileURLToPath(new URL('./build-sbf.sh', import.meta.url))
const toWsl = p => resolve(p).replace(/^([A-Za-z]):/, (m, d) => '/mnt/' + d.toLowerCase()).replace(/\\/g, '/')

export function buildCommand(crateDir, outDir) {
  if (process.platform === 'win32')
    return ['wsl.exe', ['-d', process.env.PIET_WSL_DISTRO || 'Ubuntu', '--', 'bash', toWsl(SCRIPT), toWsl(crateDir), toWsl(outDir)]]
  return ['bash', [SCRIPT, crateDir, outDir]]
}

/** Returns {so: Buffer, buildInfo}. Rejects on failure or after timeoutMs. */
export function buildCrate(crate, {timeoutMs = 180000} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'piet-build-'))
  for (const [f, text] of Object.entries(crate)) { mkdirSync(dirname(join(dir, 'crate', f)), {recursive: true}); writeFileSync(join(dir, 'crate', f), text) }
  const [cmd, args] = buildCommand(join(dir, 'crate'), join(dir, 'out'))
  return new Promise((ok, fail) => {
    const child = spawn(cmd, args, {stdio: ['ignore', 'pipe', 'pipe'], env: {...process.env, MSYS_NO_PATHCONV: '1'}})
    let err = ''
    child.stderr.on('data', d => { if (err.length < 20000) err += d })
    const timer = setTimeout(() => { child.kill('SIGKILL'); fail(new Error(`Build exceeded ${timeoutMs / 1000} s`)) }, timeoutMs)
    child.on('error', e => { clearTimeout(timer); rmSync(dir, {recursive: true, force: true}); fail(new Error('Build tools unavailable: ' + e.message)) })
    child.on('close', code => {
      clearTimeout(timer)
      try {
        if (code !== 0) throw new Error('Build failed: ' + err.trim().slice(-2000))
        ok({so: readFileSync(join(dir, 'out/piet_program.so')), buildInfo: JSON.parse(readFileSync(join(dir, 'out/build-info.json'), 'utf8'))})
      } catch (e) { fail(e) } finally { rmSync(dir, {recursive: true, force: true}) }
    })
  })
}
