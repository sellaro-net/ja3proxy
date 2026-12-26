import assert from 'node:assert/strict';
import test from 'node:test';
import { exchangeOf, Ja3ProxyError } from '../src/index.ts';
import { diagnostics, direct, frame, startService, type Upstream } from './fake-service.ts';

const code = (expected: string, sent?: string) => (error: unknown) => {
  assert.ok(error instanceof Ja3ProxyError, String(error));
  assert.equal(error.code, expected);
  if (sent) assert.equal(error.sent, sent);
  return true;
};

test('reassembles frames that were split at every byte', async t => {
  const service = await startService(t);
  service.onRequest = async upstream => {
    const { metadata } = upstream;
    const bytes = Buffer.concat([
      frame(1, { requestId: metadata.requestId, status: 200, headers: [], diagnostics: diagnostics(metadata) }),
      frame(2, Buffer.from('hello ')), frame(2), frame(2, Buffer.from('world')), frame(3, diagnostics(metadata)),
    ]);
    for (const byte of bytes) {
      upstream.raw(Uint8Array.of(byte));
      await new Promise(setImmediate);
    }
    upstream.end();
  };
  const response = await service.client.session(direct).fetch('https://example.com/');
  assert.equal(await response.text(), 'hello world');
  assert.equal((await exchangeOf(response)).phase, 'complete');
});

test('a broken stream after the headers fails the body and the exchange', async t => {
  const service = await startService(t);
  const cases: [string, (upstream: Upstream) => void, string][] = [
    ['no terminal frame', upstream => upstream.data('partial').end(), 'SERVICE_DISCONNECTED'],
    ['end inside a frame', upstream => upstream.raw(frame(2, Buffer.from('partial')).subarray(0, 8)).end(), 'SERVICE_DISCONNECTED'],
    ['unknown frame', upstream => upstream.data('partial').raw(frame(9)).end(), 'SERVICE_PROTOCOL_ERROR'],
    ['second metadata', upstream => upstream.head().succeed(), 'SERVICE_PROTOCOL_ERROR'],
    ['oversized frame', upstream => upstream.raw(Uint8Array.of(2, 0, 1, 0, 1)).end(), 'SERVICE_PROTOCOL_ERROR'],
    ['invalid diagnostics', upstream => upstream.raw(frame(3, { phase: 'complete' })).end(), 'SERVICE_PROTOCOL_ERROR'],
    ['invalid JSON', upstream => upstream.raw(frame(3, Buffer.from('{'))).end(), 'SERVICE_PROTOCOL_ERROR'],
    ['data after the end', upstream => upstream.raw(frame(3, diagnostics(upstream.metadata))).data('more').end(), 'SERVICE_PROTOCOL_ERROR'],
  ];
  for (const [name, script, expected] of cases) {
    await t.test(name, async () => {
      service.onRequest = upstream => script(upstream.head());
      const response = await service.client.session(direct).fetch('https://example.com/');
      await assert.rejects(response.text(), code(expected, 'yes'));
      await assert.rejects(exchangeOf(response), code(expected, 'yes'));
    });
  }
});

test('a broken stream before the headers fails the request', async t => {
  const service = await startService(t);
  const cases: [string, (upstream: Upstream) => void, string][] = [
    ['empty', upstream => upstream.raw().end(), 'SERVICE_DISCONNECTED'],
    ['data first', upstream => upstream.data('early').end(), 'SERVICE_PROTOCOL_ERROR'],
    ['success first', upstream => upstream.succeed(), 'SERVICE_PROTOCOL_ERROR'],
    ['answer to another request', upstream => upstream.raw(frame(1, {
      requestId: 'other', status: 200, headers: [], diagnostics: diagnostics(upstream.metadata),
    })).end(), 'SERVICE_PROTOCOL_ERROR'],
    ['invalid header', upstream => upstream.head(200, [['bad name', 'x']]).succeed(), 'SERVICE_PROTOCOL_ERROR'],
  ];
  for (const [name, script, expected] of cases) {
    await t.test(name, async () => {
      service.onRequest = script;
      await assert.rejects(service.client.session(direct).fetch('https://example.com/'), code(expected));
    });
  }
});

test('a response without a body is only returned after its confirmed end', async t => {
  const service = await startService(t);
  const session = service.client.session(direct);
  for (const [method, status] of [['GET', 204], ['GET', 304], ['HEAD', 200]] as const) {
    service.onRequest = upstream => upstream.head(status, [['content-length', '7']]).succeed();
    const response = await session.fetch('https://example.com/', { method });
    assert.equal(response.status, status);
    assert.equal(response.body, null);
    assert.equal(response.headers.get('content-length'), '7');
    assert.equal((await exchangeOf(response)).delivery, 'response_started');

    service.onRequest = upstream => upstream.head(status).end();
    await assert.rejects(session.fetch('https://example.com/', { method }), code('SERVICE_DISCONNECTED', 'yes'));
  }
});
