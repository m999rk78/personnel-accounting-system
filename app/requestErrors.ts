/** A deliberately authored validation/access message that may be shown to a user. */
export class PublicRequestError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status = 400, code = "INVALID_REQUEST") {
    super(message);
    this.name = "PublicRequestError";
    this.status = status;
    this.code = code;
  }
}
