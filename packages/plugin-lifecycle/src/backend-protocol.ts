/**
 * The backend wire protocol: the envelope both sides speak.
 *
 * Each side states its own version and rejects a line that declares another
 * one; a mismatch means one of the two processes is not the build the other
 * expects, which the files on disk cannot reveal.
 */
export const PROTOCOL_VERSION = 1;

/**
 * One line is one message. A backend that writes more than this without a
 * newline is refused instead of buffered: a broken plugin must not be able to
 * grow the client until it swaps.
 *
 * The bound is a literal: 1 MiB of result plus 64 KiB of framing headroom, so
 * a result exactly at the payload cap still fits on one line.
 */
export const MAX_LINE_CHARS = 1_114_112;

export interface ServiceMessage {
  readonly v?: number;
  readonly id?: number | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly data?: unknown;
  };
}

/**
 * A failure the backend reported, with the protocol's `code` kept as a field.
 *
 * The code is the part a caller branches on, so folding it into the message
 * (`"felyrics.media/open-failed: cannot open ..."`) would leave every backend failure
 * indistinguishable from a crash by the time it reaches the renderer.
 *
 * The vocabulary belongs to the backend (`felyrics.media/open-failed`,
 * `protocol/unknown-method`, `protocol/bad-request`, `core/internal`), which is why
 * this is not a `ToolchainError`: a closed union cannot enumerate codes that a
 * new service method may invent, and a backend release must not need one.
 */
export class BackendError extends Error {
  readonly code: string;
  /** Extra context an error may carry; kept optional so a bare message still works. */
  readonly data?: unknown;

  constructor(code: string, message: string, data?: unknown) {
    super(message);
    this.name = 'BackendError';
    this.code = code;

    if (data !== undefined) {
      this.data = data;
    }
  }
}
