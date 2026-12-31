// Read-only Solana JSON-RPC client for the MCP server. Only methods that read
// chain state are allowed; anything else (sendTransaction, requestAirdrop,
// simulateTransaction, ...) is refused before a request is made.

export const READ_METHODS = Object.freeze(new Set([
  'getAccountInfo', 'getMultipleAccounts', 'getGenesisHash', 'getTransaction', 'getSlot',
  'getVersion', 'getHealth', 'getSignatureStatuses', 'getBalance',
]))

export const CLUSTERS = Object.freeze({
  'mainnet-beta': 'https://api.mainnet-beta.solana.com',
  mainnet: 'https://api.mainnet-beta.solana.com',
  devnet: 'https://api.devnet.solana.com',
  testnet: 'https://api.testnet.solana.com',
  localnet: 'http://127.0.0.1:8899',
})

/** Accepts an http(s) URL or a cluster name. Throws on anything else. */
export function rpcUrl(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('rpc is required: an http(s) RPC URL or one of ' + Object.keys(CLUSTERS).join(', ') + '.')
  const v = value.trim()
  if (CLUSTERS[v]) return CLUSTERS[v]
  let u
  try { u = new URL(v) } catch { throw new Error(`rpc "${v}" is not a URL or a cluster name.`) }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('rpc must use http or https.')
  return u.toString()
}

export class ReadOnlyRpc {
  constructor(url, {timeoutMs = 20000} = {}) { this.url = rpcUrl(url); this.id = 0; this.timeoutMs = timeoutMs }
  async call(method, params = []) {
    if (!READ_METHODS.has(method)) throw new Error(`RPC method ${method} is not allowed: this server is read-only.`)
    let res
    try {
      res = await fetch(this.url, {method: 'POST', headers: {'content-type': 'application/json'},
        body: JSON.stringify({jsonrpc: '2.0', id: ++this.id, method, params}), signal: AbortSignal.timeout(this.timeoutMs)})
    } catch (e) { throw new Error(`Could not reach ${this.url}: ${e.cause?.message ?? e.message}`) }
    let body
    try { body = await res.json() } catch { throw new Error(`${method}: ${this.url} answered HTTP ${res.status} without JSON.`) }
    if (body.error) { const e = new Error(`${method}: ${body.error.message}`); e.rpc = body.error; throw e }
    return body.result
  }
}
