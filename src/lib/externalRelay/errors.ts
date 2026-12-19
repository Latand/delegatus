export class ExternalRelayError extends Error {
  constructor(
    readonly code: string,
    readonly status = 0,
    readonly retryAfterSeconds: number | null = null,
    readonly payload?: unknown,
    /** The answer to an upload arrived while its body was still being
        produced, so the server answered without the whole request. */
    readonly beforeBodyEnd = false,
  ) {
    super(code);
  }
}
