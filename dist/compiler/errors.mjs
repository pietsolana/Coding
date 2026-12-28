/** A compile-time diagnostic with a stable code and optional source coordinates. */
export class CompileError extends Error {
  constructor(code, message, at = null, detail = undefined) {
    super(at ? `${message} At codel (${at.x}, ${at.y}).` : message)
    this.name = 'CompileError'
    this.code = code
    this.at = at
    if (detail !== undefined) this.detail = detail
  }
}
