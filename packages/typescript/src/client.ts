import type { Capabilities } from './generated/wire.js';
import { Ja3ProxyError } from './errors.js';
import { Service, type HeadersInput } from './service.js';
import { ServiceSession, type CookieSession, type Session, type SessionOptions } from './session.js';
import { parseCapabilities } from './wire.js';

export interface ClientOptions {
  /** Address of the ja3proxy service. */
  url: string | URL;
  /** Bearer token of the service. */
  token: string;
  /** Replaces the global `fetch` for calls to the service. */
  fetch?: typeof globalThis.fetch | undefined;
  /**
   * Extra headers for calls to the service, never for targets. A function is called for every
   * call, for example to add the current `traceparent`.
   */
  headers?: HeadersInput | (() => HeadersInput) | undefined;
}

export interface Client extends AsyncDisposable {
  /** Open a session with managed cookies. Contacts the service with the first request. */
  session(options: SessionOptions & { cookies: 'managed' }): CookieSession;
  /** Open a session. Contacts the service with the first request. */
  session(options: SessionOptions): Session;
  /** Profiles and limits of the running service. Also proves that address and token are right. */
  capabilities(): Promise<Capabilities>;
  /** Close all sessions. Never rejects; calling it again is harmless. */
  close(): Promise<void>;
}

/** Create a client for one ja3proxy service. This alone contacts nothing. */
export function createClient(options: ClientOptions): Client {
  const service = new Service(options);
  const open = new Set<ServiceSession>();
  let closing: Promise<void> | undefined;
  const assertOpen = () => {
    if (service.closed) throw new Ja3ProxyError({ code: 'SESSION_CLOSED', sent: 'no', source: 'caller', message: 'The client is closed.' });
  };
  const close = () => {
    service.closed = true;
    return closing ??= Promise.all([...open].map(session => session.close())).then(() => service.settled());
  };
  return {
    session(sessionOptions: SessionOptions): CookieSession {
      assertOpen();
      return new ServiceSession(service, open, sessionOptions);
    },
    async capabilities() {
      assertOpen();
      return service.control('GET', '/capabilities', undefined, parseCapabilities);
    },
    close,
    [Symbol.asyncDispose]: close,
  };
}
