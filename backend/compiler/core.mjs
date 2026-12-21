// Browser-safe compiler front end: trace + lower a decoded image and report
// whether it fits the Solana subset. Shared byte-for-byte with dist/compiler/.
import {trace, actionText} from './trace.mjs'
import {lower, evaluate} from './lower.mjs'
import {CompileError} from './errors.mjs'
export {evaluate, CompileError}

export const COMPILER_VERSION = '0.1.0'

/**
 * image: {width, height, pixels} with palette indices 0-19.
 * Returns {ok: true, actions, steps, ir} or {ok: false, error: {code, message, at, step}, actions, steps}.
 */
export function check(image) {
  let t
  try {
    t = trace(image)
    const ir = lower(t)
    return {ok: true, actions: t.steps.map(actionText), steps: t.steps, ir, outputs: ir.numberOutputs}
  } catch (e) {
    if (!(e instanceof CompileError)) throw e
    // Re-run the trace up to the failure point for context where possible.
    let steps = t?.steps ?? []
    return {ok: false, error: {code: e.code, message: e.message, at: e.at, step: e.detail?.step ?? null}, actions: steps.map(actionText), steps}
  }
}
