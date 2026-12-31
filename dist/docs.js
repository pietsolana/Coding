import {PALETTE,NAMES,OPS} from './piet.js'
import {$,icon} from './common.js'

const GITHUB='https://github.com/pietsolana/Coding'

const pages={
  start:{label:'Quick start',title:'Your first program.',body:`
    <p class="intro">Piet is a programming language invented by David Morgan-Mar. The source code is a picture. Each change of colour tells the computer what to do next.</p>
    <div class="doc-fig"><img src="art/piet.png" alt="The fee splitter in its original Piet colours"><p>This 16 × 16 PNG takes a number and divides it between two recipients. The studio shows the community amount first, then the creator amount.</p></div>
    <h2>Run the logo</h2>
    <ol><li>Open the fee splitter in the studio. Set <strong>Input</strong> to <code>100</code> and press <strong>Run</strong>. The output is <code>20</code> and <code>80</code>.</li>
    <li>Select <strong>Magenta</strong> in the middle row of the palette. With the pencil, colour the light magenta pixel at <code>x 8, y 2</code>. Coordinates start at zero in the upper-left corner.</li>
    <li>Press <strong>Run</strong> again. The result is now <code>25</code> and <code>75</code>. Select <strong>Step</strong> to follow the instructions one by one.</li></ol>
    <h2>Why it works</h2>
    <p>Five light magenta pixels form one block. As Piet leaves it, a <strong>Push</strong> instruction stores the block’s size. The next instruction divides the input by that number. Shrinking the block changes the divisor from five to four.</p>
    <p>This program calculates numbers in your browser. The <a href="#solana">Solana roadmap</a> explains our plans for onchain programs.</p>
    <h2>On the home page</h2>
    <p>Everything that moves on the home page is the interpreter running a real picture. The bottom of the rainbow under the headline is a two-row program that prints PIET. <strong>Pictures that go round</strong> runs a loop; click a pixel to repaint it and see how the program changes. <strong>Your name, as a program</strong> paints a picture that prints what you type and checks it before you can keep it. <strong>Solana is painting</strong> adds one square for every Solana mainnet slot, read from a public node, and runs each finished picture.</p>
    <a class="btn primary" href="#studio/p">${icon('pen')}Open fee splitter</a>`},
  studio:{label:'Studio tools',title:'Using the studio.',body:`
    <p class="intro">Choose a gallery program from the menu, import a Piet PNG or use the plus button to start with a blank 16 × 16 canvas.</p>
    <h2>Draw</h2>
    <p>Select one of Piet’s 20 colours. The pencil paints individual cells or a line when dragged. The paint bucket fills connected cells of the same colour. Use the eyedropper to sample a colour. The eraser paints black, which blocks movement.</p>
    <p>Hover to see coordinates. With the canvas focused, use the arrow keys to move and the space bar to paint. You can hide the grid at any time. It never appears in the saved PNG.</p>
    <h2>Run or step</h2>
    <p><strong>Run</strong> starts over and reads the input you entered. Separate multiple numbers with spaces. Character input reads one Unicode character at a time, including spaces.</p>
    <p><strong>Step</strong> executes one transition and highlights the current pixel. The stack shows the eight most recent values with the top on the right. After the program stops, another step restarts it.</p>
    <h2>Save your work</h2>
    <p>Use <strong>Save PNG</strong> before refreshing or closing the tab. Each example keeps its edits while you move around this page. Undo and redo retain up to 80 paint operations per drawing. Reset restores the original artwork.</p>
    <p>Open a PNG or drop it onto the canvas. Files must be opaque, up to 64 × 64 pixels and 2 MB, using only <a href="#docs/colours">Piet colours</a>. Each pixel represents one cell. The 3D sculptures are illustrations of the programs.</p>
    <h2>Hang it on the wall</h2>
    <p>When the Piet service is running, <strong>Hang on the wall</strong> puts your painting on the public wall on the home page. The service runs it with the same interpreter and shows what it prints. Each picture is hung once; the same pixels are not hung again. The wall shows no names or wallets except a shortened address for Daily pay entries.</p>
    <h2>Keyboard shortcuts</h2>
    <p>Use <kbd>Ctrl</kbd> or <kbd>⌘</kbd> with <kbd>Enter</kbd> to run, <kbd>S</kbd> to save, <kbd>Z</kbd> to undo, and <kbd>Shift</kbd> + <kbd>Z</kbd> to redo.</p>
    <a class="btn primary" href="#studio">${icon('brush')}Return to studio</a>`},
  colours:{label:'Colour reference',title:'Reading colour.',body:`
    <p class="intro">Instructions come from the change between two blocks. Compare their hues and shades to find the operation.</p>
    <div class="palette-guide">${[0,3,6,9,12,15,1,4,7,10,13,16,2,5,8,11,14,17,18,19].map(i=>`<div><i style="--colour:${PALETTE[i]}" title="${NAMES[i]}" role="img" aria-label="${NAMES[i]}"></i><span>${PALETTE[i]}</span></div>`).join('')}</div>
    <p>Count forward through red, yellow, green, cyan, blue and magenta. After magenta, start again with red. Shades cycle from light to normal to dark and back to light.</p>
    <h2>Instruction table</h2>
    <p>For example, red to dark red advances one shade. That pushes the size of the red block onto the stack.</p>
    <div class="table-scroll"><table><thead><tr><th>Hue steps</th><th>Same shade</th><th>+1 shade</th><th>+2 shades</th></tr></thead><tbody>
    ${[0,1,2,3,4,5].map(i=>`<tr><th>${i}</th><td>${i===0?'Same block':OPS[i*3]}</td><td>${OPS[i*3+1]}</td><td>${OPS[i*3+2]}</td></tr>`).join('')}
    </tbody></table></div>
    <h2>Following the path</h2>
    <p>A block groups pixels of the same colour that meet along an edge. Diagonal contact doesn’t count. The interpreter starts in the upper-left corner, facing right. It looks for the furthest edge in that direction, preferring the left side relative to travel.</p>
    <p>Black blocks and image boundaries stop a move. The interpreter alternates between switching sides and turning clockwise. When all eight exits fail, it stops. White is a sliding path. Crossing it executes no colour instruction.</p>
    <p>For the full command definitions see <a href="https://www.dangermouse.net/esoteric/piet.html" target="_blank" rel="noopener">David Morgan-Mar’s Piet specification</a>.</p>`},
  limits:{label:'Runtime limits',title:'Browser runtime.',body:`
    <p class="intro">The studio runs the 17 Piet instructions locally. It reads a PNG and displays the output and stack. No wallet is needed.</p>
    <h2>Arithmetic</h2>
    <p>Values are signed integers. Division rounds down. Modulo follows the same rule. Operations that lack enough values, divide by zero or have an invalid roll depth leave the stack unchanged.</p>
    <h2>Stopping conditions</h2>
    <p>A program ends when it has no exit or repeats a path inside white. The interpreter reports a stop when an input is missing, a character code is invalid or a resource limit is reached.</p>
    <p>Each run allows 10,000 transitions, 100,000 white-cell visits, 2,048 stack entries and numbers with magnitudes below 2¹⁰²⁴. Input is limited to 512 characters and output stops at 8,192 UTF-16 units.</p>
    <h2>Solana</h2>
    <p>The browser runs every Piet program. Almost all of them also compile for Solana, including loops; the on-chain limits are a little tighter. <a href="#docs/solana">Solana compiler</a> explains which programs fit.</p>`},
  solana:{label:'Solana compiler',title:'From PNG to Solana.',body:`
    <p class="intro">The compiler reads the pixels of a PNG and produces a Solana program that does the same calculation. It is a developer preview. You can deploy from the studio with your own wallet. Programs and settlement have been tested on a private local validator, not yet on mainnet.</p>
    <h2>What compiles</h2>
    <p>All 17 Piet commands, including loops, Pointer, Switch, Roll, several inputs and characters. A picture whose path never depends on its input compiles to a short fixed list of operations: the fee splitter is 720 bytes and uses 124 compute units. Any other picture compiles to a small state machine that follows exactly the same rules as the interpreter on this site. The studio checks this as you paint and says why a picture does not fit.</p>
    <p>A program takes up to 16 whole numbers from 0 to 18,446,744,073,709,551,615; Read character takes one of them as a character code. It returns each printed number in order. On Solana a program can hold 64 values on its stack and run 10,000 steps, about 55 compute units each. A result that would be negative or too large, a full stack or the step limit stops the transaction instead of giving a wrong answer.</p>
    <p>A program that can never finish, such as a loop with no way out, does not compile. A fee split must print the same number of payouts every time; a picture whose count depends on its input runs as a calculator only.</p>
    <h2>Check what you painted</h2>
    <p>In the studio, <strong>Solana</strong> shows two separate results: what the browser printed and whether the compiler accepts the picture. With the compiler service running (<code>npm run backend:serve</code>), <strong>Compile PNG</strong> and <strong>Build program</strong> use the exact pixels on the canvas. Editing the picture clears those results.</p>
    <h2>Verify a deployed program</h2>
    <p>Enter an address and choose a network. The service rebuilds the program from your PNG with the recorded toolchain and compares it byte for byte with the executable at that address. You get one of three answers: <strong>match</strong>, <strong>mismatch</strong> or <strong>unavailable</strong> when there is no program to read. A matching calculator verifies the rule only. For a settlement program, the recipients are compiled in, so a match also verifies them.</p>
    <h2>Deploy with your wallet</h2>
    <p>In the studio, open <strong>Deploy with your wallet</strong>. Choose a fee split or a calculator, enter one wallet address for each printed number, pick a network and connect a Solana wallet such as Phantom. The compiler service builds the program from the exact pixels on the canvas. Your wallet approves two transactions: one to upload the program and one to create it. The studio then reads the program back and checks it byte for byte.</p>
    <p>The program address is new and yours. A fee split is <strong>permanent</strong> by default: nobody, including you, can ever change where its money goes. If you choose upgradeable instead, only your wallet can change or close it. Piet keeps no key to your program, your vault or your funds. Download the PNG and the receipt: with them anyone can rebuild the program and compare it with the address.</p>
    <h2>Fees and payouts</h2>
    <p>A fee split pays from a <strong>vault</strong>: an empty account owned by your program. Fees arrive as ordinary SOL transfers to the vault address, from any wallet or app. <strong>Distribute</strong> can be pressed by anyone, for the network fee. The program takes everything above the vault's small rent reserve, runs the picture's rule, checks that the payouts add up to exactly that amount and pays the wallets compiled into it. It cannot pay anyone else. Nothing distributes automatically: someone has to press Distribute.</p>
    <p>A recipient wallet must already hold a little SOL to receive very small payouts. Fee splits pay native SOL. Tokens are not supported yet.</p>
    <a class="btn primary" href="#studio/guided">${icon('pen')}Try the guided split</a>`},
  verifying:{label:'How we verify',title:'How we verify.',body:`
    <p class="intro">Anyone can check our work without trusting us. The tests run on any computer, the build tools are pinned, and a deployed program can be compared byte for byte with a fresh build of its PNG.</p>
    <h2>Run the tests</h2>
    <p>With Node.js 24, from a copy of the <a href="${GITHUB}" target="_blank" rel="noopener">source on GitHub</a>:</p>
    <pre class="doc-code">npm ci --offline --ignore-scripts --no-audit --no-fund
npm test</pre>
    <p>This runs the website and compiler tests, including thousands of random programs and pixel edits compared with the browser interpreter.</p>
    <h2>Build with the pinned toolchain</h2>
    <p>Programs are built with fixed tool versions, recorded in <code>backend/toolchain.env</code>. The build script refuses any other version.</p>
    <table><tr><th>Tool</th><th>Version</th></tr><tr><td>Solana CLI</td><td>4.1.2</td></tr><tr><td>cargo-build-sbf</td><td>4.1.0</td></tr><tr><td>Platform tools</td><td>v1.57</td></tr><tr><td>sBPF</td><td>v3</td></tr></table>
    <pre class="doc-code">node backend/cli.mjs compile dist/art/piet.png --out out/piet
bash backend/scripts/build-sbf.sh out/piet/program out/piet/build</pre>
    <p>The build runs on Linux or WSL. Two clean builds of the same PNG give identical bytes, so your build should match ours.</p>
    <h2>Compare with an address</h2>
    <pre class="doc-code">node backend/deploy/piet-deploy.mjs verify --url &lt;rpc&gt; --program &lt;address&gt; --png &lt;png&gt; [--recipients &lt;a,b&gt;]</pre>
    <p>It rebuilds the program from the PNG and compares it with the executable at the address. The <a href="#verify">Verify</a> page does the same through the compiler service, and reads any program address directly from the network without one.</p>
    <h2>What the answers mean</h2>
    <table><tr><th>Answer</th><th>Meaning</th></tr>
    <tr><td><strong>match</strong></td><td>The executable at the address is byte for byte what this PNG compiles to.</td></tr>
    <tr><td><strong>mismatch</strong></td><td>A program exists, but it is not what this PNG compiles to.</td></tr>
    <tr><td><strong>unavailable</strong></td><td>No evidence could be read: no program at the address, the network could not be reached, or the toolchain was not available. It is never treated as a match.</td></tr></table>
    <h2>What a match does not prove</h2>
    <ul class="doc-list"><li>A calculator match verifies the rule only. A settlement match also verifies its recipients, because they are compiled in.</li>
    <li>If the program can still be upgraded, its owner can change it later. Only a permanent program stays as verified.</li>
    <li>It does not show who deployed the program, how much a vault holds or whether anyone will press Distribute.</li>
    <li>It does not review the compiler, the toolchain or the Solana runtime. That is what tests and outside reviews are for.</li>
    <li>It says nothing about any token or about claims made elsewhere.</li></ul>
    <a class="btn primary" href="#verify">${icon('sol')}Check a program</a>`},
  assistants:{label:'AI assistants',title:'AI assistants.',body:`
    <p class="intro">AI assistants and agents can read, run and check Piet pictures through a local MCP server. It is a developer preview and runs only on your own computer.</p>
    <h2>Set up</h2>
    <p>From a copy of the <a href="${GITHUB}" target="_blank" rel="noopener">source on GitHub</a>, after <code>npm ci</code>, add the server to any assistant that supports MCP. For example:</p>
    <pre class="doc-code">claude mcp add piet -- node backend/mcp/server.mjs</pre>
    <p>Other clients take the same command: <code>node backend/mcp/server.mjs</code>, which talks over standard input and output.</p>
    <h2>Tools</h2>
    <table><tr><th>Tool</th><th>What it does</th></tr>
    <tr><td><code>inspect_png</code></td><td>Reads a PNG and describes its colour blocks and instructions.</td></tr>
    <tr><td><code>run_png</code></td><td>Runs a PNG with an input and returns the output and steps.</td></tr>
    <tr><td><code>compile_png</code></td><td>Checks whether a PNG fits the Solana compiler and returns its rule, or the reason and pixel that stop it.</td></tr>
    <tr><td><code>is_new</code></td><td>Says whether a painting's program would count as new for Daily pay today.</td></tr>
    <tr><td><code>verify_program</code></td><td>Reads a program address: who can change it (or Permanent), its size and fingerprint. With a PNG, also says match, mismatch or unavailable.</td></tr>
    <tr><td><code>explain_error</code></td><td>Turns a failed transaction’s error code into the name of the Piet program fault that caused it, from a log or a transaction signature.</td></tr></table>
    <h2>Read-only</h2>
    <p>The server never signs, never sends transactions and never asks for keys or seed phrases. Deploying and paying out stay in your own wallet, where you approve each step.</p>`}
}
export function openDocs(id){
  if(!Object.hasOwn(pages,id))id='start'
  const page=pages[id]
  $('#docs').innerHTML=`<div class="wrap doc-wrap">
  <aside><div class="kicker">${icon('book')} Docs</div><nav class="doc-nav" aria-label="Piet documentation">
  ${Object.entries(pages).map(([key,t])=>`<a href="#docs/${key}" ${key===id?'aria-current="page"':''}>${t.label}</a>`).join('')}<a class="doc-gh" href="${GITHUB}" target="_blank" rel="noopener">GitHub</a></nav></aside>
  <article class="doc-copy"><h1>${page.title}</h1>${page.body}</article></div>`
}
