// Generated from the Rust service schemas. Run contracts:generate; do not edit.

export type ServiceName = 'ja3proxy';
export type Egress =
  | {
      mode: 'direct';
    }
  | {
      mode: 'proxy';
      url: string;
    };
export type CookieMode = 'external' | 'managed';
export type CookieOperation =
  | {
      operation: 'select';
      partition: string;
      url: string;
    }
  | {
      cookies: string[];
      expectedRevision: number;
      operation: 'set';
      partition: string;
      url: string;
    }
  | {
      operation: 'export';
      partition: string;
    }
  | {
      expectedRevision: number;
      operation: 'import';
      partition: string;
      snapshot: CookieSnapshot;
    };
export type CookieSameSite = 'Strict' | 'Lax' | 'None';
export type Delivery = 'not_started' | 'possibly_sent' | 'response_started';
export type Phase = 'queued' | 'preparing' | 'upstream' | 'body' | 'complete';
export type ErrorCode =
  | 'UNAUTHORIZED'
  | 'INVALID_REQUEST'
  | 'UNSUPPORTED_CAPABILITY'
  | 'INVALID_PROFILE'
  | 'EGRESS_REQUIRED'
  | 'SSRF_BLOCKED'
  | 'BODY_TOO_LARGE'
  | 'BUSY'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'DNS_ERROR'
  | 'PROXY_ERROR'
  | 'TLS_ERROR'
  | 'CONNECT_ERROR'
  | 'PROTOCOL_ERROR'
  | 'CONTEXT_NOT_FOUND'
  | 'CONTEXT_CONFLICT'
  | 'CONTEXT_LIMIT'
  | 'COOKIE_LIMIT'
  | 'DUPLICATE_REQUEST'
  | 'UNKNOWN';
/**
 * Header wire order of one request.
 */
export type HeaderOrder = 'caller' | 'browser';
/**
 * Why the proxy did not open a connection. Never names the proxy or the target.
 */
export type ProxyReason = 'credentials_rejected' | 'target_refused' | 'unreachable' | 'timed_out';
export type RequestState = 'queued' | 'active' | 'complete' | 'failed';

export interface BrowserIdentity {
  emulateHeaders: boolean;
  tlsProfile: string;
  userAgent?: string | null;
}
export interface Capabilities {
  build: string;
  framing: FramingCapabilities;
  headerDescriptors: HeaderDescriptor[];
  limits: CapabilityLimits;
  modes: CapabilityModes;
  /**
   * Alias name → concrete profile it currently resolves to. Aliases are accepted
   * wherever a profile name is; responses report the concrete profile.
   */
  profileAliases: {
    [k: string]: string;
  };
  profiles: string[];
  service: ServiceName;
}
export interface FramingCapabilities {
  contentType: string;
  maxDataBytes: number;
  maxMetadataBytes: number;
  maxUploadFrames: number;
}
export interface HeaderDescriptor {
  headers: [string, string][];
  tlsProfile: string;
}
export interface CapabilityLimits {
  contextIdleTtlMs: number;
  contextMaxAgeMs: number;
  contextMaxIdleTtlMs: number;
  envelopeTimeoutMs: number;
  maxAllowedOrigins: number;
  maxConcurrent: number;
  maxConcurrentPerPartition: number;
  maxContexts: number;
  maxContextsPerPartition: number;
  maxControlBytes: number;
  maxCookieBytes: number;
  maxCookieSize: number;
  maxCookies: number;
  maxEnvelopes: number;
  maxHeaderBytes: number;
  maxHeaders: number;
  maxQueued: number;
  maxQueuedPerPartition: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
  maxTimeoutMs: number;
  registryCapacity: number;
  registryTtlMs: number;
}
export interface CapabilityModes {
  cancel: string[];
  cookies: string[];
  egress: string[];
  stream: string[];
}
export interface ConnectionSpec {
  egress: Egress;
  identity: BrowserIdentity;
}
export interface ContextInfo {
  contextId: string;
  cookieMode: CookieMode;
  expiresAtMs: number;
  identity: BrowserIdentity;
  partition: string;
  revision: number;
}
export interface CookieSnapshot {
  cookies: CookieRecord[];
  partitionKey: string;
}
export interface CookieRecord {
  domain: string;
  expiresAtMs?: number | null;
  hostOnly: boolean;
  httpOnly: boolean;
  name: string;
  partitioned: boolean;
  path: string;
  sameSite?: CookieSameSite | null;
  secure: boolean;
  value: string;
}
export interface CookieReply {
  cookies?: CookieRecord[] | null;
  revision: number;
  snapshot?: CookieSnapshot | null;
}
export interface CreateContext {
  allowedOrigins: string[];
  connection: ConnectionSpec;
  cookieMode: CookieMode;
  partition: string;
  ttlMs?: number | null;
}
export interface Diagnostics {
  attempt: number;
  bodyMs: number | null;
  clientReused?: boolean | null;
  contextId?: string | null;
  cookieRevision?: number | null;
  delivery: Delivery;
  headersMs: number | null;
  phase: Phase;
  queueMs: number;
  requestBytes: number;
  requestId: string;
  responseBytes: number;
  spanId: string;
  tlsProfile: string;
  totalMs: number;
  traceId: string;
}
export interface RequestMetadata {
  attempt: number;
  bodyLength?: number | null;
  /**
   * Budget until a new connection is usable: DNS, TCP, proxy negotiation and TLS. 10000 if
   * absent. The total timeout still bounds the whole request.
   */
  connectTimeoutMs?: number | null;
  connection?: ConnectionSpec | null;
  contextId?: string | null;
  hasBody: boolean;
  /**
   * Wire order of the request headers: `caller` (default) sends them in the given order,
   * `browser` applies the Chrome profile's order for the request kind.
   */
  headerOrder?: HeaderOrder;
  headers: [string, string][];
  maxResponseBytes: number;
  method: string;
  partition: string;
  requestId: string;
  timeoutMs: number;
  url: string;
}
export interface RequestStatus {
  diagnostics: Diagnostics;
  error?: TransportError | null;
  state: RequestState;
}
export interface TransportError {
  code: ErrorCode;
  diagnostics?: Diagnostics | null;
  message: string;
  /**
   * Only with `PROXY_ERROR`, and only if the reason is known.
   */
  proxyReason?: ProxyReason | null;
}
export interface ResponseMetadata {
  cookieRevision?: number | null;
  diagnostics: Diagnostics;
  headers: [string, string][];
  requestId: string;
  status: number;
}
