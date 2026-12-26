# @sellaro/ja3proxy

TypeScript client for [ja3proxy](https://github.com/sellaro-net/ja3proxy), an HTTP
service that sends requests with browser TLS and HTTP/2 fingerprints. The client
gives you `fetch` with an explicit way to the target, a browser identity and,
if you want, a cookie jar.

- Standard `Response` objects with streaming bodies.
- No runtime dependencies. ESM, Node.js 22.14 or newer; `require()` works too.
- Nothing happens behind your back: no retries, no followed redirects, no direct
  connection when a proxy fails.

## Quick start

You need a running [ja3proxy service](https://github.com/sellaro-net/ja3proxy#quick-start)
and its token.

```sh
npm install @sellaro/ja3proxy
```

```ts
import { createClient, exchangeOf } from '@sellaro/ja3proxy';

await using client = createClient({ url: 'http://127.0.0.1:8080', token: process.env.JA3_PROXY_TOKEN! });
const session = client.session({ via: 'direct', browser: { profile: 'chrome_155' } });

const response = await session.fetch('https://example.com/');
console.log(response.status, await response.text());

const diagnostics = await exchangeOf(response);
console.log(`${diagnostics.totalMs} ms, trace ${diagnostics.traceId}`);
```

`await using` closes the client at the end of the scope; it needs TypeScript or
Node.js 24. In a long-running program, keep one client and call `await client.close()`
on shutdown.

## Sessions

A session is a connection pool with one browser identity and one way to the target.
Create it once and use it for all requests that belong together.

```ts
const session = client.session({
  via: 'http://user:password@proxy.example:3128', // or 'direct'
  browser: { profile: 'chrome_155' },
});
```

| Option | Meaning |
|---|---|
| `via` | `'direct'` or a proxy URL (`http`, `https`, `socks4`, `socks4a`, `socks5`, `socks5h`). Required: there is no default and no fallback. |
| `browser.profile` | A profile from `client.capabilities()`. `chrome_stable` follows the newest one; name a version if the identity must not change. |
| `browser.userAgent` | Replaces the user agent of the profile. |
| `browser.emulateHeaders` | Send the browser's default headers. Default `true`. |
| `cookies` | `'none'` (default) or `'managed'`, see [cookies](#cookies). |
| `origins` | The only origins the session may request. Required for managed cookies. |
| `partition` | Isolation key at the service, random by default. The service limits concurrent and queued requests per partition and answers `BUSY` beyond that. |
| `idleTimeoutMs` | Release the connections after this time without a request. Default 60 000. |

The first request opens the session at the service, and an idle session gives its
connections back. Both happen without your help.

To change the proxy or the browser, call `update`. Managed cookies move along, and
responses that already started finish on the old connections:

```ts
await session.update({ via: 'socks5://other.example:1080' });
```

### Requests

`session.fetch(url, init)` takes the usual `method`, `headers`, `body` and `signal`,
and these:

| Option | Meaning |
|---|---|
| `timeoutMs` | Budget for the whole exchange, up to the end of the body. Default 30 000. |
| `connectTimeoutMs` | Budget for opening a connection. The service uses 10 000 by default. |
| `maxResponseBytes` | Limit for the decoded body. Default 16 MiB. |
| `headerOrder` | `'caller'` or `'browser'`. See below. |
| `attempt` | Your own attempt counter, for the diagnostics. |

It resolves when the response headers arrive. An HTTP error status is a response, not
an error, and a redirect is returned like any other response.

**Header order.** Headers given as an array of pairs go out in exactly that order.
Headers given as an object or `Headers` have no meaningful order, so Chrome profiles
send them in Chrome's. `headerOrder` overrides this.

```ts
await session.fetch(url, { headers: [['accept', '*/*'], ['x-first', '1']] }); // this order
await session.fetch(url, { headers: { accept: '*/*', 'x-first': '1' } });     // browser order
```

`Response.headers` sorts names. `headerPairsOf(response)` returns the headers as they
were received.

**Uploads.** `body` accepts everything `fetch` accepts, plus async iterables of
`Uint8Array`. Streams are sent as they are produced.

**Always finish a body.** Read it or call `response.body?.cancel()`. An unread body
occupies the service until `timeoutMs` ends it.

### Diagnostics

`exchangeOf(response)` tells how the exchange ended. It resolves with the service's
[diagnostics](https://github.com/sellaro-net/ja3proxy/blob/main/docs/api.md#diagnostics)
once the body was read completely and the service confirmed it. If the transfer
breaks off, the body reader and `exchangeOf` both reject; a truncated body never looks
complete.

## Cookies

By default, cookies are ordinary headers: you send `cookie` and read `set-cookie`.
With `cookies: 'managed'`, the service keeps a jar for the session.

```ts
const session = client.session({
  via: 'direct',
  browser: { profile: 'chrome_155' },
  cookies: 'managed',
  origins: ['https://example.com', 'https://api.example.com'],
});

await session.fetch('https://example.com/login', { method: 'POST', body: form });
await session.cookies.get('https://example.com/');                  // what a request would send
await session.cookies.set('https://example.com/', 'theme=dark; Path=/');
const snapshot = await session.cookies.export();                    // the whole jar
await otherSession.cookies.import(snapshot);                        // replaces the whole jar
```

All `origins` must belong to the same site and scheme. A snapshot contains login
state: store it like a password.

The jar lives in the memory of the service. When a session is idle, the client holds
the cookies and brings them back with the next request. If the service loses them, for
example in a restart, requests fail with `SESSION_LOST` until you import a snapshot or
open a new session. The client never continues with an empty jar.

## Errors

Everything rejects with `Ja3ProxyError`:

```ts
import { Ja3ProxyError } from '@sellaro/ja3proxy';

try {
  await session.fetch(url, { method: 'POST', body });
} catch (error) {
  if (!(error instanceof Ja3ProxyError)) throw error;
  if (error.source === 'service') alertOperations(error);
  else if (error.source === 'proxy') changeProxy(error.proxyReason);
  else if (error.sent === 'no') tryAgainLater();
  else checkWhetherItTookEffect();
}
```

| Property | Meaning |
|---|---|
| `code` | What happened: a [code of the service](https://github.com/sellaro-net/ja3proxy/blob/main/docs/api.md#errors) or one from the table below. |
| `sent` | `'no'`: proven that the request did not reach the target. `'maybe'`: it may have. `'yes'`: a response had started. |
| `source` | Who has to act: `'service'` (ja3proxy itself), `'proxy'`, `'target'` or `'caller'` (your code). |
| `proxyReason` | With `PROXY_ERROR`, if known: `credentials_rejected`, `target_refused`, `unreachable`, `timed_out`. |
| `diagnostics` | What the service measured, if it got that far. |

| Code of the client | Meaning |
|---|---|
| `SERVICE_UNREACHABLE` | No usable answer from ja3proxy itself. |
| `SERVICE_DISCONNECTED` | The connection to ja3proxy broke during the exchange. |
| `SERVICE_PROTOCOL_ERROR` | The address answered, but not like ja3proxy. |
| `UPLOAD_FAILED` | Your request body failed; `cause` has the original error. |
| `SESSION_LOST` | The service lost the managed cookies. |
| `SESSION_CLOSED` | The session or client was closed. |

- `CONTEXT_NOT_FOUND` means the service forgot a session without managed cookies. The
  next request opens it again; the failed one had `sent: 'no'`.
- A `TIMEOUT` through a proxy names the target as source even if the proxy may have
  been the slow part, because the service cannot always tell.
- A `TIMEOUT` with the source `'service'` can also mean that ja3proxy took longer than ten
  seconds to open a session or to answer `capabilities()` or a cookie call.
- Messages contain neither tokens nor proxy credentials nor target URLs.

## Cancellation

```ts
const controller = new AbortController();
const response = await session.fetch(url, { signal: controller.signal });
controller.abort();
```

An abort rejects with the code `CANCELLED` and your reason as `cause`. A signal from
`AbortSignal.timeout()` rejects with `TIMEOUT` and the source `'caller'`. Both also end the
work at the service, as do `timeoutMs`, `response.body.cancel()` and `session.close()`.
`close()` aborts what is still running, never rejects and can be called repeatedly.

## Tracing

Pass `headers` to add something to every call to the service, for example the current
trace context. These headers never reach a target.

```ts
createClient({ url, token, headers: () => ({ traceparent: currentTraceparent() }) });
```

## Migrating from v1

Version 2 is a rewrite with a new API and works with the same service. Only the option
`connectTimeoutMs` needs a service that knows it; an older one answers `INVALID_REQUEST`.

| v1 | v2 |
|---|---|
| `new Ja3ProxyClient({ baseUrl, token })` | `createClient({ url, token })` |
| `client.request(...)`, `client.stream(...)` | `session.fetch(url, init)`; `await response.arrayBuffer()` or `response.body` |
| `client.tryRequest(...)` | `try`/`catch` with `Ja3ProxyError` |
| `client.createFetch(...)` | `session.fetch`, which fits wherever a `fetch` is expected |
| `client.createSession({ connection, cookieMode, allowedOrigins, ttlMs })` | `client.session({ via, browser, cookies, origins, idleTimeoutMs })`, synchronous |
| `connection.egress`, `connection.identity` | `via`, `browser: { profile, userAgent, emulateHeaders }` |
| `cookieMode: 'external'` | `cookies: 'none'` |
| `session.rebindIdentity(identity)` | `session.update({ browser })`; `update({ via })` also changes the proxy |
| `getCookies`, `setCookies`, `exportCookies`, `importCookies` | `session.cookies.get`, `set`, `export`, `import`, without revisions |
| `stream.completion`, `getResponseCompletion(response)` | `exchangeOf(response)`, which rejects instead of returning a result |
| `Ja3ProxyTransportError`, `isJa3ProxyError` | `Ja3ProxyError`, `instanceof` |
| `error.kind`, `error.delivery` | `error.source`, `error.code`, `error.sent` |
| `serviceHeaders`, `transport` | `headers`, `fetch` |
| `defaultTimeoutMs`, `maxResponseBytes` of the client | the same options on each request |

Removed without replacement:

- `@sellaro/ja3proxy/sync` with its worker. Use the async API.
- Queues and buffer budgets in the client. The service admits requests and answers `BUSY`.
- Observers and references. `exchangeOf` returns the diagnostics; correlate with `traceId`.
- `cancelRequest` and `requestStatus`. Use an `AbortSignal`; diagnostics come with every error.
- The CommonJS build. `require('@sellaro/ja3proxy')` loads the ESM build.

Different behavior:

- `traceparent`, `tracestate` and `baggage` in request headers are rejected instead of
  silently removed.
- Managed cookies survive an idle session.
- `close()` aborts running requests. It has no `drain`: wait for your requests first.
- Request-level `connection` without a session is gone; requests always belong to a session.

## Development

See the [repository README](https://github.com/sellaro-net/ja3proxy#typescript-sdk).
MIT licensed; the grant covers this package, not the rest of the repository.
