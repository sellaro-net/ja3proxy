import { randomUUID } from 'node:crypto';
import type {
  BrowserIdentity, CookieOperation, CookieRecord, CookieReply, CookieSnapshot, CreateContext, Egress,
  RequestMetadata,
} from './generated/wire.js';
import { Ja3ProxyError, invalid } from './errors.js';
import { startExchange } from './exchange.js';
import { Cancellation, Gate, abortable } from './lifetime.js';
import { integer, prepare, type FetchOptions } from './request.js';
import type { Service } from './service.js';
import { parseContextInfo, parseCookieReply, type OpenedContext } from './wire.js';

const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
/** How long the service gets to report its own timeout before the client gives up on it. */
const DEADLINE_GRACE_MS = 2_000;
/** The service ends a context after two hours at the latest, so replace it well before that. */
const MAX_CONTEXT_AGE_MS = 60 * 60_000;
/** Upper limit of the service. A context must outlive the longest request plus the idle time. */
const MAX_CONTEXT_TTL_MS = 30 * 60_000;
const LONGEST_REQUEST_MS = 5 * 60_000;
const MAX_IDLE_TIMEOUT_MS = MAX_CONTEXT_TTL_MS - LONGEST_REQUEST_MS - 60_000;
const COOKIE_WRITE_ATTEMPTS = 5;

/** `'direct'`, or the URL of an HTTP, HTTPS or SOCKS proxy with optional credentials. */
export type Via = 'direct' | (string & {}) | URL;

export interface BrowserOptions {
  /** A profile or alias listed by `client.capabilities()`, for example `chrome_155`. */
  profile: string;
  /** Replaces the user agent of the profile. */
  userAgent?: string | undefined;
  /** Send the default request headers of the browser. Default: true. */
  emulateHeaders?: boolean | undefined;
}

export interface SessionOptions {
  /** The way to the target. There is no default and no fallback. */
  via: Via;
  browser: BrowserOptions;
  /** `managed`: the service keeps a cookie jar. `none` (default): cookies are ordinary headers. */
  cookies?: 'none' | 'managed' | undefined;
  /**
   * The only origins this session may request. Required for managed cookies, where all of them
   * must belong to one site.
   */
  origins?: readonly string[] | undefined;
  /** Isolation key at the service; it also limits concurrency. Default: a random one. */
  partition?: string | undefined;
  /** Release the connections at the service after this time without a request. Default: 60 000. */
  idleTimeoutMs?: number | undefined;
}

export interface SessionChanges {
  via?: Via | undefined;
  browser?: BrowserOptions | undefined;
}

/** Requests with one connection pool, one browser identity and one way to the target. */
export interface Session extends AsyncDisposable {
  /**
   * Send one request. Resolves when the response headers arrive, whatever the status. Never
   * follows redirects, never sends anything twice. Rejects with `Ja3ProxyError`.
   */
  readonly fetch: (input: string | URL | Request, init?: FetchOptions) => Promise<Response>;
  /**
   * Change the proxy or the browser identity for all later requests. Managed cookies move
   * along; responses already started finish on the old connections.
   */
  update(changes: SessionChanges): Promise<void>;
  /** Abort running requests and release everything at the service. Never rejects. */
  close(): Promise<void>;
}

/** A session whose cookie jar is kept by the service. */
export interface CookieSession extends Session {
  readonly cookies: CookieJar;
}

export interface CookieJar {
  /** The cookies a request to this URL would send, in sending order. */
  get(url: string | URL): Promise<CookieRecord[]>;
  /** Store cookies as if this URL had sent them in `Set-Cookie`. All are stored, or none. */
  set(url: string | URL, setCookie: string | readonly string[]): Promise<void>;
  /** The whole jar. Treat it like a password. */
  export(): Promise<CookieSnapshot>;
  /** Replace the whole jar. Also revives a session that failed with `SESSION_LOST`. */
  import(snapshot: CookieSnapshot): Promise<void>;
}

/** A connection context at the service. */
interface Context {
  id: string;
  openedAt: number;
  users: number;
  /** No new requests; delete it when the last user is done. */
  retired: boolean;
}

function egress(via: Via): Egress {
  if (via === 'direct') return { mode: 'direct' };
  let url: URL;
  try {
    url = new URL(via);
  } catch {
    throw invalid('via must be "direct" or a proxy URL.');
  }
  if (!/^(https?|socks4a?|socks5h?):$/.test(url.protocol) || !url.hostname) {
    throw invalid('The proxy URL must use http, https, socks4, socks4a, socks5 or socks5h.');
  }
  return { mode: 'proxy', url: String(via) };
}

function identity(browser: BrowserOptions): BrowserIdentity {
  if (typeof browser?.profile !== 'string' || browser.profile === '') throw invalid('browser.profile is required.');
  return {
    tlsProfile: browser.profile,
    emulateHeaders: browser.emulateHeaders ?? true,
    ...(browser.userAgent === undefined ? {} : { userAgent: browser.userAgent }),
  };
}

export class ServiceSession implements CookieSession {
  readonly cookies: CookieJar;
  readonly #service: Service;
  readonly #open: Set<ServiceSession>;
  readonly #partition: string;
  readonly #managed: boolean;
  readonly #origins: string[];
  readonly #idleTimeoutMs: number;
  #egress: Egress;
  #identity: BrowserIdentity;

  /** Requests hold the gate until their headers arrive; whatever replaces the context works alone. */
  readonly #gate = new Gate();
  readonly #closing = new AbortController();
  #closed: Promise<void> | undefined;
  /** The context for new requests: first its opening, then also the context itself. */
  #opening: Promise<Context> | undefined;
  #current: Context | undefined;
  /** Every context that still exists at the service, also replaced ones with a running body. */
  readonly #contexts = new Set<Context>();
  /** Contexts being deleted at the service. */
  readonly #deletions = new Set<Promise<void>>();
  #idle: NodeJS.Timeout | undefined;
  /** The managed cookies while no context holds them. */
  #jar: CookieSnapshot | undefined;
  #lost = false;

  constructor(service: Service, open: Set<ServiceSession>, options: SessionOptions) {
    this.#service = service;
    this.#open = open;
    this.#egress = egress(options.via);
    this.#identity = identity(options.browser);
    const cookies = options.cookies ?? 'none';
    if (cookies !== 'none' && cookies !== 'managed') throw invalid('cookies must be "none" or "managed".');
    this.#managed = cookies === 'managed';
    this.#origins = [...options.origins ?? []];
    if (this.#managed && this.#origins.length === 0) throw invalid('Managed cookies need at least one origin.');
    this.#partition = options.partition ?? randomUUID();
    if (!/^[\x21-\x7e]{1,128}$/.test(this.#partition)) {
      throw invalid('partition must have 1 to 128 printable ASCII characters without spaces.');
    }
    this.#idleTimeoutMs = integer(options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS, 1, MAX_IDLE_TIMEOUT_MS, 'idleTimeoutMs');
    this.cookies = {
      get: async url => (await this.#cookies(id => this.#cookie(id, { operation: 'select', url: String(url), partition: this.#partition }))).cookies ?? [],
      set: (url, setCookie) => this.#setCookies(String(url), typeof setCookie === 'string' ? [setCookie] : [...setCookie]),
      export: () => this.#cookies(id => this.#export(id)),
      import: snapshot => this.#importCookies(snapshot),
    };
  }

  readonly fetch = async (input: string | URL | Request, init?: FetchOptions): Promise<Response> => {
    const request = await prepare(input, init);
    const cancellation = new Cancellation(request.timeoutMs, request.signal, this.#closing.signal);
    let leave: (() => void) | undefined;
    try {
      if (this.#outdated()) void this.#suspend().catch(() => undefined);
      leave = await this.#gate.enter(cancellation.signal);
      const context = await abortable(this.#acquire(), cancellation.signal);
      cancellation.signal.throwIfAborted();
      this.#use(context);
      const metadata: RequestMetadata = {
        requestId: randomUUID(), partition: this.#partition, contextId: context.id,
        url: request.url, method: request.method,
        headers: request.headers, headerOrder: request.headerOrder,
        hasBody: request.body.kind !== 'none',
        ...(request.body.kind === 'bytes' ? { bodyLength: request.body.bytes.length } : {}),
        ...(request.body.kind === 'stream' && request.body.length !== undefined ? { bodyLength: request.body.length } : {}),
        timeoutMs: cancellation.handOver(DEADLINE_GRACE_MS),
        ...(request.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: request.connectTimeoutMs }),
        maxResponseBytes: request.maxResponseBytes, attempt: request.attempt,
      };
      return await startExchange({
        service: this.#service, metadata, body: request.body, cancellation,
        failed: error => this.#contextFailed(context, error),
        finished: () => this.#release(context),
      });
    } catch (error) {
      cancellation.dispose();
      if (request.body.kind === 'stream') request.body.reader.cancel().catch(() => undefined);
      throw error;
    } finally {
      leave?.();
    }
  };

  async update(changes: SessionChanges): Promise<void> {
    this.#assertOpen();
    const nextEgress = changes.via === undefined ? undefined : egress(changes.via);
    const nextIdentity = changes.browser === undefined ? undefined : identity(changes.browser);
    await this.#gate.alone(async () => {
      this.#assertOpen();
      await this.#detach();
      this.#egress = nextEgress ?? this.#egress;
      this.#identity = nextIdentity ?? this.#identity;
    });
  }

  close(): Promise<void> {
    return this.#closed ??= this.#close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async #close(): Promise<void> {
    this.#closing.abort();
    clearTimeout(this.#idle);
    await this.#gate.alone(async () => {
      this.#jar = undefined;
      const context = await this.#opening?.catch(() => undefined);
      if (context) this.#replace(context);
    });
    // Only its own: another session's service call that hangs must not hold up this one.
    await Promise.all(this.#deletions);
  }

  #assertOpen(): void {
    if (this.#closed || this.#service.closed) throw new Ja3ProxyError({ code: 'SESSION_CLOSED', sent: 'no', source: 'caller' });
    if (this.#lost) throw new Ja3ProxyError({ code: 'SESSION_LOST', sent: 'no', source: 'service' });
  }

  // Context lifecycle

  /** The current context, opened by the first request that needs it. */
  async #acquire(): Promise<Context> {
    this.#assertOpen();
    if (!this.#opening) {
      this.#opening = this.#create();
      this.#track();
      this.#opening.catch(() => {
        this.#opening = undefined;
        this.#track();
      });
    }
    return this.#opening;
  }

  async #create(): Promise<Context> {
    const command: CreateContext = {
      partition: this.#partition, connection: { egress: this.#egress, identity: this.#identity },
      cookieMode: this.#managed ? 'managed' : 'external', allowedOrigins: this.#origins,
      // Only a backstop for a client that disappears; normally the session deletes its context.
      ttlMs: Math.min(MAX_CONTEXT_TTL_MS, this.#idleTimeoutMs + LONGEST_REQUEST_MS + 60_000),
    };
    const info: OpenedContext = await this.#service.control('POST', '/contexts', command, parseContextInfo);
    const context: Context = { id: info.contextId, openedAt: performance.now(), users: 0, retired: false };
    this.#contexts.add(context);
    if (this.#jar) {
      try {
        await this.#import(context.id, this.#jar, info.revision);
      } catch (error) {
        this.#retire(context);
        throw error;
      }
      this.#jar = undefined;
    }
    this.#current = context;
    // The request that opened it may be gone by now, and then nothing else would release it.
    this.#startIdleTimer();
    return context;
  }

  #use(context: Context): void {
    clearTimeout(this.#idle);
    context.users++;
  }

  #release(context: Context): void {
    context.users--;
    if (context.users > 0) return;
    if (context.retired) this.#delete(context);
    else this.#startIdleTimer();
  }

  #startIdleTimer(): void {
    clearTimeout(this.#idle);
    if (this.#closed || !this.#current) return;
    this.#idle = setTimeout(() => {
      this.#suspend().catch(() => this.#startIdleTimer());
    }, this.#idleTimeoutMs);
    this.#idle.unref();
  }

  #outdated(): boolean {
    return this.#current !== undefined && performance.now() - this.#current.openedAt > MAX_CONTEXT_AGE_MS;
  }

  /** Give the context back while nobody needs it. The next request opens another one. */
  #suspend(): Promise<void> {
    return this.#gate.alone(async () => {
      // A request may have come first.
      if (this.#current?.users === 0 || this.#outdated()) await this.#detach();
    });
  }

  /** Take the cookies out of the current context and retire it. Runs alone. */
  async #detach(): Promise<void> {
    const context = this.#current;
    if (!context) return;
    if (this.#managed) {
      try {
        this.#jar = await this.#export(context.id);
      } catch (error) {
        throw this.#contextFailed(context, error as Ja3ProxyError);
      }
    }
    this.#replace(context);
  }

  /** The next request opens another context; running bodies finish on this one. */
  #replace(context: Context): void {
    this.#opening = undefined;
    this.#current = undefined;
    this.#retire(context);
  }

  #retire(context: Context): void {
    context.retired = true;
    if (context.users === 0) this.#delete(context);
  }

  #delete(context: Context): void {
    if (!this.#contexts.delete(context)) return;
    this.#track();
    const work = this.#service.discard(`/contexts/${context.id}`, this.#partition);
    this.#deletions.add(work);
    void work.then(() => this.#deletions.delete(work));
  }

  /** The client closes exactly the sessions that hold something at the service. */
  #track(): void {
    if (this.#opening || this.#contexts.size > 0) this.#open.add(this);
    else this.#open.delete(this);
  }

  /** Without cookies the next request simply opens a new context; lost cookies need the caller. */
  #contextFailed(context: Context, error: Ja3ProxyError): Ja3ProxyError {
    if (error.code !== 'CONTEXT_NOT_FOUND') return error;
    this.#contexts.delete(context);
    if (this.#current === context) {
      this.#opening = undefined;
      this.#current = undefined;
      this.#lost = this.#managed;
    }
    this.#track();
    if (!this.#lost) return error;
    const { sent, diagnostics } = error;
    return new Ja3ProxyError({ code: 'SESSION_LOST', sent, source: 'service', diagnostics, cause: error });
  }

  // Cookies

  #cookie(contextId: string, operation: CookieOperation): Promise<CookieReply> {
    return this.#service.control('POST', `/contexts/${contextId}/cookies`, operation, parseCookieReply);
  }

  async #export(contextId: string): Promise<CookieSnapshot> {
    const { snapshot } = await this.#cookie(contextId, { operation: 'export', partition: this.#partition });
    if (!snapshot) throw new Ja3ProxyError({ code: 'SERVICE_PROTOCOL_ERROR', sent: 'no', source: 'service' });
    return snapshot;
  }

  #import(contextId: string, snapshot: CookieSnapshot, expectedRevision: number): Promise<CookieReply> {
    return this.#cookie(contextId, { operation: 'import', partition: this.#partition, snapshot, expectedRevision });
  }

  /** Work on the jar while no request of this session can change it. */
  async #cookies<T>(work: (contextId: string) => Promise<T>): Promise<T> {
    if (!this.#managed) throw invalid('This session has no managed cookies.');
    this.#assertOpen();
    return this.#gate.alone(async () => {
      const context = await this.#acquire();
      this.#use(context);
      try {
        return await work(context.id);
      } catch (error) {
        throw this.#contextFailed(context, error as Ja3ProxyError);
      } finally {
        this.#release(context);
      }
    });
  }

  #setCookies(url: string, cookies: string[]): Promise<void> {
    return this.#cookies(async id => {
      for (let attempt = 1; ; attempt++) {
        const { revision } = await this.#cookie(id, { operation: 'select', url, partition: this.#partition });
        try {
          await this.#cookie(id, { operation: 'set', url, cookies, expectedRevision: revision, partition: this.#partition });
          return;
        } catch (error) {
          // A cancelled request can still deliver its cookies. The service then changed nothing here.
          if ((error as Ja3ProxyError).code !== 'CONTEXT_CONFLICT' || attempt === COOKIE_WRITE_ATTEMPTS) throw error;
        }
      }
    });
  }

  async #importCookies(snapshot: CookieSnapshot): Promise<void> {
    if (!this.#managed) throw invalid('This session has no managed cookies.');
    await this.#gate.alone(async () => {
      // The snapshot replaces everything, so it goes into a new context without asking the old.
      const { opening, current, jar, lost } = { opening: this.#opening, current: this.#current, jar: this.#jar, lost: this.#lost };
      this.#opening = undefined;
      this.#current = undefined;
      this.#jar = snapshot;
      this.#lost = false;
      try {
        await this.#acquire();
      } catch (error) {
        this.#opening = opening;
        this.#current = current;
        this.#jar = jar;
        this.#lost = lost;
        this.#track();
        throw error;
      }
      if (current) this.#retire(current);
      this.#startIdleTimer();
    });
  }
}
