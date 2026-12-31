// The public wall: hangs real paintings once, runs them with the reference
// interpreter, limits floods and lets the owner hide or refuse paintings.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {toPng} from './helpers.mjs'
import {openStore} from '../rewards/store.mjs'
import {wallApi, WALL_LIMITS} from '../wall/wall.mjs'
import {makeProgram} from '../../dist/namecode.js'

const fresh = () => { const dir = mkdtempSync(join(tmpdir(), 'piet-wall-')); return {dir, store: openStore(dir)} }
const req = (method, url, body, ip = '10.0.0.1') => ({method, url, headers: {}, socket: {remoteAddress: ip}, body})
const call = (api, r) => api(r, async () => Buffer.from(JSON.stringify(r.body ?? {})))
const pngOf = text => toPng(makeProgram(text)).toString('base64')

test('Wall: a painting is run, hung once and listed newest first', async () => {
  const {dir, store} = fresh()
  try {
    let t = Date.parse('2026-12-28T10:00:00Z')
    const api = wallApi({store, now: () => new Date(t += 1000)})
    const a = await call(api, req('POST', '/api/wall', {png: pngOf('Piet'), from: 'name'}))
    assert.equal(a.status, 201)
    const again = await call(api, req('POST', '/api/wall', {png: pngOf('Piet'), from: 'name'}))
    assert.deepEqual([again.status, again.body.already, again.body.sha], [200, true, a.body.sha])
    await call(api, req('POST', '/api/wall', {png: pngOf('gm'), from: 'studio'}))
    const list = await call(api, req('GET', '/api/wall?limit=10'))
    assert.equal(list.body.total, 2)
    assert.deepEqual(list.body.items.map(i => i.output), ['gm', 'Piet'])
    assert.equal(list.body.items[1].ending, 'stopped')
    assert.equal(list.body.items[1].png, `/api/rewards/picture/${a.body.sha}.png`)
    assert.ok(store.picture(a.body.sha))
    const since = await call(api, req('GET', '/api/wall?since=' + list.body.items[1].at))
    assert.deepEqual(since.body.items.map(i => i.output), ['gm'])
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('Wall: bad input, floods, hidden and refused paintings', async () => {
  const {dir, store} = fresh()
  try {
    const api = wallApi({store})
    assert.equal((await call(api, req('POST', '/api/wall', {png: pngOf('x'), from: 'elsewhere'}))).status, 400)
    assert.equal((await call(api, req('POST', '/api/wall', {png: '', from: 'name'}))).status, 400)
    const big = toPng({width: 65, height: 1, pixels: Array(65).fill(1)}).toString('base64')
    assert.equal((await call(api, req('POST', '/api/wall', {png: big, from: 'studio'}))).status, 400)
    for (let i = 0; i < WALL_LIMITS.perAddressPerHour; i++)
      assert.equal((await call(api, req('POST', '/api/wall', {png: pngOf('n' + i), from: 'name'}))).status, 201)
    assert.equal((await call(api, req('POST', '/api/wall', {png: pngOf('one more'), from: 'name'}))).status, 429)
    assert.equal((await call(api, req('POST', '/api/wall', {png: pngOf('one more'), from: 'name'}, '10.0.0.2'))).status, 201)
    writeFileSync(join(dir, 'wall-blocked.txt'), '# words the wall refuses\nbadword\n')
    assert.equal((await call(api, req('POST', '/api/wall', {png: pngOf('a badword'), from: 'name'}, '10.0.0.3'))).status, 422)
    const before = (await call(api, req('GET', '/api/wall'))).body
    writeFileSync(join(dir, 'wall-hidden.txt'), before.items[0].sha + '\n')
    const after = (await call(api, req('GET', '/api/wall'))).body
    assert.equal(after.total, before.total - 1)
    assert.ok(!after.items.some(i => i.sha === before.items[0].sha))
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('Wall: Daily pay submissions appear, marked, with a shortened wallet', async () => {
  const {dir, store} = fresh()
  try {
    const sha = 'a'.repeat(64)
    store.addSubmission({day: '2026-12-28', wallet: 'GbbXGPAVhJKmfsJbGuDkYE4LACtedStRoQdT5HzLUMJV', programKey: 'k', pngSha256: sha, pixelsSha256: 'p', at: '2026-12-28T09:00:00.000Z'})
    const list = (await call(wallApi({store}), req('GET', '/api/wall'))).body
    assert.deepEqual([list.items[0].kind, list.items[0].wallet, list.items[0].sha], ['daily', 'GbbX…UMJV', sha])
  } finally { rmSync(dir, {recursive: true, force: true}) }
})
