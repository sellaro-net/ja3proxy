import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createClient, exchangeOf, Ja3ProxyError } from '../src/index.ts';
import type { Diagnostics, RequestMetadata } from '../src/generated/wire.ts';
import { diagnostics, direct, startService, TOKEN } from './fake-service.ts';

async function failure(promise: Promise<unknown>): Promise<Ja3ProxyError> {
  const error = await promise.then(() => assert.fail('must reject'), (error: unknown) => error);
  assert.ok(error instanceof Ja3ProxyError, String(error));
  return error;
}

test('failures of the target, the proxy and the service are told apart', async t => {
  const service = await startService(t);
  const session = service.client.session(direct);
  const upstreamPhase = { phase: 'upstream' } as const;
  const cases: [string, Partial<Diagnostics>, object, string, string][] = [
    ['CONNECT_ERROR', { ...upstreamPhase, delivery: 'not_started' }, {}, 'no', 'target'],
    ['DNS_ERROR', { ...upstreamPhase, delivery: 'not_started' }, {}, 'no', 'target'],
    ['TLS_ERROR', { ...upstreamPhase, delivery: 'not_started' }, {}, 'no', 'target'],
    ['PROXY_ERROR', { ...upstreamPhase, delivery: 'not_started' }, { proxyReason: 'credentials_rejected' }, 'no', 'proxy'],
    ['PROXY_ERROR', { ...upstreamPhase, delivery: 'not_started' }, {}, 'no', 'proxy'],
    ['TIMEOUT', { phase: 'queued', delivery: 'not_started' }, {}, 'no', 'service'],
    ['TIMEOUT', { ...upstreamPhase, delivery: 'possibly_sent' }, {}, 'maybe', 'target'],
    ['PROTOCOL_ERROR', { ...upstreamPhase, delivery: 'possibly_sent' }, {}, 'maybe', 'target'],
    ['INVALID_REQUEST', { phase: 'preparing', delivery: 'not_started' }, {}, 'no', 'caller'],
    ['SSRF_BLOCKED', { ...upstreamPhase, delivery: 'not_started' }, {}, 'no', 'caller'],
    ['INVALID_PROFILE', { phase: 'preparing', delivery: 'not_started' }, {}, 'no', 'caller'],
    ['CANCELLED', { ...upstreamPhase, delivery: 'possibly_sent' }, {}, 'maybe', 'service'],
  ];
  for (const [code, changes, extra, sent, source] of cases) {
    service.onRequest = upstream => upstream.fail(code, changes, extra);
    const error = await failure(session.fetch('https://example.com/?key=hidden'));
    assert.deepEqual([error.code, error.sent, error.source], [code, sent, source]);
    assert.equal(error.proxyReason, (extra as { proxyReason?: string }).proxyReason);
    assert.equal(error.diagnostics?.delivery, changes.delivery);
    assert.doesNotMatch(error.message, /Fehler|hidden|example/);
  }

  service.onRequest = upstream => upstream.fail('INVALID_REQUEST', { ...upstreamPhase, delivery: 'possibly_sent' });
  const hungUp = await failure(session.fetch('https://example.com/'));
  assert.deepEqual([hungUp.code, hungUp.sent, hungUp.source], ['PROTOCOL_ERROR', 'maybe', 'target']);

  service.onRequest = upstream => upstream.head().data('x').fail('BODY_TOO_LARGE', { phase: 'body' });
  const response = await session.fetch('https://example.com/');
  const error = await failure(response.text());
  assert.deepEqual([error.code, error.sent, error.source], ['BODY_TOO_LARGE', 'yes', 'target']);
  assert.equal(await failure(exchangeOf(response)), error);
});

test('a code or reason of a newer service still fails the request', async t => {
  const service = await startService(t);
  service.onRequest = upstream => upstream.fail('NEW_CODE', { delivery: 'not_started' }, { proxyReason: 'new_reason' });
  const error = await failure(service.client.session(direct).fetch('https://example.com/'));
  assert.deepEqual([error.code, error.sent, error.proxyReason], ['UNKNOWN', 'no', undefined]);
});

test('refusals of the service itself', async t => {
  const service = await startService(t);
  const session = service.client.session(direct);
  service.onRequest = upstream => upstream.refuse(429, JSON.stringify({ code: 'BUSY', message: 'Voll' }));
  let error = await failure(session.fetch('https://example.com/'));
  assert.deepEqual([error.code, error.sent, error.source], ['BUSY', 'no', 'service']);
  service.onRequest = upstream => upstream.refuse(502, '<html>Bad gateway</html>');
  error = await failure(session.fetch('https://example.com/'));
  assert.deepEqual([error.code, error.sent, error.source], ['SERVICE_UNREACHABLE', 'maybe', 'service']);
  service.onRequest = upstream => upstream.refuse(200, '{}');
  error = await failure(session.fetch('https://example.com/'));
  assert.deepEqual([error.code, error.source], ['SERVICE_PROTOCOL_ERROR', 'service']);

  service.onControl = call => call.endsWith('/contexts') ? { status: 401, body: { code: 'UNAUTHORIZED', message: 'Nein' } } : undefined;
  error = await failure(service.client.session(direct).fetch('https://example.com/'));
  assert.deepEqual([error.code, error.sent, error.source], ['UNAUTHORIZED', 'no', 'service']);
  service.onControl = () => undefined;
  service.onRequest = upstream => upstream.head().succeed();
  await (await session.fetch('https://example.com/')).text();
});

test('an unreachable service proves that nothing was sent', async () => {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise(resolve => server.close(resolve));
  await using client = createClient({ url: `http://127.0.0.1:${port}`, token: TOKEN });
  const session = client.session({ ...direct, via: 'http://user:proxy-secret@proxy.example:3128' });
  for (const call of [() => session.fetch('https://example.com/?key=hidden'), () => client.capabilities()]) {
    const error = await failure(call());
    assert.deepEqual([error.code, error.sent, error.source], ['SERVICE_UNREACHABLE', 'no', 'service']);
    assert.ok(error.cause);
    assert.doesNotMatch(`${error.stack}`, /proxy-secret|hidden|test-token/);
  }
});

test('a service that dies during a request leaves its delivery open', async t => {
  const service = await startService(t);
  service.onRequest = upstream => upstream.raw().end();
  const session = service.client.session(direct);
  const error = await failure(session.fetch('https://example.com/', { method: 'POST', body: 'x' }));
  assert.deepEqual([error.code, error.sent, error.source], ['SERVICE_DISCONNECTED', 'maybe', 'service']);
});

test('an answer lost with the connection is asked for once', async t => {
  const service = await startService(t);
  const session = service.client.session(direct);
  const lose = async (outcome: (metadata: RequestMetadata) => object) => {
    service.onRequest = upstream => {
      service.outcome = outcome(upstream.metadata);
      upstream.raw().end();
    };
    return failure(session.fetch('https://example.com/', { method: 'POST', body: 'x' }));
  };
  const notStarted = { phase: 'upstream', delivery: 'not_started' } as const;
  let error = await lose(metadata => ({
    state: 'failed', diagnostics: diagnostics(metadata, notStarted),
    error: { code: 'CONNECT_ERROR', message: '', diagnostics: diagnostics(metadata, notStarted) },
  }));
  assert.deepEqual([error.code, error.sent, error.source], ['CONNECT_ERROR', 'no', 'target']);
  // The service cancelled the request because the connection broke: that is not the cause.
  error = await lose(metadata => ({
    state: 'failed', diagnostics: diagnostics(metadata, notStarted),
    error: { code: 'CANCELLED', message: '', diagnostics: diagnostics(metadata, notStarted) },
  }));
  assert.deepEqual([error.code, error.sent, error.source], ['SERVICE_DISCONNECTED', 'no', 'service']);
  error = await lose(metadata => ({ state: 'active', diagnostics: diagnostics(metadata, notStarted) }));
  assert.deepEqual([error.code, error.sent], ['SERVICE_DISCONNECTED', 'maybe']);
  assert.equal(service.calls.filter(call => call === 'POST /request').length, 3);
});

test('client options are checked without repeating secrets', () => {
  for (const options of [
    { url: 'nonsense', token: TOKEN }, { url: 'ftp://service', token: TOKEN }, { url: 'http://service/?a=hidden', token: TOKEN },
    { url: 'http://user:hidden@service', token: TOKEN }, { url: 'http://service', token: '' }, { url: 'http://service', token: 'hid den' },
  ]) {
    assert.throws(() => createClient(options), (error: unknown) =>
      error instanceof Ja3ProxyError && error.source === 'caller' && !/hid ?den/.test(error.message));
  }
});

test('capabilities prove address and token', async t => {
  const service = await startService(t);
  const answer = { service: 'ja3proxy', build: '1', profiles: ['chrome_155'], profileAliases: {}, framing: {}, limits: {}, modes: {}, headerDescriptors: [] };
  service.onControl = () => ({ status: 200, body: answer });
  assert.deepEqual((await service.client.capabilities()).profiles, ['chrome_155']);
  service.onControl = () => ({ status: 200, body: { ...answer, service: 'other' } });
  assert.equal((await failure(service.client.capabilities())).code, 'SERVICE_PROTOCOL_ERROR');
});

test('an unreachable network proves nothing once the connection was open', async t => {
  const service = await startService(t);
  for (const [syscall, sent] of [['connect', 'no'], ['read', 'maybe']] as const) {
    const client = createClient({
      url: service.url, token: TOKEN,
      fetch: (input, init) => (String(input).endsWith('/request')
        ? Promise.reject(new TypeError('fetch failed', { cause: Object.assign(new Error(syscall), { code: 'EHOSTUNREACH', syscall }) }))
        : fetch(input, init)),
    });
    const error = await failure(client.session(direct).fetch('https://example.com/', { method: 'POST', body: 'x' }));
    assert.deepEqual([error.code, error.sent], ['SERVICE_UNREACHABLE', sent]);
    await client.close();
  }
});
