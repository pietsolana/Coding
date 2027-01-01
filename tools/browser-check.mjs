// End-to-end browser check of the first user journey, in headless Chrome over
// the DevTools protocol (no extra dependencies). Needs the studio running with
// the compiler service:  node backend/service/server.mjs 4174
//   node tools/browser-check.mjs [http://127.0.0.1:4174] [screenshot-dir]
import {spawn} from 'node:child_process'
import {mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const BASE = process.argv[2] ?? 'http://127.0.0.1:4174'
const SHOTS = process.argv[3] ?? join(tmpdir(), 'piet-screens')
mkdirSync(SHOTS, {recursive: true})
const CHROME = process.env.CHROME ?? ['C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync)
const PORT = 9333
const profile = mkdtempSync(join(tmpdir(), 'piet-chrome-'))
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', 'about:blank'], {stdio: 'ignore'})
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const ok = (cond, what, detail = '') => { results.push({pass: !!cond, what}); console.log(`${cond ? '  ok  ' : '  FAIL'} ${what}${!cond && detail ? ' — ' + detail : ''}`) }

async function connect() {
  for (let i = 0; i < 60; i++) { try { await fetch(`http://127.0.0.1:${PORT}/json/version`); break } catch { await sleep(250) } }
  const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, {method: 'PUT'})).json()
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise(r => ws.onopen = r)
  let id = 0
  const pending = new Map(), errors = []
  ws.onmessage = e => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text)
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map(a => a.value ?? a.description).join(' '))
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.text + ' ' + (m.params.entry.url ?? ''))
  }
  const send = (method, params = {}) => new Promise((r, fail) => { const n = ++id; const t = setTimeout(() => { pending.delete(n); fail(new Error(`${method} did not answer within 120 s`)) }, 120000); pending.set(n, m => { clearTimeout(t); r(m) }); ws.send(JSON.stringify({id: n, method, params})) })
  await send('Runtime.enable'); await send('Page.enable'); await send('Log.enable'); await send('DOM.enable')
  const page = {
    send, errors,
    async eval(expression) {
      const r = await send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true})
      if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? 'evaluation failed')
      return r.result.result.value
    },
    async size(width, height, mobile = false) { await send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile}) },
    async go(url) { await send('Page.navigate', {url}); await sleep(900) },
    async shot(name) { const r = await send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false}); writeFileSync(join(SHOTS, name + '.png'), Buffer.from(r.result.data, 'base64')) },
    async until(expr, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { if (await this.eval(expr)) return true; await sleep(100) } return false },
  }
  return page
}

// Paint a cell by dispatching real pointer events on the studio canvas.
const clickCell = (x, y) => `(()=>{const c=document.querySelector('#drawing'),r=c.getBoundingClientRect(),w=c.width,h=c.height
  const o={clientX:r.left+(${x}+.5)*r.width/w,clientY:r.top+(${y}+.5)*r.height/h,pointerId:1,isPrimary:true,button:0,bubbles:true,pointerType:'mouse'}
  c.dispatchEvent(new PointerEvent('pointerdown',o));c.dispatchEvent(new PointerEvent('pointerup',o));return true})()`
const chip = i => `document.querySelector('.paint-chip[data-index="${i}"]').click()`
const text = sel => `document.querySelector('${sel}')?.textContent.trim()`

try {
  const p = await connect()
  await p.size(1440, 900)

  console.log('== 1. Run the logo (#how)')
  await p.go(BASE + '/#how')
  await p.until(`document.querySelector('#creator').value!==''`)
  ok(await p.eval(`[document.querySelector('#creator').value,document.querySelector('#community').value].join('/')`) === '80/20', 'Logo at 100: creator 80, community 20')
  ok(await p.eval(`document.querySelectorAll('.block-marks i').length`) === 5, 'The five connected light magenta pixels are highlighted')
  ok(/5 light magenta pixels set the divisor/.test(await p.eval(text('#fee-note'))), 'One-sentence divisor explanation (÷5)')
  await p.eval(`(()=>{const a=document.querySelector('#amount');a.value='101';a.dispatchEvent(new Event('input'));return 1})()`)
  ok(await p.eval(`[document.querySelector('#creator').value,document.querySelector('#community').value].join('/')`) === '81/20', 'Odd amount 101: creator 81, community 20')
  await p.shot('desktop-how-original')
  await p.eval(`document.querySelector('#hotspot').click()`)
  await sleep(200)
  ok(await p.eval(`[document.querySelector('#creator').value,document.querySelector('#community').value].join('/')`) === '76/25', 'Repainted pixel, 101: creator 76, community 25 (from the changed image)')
  ok(await p.eval(`document.querySelectorAll('.block-marks i').length`) === 4, 'Highlighted block shrinks to four pixels')
  ok(/block has 4 pixels and the community gets 1\/4/.test(await p.eval(text('#fee-note'))), 'Divisor sentence explains the change')
  await p.eval(`(()=>{const a=document.querySelector('#amount');a.value='100';a.dispatchEvent(new Event('input'));return 1})()`)
  ok(await p.eval(`[document.querySelector('#creator').value,document.querySelector('#community').value].join('/')`) === '75/25', 'Repainted pixel, 100: creator 75, community 25')
  await p.shot('desktop-how-edited')
  ok(await p.eval(`/Developer preview/.test(document.querySelector('#solana').textContent)&&/No Piet program is live/.test(document.querySelector('#solana').textContent)`), 'Solana section is accurate: preview, nothing live')

  console.log('== 2-3. Start painting and Guided Split')
  await p.go(BASE + '/#studio/guided')
  await p.until(`document.querySelectorAll('.mark-option').length>0`)
  ok(await p.eval(`document.querySelectorAll('.mode').length`) === 3, 'Studio offers Guided split, Blank canvas and Open PNG')
  ok(await p.eval(`document.querySelectorAll('.mark-block').length`) === 5 && await p.eval(`document.querySelectorAll('.mark-option').length`) === 4, 'Guided split highlights the block and four editable pixels')
  await p.eval(`(()=>{const c=document.querySelector('#drawing'),r=c.getBoundingClientRect();c.dispatchEvent(new PointerEvent('pointermove',{clientX:r.left+8.5*r.width/16,clientY:r.top+2.5*r.height/16,pointerId:1,isPrimary:true,bubbles:true}));return 1})()`)
  ok(/Paint \(8, 2\) magenta.*shrinks from 5 to 4.*creator 75, community 25/.test(await p.eval(text('#caption'))), 'Hovering a pixel explains the edit in plain English')
  await p.shot('desktop-guided')
  await p.eval(clickCell(8, 2))
  await sleep(150)
  ok(await p.eval(text('#stdout')) === '25\n75', 'Painting it runs the actual changed image: 25 / 75', await p.eval(text('#stdout')))
  ok(/community gets 1\/4/.test(await p.eval(text('#chk-compile'))), 'Compiler eligibility follows the edit (÷4)')
  await p.eval(`(()=>{const i=document.querySelector('#read');i.value='101';i.dispatchEvent(new Event('input'));document.querySelector('#run').click();return 1})()`)
  ok(await p.eval(text('#stdout')) === '25\n76', 'Odd amount in the studio: 25 / 76')
  await p.eval(clickCell(0, 0))
  ok(/only the highlighted pixels/.test(await p.eval(text('#toast'))), 'Non-highlighted pixels are refused with guidance')

  console.log('== 4. Blank Canvas: PIET-NEXT acceptance drawing')
  await p.go(BASE + '/#studio/blank')
  await p.until(`document.querySelector('#example-choice').value==='blank'`)
  await p.eval(`document.querySelector('#run').click()`)
  ok(/\(0, 0\), which is black/.test(await p.eval(text('#explain'))), 'Black start pixel: explained with a fix')
  for (const [colour, cells] of [[1, [[0, 0], [1, 0], [2, 0]]], [2, [[3, 0], [3, 1]]], [15, [[2, 2], [3, 2], [4, 2]]]]) {
    await p.eval(chip(colour))
    for (const [x, y] of cells) await p.eval(clickCell(x, y))
  }
  await p.eval(`document.querySelector('#run').click()`)
  ok(await p.eval(text('#stdout')) === '3', 'Painted program prints 3 with no template', await p.eval(text('#stdout')))
  ok(/Printed "3"/.test(await p.eval(text('#explain'))), 'Result is explained')
  ok(/Fits the Solana subset/.test(await p.eval(text('#chk-compile'))), 'Compiler eligibility shown separately: eligible')
  await p.eval(`document.querySelector('#step').click()`)
  ok(/Push 3: Put 3 on the stack/.test(await p.eval(text('#explain'))), 'Step describes the operation in plain English')
  ok(await p.eval(`document.querySelectorAll('.mark-trail').length`) === 1 && await p.eval(`!document.querySelector('#start-cell').hidden`), 'Step highlights the path; start is marked')
  await p.shot('desktop-blank-count')

  console.log('== 5. Compile through the service; edits invalidate results')
  await p.eval(`document.querySelector('#sol-card').open=true`)
  ok(await p.eval(`document.querySelector('#sol-compile').offsetParent!==null`), 'Opening the Solana card shows its controls')
  await p.until(`!document.querySelector('#sol-compile').disabled`)
  await p.eval(`document.querySelector('#sol-compile').click()`)
  ok(await p.until(`/Push 3 → Write number/.test(document.querySelector('#sol-out').textContent)`), 'Compile PNG compiles the exact canvas pixels')
  await p.eval(chip(16)); await p.eval(clickCell(5, 2))
  ok(await p.eval(`document.querySelector('#sol-out').hidden`), 'Editing the picture clears the stale compile result')
  await p.eval(chip(15)); await p.eval(clickCell(5, 2))

  console.log('== 6. Absent input, loop, unsupported program')
  await p.go(BASE + '/#studio/p')
  await p.until(`document.querySelector('#example-choice').value==='p'`)
  await p.eval(`(()=>{const i=document.querySelector('#read');i.value='';i.dispatchEvent(new Event('input'));document.querySelector('#run').click();return 1})()`)
  ok(/asks for a number/.test(await p.eval(text('#explain'))), 'Absent input: explained')
  await p.go(BASE + '/#studio/blank')
  await p.until(`document.querySelector('#example-choice').value==='blank'`)
  await p.eval(`document.querySelector('#restore').disabled||document.querySelector('#restore').click()`)
  await p.eval(chip(0)); await p.eval(clickCell(0, 0)); await p.eval(chip(1)); await p.eval(clickCell(1, 0))
  const t0 = Date.now()
  await p.eval(`document.querySelector('#run').click()`)
  ok(/loop/.test(await p.eval(text('#explain'))) && Date.now() - t0 < 2000, 'Loop: stops at the step limit, explained, editor stays responsive')
  ok(/Not eligible.*never finishes/.test(await p.eval(text('#chk-compile'))), 'A loop that never ends is not eligible for the compiler')
  await p.eval(chip(10)); await p.eval(clickCell(1, 0)) // light red -> cyan = Pointer
  ok(/Not eligible.*never finishes/.test(await p.eval(text('#chk-compile'))) && !/Pointer/.test(await p.eval(text('#chk-compile'))), 'Pointer is supported now; this drawing is refused only because it never ends')
  await p.shot('desktop-unsupported')

  console.log('== 7. Save, reopen in a fresh session, verify against nothing deployed')
  await p.go(BASE + '/#studio/edited')
  await p.until(`document.querySelector('#example-choice').value==='edited'`)
  const saved = await p.eval(`(async()=>{const a=document.querySelector('#save');const b=new Uint8Array(await (await fetch(a.href)).arrayBuffer());return {name:a.download,bytes:Array.from(b)}})()`)
  const file = join(profile, 'reopen-' + saved.name)
  writeFileSync(file, Buffer.from(saved.bytes))
  ok(saved.name === 'piet-edit.png' && saved.bytes.length > 50, 'Save PNG produces the raw source PNG')
  const q = await connect() // fresh tab with no state
  await q.size(1440, 900)
  await q.go(BASE + '/#studio')
  await q.until(`!!document.querySelector('#upload')`)
  const doc = await q.send('DOM.getDocument')
  const node = await q.send('DOM.querySelector', {nodeId: doc.result.root.nodeId, selector: '#upload'})
  await q.send('DOM.setFileInputFiles', {nodeId: node.result.nodeId, files: [file]})
  await q.until(`document.querySelector('#example-choice').value==='import'`)
  await q.eval(`(()=>{const i=document.querySelector('#read');i.value='101';i.dispatchEvent(new Event('input'));document.querySelector('#run').click();return 1})()`)
  ok(await q.eval(text('#stdout')) === '25\n76', 'Reopened PNG reproduces its output (25 / 76) in a fresh session')
  ok(/community gets 1\/4/.test(await q.eval(text('#chk-compile'))), 'Reopened PNG: compiler eligibility reproduced')
  await q.eval(`document.querySelector('#sol-card').open=true;document.querySelector('#sol-verify').open=true;document.querySelector('#v-program').value='11111111111111111111111111111111';document.querySelector('#v-cluster').value='local';document.querySelector('#v-run').click()`)
  ok(await q.until(`/^(Unavailable|Could not verify)/.test(document.querySelector('#v-result').textContent)`, 20000), 'Verification with no deployed program reports unavailable, not a match', await q.eval(text('#v-result')))

  const qErrors = [...q.errors]
  await q.send('Page.close').catch(() => {})
  await p.send('Page.bringToFront')
  console.log('== 8. Mobile layout')
  for (const [name, url] of [['mobile-home', '/#home'], ['mobile-how', '/#how'], ['mobile-studio-guided', '/#studio/guided'], ['mobile-docs-solana', '/#docs/solana'], ['mobile-verify', '/#verify'], ['mobile-solana-roadmap', '/#solana'], ['mobile-docs-verifying', '/#docs/verifying'], ['mobile-docs-assistants', '/#docs/assistants'], ['mobile-studio-p', '/#studio/p']]) {
    await p.size(390, 844, true)
    await p.go(BASE + url)
    await sleep(500)
    ok(await p.eval(`document.documentElement.scrollWidth<=window.innerWidth+1`), `${name}: no horizontal overflow`)
    await p.shot(name)
  }
  await p.size(1440, 900)
  for (const [name, url] of [['desktop-home', '/#home'], ['desktop-docs-solana', '/#docs/solana']]) { await p.go(BASE + url); await sleep(500); await p.shot(name) }

  console.log('== 8b. Verify page, live build readout, roadmap, links and docs')
  await p.size(1440, 900)
  await p.go(BASE + '/#verify')
  await p.until(`!!document.querySelector('#vf-form')`)
  ok(/not deployed on any public network yet/.test(await p.eval(text('#vf-empty'))), 'Verify: honest empty state for Piet’s examples')
  ok(await p.eval(`document.querySelector('#nav a[href="#verify"]')?.getAttribute('aria-current')==='page'`), 'Verify: nav link marks the current page')
  ok(await p.until(`/connected/.test(document.querySelector('#vf-service').textContent)`), 'Verify: compiler service detected')
  await p.shot('desktop-verify-empty')
  await p.eval(`(()=>{document.querySelector('#vf-address').value='11111111111111111111111111111111';document.querySelector('#vf-rpc').value='http://127.0.0.1:9/';document.querySelector('#vf-go').click();return 1})()`)
  ok(await p.until(`/^Unavailable\\. Could not reach http:\\/\\/127\\.0\\.0\\.1:9/.test(document.querySelector('#vf-result').textContent)`, 15000), 'Verify: an unreachable RPC gives an honest error, not a result', await p.eval(text('#vf-result')))
  ok(await p.eval(`!document.querySelector('#vf-empty').hidden&&!document.querySelector('#vf-result .checks')`), 'Verify: nothing is shown as found after a failed read')
  await p.eval(`(()=>{document.querySelector('#vf-address').value='not an address';document.querySelector('#vf-go').click();return 1})()`)
  ok(/not a Solana address/.test(await p.eval(text('#vf-result'))), 'Verify: invalid address explained')
  // A stand-in RPC in the page answers like devnet, with one permanent sBPF v3 program.
  const fake = await p.eval(`(async()=>{
    const S=await import('/solana.js')
    const key=n=>S.b58encode(new Uint8Array(32).fill(n)),program=key(7),pdKey=key(8)
    const elf=new Uint8Array(128);elf.set([0x7f,0x45,0x4c,0x46,2,1]);const v=new DataView(elf.buffer);v.setUint16(18,247,true);v.setUint32(48,3,true);v.setBigUint64(40,64n,true);v.setUint16(58,64,true);v.setUint16(60,1,true)
    const prog=new Uint8Array(36);prog[0]=2;prog.set(S.b58decode(pdKey),4)
    const pd=new Uint8Array(45+128+64);pd[0]=3;new DataView(pd.buffer).setBigUint64(4,1234n,true);pd.set(elf,45)
    const accounts={[program]:{data:prog,executable:true},[pdKey]:{data:pd,executable:false}}
    window.__realFetch??=window.fetch;window.__rpcCalls=0
    window.fetch=async(url,opt)=>{
      if(!/^https:\\/\\/api\\.devnet\\.solana\\.com/.test(String(url)))return window.__realFetch(url,opt)
      window.__rpcCalls++
      const {id,method,params}=JSON.parse(opt.body);let result=null
      if(method==='getGenesisHash')result='EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'
      if(method==='getAccountInfo'){const a=accounts[params[0]];result={context:{slot:777},value:a?{owner:S.LOADER,lamports:1,executable:a.executable,data:[S.toBase64(a.data),'base64']}:null}}
      return new Response(JSON.stringify({jsonrpc:'2.0',id,result}),{headers:{'content-type':'application/json'}})
    }
    return {program,sha:S.hex(await S.sha256(elf))}})()`)
  await p.eval(`location.hash='#verify/${fake.program}/devnet';1`)
  ok(await p.until(`/Program found/.test(document.querySelector('#vf-result').textContent)`, 8000), 'Verify: deep link #verify/<address>/devnet inspects the program', await p.eval(text('#vf-result')))
  const found = await p.eval(text('#vf-result'))
  ok(await p.eval(`document.querySelector('#vf-address').value`) === fake.program && await p.eval(`document.querySelector('#vf-network').value`) === 'devnet', 'Verify: deep link fills the address and network')
  ok(/UpgradesPermanent/.test(found) && /Deployed slot1,234/.test(found) && /Executable128 bytes \(account holds 237\)/.test(found), 'Verify: shows permanence, deploy slot and executable size', found)
  ok(found.includes(fake.sha) && /sBPFv3, the version Piet builds/.test(found) && /NetworkDevnet/.test(found), 'Verify: SHA-256 of the executable, sBPF version check and network')
  await p.eval(`document.querySelector('#vf-compare').click()`)
  ok(/Choose the original PNG first/.test(await p.eval(text('#vf-compare-result'))), 'Verify: compare asks for the PNG instead of guessing')
  await p.shot('desktop-verify-found')
  await p.eval(`window.fetch=window.__realFetch;1`)

  await p.go(BASE + '/#studio/p')
  await p.until(`document.querySelector('#example-choice').value==='p'`)
  ok(await p.until(`/digest [0-9a-f]{12}/.test(document.querySelector('#build-meta').textContent)`), 'Studio readout: digest shown')
  ok(/^Works on Solana: yes \(2 outputs\)$/.test(await p.eval(text('#build-ok'))) && /^10 steps/.test(await p.eval(text('#build-meta'))), 'Studio readout: works on Solana, with step count', await p.eval(text('#build')))
  const digestP = await p.eval(text('#build-meta'))
  await p.go(BASE + '/#studio/edited')
  await p.until(`document.querySelector('#example-choice').value==='edited'`)
  ok(await p.until(`/digest/.test(document.querySelector('#build-meta').textContent)&&document.querySelector('#build-meta').textContent!==${JSON.stringify(digestP)}`), 'Studio readout: the edited picture has a different digest')
  await p.eval(chip(19)); await p.eval(clickCell(0, 0))
  ok(await p.until(`/^Works on Solana: no \\(/.test(document.querySelector('#build-ok').textContent)`, 2000), 'Studio readout: painting updates it live with a reason', await p.eval(text('#build')))
  await p.eval(`document.querySelector('#undo').click()`)
  ok(await p.until(`/yes/.test(document.querySelector('#build-ok').textContent)`, 2000), 'Studio readout: undo restores it')
  await p.eval(`document.querySelector('#build').scrollIntoView({block:'center',behavior:'instant'});1`); await sleep(200)
  await p.shot('desktop-studio-readout')

  await p.go(BASE + '/#solana')
  ok(await p.eval(`document.querySelectorAll('.roadmap details').length`) === 13, 'Roadmap: thirteen rows')
  ok(await p.eval(`[...document.querySelectorAll('.roadmap summary span')].map(s=>s.textContent).join()`) === 'Done,Done,Done locally,Done locally,Done locally,Measured locally,Done locally,Done locally,Done locally,In progress,Next,Planned,Planned', 'Roadmap: Done / In progress / Next / Planned labels')
  ok(/Last verified \d+ \w+ 20\d\d/.test(await p.eval(`[...document.querySelectorAll('.roadmap .roadmap-note')].map(n=>n.textContent).join(' ')`)) && await p.eval(`document.querySelector('.roadmap .roadmap-note a').href`) === 'https://github.com/pietsolana/Coding', 'Roadmap: last verified date and evidence link')
  await p.eval(`document.querySelector('.roadmap').scrollIntoView({block:'center',behavior:'instant'});1`); await sleep(200)
  await p.shot('desktop-roadmap')
  ok(await p.eval(`(()=>{const a=document.querySelector('.site-foot a[href="https://github.com/pietsolana/Coding"]');return !!a&&a.offsetParent!==null})()`), 'Footer: GitHub link visible')
  for (const [w, label] of [[1000, 'desktop 1000px'], [860, 'tablet 860px']]) {
    await p.size(w, 800)
    await sleep(200)
    ok(await p.eval(`(()=>{const n=[...document.querySelectorAll('#nav a')],t=document.querySelector('.head-tools').getBoundingClientRect();return n.every(a=>a.getBoundingClientRect().height<40)&&n.at(-1).getBoundingClientRect().right<=t.left&&document.documentElement.scrollWidth<=innerWidth+1})()`), `Header with Verify fits at ${label}`)
  }
  await p.size(1440, 900)
  await p.go(BASE + '/#docs/verifying')
  const verifying = await p.eval(text('.doc-copy'))
  ok(/^How we verify\./.test(verifying) && /npm test/.test(verifying) && /piet-deploy\.mjs verify/.test(verifying) && /What a match does not prove/.test(verifying), 'Docs: How we verify page')
  await p.go(BASE + '/#docs/assistants')
  const assistants = await p.eval(text('.doc-copy'))
  ok(/claude mcp add piet -- node backend\/mcp\/server\.mjs/.test(assistants) && ['inspect_png', 'run_png', 'compile_png', 'is_new', 'verify_program', 'explain_error'].every(t => assistants.includes(t)) && /developer preview/.test(assistants) && /never signs/.test(assistants), 'Docs: AI assistants page (setup, six tools, read-only, preview)')
  ok(await p.eval(`document.querySelector('.doc-nav a[href="https://github.com/pietsolana/Coding"]')?.offsetParent!==null`), 'Docs: GitHub link')
  await p.shot('desktop-docs-assistants')

  console.log('== 9. Deploy with a wallet, create a vault, deposit and distribute (private local validator only)')
  const LOCAL = 'http://127.0.0.1:18899'
  const rpcCall = async (method, params = []) => (await (await fetch(LOCAL, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params})})).json()).result
  let genesis = null
  try { genesis = await rpcCall('getGenesisHash') } catch {}
  if (!genesis || ['5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'].includes(genesis)) console.log('  skip  no private local validator on 18899 (bash backend/verify/local-validator.sh)')
  else {
    await p.size(1440, 900)
    await p.go(BASE + '/#studio/guided')
    await p.until(`document.querySelectorAll('.mark-option').length>0`)
    await p.eval(`document.querySelector('#restore').click()`) // earlier checks left the ÷4 edit in this session
    await p.until(`/splits by 5/.test(document.querySelector('#caption').textContent)`)
    ok(/No Solana wallet found/.test(await p.eval(text('#d-wallets'))), 'Without a wallet extension the studio says how to get one')
    // Test wallet behind the Wallet Standard interface Phantom, Solflare and Backpack implement.
    const walletAddress = await p.eval(`(async()=>{
      const S=await import('/solana.js')
      const k=await crypto.subtle.generateKey({name:'Ed25519'},false,['sign'])
      const pub=new Uint8Array(await crypto.subtle.exportKey('raw',k.publicKey)),address=S.b58encode(pub)
      const account={address,publicKey:pub,chains:['solana:localnet'],features:['solana:signTransaction','solana:signMessage']}
      const w={version:'1.0.0',name:'Test Wallet',icon:'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E',chains:['solana:localnet'],accounts:[account],features:{
        'standard:connect':{version:'1.0.0',connect:async()=>({accounts:[account]})},
        'solana:signTransaction':{version:'1.0.0',supportedTransactionVersions:['legacy'],signTransaction:async(...inputs)=>Promise.all(inputs.map(async i=>{
          window.__approvals=(window.__approvals||0)+1
          const t=S.parseTransaction(i.transaction);t.signatures[t.signers.indexOf(address)]=new Uint8Array(await crypto.subtle.sign('Ed25519',k.privateKey,t.message))
          return {signedTransaction:S.serialize(t.signatures,t.message)}}))},
        'solana:signMessage':{version:'1.0.0',signMessage:async(...inputs)=>Promise.all(inputs.map(async i=>({signedMessage:i.message,signature:new Uint8Array(await crypto.subtle.sign('Ed25519',k.privateKey,i.message))})))}}}
      window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet',{detail:cb=>cb.register(w)}))
      return address})()`)
    const fresh = async () => (await p.eval(`import('/solana.js').then(async S=>(await S.ephemeralKey()).address)`))
    const [community, creator] = [await fresh(), await fresh()]
    const airdrop = async (a, l) => { const sig = await rpcCall('requestAirdrop', [a, l]); for (let i = 0; i < 60; i++) { const st = await rpcCall('getSignatureStatuses', [[sig]]); if (st?.value?.[0]?.confirmationStatus) break; await sleep(500) } }
    await airdrop(walletAddress, 5e9); await airdrop(community, 1e7); await airdrop(creator, 1e7)
    const bal = async a => (await rpcCall('getBalance', [a, {commitment: 'confirmed'}])).value
    const before = {community: await bal(community), creator: await bal(creator)}
    await p.eval(`document.querySelector('#sol-card').open=true;document.querySelector('#sol-deploy').open=true;document.querySelector('#d-network').value='local';document.querySelector('#d-network').dispatchEvent(new Event('change'));1`)
    ok(/Community wallet \(gets 1\/5\)/.test(await p.eval(text('#d-recipients'))) && /Creator wallet/.test(await p.eval(text('#d-recipients'))), 'Recipient fields are labelled from the picture (community 1/5, creator rest)')
    await p.eval(`(()=>{const [a,b]=document.querySelectorAll('.d-recipient');a.value='${community}';b.value='${creator}';[...document.querySelectorAll('#d-wallets .d-wallet-btn')].find(b=>/Test Wallet/.test(b.textContent)).click();return 1})()`)
    ok(await p.until(`/Test Wallet/.test(document.querySelector('#d-wallet-label').textContent)`), 'Wallet connects through the Wallet Standard')
    ok(await p.until(`/Estimated/.test(document.querySelector('#d-cost').textContent)`, 15000), 'Cost estimate read from the live network')
    await p.eval(`document.querySelector('#sol-deploy').scrollIntoView({block:'start',behavior:'instant'});window.scrollBy({top:-90,behavior:'instant'});1`); await sleep(200)
    await p.shot('desktop-deploy-ready')
    await p.eval(`document.querySelector('#d-go').click()`)
    const deployed = await p.until(`/Verified|d-fail/.test(document.querySelector('#d-log').innerHTML)`, 400000)
    ok(deployed && /Verified/.test(await p.eval(text('#d-log'))), 'Built from the canvas, deployed with the wallet, read back and verified', await p.eval(text('#d-log')))
    ok(await p.eval('window.__approvals') === 2, 'The wallet was asked to approve exactly two transactions')
    const receipt = await p.eval(`(async()=>{const a=[...document.querySelectorAll('#d-result a[download]')].find(a=>a.download.endsWith('receipt.json'));return a&&JSON.parse(await (await fetch(a.href)).text())})()`)
    ok(receipt?.programKind === 'settlement' && receipt.upgradeAuthority === null && receipt.recipients[1].address === creator, 'Receipt names the program, Permanent (no upgrade authority) by default for a fee split, and the recipients')
    ok(await p.eval(`[...document.querySelectorAll('#d-result a[download]')].map(a=>a.download.split('.').pop()).join()`) === 'png,json,so', 'PNG, receipt and executable are downloadable')
    await p.eval(`document.querySelector('#d-log').scrollIntoView({block:'start',behavior:'instant'});window.scrollBy({top:-90,behavior:'instant'});1`); await sleep(200)
    await p.shot('desktop-deployed')
    await p.eval(`document.querySelector('#o-create').click()`)
    ok(await p.until(`/Vault created|d-fail/.test(document.querySelector('#o-log').innerHTML)`, 60000) && /Vault created/.test(await p.eval(text('#o-log'))), 'Vault created by the program owner in one approval', await p.eval(text('#o-log')))
    await p.eval(`document.querySelector('#o-amount').value='1.000000101';document.querySelector('#o-deposit').click()`)
    ok(await p.until(`/Deposited/.test(document.querySelector('#o-log').textContent)`, 60000), 'Deposit of 1.000000101 SOL sent to the vault')
    await p.until(`!document.querySelector('#o-distribute').disabled`)
    await p.eval(`document.querySelector('#o-distribute').click()`)
    ok(await p.until(`/Paid /.test(document.querySelector('#o-log').textContent)`, 60000), 'Distribute ran from the studio', await p.eval(text('#o-log')))
    const after = {community: await bal(community), creator: await bal(creator)}
    ok(after.community - before.community === 200000020 && after.creator - before.creator === 800000081, `On-chain balances: community +${after.community - before.community}, creator +${after.creator - before.creator}`)
    await p.until(`!document.querySelector('#o-distribute').disabled`)
    await p.eval(`document.querySelector('#o-distribute').click()`)
    ok(await p.until(`/nothing to distribute/.test(document.querySelector('#o-log').textContent)`, 60000), 'A second Distribute explains there is nothing to pay and moves nothing')
    await p.eval(`document.querySelector('#sol-operate').scrollIntoView({block:'start',behavior:'instant'});window.scrollBy({top:-90,behavior:'instant'});1`); await sleep(200)
    await p.shot('desktop-vault')
    const verifyRes = await p.eval(`fetch('/api/verify',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({cluster:'local',program:'${receipt?.program}',png:(()=>{const d=document.querySelector('#drawing').toDataURL('image/png').split(',')[1];return d})(),recipients:['${community}','${creator}']})}).then(r=>r.json())`)
    ok(verifyRes.status === 'match', 'Independent rebuild through the service also reports a match')

    console.log('== 10. Daily pay: sign and submit the painting, then the public wall')
    await p.go(BASE + '/#studio/guided')
    ok(await p.until(`/SOL today/.test(document.querySelector('#dp-pool').textContent)`), 'Daily pay card shows today’s pool from the service')
    ok(await p.until(`/Yes/.test(document.querySelector('#dp-works')?.textContent??'')`, 15000), 'Before any wallet: the card says the painting works on Solana')
    ok(/Yes/.test(await p.eval(text('#dp-new'))), 'Before any wallet: the card says the painting is new today')
    await p.eval(`[...document.querySelectorAll('#dp-wallets .d-wallet-btn')].find(b=>/Test Wallet/.test(b.textContent)).click()`)
    await p.until(`!document.querySelector('#dp-submit').disabled`)
    await p.eval(`document.querySelector('#dp-submit').click()`)
    ok(await p.until(`/Submitted for|Not submitted|already|before/.test(document.querySelector('#dp-result').textContent)`, 30000) && /Submitted for/.test(await p.eval(text('#dp-result'))), 'Painting signed by the wallet (message only, no transaction) and accepted', await p.eval(text('#dp-result')))
    await p.eval(`document.querySelector('.daily-panel').scrollIntoView({block:'center',behavior:'instant'});1`); await sleep(200)
    await p.shot('desktop-daily-pay')
    await p.until(`!document.querySelector('#dp-submit').disabled`)
    await p.eval(`document.querySelector('#dp-submit').click()`)
    ok(await p.until(`/already submitted/.test(document.querySelector('#dp-result').textContent)`, 30000), 'A second painting the same day is refused with a plain reason')
    await p.go(BASE + '/#studio/guided')
    ok(await p.until(`/Already painted/.test(document.querySelector('#dp-new')?.textContent??'')`, 15000), 'After submitting, the check says the same program is already painted')
    await p.go(BASE + '/#studio/blank')
    ok(await p.until(`/No/.test(document.querySelector('#dp-works')?.textContent??'')`, 15000), 'A blank canvas does not work on Solana, so no wallet is offered for it')
    await p.go(BASE + '/#paid')
    ok(await p.until(`document.querySelector('#paid-stats').children.length===3||!!document.querySelector('.paid-empty')`, 10000), 'The paid wall renders from the service')
    ok(await p.until(`/\\d\\d:\\d\\d:\\d\\d/.test(document.querySelector('#paid-countdown')?.textContent??'')`, 10000), 'Today’s board counts down to the payout')
    // The service's data folder (from PIET_REWARDS_CONFIG) names the painting just submitted.
    let sha = ''
    try {
      const cfg = JSON.parse(readFileSync(process.env.PIET_REWARDS_CONFIG, 'utf8'))
      sha = readFileSync(cfg.dataDir + '/submissions.jsonl', 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(x => x.wallet === walletAddress).at(-1)?.pngSha256 ?? ''
    } catch {}
    if (!process.env.PIET_REWARDS_CONFIG) console.log('  skip share card: set PIET_REWARDS_CONFIG to the service\'s config to check it')
    else if (sha) {
      await p.go(BASE + '/#paid/' + sha)
      ok(await p.until(`document.querySelector('#pc-out')?.textContent==='20\\n80'`, 10000), 'Share card runs the painting: 20 / 80 at 100')
      const svg = await p.eval(`fetch('/api/rewards/card/${sha}.svg').then(r=>r.status+' '+r.headers.get('content-type'))`)
      ok(/^200 image\/svg/.test(svg), 'Share image is served as SVG', svg)
      await p.shot('desktop-share-card')
    } else ok(false, 'Share card: could not find the submitted painting')
    await sleep(300); await p.shot('desktop-paid-wall')
  }

  console.log('== 11. Home page: the page is the program')
  await p.size(1440, 900)
  await p.go(BASE + '/#home'); await sleep(600)
  ok(await p.until(`/This strip is a program/.test(document.querySelector('.strip-tag')?.textContent ?? '')`), 'Hero strip is labelled as a program')
  ok(await p.until(`/PIET/.test(document.querySelector('.strip-tag .t-out')?.textContent ?? '')`, 12000), 'Hero strip runs and prints PIET')
  await p.eval(`document.querySelector('#loops').scrollIntoView({block:'start',behavior:'instant'});1`)
  ok(await p.until(`document.querySelector('#loop-out').children.length>=2`, 12000), 'Loop card counts down live')
  await p.eval(`(()=>{const s=document.querySelector('.loop-stage'),r=s.getBoundingClientRect();s.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:r.left+r.width*1.5/8,clientY:r.top+r.height*.5/6}));return 1})()`)
  ok(/^Now it /.test(await p.eval(text('.loop-hint span'))), 'Repainting a loop pixel re-runs the program and says what changed', await p.eval(text('.loop-hint span')))
  await p.eval(`document.querySelector('.loop-hint button').click();1`)
  await p.eval(`document.querySelector('#yours').scrollIntoView({block:'start',behavior:'instant'});1`)
  await p.until(`/Checked/.test(document.querySelector('#name-meta').textContent)`, 15000)
  await p.eval(`(()=>{const i=document.querySelector('#name-in');i.value='Hi, wall!';document.querySelector('#name-form').requestSubmit();return 1})()`)
  ok(await p.until(`/^Checked: prints “Hi, wall!” in \\d+ steps$/.test(document.querySelector('#name-meta').textContent)`, 15000), 'Name maker paints, runs and checks “Hi, wall!”', await p.eval(text('#name-meta')))
  ok(await p.eval(`document.querySelector('#name-out').textContent`) === 'Hi, wall!', 'Name picture printed exactly the text')
  ok(await p.until(`!document.querySelector('#name-hang').hidden`), 'Hang on the wall is offered when the service is running')
  await p.eval(`document.querySelector('#name-hang').click();1`)
  ok(await p.until(`/wall/.test(document.querySelector('#name-meta').textContent) && !/Could not/.test(document.querySelector('#name-meta').textContent)`), 'Name picture hung on the wall', await p.eval(text('#name-meta')))
  await p.eval(`document.querySelector('#wall').scrollIntoView({block:'start',behavior:'instant'});1`)
  ok(await p.until(`[...document.querySelectorAll('.wall-tile b')].some(b=>b.textContent==='“Hi, wall!”')`, 12000), 'The wall shows it, run in the browser')
  await p.shot('desktop-wall')
  ok(await p.until(`!!document.querySelector('#live-now-label')?.textContent`), 'Solana is painting section is present')
  await p.eval(`document.querySelector('.site-foot').scrollIntoView({block:'end',behavior:'instant'});1`)
  ok(await p.until(`Number(document.querySelector('.halt-n')?.textContent.replace(/,/g,''))>0`), 'Footer counts the real interpreter steps run on the page')
  await p.go(BASE + '/#studio/guided'); await sleep(800)
  ok(await p.until(`!document.querySelector('#hang').hidden`), 'Studio offers Hang on the wall with the service running')

  // The 409 is the deliberate second submission in section 10; 127.0.0.1:9 is the deliberately unreachable RPC in section 8b.
  const errs = [...p.errors, ...qErrors].filter(e => !/favicon/.test(e) && !/409 \(Conflict\) .*\/api\/rewards\/submit/.test(e) && !/127\.0\.0\.1:9\//.test(e))
  ok(errs.length === 0, 'No console errors or exceptions', errs.join(' | '))
} catch (e) {
  ok(false, 'Browser check crashed', e.stack)
} finally {
  chrome.kill()
  await sleep(500)
  try { rmSync(profile, {recursive: true, force: true}) } catch {}
}
const failed = results.filter(r => !r.pass).length
console.log(`\n${results.length - failed} of ${results.length} browser checks passed. Screenshots: ${SHOTS}`)
if (failed) process.exitCode = 1
