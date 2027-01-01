// Facts the website shows as proof, read only from committed evidence in
// backend/artifacts. Every number here was measured by a build or a
// transaction on a private local validator; nothing is estimated.
// Used by GET /api/live (backend/service/server.mjs) and by backend/verify/bench.mjs,
// which writes the same facts to dist/proof.json as the site's static fallback.
import {readFileSync, existsSync, readdirSync, statSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

export const ARTIFACTS = fileURLToPath(new URL('../artifacts/', import.meta.url))
const read = (root, p) => { const f = join(root, p); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null }

/** All build-info.json files under the artifacts folder (one per compiled picture). */
function builds(root) {
  const out = []
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) { if (!(rel === '' && name === 'bench')) walk(p, rel ? rel + '/' + name : name) }
      else if (name === 'build-info.json') out.push({name: rel, ...JSON.parse(readFileSync(p, 'utf8'))})
    }
  }
  walk(root, '')
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

export function proofFacts(root = ARTIFACTS) {
  const v = read(root, 'local-validator-results.json')
  const s = read(root, 'settlement/local-settlement-results.json')
  const w = read(root, 'wallet-flow/local-wallet-flow-results.json')
  const r = read(root, 'rewards/local-rewards-results.json')
  const b = builds(root)
  const original = b.find(x => x.name === 'original')
  const tx = v?.transactions ?? []
  const calc = tx.filter(t => t.source === 'original' && t.kind === 'calculate' && !t.err)
  const distributions = (s?.steps ?? []).filter(x => /^distribute /.test(x.label))
  const refusedPayouts = distributions.filter(x => /(non|not)-conserving/.test(x.label) && x.err).length
  return {
    network: 'local',
    source: 'backend/artifacts (private local solana-test-validator)',
    validator: v?.validatorVersion?.['solana-core'] ?? null,
    // Programs deployed locally and read back byte for byte against the build.
    programs: (v?.programs ?? []).filter(p => p.executable && p.loadedBytesMatchBuild).length,
    // Test vectors: transactions whose answer matched this site's interpreter.
    vectors: {matched: v?.summary?.passed ?? 0, total: v?.summary?.transactions ?? 0, failed: v?.summary?.failed ?? 0},
    machineVectors: v?.summary?.machine?.transactions ?? 0,
    // The 80/20 fee splitter built from dist/art/piet.png.
    split: original ? {bytes: original.executableBytes, computeUnits: calc.length ? Math.max(...calc.map(t => t.computeUnits)) : null, calls: calc.length, sha256: original.executableSha256} : null,
    reproducibleBuilds: b.filter(x => x.reproducible && x.rebuildExecutableSha256 === x.executableSha256).length,
    builds: b.length,
    settlement: s ? {
      payouts: distributions.filter(x => !x.err).length,
      refusedBadSplits: refusedPayouts,
      rejected: (s.steps ?? []).filter(x => x.err).length,
      steps: (s.steps ?? []).length,
    } : null,
    walletFlow: w ? {checks: (w.results ?? []).length, passed: (w.results ?? []).filter(x => x.pass).length} : null,
    dailyPay: r ? {checks: (r.checks ?? []).length, passed: (r.checks ?? []).filter(x => x.pass).length, poolLamports: String(r.poolLamports), painters: Object.keys(r.painters ?? {}).length} : null,
  }
}
