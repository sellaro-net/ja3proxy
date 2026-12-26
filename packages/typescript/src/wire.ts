import type {
  Capabilities, ContextInfo, CookieRecord, CookieReply, CookieSnapshot, Diagnostics, ProxyReason,
  RequestStatus, ResponseMetadata, TransportError,
} from './generated/wire.js';
import { isServiceErrorCode } from './errors.js';

// Everything read from the service passes one of these checks. Unknown fields are ignored, so
// a newer service may add some. contracts/fixtures.test.mjs runs them on real service output.

/** The bytes are not what the service promises to send. */
export class WireError extends Error {}

type Json = Record<string, unknown>;

function check(condition: boolean, what: string): asserts condition {
  if (!condition) throw new WireError(`Invalid ${what}.`);
}

function object(value: unknown, what: string): Json {
  check(typeof value === 'object' && value !== null && !Array.isArray(value), what);
  return value as Json;
}

const text = (value: unknown): value is string => typeof value === 'string';
const flag = (value: unknown): value is boolean => typeof value === 'boolean';
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const optional = (test: (value: unknown) => boolean) => (value: unknown) => value == null || test(value);
const nullable = (test: (value: unknown) => boolean) => (value: unknown) => value === null || test(value);
const oneOf = (...values: string[]) => (value: unknown) => values.includes(value as string);

type Shape<T> = { [Key in keyof T]-?: (value: unknown) => boolean };

function shaped<T>(value: unknown, shape: Shape<T>, what: string): T {
  const candidate = object(value, what);
  for (const key of Object.keys(shape) as (keyof T & string)[]) {
    check(shape[key](candidate[key]), `${what}: ${key}`);
  }
  return candidate as T;
}

const diagnosticsShape: Shape<Diagnostics> = {
  requestId: text, attempt: count, traceId: text, spanId: text, tlsProfile: text,
  phase: oneOf('queued', 'preparing', 'upstream', 'body', 'complete'),
  delivery: oneOf('not_started', 'possibly_sent', 'response_started'),
  queueMs: count, headersMs: nullable(count), bodyMs: nullable(count), totalMs: count,
  requestBytes: count, responseBytes: count,
  clientReused: optional(flag), contextId: optional(text), cookieRevision: optional(count),
};

export function parseDiagnostics(value: unknown): Diagnostics {
  return shaped(value, diagnosticsShape, 'diagnostics');
}

function isDiagnostics(value: unknown): boolean {
  parseDiagnostics(value);
  return true;
}

const isHeaderList = (value: unknown) => Array.isArray(value)
  && value.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(text));

export function parseResponseMetadata(value: unknown): ResponseMetadata {
  return shaped<ResponseMetadata>(value, {
    requestId: text, headers: isHeaderList, diagnostics: isDiagnostics, cookieRevision: optional(count),
    status: status => count(status) && status >= 100 && status <= 999,
  }, 'response metadata');
}

const proxyReasons: readonly unknown[] = [
  'credentials_rejected', 'target_refused', 'unreachable', 'timed_out',
] satisfies ProxyReason[];

/** A code or reason of a newer service must not hide that the request failed. */
export function parseTransportError(value: unknown): TransportError {
  const error = object(value, 'service error');
  check(text(error.code) && text(error.message), 'service error');
  return {
    code: isServiceErrorCode(error.code) ? error.code : 'UNKNOWN',
    message: error.message,
    ...(proxyReasons.includes(error.proxyReason) ? { proxyReason: error.proxyReason as ProxyReason } : {}),
    ...(error.diagnostics == null ? {} : { diagnostics: parseDiagnostics(error.diagnostics) }),
  };
}

export function parseRequestStatus(value: unknown): RequestStatus {
  const status = object(value, 'request status');
  check(oneOf('queued', 'active', 'complete', 'failed')(status.state), 'request status');
  return {
    state: status.state as RequestStatus['state'], diagnostics: parseDiagnostics(status.diagnostics),
    ...(status.error == null ? {} : { error: parseTransportError(status.error) }),
  };
}

export type OpenedContext = Pick<ContextInfo, 'contextId' | 'revision'>;

export function parseContextInfo(value: unknown): OpenedContext {
  return shaped<OpenedContext>(value, { contextId: text, revision: count }, 'context');
}

export function parseCookie(value: unknown): CookieRecord {
  return shaped<CookieRecord>(value, {
    name: text, value: text, domain: text, path: text,
    secure: flag, httpOnly: flag, hostOnly: flag, partitioned: flag,
    sameSite: optional(oneOf('Strict', 'Lax', 'None')), expiresAtMs: optional(count),
  }, 'cookie');
}

export function parseCookies(value: unknown): CookieRecord[] {
  check(Array.isArray(value), 'cookie list');
  return value.map(parseCookie);
}

export function parseSnapshot(value: unknown): CookieSnapshot {
  const snapshot = object(value, 'cookie snapshot');
  check(text(snapshot.partitionKey), 'cookie snapshot');
  return { partitionKey: snapshot.partitionKey, cookies: parseCookies(snapshot.cookies) };
}

export function parseCookieReply(value: unknown): CookieReply {
  const reply = object(value, 'cookie reply');
  check(count(reply.revision), 'cookie reply');
  return {
    revision: reply.revision,
    ...(reply.cookies == null ? {} : { cookies: parseCookies(reply.cookies) }),
    ...(reply.snapshot == null ? {} : { snapshot: parseSnapshot(reply.snapshot) }),
  };
}

export function parseCapabilities(value: unknown): Capabilities {
  const capabilities = object(value, 'capabilities');
  const list = (value: unknown) => Array.isArray(value) && value.every(text);
  check(capabilities.service === 'ja3proxy' && text(capabilities.build) && list(capabilities.profiles), 'capabilities');
  for (const key of ['framing', 'limits', 'modes', 'profileAliases']) object(capabilities[key], `capabilities: ${key}`);
  return capabilities as unknown as Capabilities;
}
