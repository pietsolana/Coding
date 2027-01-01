#!/usr/bin/env node
// Piet MCP server: lets AI assistants inspect, run, compile and verify Piet
// pictures. Model Context Protocol over stdio, newline-delimited JSON-RPC 2.0,
// no dependencies beyond this repository.
//
//   node backend/mcp/server.mjs
//   claude mcp add piet -- node backend/mcp/server.mjs
//
// Read-only: no tool signs, sends a transaction or reads a key file. Logs go
// to stderr; stdout carries protocol messages only.
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {TOOLS, PROMPTS, RESOURCES, ToolError, toolJson} from './tools.mjs'

export const SERVER_INFO = Object.freeze({name: 'piet', title: 'Piet', version: '0.1.0'})
export const SUPPORTED_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'])
export const DEFAULT_VERSION = '2025-06-18'

const INSTRUCTIONS = 'Piet makes pictures executable. Use inspect_png, run_png and compile_png on a Piet PNG (base64 or a .png path). ' +
  'is_new checks Daily Paint Pay novelty, verify_program reads a deployed program read-only, explain_error decodes failed transactions. ' +
  'paint_program paints a proven picture from a plain request (splits, text, countdowns, sums); explain_failure names the colour block behind a failure. ' +
  'Nothing here signs or sends transactions, and nothing asks for keys.'

const ERR = {parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603}

export function createServer({log = m => process.stderr.write(m + '\n')} = {}) {
  let protocolVersion = null
  const tools = new Map(TOOLS.map(t => [t.name, t]))
  const prompts = new Map(PROMPTS.map(p => [p.name, p]))
  const fail = (code, message, data) => { const e = new Error(message); e.rpcCode = code; e.data = data; throw e }

  const methods = {
    initialize(params) {
      const asked = params?.protocolVersion
      protocolVersion = SUPPORTED_VERSIONS.includes(asked) ? asked : DEFAULT_VERSION
      return {protocolVersion, capabilities: {tools: {listChanged: false}, prompts: {listChanged: false}, resources: {listChanged: false, subscribe: false}}, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS}
    },
    ping: () => ({}),
    'tools/list': () => ({tools: TOOLS.map(({run, ...t}) => t)}),
    async 'tools/call'(params) {
      const tool = tools.get(params?.name)
      if (!tool) fail(ERR.invalidParams, `Unknown tool: ${params?.name}`)
      const args = params.arguments ?? {}
      if (typeof args !== 'object' || Array.isArray(args)) fail(ERR.invalidParams, 'arguments must be an object')
      for (const k of tool.inputSchema.required ?? []) if (args[k] === undefined) return toolError(`Missing required argument: ${k}`)
      const unknown = Object.keys(args).filter(k => !(k in tool.inputSchema.properties))
      if (unknown.length) return toolError(`Unknown argument${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`)
      try {
        const result = JSON.parse(toolJson(await tool.run(args)))
        return {content: [{type: 'text', text: JSON.stringify(result, null, 2)}], structuredContent: result, isError: false}
      } catch (e) {
        if (e instanceof ToolError) return toolError(e.message, e.data)
        log(`[piet-mcp] ${tool.name} failed: ${e.stack ?? e.message}`)
        return toolError(`${tool.name} failed: ${e.message}`)
      }
    },
    'prompts/list': () => ({prompts: PROMPTS.map(({render, ...p}) => p)}),
    'prompts/get'(params) {
      const p = prompts.get(params?.name)
      if (!p) fail(ERR.invalidParams, `Unknown prompt: ${params?.name}`)
      const a = params.arguments ?? {}
      for (const arg of p.arguments) if (arg.required && !a[arg.name]) fail(ERR.invalidParams, `Missing prompt argument: ${arg.name}`)
      return {description: p.description, messages: [{role: 'user', content: {type: 'text', text: p.render(a)}}]}
    },
    'resources/list': () => ({resources: RESOURCES.map(({text, blob, ...r}) => r)}),
    'resources/templates/list': () => ({resourceTemplates: []}),
    'resources/read'(params) {
      const r = RESOURCES.find(x => x.uri === params?.uri)
      if (!r) fail(-32002, `Resource not found: ${params?.uri}`)
      return {contents: [{uri: r.uri, mimeType: r.mimeType, ...(r.blob ? {blob: r.blob()} : {text: r.text()})}]}
    },
  }

  function toolError(message, data) {
    const result = {error: message, ...(data ?? {})}
    return {content: [{type: 'text', text: message + (data ? '\n' + JSON.stringify(data, null, 2) : '')}], structuredContent: result, isError: true}
  }

  /** Handles one parsed message. Returns a response object, or null for notifications. */
  async function handle(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (msg && typeof msg === 'object' && ('result' in msg || 'error' in msg)) return null // a response to us; we send no requests
      return {jsonrpc: '2.0', id: msg?.id ?? null, error: {code: ERR.invalidRequest, message: 'Invalid JSON-RPC 2.0 request'}}
    }
    const isNotification = !('id' in msg)
    if (isNotification) return null // notifications/initialized, notifications/cancelled, ...
    const fn = Object.hasOwn(methods, msg.method) ? methods[msg.method] : null
    if (!fn) return {jsonrpc: '2.0', id: msg.id, error: {code: ERR.methodNotFound, message: `Method not found: ${msg.method}`}}
    try {
      return {jsonrpc: '2.0', id: msg.id, result: await fn(msg.params)}
    } catch (e) {
      if (!e.rpcCode) log(`[piet-mcp] ${msg.method}: ${e.stack ?? e.message}`)
      return {jsonrpc: '2.0', id: msg.id, error: {code: e.rpcCode ?? ERR.internal, message: e.message, ...(e.data ? {data: e.data} : {})}}
    }
  }

  /** Handles one line of input text. Returns the line to write, or null. */
  async function handleLine(line) {
    if (!line.trim()) return null
    let msg
    try { msg = JSON.parse(line) } catch { return JSON.stringify({jsonrpc: '2.0', id: null, error: {code: ERR.parse, message: 'Parse error'}}) }
    if (Array.isArray(msg)) {
      if (!msg.length) return JSON.stringify({jsonrpc: '2.0', id: null, error: {code: ERR.invalidRequest, message: 'Empty batch'}})
      const out = (await Promise.all(msg.map(handle))).filter(Boolean)
      return out.length ? JSON.stringify(out) : null
    }
    const out = await handle(msg)
    return out ? JSON.stringify(out) : null
  }

  return {handle, handleLine, get protocolVersion() { return protocolVersion }}
}

function main() {
  const server = createServer()
  const rl = createInterface({input: process.stdin, crlfDelay: Infinity})
  let pending = 0, closed = false
  const done = () => { if (closed && !pending) process.exit(0) }
  rl.on('line', line => {
    pending++
    server.handleLine(line).then(out => { if (out) process.stdout.write(out + '\n') })
      .catch(e => process.stderr.write(`[piet-mcp] ${e.stack ?? e.message}\n`))
      .finally(() => { pending--; done() })
  })
  rl.on('close', () => { closed = true; done() })
  process.stderr.write(`[piet-mcp] ${SERVER_INFO.name} ${SERVER_INFO.version} ready on stdio (read-only)\n`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main()
