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

/** The `soloist` executable was not found (`@xtandard/xoloist/daemon`). */
export class SoloistNotFoundError extends SoloistError {
  override name = "SoloistNotFoundError";
}

/** Soloist has no API key in its data directory and none was passed (`soloist setup-api-key`). */
export class SoloistApiKeyMissingError extends SoloistError {
  override name = "SoloistApiKeyMissingError";
}

/** Another Soloist is already running with this data directory. */
export class SoloistAlreadyRunningError extends SoloistError {
  override name = "SoloistAlreadyRunningError";
  constructor(
    message: string,
    /** The running daemon's pid, when known. */
    readonly pid: number | undefined,
  ) {
    super(message);
  }
}

/** The `soloist` process exited unexpectedly or with a failure code. */
export class SoloistProcessError extends SoloistError {
  override name = "SoloistProcessError";
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly signal: string | null,
    /** The last lines Soloist printed (stdout and stderr). */
    readonly output: readonly string[],
  ) {
    super(message);
  }
}

/** The Soloist build expired (exit code 10): builds expire 90 days after their build date. */
export class SoloistExpiredError extends SoloistProcessError {
  override name = "SoloistExpiredError";
}
