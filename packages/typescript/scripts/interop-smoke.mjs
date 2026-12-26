import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createClient, exchangeOf, headerPairsOf, Ja3ProxyError } from '@sellaro/ja3proxy';

// Exercises the package against a real Rust service, never a mock or a public target.
// Start the service separately with ALLOW_PRIVATE_IPS=true and set JA3_PROXY_URL and
// JA3_PROXY_TOKEN. JA3_SMOKE_ORIGIN_HOST names this machine as the service sees it:
// 127.0.0.1 with host networking, host.docker.internal on Docker Desktop.
// Optional: JA3_SMOKE_ORIGIN_PORT, JA3_SMOKE_ORIGIN_BIND, JA3_SMOKE_TLS_PROFILE.
const url = process.env.JA3_PROXY_URL;
const token = process.env.JA3_PROXY_TOKEN;
assert.ok(url && token, 'JA3_PROXY_URL and JA3_PROXY_TOKEN must name a running service.');
const host = process.env.JA3_SMOKE_ORIGIN_HOST ?? '127.0.0.1';
const browser = { profile: process.env.JA3_SMOKE_TLS_PROFILE ?? 'chrome_120', emulateHeaders: false };

const originProcess = fork(fileURLToPath(new URL('./interop-origin.mjs', import.meta.url)), [], {
  stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key))),
});
const [{ port }] = await Promise.race([
  once(originProcess, 'message', { signal: AbortSignal.timeout(10_000) }),
  once(originProcess, 'exit').then(() => { throw new Error('The test origin exited early.'); }),
]);
const origin = `http://${host}:${port}`;
const expected = Uint8Array.from({ length: 196_613 }, (_, index) => index % 251);

async function failure(promise, code, sent, source) {
  const error = await promise.then(() => assert.fail(`${code} expected`), reason => reason);
  assert.ok(error instanceof Ja3ProxyError, String(error));
  assert.deepEqual([error.code, error.sent, error.source], [code, sent, source]);
  return error;
}
/** A port of this machine that refuses connections. */
async function closedPort() {
  const server = createServer().listen(0);
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

const client = createClient({ url, token, headers: () => ({ traceparent: `00-${'ab'.repeat(16)}-${'cd'.repeat(8)}-01` }) });
try {
  const intruder = createClient({ url, token: 'an-invalid-token-with-32-characters' });
  await failure(intruder.capabilities(), 'UNAUTHORIZED', 'no', 'service');
  assert.ok((await client.capabilities()).profiles.includes(browser.profile));

  const session = client.session({ via: 'direct', browser });
  async function* upload() {
    yield expected.subarray(0, 65_537);
    yield expected.subarray(65_537, 131_074);
    yield expected.subarray(131_074);
  }
  for (const body of [expected, upload(), new Blob([expected])]) {
    const echo = await session.fetch(`${origin}/echo`, { method: 'POST', body });
    assert.deepEqual(new Uint8Array(await echo.arrayBuffer()), expected);
    const diagnostics = await exchangeOf(echo);
    assert.equal(diagnostics.requestBytes, expected.length);
    assert.equal(diagnostics.responseBytes, expected.length);
    assert.equal(diagnostics.traceId, 'ab'.repeat(16));
  }

  const received = await (await session.fetch(`${origin}/headers`, {
    headers: [['x-z', '1'], ['x-a', '2'], ['x-a', 'again'], ['x-m', '3']],
  })).json();
  assert.deepEqual(received.filter(([name]) => name.startsWith('x-')), [['x-z', '1'], ['x-a', '2'], ['x-a', 'again'], ['x-m', '3']]);

  const redirect = await session.fetch(`${origin}/redirect`);
  assert.deepEqual([redirect.status, redirect.url], [302, `${origin}/redirect`]);
  assert.deepEqual(redirect.headers.getSetCookie(), ['a=1', 'b=2']);
  assert.equal(headerPairsOf(redirect).filter(([name]) => name === 'set-cookie').length, 2);
  await redirect.body?.cancel();
  const head = await session.fetch(`${origin}/stream`, { method: 'HEAD' });
  assert.deepEqual([head.status, head.body], [200, null]);

  const oversize = await session.fetch(`${origin}/oversize`, { maxResponseBytes: 1024 });
  const tooLarge = await failure(oversize.arrayBuffer(), 'BODY_TOO_LARGE', 'yes', 'target');
  await assert.rejects(exchangeOf(oversize), tooLarge);

  // Delivery, proxy reason and connect timeout as the service reports them.
  const closed = await closedPort();
  await failure(session.fetch(`http://${host}:${closed}/`), 'CONNECT_ERROR', 'no', 'target');
  const large = new Uint8Array(4 * 1024 * 1024);
  async function* slowUpload() {
    for (let index = 0; index < 64; index++) yield large.subarray(0, 65_536);
  }
  await failure(session.fetch(`http://${host}:${closed}/`, { method: 'POST', body: slowUpload() }), 'CONNECT_ERROR', 'no', 'target');
  const proxied = client.session({ via: `socks5://user:password@${host}:${closed}`, browser });
  const unreachable = await failure(proxied.fetch(`${origin}/stream`), 'PROXY_ERROR', 'no', 'proxy');
  assert.equal(unreachable.proxyReason, 'unreachable');
  const silent = createServer(() => undefined).listen(0);
  await once(silent, 'listening');
  await failure(session.fetch(`https://${host}:${silent.address().port}/`, { connectTimeoutMs: 200 }), 'TIMEOUT', 'no', 'target');
  silent.close();
  await failure(session.fetch(`${origin}/hang`, { timeoutMs: 300 }), 'TIMEOUT', 'maybe', 'target');
  await failure(session.fetch(`${origin}/hang-up`), 'PROTOCOL_ERROR', 'maybe', 'target');

  const controller = new AbortController();
  const slow = await session.fetch(`${origin}/slow`, { signal: controller.signal });
  controller.abort();
  await failure(slow.arrayBuffer(), 'CANCELLED', 'yes', 'caller');
  const abandoned = await session.fetch(`${origin}/slow`);
  await abandoned.body.cancel();

  const managed = client.session({ via: 'direct', browser, cookies: 'managed', origins: [origin] });
  const cookies = async owner => (await owner.fetch(`${origin}/cookies`)).text();
  await (await managed.fetch(`${origin}/cookies/set`)).text();
  assert.equal(await cookies(managed), 'smoke=server');
  assert.equal((await managed.cookies.get(origin)).find(({ name }) => name === 'smoke')?.value, 'server');
  const imported = client.session({ via: 'direct', browser, cookies: 'managed', origins: [origin] });
  await imported.cookies.import(await managed.cookies.export());
  await managed.cookies.set(origin, 'smoke=client; Path=/; HttpOnly');
  await managed.update({ browser: { ...browser, userAgent: 'Smoke' } });
  assert.equal(await cookies(managed), 'smoke=client');
  assert.equal(await cookies(imported), 'smoke=server');
  const agent = await (await managed.fetch(`${origin}/headers`)).json();
  assert.ok(agent.some(([name, value]) => name === 'user-agent' && value === 'Smoke'));

  const brief = client.session({ via: 'direct', browser, cookies: 'managed', origins: [origin], idleTimeoutMs: 100 });
  await brief.cookies.set(origin, 'smoke=kept; Path=/');
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(await cookies(brief), 'smoke=kept');
  console.log('Interop with the real service passed.');
} finally {
  await client.close();
  if (originProcess.exitCode === null && originProcess.signalCode === null) {
    const exited = once(originProcess, 'exit');
    if (originProcess.connected) originProcess.send('close');
    const kill = setTimeout(() => originProcess.kill(), 3000);
    await exited;
    clearTimeout(kill);
  }
}
