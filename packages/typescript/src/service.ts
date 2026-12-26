import { Ja3ProxyError, fromService, invalid, type Sent } from './errors.js';
import { decodeJson } from './frames.js';
import { WireError, parseTransportError } from './wire.js';

const CONTROL_TIMEOUT_MS = 10_000;

export type HeadersInput = NonNullable<RequestInit['headers']>;

export interface ServiceOptions {
  url: string | URL;
  token: string;
  fetch?: typeof globalThis.fetch | undefined;
  headers?: HeadersInput | (() => HeadersInput) | undefined;
}

interface ServiceRequest {
  type?: string;
  body?: RequestInit['body'] | undefined;
  signal: AbortSignal;
}

/** Errors that prove the TCP connection to the service was never opened. */
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
/** These prove it only while connecting; an open connection can end with them, too. */
const UNREACHABLE = new Set(['EHOSTUNREACH', 'ENETUNREACH']);

function neverConnected(cause: unknown): boolean {
  for (let error = cause; error instanceof Error; error = error.cause) {
    const { code = '', syscall } = error as NodeJS.ErrnoException;
    if (NOT_CONNECTED.has(code) || (UNREACHABLE.has(code) && syscall === 'connect')) return true;
    // Several addresses were tried: all of them must have failed to connect.
    if (error instanceof AggregateError && error.errors.length > 0) return error.errors.every(neverConnected);
  }
  return false;
}

/** The authenticated HTTP connection to one ja3proxy service. */
export class Service {
  readonly #base: string;
  readonly #token: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #headers: ServiceOptions['headers'];
  readonly #background = new Set<Promise<unknown>>();
  /** Set by `client.close()`: sessions must not open anything new. */
  closed = false;

  constructor(options: ServiceOptions) {
    let url: URL;
    try {
      url = new URL(options.url);
    } catch {
      throw invalid('The service URL is invalid.');
    }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw invalid('The service URL must be an HTTP(S) URL without credentials, query or fragment.');
    }
    if (typeof options.token !== 'string' || !/^[\x21-\x7e]+$/.test(options.token)) {
      throw invalid('The service token must be a non-empty string of printable ASCII characters.');
    }
    this.#base = url.href.replace(/\/+$/, '');
    this.#token = options.token;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#headers = options.headers;
  }

  /** One HTTP exchange with the service. Resolves for 2xx only, whatever the endpoint. */
  async send(method: string, path: string, init: ServiceRequest): Promise<Response> {
    let headers: Headers;
    try {
      headers = new Headers(typeof this.#headers === 'function' ? this.#headers() : this.#headers);
    } catch (cause) {
      throw invalid('The headers option of the client failed.', cause);
    }
    headers.set('authorization', `Bearer ${this.#token}`);
    if (init.type) headers.set('content-type', init.type);
    let response: Response;
    try {
      response = await this.#fetch(`${this.#base}${path}`, {
        method, headers, signal: init.signal, redirect: 'manual',
        ...(init.body == null ? {} : { body: init.body, duplex: 'half' }),
      } as RequestInit);
    } catch (cause) {
      throw new Ja3ProxyError({
        code: 'SERVICE_UNREACHABLE', sent: neverConnected(cause) ? 'no' : 'maybe', source: 'service', cause,
      });
    }
    if (response.ok) return response;
    throw await refusal(response);
  }

  /** A JSON exchange with a control endpoint. It never carries an upstream request. */
  async control<T>(method: string, path: string, payload: unknown, parse: (value: unknown) => T): Promise<T> {
    const signal = AbortSignal.timeout(CONTROL_TIMEOUT_MS);
    try {
      const response = await this.send(method, path, {
        ...(payload === undefined ? {} : { type: 'application/json', body: JSON.stringify(payload) }),
        signal,
      });
      const text = await response.text();
      return parse(text === '' ? undefined : decodeJson(Buffer.from(text)));
    } catch (cause) {
      if (signal.aborted) {
        throw new Ja3ProxyError({
          code: 'TIMEOUT', sent: 'no', source: 'service', cause: signal.reason,
          message: 'The ja3proxy service did not answer in time.',
        });
      }
      throw resent(asServiceError(cause, 'no'), 'no');
    }
  }

  /** Release something the caller no longer waits for. The service drops it anyway in time. */
  discard(path: string, partition: string): Promise<void> {
    const work = this.control('DELETE', path, { partition }, () => undefined).catch(() => undefined);
    this.#background.add(work);
    return work.finally(() => this.#background.delete(work));
  }

  async settled(): Promise<void> {
    await Promise.all(this.#background);
  }
}

async function refusal(response: Response): Promise<Ja3ProxyError> {
  try {
    // The service refuses before it starts the request.
    return fromService(parseTransportError(decodeJson(new Uint8Array(await response.arrayBuffer()))), 'no');
  } catch {
    // Not the service: usually a gateway in front of it.
    return new Ja3ProxyError({
      code: response.status >= 500 ? 'SERVICE_UNREACHABLE' : 'SERVICE_PROTOCOL_ERROR',
      sent: 'maybe', source: 'service',
      message: `The address of the ja3proxy service answered with HTTP ${response.status}.`,
    });
  }
}

/** Whatever broke while talking to the service, as the one public error. */
export function asServiceError(cause: unknown, sent: Sent): Ja3ProxyError {
  if (cause instanceof Ja3ProxyError) return cause;
  return new Ja3ProxyError({
    code: cause instanceof WireError ? 'SERVICE_PROTOCOL_ERROR' : 'SERVICE_DISCONNECTED',
    sent, source: 'service', cause,
  });
}

export function resent(error: Ja3ProxyError, sent: Sent): Ja3ProxyError {
  const { code, source, message, proxyReason, diagnostics, cause } = error;
  return new Ja3ProxyError({ code, sent, source, message, proxyReason, diagnostics, cause });
}
