// Studio: deploy with your own wallet, then run your vault. Wallet actions happen
// only when the user approves them in the wallet. The site holds no keys.
import {$} from './common.js'
import {check, evaluate} from './compiler/core.mjs'
import {readSplit} from './explain.js'
import * as S from './solana.js'

export const markup = `
        <details id="sol-deploy"><summary>Deploy with your wallet</summary>
          <p class="sol-note">Your wallet pays and approves every step. The program, its address and its upgrade key belong to you. Piet never holds keys or funds.</p>
          <fieldset class="d-group"><legend>Program</legend>
            <label class="d-radio"><input type="radio" name="d-kind" value="settlement" checked><span><strong>Fee split</strong> Pays fees from a vault to your wallets using this picture's rule.</span></label>
            <label class="d-radio"><input type="radio" name="d-kind" value="calculator"><span><strong>Calculator</strong> Returns the numbers only. Moves no funds.</span></label>
          </fieldset>
          <div id="d-recipients"></div>
          <label for="d-network">Network</label><select id="d-network"><option value="mainnet-beta">Mainnet (real SOL)</option><option value="devnet">Devnet</option><option value="local">Local validator</option></select>
          <label for="d-rpc">RPC address</label><input id="d-rpc" autocomplete="off" spellcheck="false">
          <fieldset class="d-group"><legend>Upgrades</legend>
            <label class="d-radio"><input type="radio" name="d-final" value="no"><span><strong>Upgradeable by my wallet</strong> You can replace or close it later.</span></label>
            <label class="d-radio"><input type="radio" name="d-final" value="yes" checked><span><strong>Permanent</strong> Nobody, including you, can ever change it. Recommended for a fee split: where the money goes can never change.</span></label>
          </fieldset>
          <div class="d-wallet"><span id="d-wallet-label">Wallet</span><div id="d-wallets" class="sol-actions"></div></div>
          <p id="d-cost" class="sol-note"></p>
          <label id="d-mainnet" class="d-check" hidden><input type="checkbox" id="d-confirm"> I understand this spends real SOL on Solana mainnet.</label>
          <button type="button" id="d-go" class="btn compact primary">Build and deploy</button>
          <ol id="d-log" aria-live="polite"></ol>
          <div id="d-result"></div>
        </details>
        <details id="sol-operate"><summary>Vault and payouts</summary>
          <p class="sol-note">Anyone can pay fees into a vault with an ordinary SOL transfer. Anyone can then press Distribute: the program pays the compiled wallets and nobody else. Until a program is made Permanent, its upgrade key could replace it, so check that before paying in.</p>
          <div class="sol-actions"><button type="button" id="o-open" class="btn compact outline">Open receipt</button><input type="file" id="o-file" accept="application/json,.json" hidden></div>
          <label for="o-network">Network</label><select id="o-network"><option value="mainnet-beta">Mainnet</option><option value="devnet">Devnet</option><option value="local">Local validator</option></select>
          <label for="o-rpc">RPC address</label><input id="o-rpc" autocomplete="off" spellcheck="false">
          <label for="o-program">Fee-split program</label><input id="o-program" autocomplete="off" spellcheck="false" placeholder="Program address">
          <label for="o-recipients">Recipients in output order</label><input id="o-recipients" autocomplete="off" spellcheck="false" placeholder="Comma separated">
          <label for="o-vault">Vault</label><input id="o-vault" autocomplete="off" spellcheck="false" placeholder="Vault address, or create one">
          <div class="sol-actions"><button type="button" id="o-status" class="btn compact outline">Check vault</button><button type="button" id="o-create" class="btn compact outline">Create vault</button></div>
          <label for="o-amount">Deposit (SOL)</label><input id="o-amount" inputmode="decimal" autocomplete="off" placeholder="0.1">
          <div class="sol-actions"><button type="button" id="o-deposit" class="btn compact outline">Deposit</button><button type="button" id="o-distribute" class="btn compact primary">Distribute</button></div>
          <ol id="o-log" aria-live="polite"></ol>
        </details>`

let ctx, wallet = null, lastReceipt = null
const log = (sel, text, cls = '') => { const li = document.createElement('li'); li.textContent = text; if (cls) li.className = cls; $(sel).append(li); return li }
const clear = sel => { $(sel).innerHTML = '' }
const kind = () => $('input[name=d-kind]:checked').value
const rpcFor = (netSel, rpcSel) => new S.Rpc($(rpcSel).value.trim() || S.NETWORKS[$(netSel).value].rpc)
const chainFor = netSel => S.NETWORKS[$(netSel).value].chain
const link = (href, text) => { const a = document.createElement('a'); a.href = href; a.textContent = text; a.target = '_blank'; a.rel = 'noopener'; return a }
const download = (name, bytes, type) => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([bytes], {type})); a.download = name; a.className = 'btn compact outline'; a.textContent = 'Download ' + name; return a }

/** Labels and a conservation check for the picture on the canvas. */
function plan(model) {
  const c = check(model)
  if (!c.ok) return {ok: false, reason: 'This picture does not compile for Solana: ' + c.error.message}
  const n = c.outputs, split = readSplit(model)
  const labels = split ? ['Community wallet (gets 1/' + split.divisor + ')', 'Creator wallet (gets the rest)'] : Array.from({length: n}, (_, i) => 'Wallet for printed number ' + (i + 1))
  let conserves = n > 0
  for (const a of [0n, 1n, 7n, 100n, 101n, 999n, 123457n, 1000000000n, 18446744073709551615n]) {
    const r = evaluate(c.ir, a)
    if (!r.ok || r.numbers.length !== n || r.numbers.reduce((x, y) => x + y, 0n) !== a) { conserves = false; break }
  }
  return {ok: true, outputs: n, labels, conserves}
}

export function refresh() {
  if (!ctx) return
  const model = ctx.model(), box = $('#d-recipients')
  const p = model ? plan(model) : {ok: false, reason: 'Open or paint a picture first.'}
  const keep = [...box.querySelectorAll('input')].map(i => i.value)
  box.innerHTML = ''
  if (kind() === 'settlement') {
    if (!p.ok) { box.innerHTML = '<p class="sol-note"></p>'; box.firstChild.textContent = p.reason }
    else if (!p.conserves) { box.innerHTML = '<p class="sol-note d-warn">A fee split must pay out exactly what it receives. This picture\'s printed numbers do not add up to the amount it reads, so it can only be deployed as a calculator.</p>' }
    else p.labels.forEach((label, i) => {
      const id = 'd-r' + i
      box.insertAdjacentHTML('beforeend', `<label for="${id}"></label><input id="${id}" class="d-recipient" autocomplete="off" spellcheck="false" placeholder="Solana wallet address">`)
      box.querySelector(`label[for=${id}]`).textContent = label
      $('#' + id).value = keep[i] ?? ''
    })
  }
  $('#d-mainnet').hidden = $('#d-network').value !== 'mainnet-beta'
  updateGo()
}
function updateGo() {
  const model = ctx.model(), p = model && plan(model)
  // Refuse to build (dist/refuse.js): a payout picture that loses or overdraws lamports is never deployed, in either kind.
  const refused = ctx.refused?.()
  const ready = !!(!refused && ctx.service() && wallet && p?.ok && (kind() === 'calculator' || p.conserves) && ($('#d-network').value !== 'mainnet-beta' || $('#d-confirm').checked))
  $('#d-go').disabled = !ready
  if (refused) { $('#d-cost').textContent = 'Refused to build: ' + refused; return }
  if (!ctx.service() || !wallet) $('#d-cost').textContent = !ctx.service() ? 'Deploying needs the compiler service to build the program. It is offline.' : 'Connect a Solana wallet to deploy.'
}

function renderWallets() {
  const box = $('#d-wallets')
  box.innerHTML = ''
  if (wallet) {
    $('#d-wallet-label').textContent = wallet.name + ' ' + wallet.address.slice(0, 4) + '…' + wallet.address.slice(-4)
    const b = document.createElement('button'); b.type = 'button'; b.className = 'btn compact outline'; b.textContent = 'Disconnect'
    b.onclick = async () => { try { await wallet.disconnect?.() } catch {} wallet = null; renderWallets(); updateGo() }
    box.append(b); return
  }
  $('#d-wallet-label').textContent = 'Wallet'
  const list = S.solanaWallets()
  if (!list.length) { box.innerHTML = '<p class="sol-note">No Solana wallet found in this browser. Install Phantom, Solflare or Backpack, then reload. On a phone, open this page in the wallet app\'s browser.</p>'; return }
  for (const w of list) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'btn compact outline d-wallet-btn'
    if (w.icon) { const img = document.createElement('img'); img.src = w.icon; img.alt = ''; b.append(img) }
    b.append('Connect ' + w.name)
    b.onclick = async () => {
      try { wallet = await S.connectWallet(w) } catch (e) { $('#d-cost').textContent = 'Wallet not connected: ' + (e.message || e) ; return }
      renderWallets(); updateGo(); estimate()
    }
    box.append(b)
  }
}
async function estimate() {
  if (!wallet) return
  try {
    const rpc = rpcFor('#d-network', '#d-rpc'), size = kind() === 'settlement' ? 7400 : 760
    const [cost, balance] = await Promise.all([S.deployCost(rpc, size, {vault: kind() === 'settlement'}), rpc.balance(wallet.address)])
    $('#d-cost').textContent = `Estimated: about ${S.sol(cost.kept + cost.fees)} SOL stays in the program${kind() === 'settlement' ? ' and vault' : ''} as rent (recoverable if you close it), plus fees. You need about ${S.sol(cost.peak)} SOL during the upload. Your wallet has ${S.sol(balance)} SOL on this network.`
  } catch (e) { $('#d-cost').textContent = 'Could not read this network: ' + e.message }
}

async function deployNow() {
  const model = ctx.model(), p = plan(model), net = $('#d-network').value, rpc = rpcFor('#d-network', '#d-rpc'), chain = chainFor('#d-network')
  const settlement = kind() === 'settlement', final = $('input[name=d-final]:checked').value === 'yes'
  clear('#d-log'); $('#d-result').innerHTML = ''
  if (ctx.refused?.()) { log('#d-log', 'Refused to build: ' + ctx.refused(), 'd-fail'); return }
  const recipients = settlement ? [...document.querySelectorAll('.d-recipient')].map(i => i.value.trim()) : null
  if (settlement) {
    const bad = recipients.findIndex(r => !S.isAddress(r))
    if (bad >= 0) { log('#d-log', p.labels[bad] + ': enter a valid Solana address.', 'd-fail'); return }
    if (new Set(recipients).size !== recipients.length) { log('#d-log', 'Each output needs a different wallet.', 'd-fail'); return }
  }
  const pngBytes = ctx.pngBytes()
  $('#d-go').disabled = true
  try {
    const actual = await rpc.network()
    if (actual.name !== net) throw new Error(`The RPC address is on ${actual.name}, not ${S.NETWORKS[net].label}.`)
    if (settlement) for (const [i, r] of recipients.entries()) {
      const acct = await rpc.account(r)
      // A program can never be paid: Distribute would fail forever, and a permanent program could never be fixed.
      if (acct?.executable) throw new Error(`${p.labels[i]} is a program, not a wallet. It could never be paid. Use a wallet address.`)
      if (!acct) log('#d-log', `${p.labels[i]} has no SOL on this network yet. Payouts smaller than ${S.sol(await rpc.rent(0))} SOL to it will fail until it holds some.`, 'd-warn')
      else if (acct.owner !== '11111111111111111111111111111111') log('#d-log', `${p.labels[i]} is not an ordinary wallet (owned by ${acct.owner}). SOL sent to it may be hard to get back.`, 'd-warn')
    }
    log('#d-log', 'Building the program from the exact pixels on the canvas…')
    const built = await ctx.call('/api/build', JSON.stringify({png: S.toBase64(pngBytes), ...(settlement ? {recipients} : {})}), 'application/json')
    const so = S.fromBase64(built.executable)
    if (S.hex(await S.sha256(so)) !== built.executableSha256) throw new Error('The executable does not match its digest.')
    log('#d-log', `Built ${so.length} bytes, sha256 ${built.executableSha256.slice(0, 16)}…`, 'd-ok')
    const cost = await S.deployCost(rpc, so.length)
    const balance = await rpc.balance(wallet.address)
    if (balance < cost.peak) throw new Error(`Your wallet has ${S.sol(balance)} SOL. Deploying needs about ${S.sol(cost.peak)} SOL, most of it returned at the end.`)
    let current = null
    const dep = await S.deployProgram({rpc, wallet, chain, so, final, progress: e => { if (e.step === 'write' && current?.dataset.step === 'write') current.textContent = e.text; else { current = log('#d-log', e.text); current.dataset.step = e.step } }})
    log('#d-log', 'Deployed. Reading the program back from the network…', 'd-ok')
    const cmp = await S.compareProgram(rpc, dep.program, so)
    if (cmp.status !== 'match') throw new Error('The program on the network does not match the build (' + cmp.status + ').')
    log('#d-log', 'Verified: the bytes at your program address equal the build from this PNG.', 'd-ok')
    lastReceipt = {
      kind: 'piet-deployment', version: 1, createdAt: new Date().toISOString(), network: actual.name, genesisHash: actual.genesis,
      program: dep.program, programData: dep.programData, programKind: settlement ? 'settlement' : 'calculator',
      upgradeAuthority: final ? null : wallet.address, deployer: wallet.address,
      executableSha256: built.executableSha256, executableBytes: so.length, toolchain: built.buildInfo, compiler: built.manifest.compiler,
      source: built.manifest.source, rule: built.manifest.trace.actions, recipients: recipients && recipients.map((address, i) => ({output: i + 1, label: p.labels[i], address})),
      signatures: dep.signatures, deployedSlot: cmp.lastDeploySlot,
      verify: `node backend/deploy/piet-deploy.mjs verify --url <rpc> --program ${dep.program} --png <this png>` + (recipients ? ' --recipients ' + recipients.join(',') : ''),
    }
    showResult(lastReceipt, pngBytes, so, rpc.url)
    try { localStorage.setItem('piet-last-deployment', JSON.stringify(lastReceipt)) } catch {}
    if (settlement) fillOperate(lastReceipt, $('#d-rpc').value)
  } catch (e) {
    log('#d-log', (e.message || String(e)) + (/reject|denied|cancel/i.test(e.message) ? ' Nothing more was sent.' : ''), 'd-fail')
  } finally { updateGo() }
}
function showResult(r, png, so, rpcUrl) {
  const box = $('#d-result'), dl = document.createElement('dl'); dl.className = 'checks'
  const row = (k, v) => { const d = document.createElement('div'), t = document.createElement('dt'), dd = document.createElement('dd'); t.textContent = k; typeof v === 'string' ? dd.textContent = v : dd.append(v); d.append(t, dd); dl.append(d) }
  row('Program', link(S.explorer('address', r.program, r.network, rpcUrl), r.program))
  row('Network', S.NETWORKS[r.network]?.label ?? r.network)
  row('Upgrades', r.upgradeAuthority ? 'Your wallet ' + r.upgradeAuthority : 'None. Permanent.')
  if (r.recipients) row('Pays', r.recipients.map(x => x.label + ': ' + x.address).join('\n'))
  box.append(dl)
  const actions = document.createElement('div'); actions.className = 'sol-actions'
  const base = r.program.slice(0, 8)
  actions.append(download(`piet-${base}.png`, png, 'image/png'), download(`piet-${base}-receipt.json`, JSON.stringify(r, null, 2) + '\n', 'application/json'), download(`piet-${base}.so`, so, 'application/octet-stream'))
  box.append(actions)
  const note = document.createElement('p'); note.className = 'sol-note'
  note.textContent = 'Keep the PNG and receipt. With them anyone can rebuild the program and check it against this address, without Piet.'
  box.append(note)
}

// ---------- Vault and payouts ----------
function fillOperate(r, rpcUrl) {
  $('#o-network').value = r.network; $('#o-rpc').value = rpcUrl || ''; $('#o-rpc').placeholder = S.NETWORKS[r.network]?.rpc ?? ''
  $('#o-program').value = r.program; $('#o-recipients').value = (r.recipients ?? []).map(x => x.address).join(', ')
  if (r.vault) $('#o-vault').value = r.vault
  $('#sol-operate').open = true
}
const opRecipients = () => $('#o-recipients').value.split(/[\s,]+/).filter(Boolean)
async function needWallet() {
  if (wallet) return true
  log('#o-log', 'Connect a wallet in "Deploy with your wallet" first. Checking a vault needs no wallet.', 'd-warn')
  $('#sol-deploy').open = true
  return false
}
async function operate(action) {
  const rpc = rpcFor('#o-network', '#o-rpc'), chain = chainFor('#o-network'), program = $('#o-program').value.trim(), vault = $('#o-vault').value.trim()
  const buttons = ['#o-status', '#o-create', '#o-deposit', '#o-distribute'].map(s => $(s))
  buttons.forEach(b => b.disabled = true)
  try {
    if (!S.isAddress(program)) throw new Error('Enter the fee-split program address.')
    const actual = await rpc.network()
    if (actual.name !== $('#o-network').value) throw new Error(`The RPC address is on ${actual.name}.`)
    if (action === 'create') {
      if (!await needWallet()) return
      const p = await S.readProgram(rpc, program)
      if (p.status !== 'found') throw new Error(p.reason)
      log('#o-log', `Approve in ${wallet.name}: create a vault for ${S.sol(await rpc.rent(0))} SOL rent, kept in the vault.`)
      const v = await S.createVault({rpc, wallet, chain, program})
      $('#o-vault').value = v.vault
      log('#o-log', 'Vault created: ' + v.vault + '. Send fees to this address.', 'd-ok').append(' ', link(S.explorer('tx', v.signature, actual.name, rpc.url), 'Transaction'))
      if (lastReceipt?.program === program) { lastReceipt.vault = v.vault; try { localStorage.setItem('piet-last-deployment', JSON.stringify(lastReceipt)) } catch {} }
      return
    }
    if (!S.isAddress(vault)) throw new Error('Enter a vault address or create one.')
    if (action === 'deposit') {
      if (!await needWallet()) return
      const amount = $('#o-amount').value.trim()
      if (!/^\d+(\.\d{1,9})?$/.test(amount) || !Number(amount)) throw new Error('Enter an amount in SOL, for example 0.1.')
      const [whole, frac = ''] = amount.split('.'), lamports = BigInt(whole) * 1_000_000_000n + BigInt(frac.padEnd(9, '0'))
      log('#o-log', `Approve in ${wallet.name}: send ${amount} SOL to the vault.`)
      const sig = await S.deposit({rpc, wallet, chain, vault, lamports})
      log('#o-log', `Deposited ${amount} SOL.`, 'd-ok').append(' ', link(S.explorer('tx', sig, actual.name, rpc.url), 'Transaction'))
    }
    if (action === 'distribute') {
      if (!await needWallet()) return
      const recipients = opRecipients()
      if (!recipients.length || !recipients.every(S.isAddress)) throw new Error('Enter the recipients in output order, as in the receipt.')
      log('#o-log', `Approve in ${wallet.name}: run Distribute. You pay only the network fee.`)
      const d = await S.distribute({rpc, wallet, chain, program, vault, recipients})
      log('#o-log', 'Paid ' + d.paid.map(x => S.sol(x.lamports) + ' SOL to ' + x.address.slice(0, 4) + '…' + x.address.slice(-4)).join(', ') + '.', 'd-ok').append(' ', link(S.explorer('tx', d.signature, actual.name, rpc.url), 'Transaction'))
    }
    const st = await S.vaultStatus(rpc, vault, program)
    if (!st.exists) log('#o-log', 'No account exists at this vault address on this network.', 'd-warn')
    else if (!st.owned) log('#o-log', 'This address is not a vault of this program. Distribute would refuse it.', 'd-fail')
    else log('#o-log', `Vault holds ${S.sol(st.lamports)} SOL. ${S.sol(st.available)} SOL can be distributed; ${S.sol(st.reserve)} SOL stays as its rent reserve.`)
  } catch (e) {
    const m = e.message || String(e)
    const code = (JSON.stringify(e.chainError ?? '') + m).match(/"Custom":(\d+)|custom program error: 0x([0-9a-f]+)/i)
    const n = code && (code[1] ? Number(code[1]) : parseInt(code[2], 16))
    const why = {7: 'The accounts are wrong: give every recipient once, in output order.', 8: 'That vault does not belong to this program.', 9: 'A recipient does not match the wallets compiled into the program. Check the order.', 10: 'The vault has nothing to distribute yet.', 6: 'The rule did not add up, so nothing moved.'}[n]
    log('#o-log', (why ?? m) + (why ? ' No funds moved.' : ''), 'd-fail')
  } finally { buttons.forEach(b => b.disabled = false) }
}

export function mount(context) {
  ctx = context
  const def = sel => () => { const n = $(sel.replace('rpc', 'network')).value; $(sel).placeholder = S.NETWORKS[n].rpc }
  for (const [n, r] of [['#d-network', '#d-rpc'], ['#o-network', '#o-rpc']]) { $(n).onchange = () => { def(r)(); refresh(); estimate() }; def(r)() }
  $('#d-rpc').onchange = estimate
  let finalTouched = false
  for (const i of document.querySelectorAll('input[name=d-final]')) i.addEventListener('change', () => { finalTouched = true })
  for (const i of document.querySelectorAll('input[name=d-kind]')) i.onchange = () => {
    if (!finalTouched) $(`input[name=d-final][value=${kind() === 'settlement' ? 'yes' : 'no'}]`).checked = true
    refresh(); estimate()
  }
  $('#d-confirm').onchange = updateGo
  $('#d-go').onclick = deployNow
  $('#o-status').onclick = () => operate('status')
  $('#o-create').onclick = () => operate('create')
  $('#o-deposit').onclick = () => operate('deposit')
  $('#o-distribute').onclick = () => operate('distribute')
  $('#o-open').onclick = () => $('#o-file').click()
  $('#o-file').onchange = async e => {
    const f = e.target.files[0]; e.target.value = ''
    try { const r = JSON.parse(await f.text()); if (r.kind !== 'piet-deployment') throw 0; fillOperate(r, ''); log('#o-log', 'Receipt opened for ' + r.program + '.') }
    catch { log('#o-log', 'That file is not a Piet deployment receipt.', 'd-fail') }
  }
  try { const r = JSON.parse(localStorage.getItem('piet-last-deployment')); if (r?.programKind === 'settlement') { lastReceipt = r; fillOperate(r, ''); $('#sol-operate').open = false } } catch {}
  S.onWallets(renderWallets)
  renderWallets(); refresh()
}
