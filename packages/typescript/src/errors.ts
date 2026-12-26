import type { Delivery, Diagnostics, ErrorCode as ServiceErrorCode, ProxyReason, TransportError } from './generated/wire.js';

/** A code of the service, or one of the situations only the client can see. */
export type ErrorCode =
  | ServiceErrorCode
  /** No usable answer from the ja3proxy service itself. */
  | 'SERVICE_UNREACHABLE'
  /** The connection to the service broke before the terminal frame. */
  | 'SERVICE_DISCONNECTED'
  /** The service answered with something that is not its protocol. */
  | 'SERVICE_PROTOCOL_ERROR'
  /** The request body supplied by the caller failed while it was sent. */
  | 'UPLOAD_FAILED'
  /** The service lost the cookies of a managed session. */
  | 'SESSION_LOST'
  /** The session or its client was closed. */
  | 'SESSION_CLOSED';

/** Whether the request reached the target: `no` is proven, `yes` means a response started. */
export type Sent = 'no' | 'maybe' | 'yes';

/** Who has to act: the ja3proxy service, the proxy, the target, or the calling code. */
export type ErrorSource = 'service' | 'proxy' | 'target' | 'caller';

export interface Ja3ProxyErrorOptions {
  code: ErrorCode;
  sent: Sent;
  source: ErrorSource;
  message?: string | undefined;
  proxyReason?: ProxyReason | undefined;
  diagnostics?: Diagnostics | undefined;
  cause?: unknown;
}

const messages: Record<ErrorCode, string> = {
  UNAUTHORIZED: 'The ja3proxy service rejected the token.',
  INVALID_REQUEST: 'The request is invalid.',
  UNSUPPORTED_CAPABILITY: 'The service does not support this request or response.',
  INVALID_PROFILE: 'The service does not know this browser profile.',
  EGRESS_REQUIRED: 'The request names no egress.',
  SSRF_BLOCKED: 'The service refuses to connect to this address.',
  BODY_TOO_LARGE: 'The body exceeds the size limit.',
  BUSY: 'The service has no free capacity.',
  TIMEOUT: 'The request timed out.',
  CANCELLED: 'The request was cancelled.',
  DNS_ERROR: 'The host name of the target could not be resolved.',
  PROXY_ERROR: 'The proxy did not open a connection.',
  TLS_ERROR: 'The TLS handshake failed.',
  CONNECT_ERROR: 'The connection to the target failed.',
  PROTOCOL_ERROR: 'The exchange with the target broke off or was malformed.',
  CONTEXT_NOT_FOUND: 'The service no longer has the connection context of this session.',
  CONTEXT_CONFLICT: 'The request contradicts the session.',
  CONTEXT_LIMIT: 'The service holds too many connection contexts.',
  COOKIE_LIMIT: 'The cookies exceed the limits of the service.',
  DUPLICATE_REQUEST: 'The request ID was already used.',
  UNKNOWN: 'The service reported an internal error.',
  SERVICE_UNREACHABLE: 'The ja3proxy service is unreachable.',
  SERVICE_DISCONNECTED: 'The connection to the ja3proxy service broke before the exchange was complete.',
  SERVICE_PROTOCOL_ERROR: 'The ja3proxy service sent an invalid answer.',
  UPLOAD_FAILED: 'The request body failed while it was sent.',
  SESSION_LOST: 'The service lost the cookies of this session. Import a snapshot or open a new session.',
  SESSION_CLOSED: 'The session is closed.',
};

const proxyMessages: Record<ProxyReason, string> = {
  credentials_rejected: 'The proxy rejected the credentials.',
  target_refused: 'The proxy refused to connect to the target.',
  unreachable: 'The proxy is unreachable.',
  timed_out: 'The proxy did not answer in time.',
};

/**
 * The only error this package throws. Messages never contain tokens, proxy URLs or target URLs.
 */
export class Ja3ProxyError extends Error {
  override readonly name = 'Ja3ProxyError';
  readonly code: ErrorCode;
  /** `no`: safe to send again. `maybe` and `yes`: a repeated write can take effect twice. */
  readonly sent: Sent;
  readonly source: ErrorSource;
  /** Why the proxy failed. Only with `PROXY_ERROR`, and only if the service knows it. */
  readonly proxyReason: ProxyReason | undefined;
  /** What the service measured, if the failure came with diagnostics. */
  readonly diagnostics: Diagnostics | undefined;

  constructor(options: Ja3ProxyErrorOptions) {
    const { code, proxyReason, cause } = options;
    super(
      options.message ?? (proxyReason ? proxyMessages[proxyReason] : messages[code]),
      cause === undefined ? undefined : { cause },
    );
    this.code = code;
    this.sent = options.sent;
    this.source = options.source;
    this.proxyReason = proxyReason;
    this.diagnostics = options.diagnostics;
  }
}

export function isServiceErrorCode(value: unknown): value is ServiceErrorCode {
  return typeof value === 'string' && Object.hasOwn(messages, value)
    && !/^(SERVICE_|SESSION_|UPLOAD_)/.test(value);
}

/** A mistake in the calling code, found before anything left the process. */
export function invalid(message: string, cause?: unknown): Ja3ProxyError {
  return new Ja3ProxyError({ code: 'INVALID_REQUEST', sent: 'no', source: 'caller', message, cause });
}

export const sentBy: Record<Delivery, Sent> = { not_started: 'no', possibly_sent: 'maybe', response_started: 'yes' };

/** Translate an error of the service. `sent` applies if it came without diagnostics. */
export function fromService(error: TransportError, sent: Sent): Ja3ProxyError {
  const diagnostics = error.diagnostics ?? undefined;
  if (diagnostics) sent = sentBy[diagnostics.delivery];
  // The service also says INVALID_REQUEST when the target hangs up without an answer. Real
  // mistakes in a request are found before a connection is used.
  const code = error.code === 'INVALID_REQUEST' && sent !== 'no' ? 'PROTOCOL_ERROR' : error.code;
  return new Ja3ProxyError({
    code, sent, source: sourceOf(code, sent, diagnostics),
    proxyReason: error.proxyReason ?? undefined, diagnostics,
  });
}

function sourceOf(code: ServiceErrorCode, sent: Sent, diagnostics: Diagnostics | undefined): ErrorSource {
  switch (code) {
    case 'PROXY_ERROR':
      return 'proxy';
    case 'DNS_ERROR': case 'TLS_ERROR': case 'CONNECT_ERROR':
      return 'target';
    case 'UNAUTHORIZED': case 'BUSY': case 'CONTEXT_LIMIT': case 'CONTEXT_NOT_FOUND': case 'UNKNOWN':
    // Without an abort on this side, the service itself ended the request.
    case 'CANCELLED':
      return 'service';
    case 'TIMEOUT':
      return diagnostics && diagnostics.phase !== 'queued' && diagnostics.phase !== 'preparing' ? 'target' : 'service';
    default:
      // Invalid input is found before anything is sent; later it is about the response.
      return sent === 'no' ? 'caller' : 'target';
  }
}
