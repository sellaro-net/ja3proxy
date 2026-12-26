# API reference

[Home](../README.md) · [Usage guide](usage.md) · [Configuration](configuration.md)

[Endpoints](#endpoints) · [Requests](#request-metadata) · [Wire format](#wire-format) · [Contexts](#contexts) · [Cookies](#cookies) · [Diagnostics](#diagnostics) · [Errors](#errors)

## Endpoints

All paths are relative to the service root. Every endpoint except `/health`
requires `Authorization: Bearer <JA3_PROXY_TOKEN>`. Unknown paths are authenticated
too. Control requests and responses use JSON; `/request` uses binary framing.

| Method | Path | Purpose | Success |
|---|---|---|---|
| GET | `/health` | Public, non-sensitive liveness | 200 |
| GET | `/capabilities` | Service identity, profiles and operational limits | 200 |
| POST | `/request` | Perform one explicit upstream request | 200 framed stream |
| POST | `/contexts` | Create a scoped connection/cookie context | 201 JSON |
| DELETE | `/contexts/{id}` | Close a context | 204 |
| POST | `/contexts/{id}/cookies` | Select, set, export or import cookies | 200 JSON |
| DELETE | `/requests/{id}` | Cancel queued or active work | 204 |
| POST | `/requests/{id}/status` | Read current or retained terminal status | 200 JSON |

The DELETE endpoints and request-status endpoint take `{ "partition": "demo" }`
as their JSON body. Never place secrets or cookie snapshots in query strings.

For service-side correlation, callers may send a W3C `traceparent` HTTP header
to the service (including through the SDK's `serviceHeaders` hook). A valid
version `00` header has lowercase, nonzero 32-hex trace and 16-hex parent-span
IDs. The service continues that trace with its own new span ID; it does not
reuse the incoming parent-span ID. Without valid incoming context, the service
starts a new trace. `tracestate` and `baggage` are not exposed in diagnostics.

The terminal request log records `trace_id` and `span_id` on both success and
failure; its request span also records `parent_span_id` when a valid parent was
received. This is local structured logging, not a telemetry exporter.

### Capabilities

`GET /capabilities` identifies the service with `service: "ja3proxy"` and exposes:

- `build`: the compiled package release identifier.
- `profiles` and `headerDescriptors`: supported profile names and emulated headers.
- `profileAliases`: alias name → the concrete profile it resolves to
  (see [Profiles](#profiles)).
- `framing`: `contentType`, `maxMetadataBytes`, `maxDataBytes`, `maxUploadFrames`.
- `limits`: raw upload/decoded response sizes, timeouts, headers, concurrency,
  queues, envelope readers, contexts, cookies and request-registry retention.
- `modes`: supported `egress`, `cookies`, `stream` and `cancel` operations.

Validate the service identity, media type and capabilities your client actually
needs. Do not assume the defaults in the configuration guide are the limits of
a particular running instance.

## Request metadata

The first request frame contains this JSON shape:

```json
{
  "requestId": "a-unique-request-id",
  "partition": "demo",
  "connection": {
    "egress": { "mode": "direct" },
    "identity": { "tlsProfile": "chrome_155", "emulateHeaders": true }
  },
  "url": "https://example.com/",
  "method": "GET",
  "headers": [["accept", "text/html"]],
  "hasBody": false,
  "timeoutMs": 30000,
  "maxResponseBytes": 2097152,
  "attempt": 0
}
```

| Field | Requirement |
|---|---|
| `requestId` | Unique opaque identifier, 1–128 printable non-space ASCII bytes. Recent IDs cannot be reused. |
| `partition` | Opaque isolation key, 1–128 printable non-space ASCII bytes. Do not share it across unrelated users/sessions. |
| `connection` / `contextId` | Supply exactly one. A context already fixes its connection identity. |
| `url` | HTTP(S) destination, subject to address and context-origin policies. |
| `method` | HTTP method. Redirects are returned, not followed. |
| `headers` | Required array of `[name, value]` pairs. Repeated headers are supported. |
| `headerOrder` | Optional `"caller"` (default) or `"browser"`; see [header order](#header-order). Other values are rejected with `INVALID_REQUEST`. |
| `hasBody` | Required boolean. `false` preserves a genuinely bodyless upstream request. |
| `bodyLength` | Optional exact raw byte count; enforced when supplied. |
| `timeoutMs` | Positive total budget including admission, upload and response, within service limits. |
| `connectTimeoutMs` | Optional budget for opening a new connection, default `10000`; see [connect timeout](#connect-timeout). Positive and no larger than the service's `maxTimeoutMs`. |
| `maxResponseBytes` | Positive decoded-body cap, no larger than the service limit. |
| `attempt` | Actual caller attempt ordinal, starting at zero. It does not enable retries. |

Unknown input fields are rejected. Bound raw upload bytes, frame count and header
sizes independently; a small decoded-response budget does not change these caps.

### Connect timeout

`connectTimeoutMs` covers everything until a new connection is usable: DNS, TCP,
proxy negotiation and the TLS handshake. It belongs to the request, not to its
context: requests in one context may use different values, and changing the value
does not open another pool. A request that finds an idle pooled connection does
not consume it, and it never limits upload or response time. `timeoutMs` keeps
bounding the whole request, so a larger `connectTimeoutMs` has no effect.

### Egress and identity

`connection.egress` is either `{ "mode": "direct" }` or
`{ "mode": "proxy", "url": "http://proxy.example:3128" }`. Proxy URL schemes
are `http`, `https`, `socks4`, `socks4a`, `socks5` and `socks5h`. HTTP(S)/SOCKS5
credentials use URL userinfo; SOCKS4 supports a user ID, not a password.

`identity` contains `tlsProfile`, required `emulateHeaders` and optional fixed
`userAgent`. Discover profiles through `/capabilities`. With header emulation
disabled, caller headers and protocol-required generated fields remain; response
decompression is still active. A request cannot contradict a context's fixed UA.

### Profiles

A profile fixes the TLS ClientHello, the HTTP/2 connection settings and, with
`emulateHeaders: true`, the default request headers.

- `chrome_100` … `chrome_149`, `edge_*`, `opera_*`, `firefox_*`, `safari_*` and
  `okhttp_*` come from the pinned `wreq-util` registry.
- `chrome_150`: `chrome_149` plus the ML-DSA signature algorithms
  (`0x0904`–`0x0906`).
- `chrome_154`, `chrome_155`: `chrome_150` plus a GREASE signature algorithm,
  the `trust_anchors` extension (`0xca34`) with Chrome's Trust Anchor IDs and
  the `server_padding` extension (`0x12e0`). Both produce the network
  fingerprint measured on Chrome 154/155: JA4
  `t13d1518h2_8daaf6152771_4980c97edce0` (fresh handshake) and HTTP/2
  `1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p`. Emulated headers are a
  Windows Chrome of that version (`sec-ch-ua` derived from the major version;
  `chrome_155` adds `image/jxl` to the navigation `accept`).

`chrome_stable` is an alias for the newest concrete Chrome profile, currently
`chrome_155`; `profileAliases` in `/capabilities` shows the mapping. Aliases are
accepted wherever a profile is; diagnostics and context metadata report the
concrete profile. The alias moves with new releases, so pin a concrete profile
when the identity must stay fixed (for example, state bound to a user agent).

A scheduled workflow (`.github/workflows/chrome-freshness.yml`) compares the
newest `chrome_<N>` profile with Chrome stable weekly and keeps one issue open
while the gap exceeds two major versions.

#### Header order

`headerOrder` selects the wire order of the request headers, for connection and
context requests alike:

- `"caller"` (default, also when the field is absent): headers are sent in the
  order of `headers`, byte for byte, as in earlier releases.
- `"browser"`: `chrome_*` profiles (with or without header emulation) send the
  headers in Chrome's order for the request kind, independent of the order the
  caller supplies them. Non-Chrome profiles ignore the setting and keep the
  caller's order.

Chrome order templates used by `"browser"`:

| Kind | Selected when | Order (HTTP/2, after pseudo headers) |
|------|---------------|--------------------------------------|
| Navigation | `sec-fetch-mode: navigate`; else `sec-fetch-dest` `document`/`iframe`/`frame`/`fencedframe`; else `upgrade-insecure-requests` or `sec-fetch-user` present; else a GET/HEAD without body | `content-length`, `cache-control`, `sec-ch-ua`, `sec-ch-ua-mobile`, `sec-ch-ua-platform`, `upgrade-insecure-requests`, `content-type`, `user-agent`, *other*, `origin`, `accept`, `sec-fetch-site`, `sec-fetch-mode`, `sec-fetch-user`, `sec-fetch-dest`, `referer`, `accept-encoding`, `accept-language`, `cookie`, `priority` |
| Fetch | any other request without body (not POST/PUT/PATCH) | `sec-ch-ua-platform`, `sec-ch-ua`, `user-agent`, *other*, `sec-ch-ua-mobile`, `accept`, `origin`, `sec-fetch-site`, `sec-fetch-mode`, `sec-fetch-dest`, `referer`, `accept-encoding`, `accept-language`, `cookie`, `priority` |
| Fetch with body | any other request with a body, POST, PUT or PATCH | `content-length`, `sec-ch-ua-platform`, `sec-ch-ua`, `content-type`, *other*, `sec-ch-ua-mobile`, `user-agent`, `accept`, `origin`, `sec-fetch-site`, `sec-fetch-mode`, `sec-fetch-dest`, `referer`, `accept-encoding`, `accept-language`, `cookie`, `priority` |

*other* are headers not named in the row, in caller order, at the position
where Chrome places headers set by a page or extension. The request kind and
urgency use the caller's value, falling back to the emulated default. Values,
repeated headers and cookie handling are unchanged. HTTP/1 requests use the same
order behind `host`.

#### HTTP/2 priority

For `chrome_154` and `chrome_155` the HEADERS frame weight follows the urgency
of the effective `priority` header like Chrome, with either `headerOrder`:
`u=0` → 256, `u=1` → 220, `u=2` → 183, `u=3` or no `u` → 147, `u=4` → 110,
`u=5` → 74, `u=6` → 37, `u=7` → 1. Without a `priority` header the connection
default (220) applies. Other profiles always use their connection default.

## Wire format

**Media type:** `application/vnd.ja3proxy`

```text
+------------+----------------------+-------------------+
| kind: u8   | length: u32 big-endian| payload: length B |
+------------+----------------------+-------------------+
```

A frame may cross arbitrary HTTP chunks. Never equate an HTTP read with a frame.
The implementation caps JSON metadata and each data frame at 65,536 bytes; consult
`framing` for the negotiated bounds and maximum upload-frame count.

| Direction | Kind | Payload | Placement |
|---|---:|---|---|
| Request | 1 | UTF-8 JSON request metadata | Exactly once, first |
| Request | 2 | Raw body bytes | Zero or more |
| Request | 3 | Empty payload | Exactly once, last |
| Response | 1 | JSON response metadata | Once, before body/success |
| Response | 2 | Raw decoded upstream bytes | Zero or more |
| Response | 3 | JSON final diagnostics | Successful terminal |
| Response | 4 | JSON transport error | Failed terminal, including before metadata |

### Response metadata

The metadata frame contains `requestId`, upstream `status`, repeated `headers`,
initial `diagnostics`, and optional `cookieRevision`. Header values are pairs,
not an object that loses duplicates. HTTP obs-text response field bytes are
represented as Latin-1 characters. Hop-by-hop headers and stale decompression
framing are removed; HEAD representation metadata is preserved.

### Completion rules

1. Require exactly one terminal frame. EOF alone is never success.
2. Reject duplicate metadata, invalid order, truncation and bytes after terminal.
3. Honor kind 4 even after body bytes have already been delivered.
4. Distinguish service HTTP status, upstream HTTP status and terminal transport outcome.

For example, service HTTP 200 can contain upstream HTTP 429 with a successful
terminal frame. Conversely, upstream HTTP 200 can be followed by a decoded-size
or timeout failure. A file should only be committed after successful terminal
validation; see the [Python example](../examples/request.py).

## Contexts

Create a context with `POST /contexts`:

```json
{
  "partition": "demo",
  "connection": {
    "egress": { "mode": "direct" },
    "identity": { "tlsProfile": "chrome_155", "emulateHeaders": true }
  },
  "cookieMode": "managed",
  "allowedOrigins": ["https://example.com"],
  "ttlMs": 60000
}
```

The reply contains `contextId`, `partition`, `expiresAtMs`, `revision`,
`cookieMode` and `identity`. Use `contextId` instead of `connection` in requests.
`ttlMs` is an optional idle TTL; idle and absolute maximum age are bounded by the
service. Closing/expiry cancels live users and releases connection pools/cookies.

| Mode | Behavior |
|---|---|
| `external` | No cookie storage. The application owns its Cookie/Set-Cookie policy. `allowedOrigins` may be empty. |
| `managed` | The service owns cookie selection and ingestion. Caller Cookie headers conflict. Explicit origins are required. |

Managed origins must share one fixed schemeful first-party site, including
private public-suffix boundaries. `https://api.example.com` and
`https://shop.example.com` may share a context; different schemes, unrelated sites
or separate tenants under `github.io` may not. This is not a cross-site browser
model. A missing/expired managed context is not silently recreated.

## Cookies

`POST /contexts/{id}/cookies` always includes `partition`:

| `operation` | Additional fields | Returned fields |
|---|---|---|
| `select` | `url` | `revision`, `cookies` |
| `set` | `url`, `cookies` as Set-Cookie strings, `expectedRevision` | `revision` |
| `export` | — | `revision`, `snapshot` |
| `import` | `snapshot`, `expectedRevision` | `revision` |

A snapshot has exactly this shape:

```json
{
  "partitionKey": "https://example.com",
  "cookies": [{
    "name": "session", "value": "example-value", "domain": "example.com",
    "path": "/", "secure": true, "httpOnly": true, "hostOnly": true,
    "partitioned": false, "sameSite": "Lax"
  }]
}
```

Records require `name`, `value`, `domain`, `path`, `secure`, `httpOnly`,
`hostOnly` and `partitioned`; `sameSite` (`Strict`, `Lax`, `None`) and absolute
`expiresAtMs` are optional. Import rejects a different `partitionKey`, even for
an empty snapshot. Mutations are atomic and compare `expectedRevision` against
the current revision; response-cookie ingestion may have advanced it.

Domain/path, Secure, expiry, public-suffix and cookie-prefix protections apply.
Partitioned and ordinary cookies have separate keys/deletions but share capacity
limits. `Partitioned` requires Secure and stays bound to the context's first-party
site. Invalid individual upstream cookies are discarded; explicit mutations are
strict, and capacity failures are not hidden. See [cookie examples](usage.md#cookie-sessions).

## Diagnostics

This service's diagnostics (response metadata, terminal frames, status and
errors with diagnostics) contain:

| Fields | Meaning |
|---|---|
| `requestId`, `attempt` | Correlation with the exact request/attempt |
| `traceId`, `spanId` | Required matching trace context: nonzero lowercase 32-hex trace ID (continued from valid incoming `traceparent` or newly created), and nonzero lowercase 16-hex service span ID |
| `phase` | `queued`, `preparing`, `upstream`, `body`, `complete` |
| `delivery` | `not_started`, `possibly_sent`, `response_started` |
| `queueMs`, `headersMs`, `bodyMs`, `totalMs` | Measured times; unavailable header/body times are null |
| `requestBytes`, `responseBytes` | Counted raw upload and decoded response bytes |
| `tlsProfile` | Selected fingerprint profile |
| `clientReused` | Optional client-reuse observation, **not** a claim about TCP socket reuse |
| `contextId`, `cookieRevision` | Optional scoped state identifiers |

Request status returns `state` (`queued`, `active`, `complete`, `failed`),
`diagnostics`, and `error` on failure. Status/duplicate-ID retention is bounded;
not finding an old request is not proof it was never sent.

A cancellation request signals owned work; final diagnostics are committed only
after execution can no longer send. `possibly_sent` must never be treated as
permission to replay a write. The SDK's pre-service/local failure diagnostics
have neither ID. During a mixed-version rollout, the SDK also accepts diagnostics
from the earlier service with a valid `traceId` but no `spanId` when it received
`traceparent`, or neither ID otherwise. It rejects a span ID without a trace ID
and malformed IDs. This service always emits both IDs.

Trace context is for service-side correlation only: the SDK removes
`traceparent`, `tracestate` and `baggage` from upstream request headers, and
the service rejects them if supplied in upstream metadata. None is forwarded
to providers or included in error messages.

### Delivery

`delivery` states what is proven about the upstream request:

| Value | Meaning |
|---|---|
| `not_started` | No part of the HTTP request left the service. This includes a connection that was never established: DNS, TCP, proxy negotiation, TLS handshake or connect timeout, and a deadline or cancellation in one of these steps. |
| `possibly_sent` | A usable connection existed. The request may have been sent, in part or completely. A reused pooled connection that breaks always counts as possibly sent. |
| `response_started` | Upstream response headers arrived. |

`not_started` is only reported when it is proven; every doubt is `possibly_sent`.
`requestBytes` counts bytes received from the caller and can be positive in either case.

## Errors

Errors contain a stable `code`, a safe German `message`, and diagnostics when
available. A stream error uses kind 4; control/envelope errors use JSON HTTP
responses. The HTTP mappings below apply to those JSON error responses, not to
an already-open framed HTTP 200 response.

| Code | HTTP | Interpretation |
|---|---:|---|
| `UNAUTHORIZED` | 401 | Missing/invalid service authentication |
| `INVALID_REQUEST`, `INVALID_PROFILE`, `EGRESS_REQUIRED`, `UNSUPPORTED_CAPABILITY` | 400 | Invalid input or unsupported contract feature |
| `SSRF_BLOCKED` | 400 | Address/origin policy refusal |
| `PROTOCOL_ERROR`, `CANCELLED` | 400 | Malformed/incomplete stream or cancellation |
| `CONTEXT_NOT_FOUND` | 404 | Context unavailable to this owner |
| `CONTEXT_CONFLICT`, `DUPLICATE_REQUEST` | 409 | State/identity/revision conflict or reused request ID |
| `BODY_TOO_LARGE`, `COOKIE_LIMIT` | 413 | Byte/cookie bound exceeded |
| `BUSY`, `CONTEXT_LIMIT` | 429 | Bounded capacity exhausted |
| `DNS_ERROR`, `PROXY_ERROR`, `TLS_ERROR`, `CONNECT_ERROR` | 502 | Transport establishment failure |
| `TIMEOUT` | 504 | Total or connect budget exhausted; `delivery` tells whether anything was sent |
| `UNKNOWN` | 500 | Internal failure |

### Proxy reason

`PROXY_ERROR` carries the optional field `proxyReason` when the service knows why
the proxy did not open a connection. It never contains hosts or credentials.

| `proxyReason` | Meaning |
|---|---|
| `credentials_rejected` | SOCKS authentication failed, or the proxy accepts none of the offered methods |
| `target_refused` | The SOCKS proxy answered, but did not connect to the target |
| `unreachable` | The proxy host did not resolve or did not accept a connection |
| `timed_out` | The connect timeout expired while only the proxy could be pending |

The field is absent when the reason is not known from a typed error:

- An HTTP(S) proxy that rejects `CONNECT` (`407` as well as any other status)
  yields `PROXY_ERROR` without a reason; the backend does not expose the status.
- A connect timeout through an HTTP(S) proxy to an `https` target yields
  `TIMEOUT`, because the target's TLS handshake may be what is pending. The same
  holds for a SOCKS proxy after it accepted the TCP connection.
- A failed TLS handshake with an `https` proxy yields `TLS_ERROR`.

Inspect the delivery state before making an application-level retry decision.
There is no hidden retry, redirect or direct-egress fallback inside the service.
