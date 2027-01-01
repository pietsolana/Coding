#!/usr/bin/env node
// Writes dist/index/local.json: the Piet Index as the static site shows it
// when no service is running. Built only from files in this repository:
//   * every record in backend/deployments/local (badge as recorded at deploy)
//   * the last badge check on a local validator (backend/artifacts/index/local-validator-scan.json)
// Each painting is embedded as a data URL so the browser can draw and run it.
// Deterministic: no clock, no network.  node backend/index/snapshot.mjs [--check]
import {readFileSync, writeFileSync, mkdirSync, existsSync} from 'node:fs'
import {join, dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {loadConfig, loadEntries, rebuildSource, preview, ROOT} from './scan.mjs'

export const SNAPSHOT_PATH = join(ROOT, 'dist/index/local.json')
const EVIDENCE = join(ROOT, 'backend/artifacts/index/local-validator-scan.json')
const dataUrl = path => path ? 'data:image/png;base64,' + readFileSync(join(ROOT, path)).toString('base64') : null

const recordedBadge = r => r.status !== 'match' ? (r.status ? 'differs' : null) : r.immutable ? 'match' : 'match-but-upgradeable'

export function buildSnapshot() {
  // Only the repository's own config: an environment override must not change the published file.
  const config = loadConfig(join(ROOT, 'backend/index/programs.json'))
  const entries = loadEntries(config).filter(e => e.network === 'local')
  const card = (e, extra) => {
    const src = rebuildSource(e)
    return {programId: e.programId, kind: e.kind, png: dataUrl(e.png.path), pngPath: e.png.path, pngSha256: e.png.sha256,
      rule: src.rule ?? e.rule, recipients: e.recipients, preview: preview(e), ...extra}
  }
  const recorded = entries.map(e => card(e, {
    title: e.kind === 'settlement' ? 'Logo fee split (settlement)' : 'Logo calculator',
    badge: recordedBadge(e.recorded), source: 'recorded',
    reason: e.recorded.status === 'match'
      ? `Matched the pinned build when deployed (slot ${e.recorded.slot}). ${e.recorded.immutable ? 'Permanent.' : `Upgradeable by ${e.recorded.upgradeAuthority}.`}`
      : 'No verification was recorded.',
    upgradeAuthority: e.recorded.upgradeAuthority, from: e.from,
  }))
  let scan = null
  if (existsSync(EVIDENCE)) {
    const ev = JSON.parse(readFileSync(EVIDENCE, 'utf8'))
    scan = {checkedAt: ev.checkedAt, rpc: ev.rpc, genesis: ev.genesis, command: ev.command, what: ev.what,
      entries: ev.entries.filter(x => x.title).map(x => {
        const e = {programId: x.programId, kind: x.kind, png: x.png, recipients: [], rule: [], expected: {}, recorded: {}}
        return card(e, {title: x.title, badge: x.badge, source: 'scanned', reason: x.reason, compared: x.compared, upgradeAuthority: x.upgradeAuthority, deployedSha256: x.deployedSha256})
      })}
  }
  return {
    generatedBy: 'node backend/index/snapshot.mjs', readOnly: true,
    networks: {
      'mainnet-beta': {label: 'Mainnet', entries: [], note: 'No Piet programs on mainnet yet.'},
      local: {label: 'Local validator', note: 'A private test network on one machine. Nothing here is on mainnet.', recorded, scan},
    },
  }
}

const text = () => JSON.stringify(buildSnapshot(), null, 1) + '\n'
export const snapshotText = text

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const t = text()
  if (process.argv.includes('--check')) {
    const same = existsSync(SNAPSHOT_PATH) && readFileSync(SNAPSHOT_PATH, 'utf8') === t
    console.log(same ? 'dist/index/local.json is up to date.' : 'dist/index/local.json is out of date: run node backend/index/snapshot.mjs')
    process.exit(same ? 0 : 1)
  }
  mkdirSync(dirname(SNAPSHOT_PATH), {recursive: true})
  writeFileSync(SNAPSHOT_PATH, t)
  console.log('Wrote dist/index/local.json')
}
