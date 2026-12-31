#!/usr/bin/env node
// End-to-end check of the website's wallet code (dist/solana.js) on a private
// local validator: deploy a settlement program the way a user's wallet would,
// verify it byte for byte, create a vault, deposit and distribute real (local)
// lamports. The "wallet" is an in-memory test key behind the same interface a
// Wallet Standard wallet such as Phantom exposes. Nothing touches a public network.
//   bash backend/verify/local-validator.sh   (in another terminal, Linux/WSL)
//   node backend/verify/wallet-flow.mjs [--rpc http://127.0.0.1:18899]
import {generateKeyPairSync, sign} from 'node:crypto'
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs'
import {compileSettlement} from '../compiler/index.mjs'
import {buildCrate} from '../scripts/build.mjs'
import * as S from '../../dist/solana.js'

const RPC = process.argv.includes('--rpc') ? process.argv[process.argv.indexOf('--rpc') + 1] : 'http://127.0.0.1:18899'
const rpc = new S.Rpc(RPC)
const results = []
const ok = (cond, what, detail = '') => { results.push({pass: !!cond, what, detail}); console.log(`${cond ? '  ok  ' : '  FAIL'} ${what}${detail ? ' — ' + detail : ''}`) }

function testWallet() {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519')
  const address = S.b58encode(Buffer.from(publicKey.export({format: 'jwk'}).x, 'base64url'))
  return {name: 'Test wallet', address, async signTransaction(wire) {
    const t = S.parseTransaction(wire)
    const i = t.signers.indexOf(address)
    t.signatures[i] = new Uint8Array(sign(null, t.message, privateKey))
    return S.serialize(t.signatures, t.message)
  }}
}
async function airdrop(address, lamports) {
  const sig = await rpc.call('requestAirdrop', [address, lamports])
  await rpc.confirm(sig)
}

const net = await rpc.network()
if (net.name !== 'local') { console.error(`Refusing: ${RPC} is ${net.name}. This check runs on a private local validator only.`); process.exit(2) }
console.log(`Local validator ${RPC} (genesis ${net.genesis})`)

const wallet = testWallet()
const community = (await S.ephemeralKey()).address
const creator = (await S.ephemeralKey()).address
await airdrop(wallet.address, 5 * S.LAMPORTS)
// Recipients must already exist (hold the rent-exempt minimum) to receive small amounts.
for (const r of [community, creator]) await airdrop(r, await rpc.rent(0))

console.log('== Build a settlement program for the logo (community, then creator)')
const png = readFileSync(new URL('../../dist/art/piet.png', import.meta.url))
const compiled = compileSettlement(png, [community, creator])
const {so} = await buildCrate(compiled.crate)
ok(so.length > 1000, `Built ${so.length} bytes with the pinned toolchain`)

console.log('== Deploy with the wallet (2 wallet approvals)')
const before = await rpc.balance(wallet.address)
const cost = await S.deployCost(rpc, so.length)
const steps = []
const dep = await S.deployProgram({rpc, wallet, chain: 'solana:localnet', so, progress: p => steps.push(p.step)})
ok(steps.filter(s => s === 'setup').length === 1 && steps.filter(s => s === 'deploy').length === 1, 'Exactly two wallet approvals were requested')
const spent = before - await rpc.balance(wallet.address)
ok(spent <= cost.kept + cost.fees && spent >= cost.kept, `Wallet spent ${S.sol(spent)} SOL (rent kept ${S.sol(cost.kept)}; upload reserve returned)`)
const helperGone = await rpc.account(dep.buffer)
ok(helperGone === null, 'Temporary upload buffer was closed')

console.log('== Verify the deployed bytes')
const cmp = await S.compareProgram(rpc, dep.program, so)
ok(cmp.status === 'match', `Program ${dep.program}: ${cmp.status}`)
ok(cmp.upgradeAuthority === wallet.address, 'Upgrade authority is the user wallet, not Piet')
const wrong = await S.compareProgram(rpc, dep.program, so.map((b, i) => i === 100 ? b ^ 1 : b))
ok(wrong.status === 'mismatch', 'A different executable is reported as a mismatch')
ok((await S.compareProgram(rpc, creator, so)).status === 'unavailable', 'A wallet address is reported as unavailable')

console.log('== Vault, deposit, distribute')
const v = await S.createVault({rpc, wallet, chain: 'solana:localnet', program: dep.program})
let st = await S.vaultStatus(rpc, v.vault, dep.program)
ok(st.exists && st.owned && st.available === 0, `Vault ${v.vault} owned by the program, empty`)
await S.deposit({rpc, wallet, chain: 'solana:localnet', vault: v.vault, lamports: 1_000_000_101})
st = await S.vaultStatus(rpc, v.vault, dep.program)
ok(st.available === 1_000_000_101, 'Deposit of 1.000000101 SOL is available to distribute')
const d = await S.distribute({rpc, wallet, chain: 'solana:localnet', program: dep.program, vault: v.vault, recipients: [community, creator]})
ok(d.paid[0].lamports === 200_000_020 && d.paid[1].lamports === 800_000_081, `Paid community ${d.paid[0].lamports}, creator ${d.paid[1].lamports}`)
ok(d.vaultChange === -1_000_000_101, 'Vault paid out exactly the deposit, keeping its rent reserve')
let again
try { await S.distribute({rpc, wallet, chain: 'solana:localnet', program: dep.program, vault: v.vault, recipients: [community, creator]}) } catch (e) { again = e }
ok(!!again && /"Custom":10|0xa\b/.test(JSON.stringify(again.chainError ?? null) + again.message), 'Distributing again with nothing new fails (error 10) and moves nothing')
let swapped
try { await S.deposit({rpc, wallet, chain: 'solana:localnet', vault: v.vault, lamports: 101}); await S.distribute({rpc, wallet, chain: 'solana:localnet', program: dep.program, vault: v.vault, recipients: [creator, community]}) } catch (e) { swapped = e }
ok(!!swapped, 'Swapped recipients are refused by the program')
const d2 = await S.distribute({rpc, wallet, chain: 'solana:localnet', program: dep.program, vault: v.vault, recipients: [community, creator]})
ok(d2.paid[0].lamports === 20 && d2.paid[1].lamports === 81, 'Odd amount 101 lamports: community 20, creator 81')

console.log('== Immutable deployment')
const fin = await S.deployProgram({rpc, wallet, chain: 'solana:localnet', so, final: true})
const finCmp = await S.compareProgram(rpc, fin.program, so)
ok(finCmp.status === 'match' && finCmp.upgradeAuthority === null, 'A --final style deployment matches and has no upgrade authority')

const failed = results.filter(r => !r.pass).length
mkdirSync(new URL('../artifacts/wallet-flow/', import.meta.url), {recursive: true})
writeFileSync(new URL('../artifacts/wallet-flow/local-wallet-flow-results.json', import.meta.url), JSON.stringify({network: 'local solana-test-validator (private, throwaway ledger)', genesis: net.genesis, executableBytes: so.length, deployment: dep, immutableDeployment: fin, vault: v, distributions: [d, d2], results}, null, 2) + '\n')
console.log(`\n${results.length - failed} of ${results.length} wallet-flow checks passed. Local validator only; nothing was sent to a public network.`)
if (failed) process.exitCode = 1
