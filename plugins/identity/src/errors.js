export class IdentityError extends Error {
  constructor(code, status) {
    super(code)
    this.name = 'IdentityError'
    this.code = code
    this.status = status
  }
}
