import type { HeaderOrder } from './generated/wire.js';
import { invalid } from './errors.js';
import { toStream } from './frames.js';
import type { HeadersInput } from './service.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_TIMEOUT_MS = 2 ** 30; // Fits a timer. The service has its own, lower limit.

/** `RequestInit` as far as it applies; other fields are ignored. Redirects are never followed. */
export interface FetchOptions {
  method?: string | undefined;
  /**
   * An array of pairs is sent in its order. An object or `Headers` leaves the order to the
   * browser profile.
   */
  headers?: HeadersInput | undefined;
  /** Any fetch body, or an async iterable of bytes. */
  body?: RequestInit['body'] | AsyncIterable<Uint8Array> | undefined;
  signal?: AbortSignal | null | undefined;
  /** Budget for the whole exchange up to the end of the response body. Default: 30 000. */
  timeoutMs?: number | undefined;
  /** Budget for opening a connection: DNS, TCP, proxy, TLS. Default of the service: 10 000. */
  connectTimeoutMs?: number | undefined;
  /** Limit for the decoded response body. Default: 16 MiB. */
  maxResponseBytes?: number | undefined;
  /** Overrides the header order derived from the form of `headers`. */
  headerOrder?: HeaderOrder | undefined;
  /** Number of this attempt, counted by the caller. Appears in the diagnostics. Default: 0. */
  attempt?: number | undefined;
}

export type RequestBody =
  | { kind: 'none' }
  | { kind: 'bytes'; bytes: Uint8Array }
  | { kind: 'stream'; reader: ReadableStreamDefaultReader<Uint8Array>; length: number | undefined };

export interface PreparedRequest {
  url: string;
  method: string;
  headers: [string, string][];
  headerOrder: HeaderOrder;
  body: RequestBody;
  signal: AbortSignal | undefined;
  timeoutMs: number;
  connectTimeoutMs: number | undefined;
  maxResponseBytes: number;
  attempt: number;
}

/** Headers the service sets itself, or that must not reach a target. */
const RESERVED = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade',
  'proxy-authorization', 'proxy-authenticate', 'proxy-connection', 'traceparent', 'tracestate', 'baggage',
]);

export function integer(value: number, minimum: number, maximum: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw invalid(`${name} must be an integer from ${minimum} to ${maximum}.`);
  }
  return value;
}

export async function prepare(input: string | URL | Request, options: FetchOptions = {}): Promise<PreparedRequest> {
  if (input instanceof Request) {
    const { method, headers, body, signal } = input;
    options = { method, headers, body, signal, ...options };
    input = input.url;
  }
  const url = targetUrl(input);
  const method = methodName(options.method ?? 'GET');
  if (options.body != null && (method === 'GET' || method === 'HEAD')) throw invalid(`${method} cannot have a body.`);
  if (options.signal != null && !(options.signal instanceof AbortSignal)) throw invalid('signal must be an AbortSignal.');
  const headers = headerPairs(options.headers);
  const checked = {
    url, method, headers,
    headerOrder: options.headerOrder ?? (Array.isArray(options.headers) ? 'caller' : 'browser'),
    signal: options.signal ?? undefined,
    timeoutMs: integer(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS, 'timeoutMs'),
    connectTimeoutMs: options.connectTimeoutMs === undefined ? undefined
      : integer(options.connectTimeoutMs, 1, MAX_TIMEOUT_MS, 'connectTimeoutMs'),
    maxResponseBytes: integer(
      options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES, 1, Number.MAX_SAFE_INTEGER, 'maxResponseBytes',
    ),
    attempt: integer(options.attempt ?? 0, 0, Number.MAX_SAFE_INTEGER, 'attempt'),
  };
  // Last, because it takes the caller's stream.
  const { body, type } = await readBody(options.body);
  if (type && !headers.some(([name]) => name.toLowerCase() === 'content-type')) headers.push(['content-type', type]);
  return { ...checked, body };
}

function targetUrl(input: string | URL): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw invalid('The target URL is invalid.');
  }
  if (!/^https?:$/.test(url.protocol)) throw invalid('The target URL must use http or https.');
  if (url.username || url.password) throw invalid('The target URL must not contain credentials.');
  url.hash = '';
  return url.href;
}

function methodName(method: string): string {
  if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(method)) throw invalid('The method is invalid.');
  // The same names that fetch normalizes; all others are case-sensitive.
  return /^(delete|get|head|options|post|put)$/i.test(method) ? method.toUpperCase() : method;
}

function headerPairs(input: HeadersInput | undefined): [string, string][] {
  const pairs: [string, string][] = [];
  const entries = input === undefined ? [] : Symbol.iterator in input ? input : Object.entries(input);
  for (const pair of entries as Iterable<readonly [string, string]>) {
    let value: string;
    try {
      // Headers checks and trims exactly like fetch.
      [[, value]] = [...new Headers([[pair[0], pair[1]]])] as [[string, string]];
    } catch {
      throw invalid('A request header is invalid.');
    }
    if (RESERVED.has(pair[0].toLowerCase())) {
      throw invalid(`The header "${pair[0].toLowerCase()}" cannot be set on a request.`);
    }
    pairs.push([pair[0], value]);
  }
  return pairs;
}

async function readBody(input: FetchOptions['body']): Promise<{ body: RequestBody; type?: string | undefined }> {
  if (input == null) return { body: { kind: 'none' } };
  if (input instanceof ReadableStream) {
    if (input.locked) throw invalid('The request body is already in use.');
    return { body: { kind: 'stream', reader: input.getReader(), length: undefined } };
  }
  if (typeof input === 'object' && Symbol.asyncIterator in input) {
    return { body: { kind: 'stream', reader: toStream(input).getReader(), length: undefined } };
  }
  // Response extracts bodies and content types by the rules of fetch.
  const extracted = new Response(input as NonNullable<RequestInit['body']>);
  const type = extracted.headers.get('content-type') ?? undefined;
  if (input instanceof Blob) {
    return { body: { kind: 'stream', reader: input.stream().getReader(), length: input.size }, type };
  }
  return { body: { kind: 'bytes', bytes: new Uint8Array(await extracted.arrayBuffer()) }, type };
}
