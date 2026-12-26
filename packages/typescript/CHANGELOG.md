# Changelog

Only `@sellaro/ja3proxy` SDK releases are recorded here. SDK tags use `sdk-v*`;
Rust image releases have a separate lifecycle. Subsequent entries summarize SDK
and shared wire-contract commits since the previous SDK tag.

## [2.0.2](https://github.com/sellaro-net/ja3proxy/compare/sdk-v2.0.1...sdk-v2.0.2)

- fix\(sdk\): release a session aborted while opening; stricter proof of an unsent request \(\#62\) ([3c4a267](https://github.com/sellaro-net/ja3proxy/commit/3c4a2678658f7e6342c696f8b45040e8d79d994f))

[Reviewed source changes](https://github.com/sellaro-net/ja3proxy/compare/sdk-v2.0.1...3c4a2678658f7e6342c696f8b45040e8d79d994f)

## [2.0.1](https://github.com/sellaro-net/ja3proxy/compare/sdk-v2.0.0...sdk-v2.0.1)

- fix\(sdk\): closing a session waits only for its own service calls \(\#60\) ([2be4a4f](https://github.com/sellaro-net/ja3proxy/commit/2be4a4fc9d125864bd7d99bbaea7aaf1919a10a4))

[Reviewed source changes](https://github.com/sellaro-net/ja3proxy/compare/sdk-v2.0.0...2be4a4fc9d125864bd7d99bbaea7aaf1919a10a4)

## [2.0.0](https://github.com/sellaro-net/ja3proxy/compare/sdk-v1.1.0...sdk-v2.0.0)

Version 2 is a complete rewrite with a smaller API. The
[migration table](https://github.com/sellaro-net/ja3proxy/blob/main/packages/typescript/README.md#migrating-from-v1)
maps every part of version 1.

- `createClient()` and `client.session()` replace the client, stream, fetch-adapter and
  session APIs. `session.fetch()` returns standard streaming `Response` objects.
- The way to the target (`via`) and the browser profile are required for each session.
  There is no default egress.
- One error class, `Ja3ProxyError`: `sent` tells whether the request reached the target,
  `source` tells an unreachable service from an unreachable proxy or target, and
  `proxyReason` names why a proxy failed.
- `exchangeOf(response)` settles with the service's terminal diagnostics. A body that
  breaks off is an error for its reader, too.
- `connectTimeoutMs` per request.
- Headers given as pairs keep their order; headers given as an object use the order of
  the browser profile.
- Sessions open lazily, release their connections when idle, and keep managed cookies
  through both. Changing the proxy or the browser with `session.update()` keeps them, too.
- Removed: `@sellaro/ja3proxy/sync`, client-side queues and buffer budgets, observers,
  generated validators and the CommonJS build. `require()` loads the ESM build.

### Merged changes

- TypeScript SDK 2: sessions, standard fetch and typed errors \(\#55\) ([a7f9043](https://github.com/sellaro-net/ja3proxy/commit/a7f9043d9bf4ec95f023991150faaf1a32e1a28b))
- Honest delivery state, proxy reason and connect timeout per request \(\#54\) ([6de49d7](https://github.com/sellaro-net/ja3proxy/commit/6de49d734254b95e5b4f95a7fbd7d75e439ce01b))
- Refresh dependencies, keep one Chrome freshness issue, fix sync timeout code \(\#56\) ([fe325af](https://github.com/sellaro-net/ja3proxy/commit/fe325aff2db6fa90bfb049ea5d65b18a37b53388))

[Reviewed source changes](https://github.com/sellaro-net/ja3proxy/compare/sdk-v1.1.0...a7f9043d9bf4ec95f023991150faaf1a32e1a28b)

## [1.1.0](https://github.com/sellaro-net/ja3proxy/compare/sdk-v1.0.1...sdk-v1.1.0)

- SDK: observer references on results and errors \(\#37\) ([f8bd3c4](https://github.com/sellaro-net/ja3proxy/commit/f8bd3c43414c9bd99d5b984c8907018e45a44e4c))
- build\(deps\): pin http2 to upstream without a fork; document browser fidelity and add AGENTS.md \(\#36\) ([ce7507a](https://github.com/sellaro-net/ja3proxy/commit/ce7507a6664582a1ee7fd5d871b4b14de256fcfd))
- Chrome 154/155 profiles, chrome\_stable alias, browser header order; wreq/http2 from forks \(\#35\) ([02daf3a](https://github.com/sellaro-net/ja3proxy/commit/02daf3adf9c354b107ed8496bc02b38fd37e3089))
- feat\(emulation\): Profil chrome\_150 mit ML-DSA-Signaturalgorithmen \(btls mit ML-DSA im TLS-Katalog\) \(\#33\) ([89bf273](https://github.com/sellaro-net/ja3proxy/commit/89bf2737d473e24c80e22639040ec8a28b7ad49a))
- Merge pull request \#30 from sellaro-net/ja3-trace-bridge ([d2abe4c](https://github.com/sellaro-net/ja3proxy/commit/d2abe4cc924acdc4b58fa5ac699e5d591b296bbc))

[Reviewed source changes](https://github.com/sellaro-net/ja3proxy/compare/sdk-v1.0.1...f8bd3c43414c9bd99d5b984c8907018e45a44e4c)

## [1.0.1](https://github.com/sellaro-net/ja3proxy/compare/sdk-v1.0.0...sdk-v1.0.1)

- feat\(release\): automate reviewed SDK releases with npm OIDC \(\#19\) ([d052b86](https://github.com/sellaro-net/ja3proxy/commit/d052b86275fad0d578b648047b205ca1b0b7ff51))

[Reviewed source changes](https://github.com/sellaro-net/ja3proxy/compare/sdk-v1.0.0...d052b86275fad0d578b648047b205ca1b0b7ff51)

## [1.0.0](https://github.com/sellaro-net/ja3proxy/tree/sdk-v1.0.0)

Initial public, MIT-licensed SDK for Node.js 22.14 or newer, with no npm runtime
dependencies. The MIT grant applies to the SDK, not the Rust repository.

- Async buffered requests and framed streaming with explicit terminal completion,
  bounded response sizes, cancellation, and a shared total deadline.
- A closeable fetch adapter and owned sessions with managed cookies, revision-checked
  imports, identity rebinding, and bounded draining.
- A synchronous Worker/Atomics bridge with bounded IPC and ordered `requestMany()`
  results, exposed separately as `@sellaro/ja3proxy/sync`.
- ESM and CommonJS exports with TypeScript declarations, generated Rust DTO
  validators, shared contract fixtures, and real-service package interoperability.

[Released source](https://github.com/sellaro-net/ja3proxy/commit/34c39e02a879255943e931b5cca30107aa36316f).
