/** Base class for every error this library throws. */
export class SoloistError extends Error {
  override name = "SoloistError";
}

/** The daemon answered a command with an `error` event (e.g. "command requires authentication"). */
export class SoloistServerError extends SoloistError {
  override name = "SoloistServerError";
  constructor(
    message: string,
    /** The command that was rejected. */
    readonly command: string,
  ) {
    super(message);
  }
}

/** The daemon did not answer a command in time. */
export class SoloistTimeoutError extends SoloistError {
  override name = "SoloistTimeoutError";
  constructor(
    readonly command: string,
    readonly timeoutMs: number,
  ) {
    super(`Soloist did not answer "${command}" within ${timeoutMs} ms`);
  }
}

/** The connection could not be opened, or closed while a command was pending. */
export class SoloistConnectionError extends SoloistError {
  override name = "SoloistConnectionError";
}
