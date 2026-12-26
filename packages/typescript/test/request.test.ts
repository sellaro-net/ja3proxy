import assert from 'node:assert/strict';
import test from 'node:test';
import { exchangeOf, headerPairsOf, Ja3ProxyError, type FetchOptions } from '../src/index.ts';
import type { RequestMetadata } from '../src/generated/wire.ts';
import { direct, startService } from './fake-service.ts';

test('request metadata, headers and body arrive as the caller gave them', async t => {
  const service = await startService(t);
  const session = service.client.session(direct);
  let seen: { metadata: RequestMetadata; body: Buffer } | undefined;
  service.onRequest = async upstream => {
    seen = { metadata: upstream.metadata, body: await upstream.body };
    upstream.head().succeed();
  };
  const send = async (input: string | URL | Request, options?: FetchOptions) => {
    await (await session.fetch(input, options)).text();
    return seen!;
  };

  const plain = await send('https://example.com/a?b=c#fragment');
  assert.deepEqual(
    { ...plain.metadata, requestId: '', partition: '', contextId: '', timeoutMs: 0 },
    {
      requestId: '', partition: '', contextId: '', url: 'https://example.com/a?b=c', method: 'GET', headers: [],
      headerOrder: 'browser', hasBody: false, timeoutMs: 0, maxResponseBytes: 16 * 1024 * 1024, attempt: 0,
    },
  );
  assert.ok(plain.metadata.timeoutMs > 29_000 && plain.metadata.timeoutMs <= 30_000);

  const pairs: [string, string][] = [['X-Second', '2'], ['accept', '*/*'], ['X-Second', 'again']];
  const ordered = await send('https://example.com/', { headers: pairs });
  assert.deepEqual(ordered.metadata.headers, pairs);
  assert.equal(ordered.metadata.headerOrder, 'caller');
  for (const headers of [{ b: '2', a: '1' }, new Headers({ b: '2', a: '1' })]) {
    assert.equal((await send('https://example.com/', { headers })).metadata.headerOrder, 'browser');
  }
  assert.equal((await send('https://example.com/', { headers: pairs, headerOrder: 'browser' })).metadata.headerOrder, 'browser');

  const limits = (await send('https://example.com/', { timeoutMs: 5_000, connectTimeoutMs: 700, maxResponseBytes: 9, attempt: 3 })).metadata;
  assert.deepEqual([limits.connectTimeoutMs, limits.maxResponseBytes, limits.attempt], [700, 9, 3]);
  assert.ok(limits.timeoutMs <= 5_000);

  const bytes = Uint8Array.from({ length: 200_000 }, (_, index) => index % 251);
  async function* pieces() {
    yield bytes.subarray(0, 70_000);
    yield bytes.subarray(70_000);
  }
  const bodies: [FetchOptions['body'], Uint8Array, number | undefined, string | undefined][] = [
    ['text', Buffer.from('text'), 4, 'text/plain;charset=UTF-8'],
    ['', Buffer.alloc(0), 0, 'text/plain;charset=UTF-8'],
    [new URLSearchParams({ a: 'b c' }), Buffer.from('a=b+c'), 5, 'application/x-www-form-urlencoded;charset=UTF-8'],
    [bytes, bytes, bytes.length, undefined],
    [new Blob([bytes], { type: 'image/png' }), bytes, bytes.length, 'image/png'],
    [pieces(), bytes, undefined, undefined],
    [new Response(bytes).body, bytes, undefined, undefined],
  ];
  for (const [body, expected, length, type] of bodies) {
    const { metadata, body: received } = await send('https://example.com/', { method: 'post', body });
    assert.equal(metadata.method, 'POST');
    assert.equal(metadata.hasBody, true);
    assert.equal(metadata.bodyLength, length);
    assert.deepEqual(metadata.headers, type ? [['content-type', type]] : []);
    assert.ok(received.equals(expected));
  }
  const typed = await send('https://example.com/', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
  assert.deepEqual(typed.metadata.headers, [['Content-Type', 'application/json']]);

  const request = await send(new Request('https://example.com/r', { method: 'PUT', body: 'from request', headers: { a: '1' } }));
  assert.equal(request.metadata.method, 'PUT');
  assert.equal(request.body.toString(), 'from request');
});

test('the response keeps URL, status, header order and repeated cookies, also as a clone', async t => {
  const service = await startService(t);
  const session = service.client.session(direct);
  const pairs: [string, string][] = [['x-z', '1'], ['set-cookie', 'a=1; Path=/'], ['a', '2'], ['set-cookie', 'b=2']];
  service.onRequest = upstream => upstream.head(302, [...pairs, ['location', '/next']]).data('moved').succeed();
  const response = await session.fetch('https://example.com/x#y');
  assert.deepEqual([response.status, response.ok, response.redirected, response.url], [302, false, false, 'https://example.com/x']);
  assert.deepEqual(response.headers.getSetCookie(), ['a=1; Path=/', 'b=2']);
  assert.deepEqual(headerPairsOf(response), [...pairs, ['location', '/next']]);
  const clone = response.clone();
  assert.deepEqual([clone.url, clone.status], [response.url, 302]);
  assert.equal(await clone.text(), 'moved');
  assert.equal(await response.text(), 'moved');
  assert.equal(await exchangeOf(clone), await exchangeOf(response));
  assert.equal(service.calls.filter(call => call === 'POST /request').length, 1, 'Redirects are not followed.');

  service.onRequest = upstream => upstream.head(999).data('odd').succeed();
  const odd = await session.fetch('https://example.com/');
  assert.deepEqual([odd.status, odd.ok, await odd.text()], [999, false, 'odd']);
  assert.throws(() => exchangeOf(new Response()), TypeError);
});

test('mistakes are reported before anything leaves the process', async t => {
  const service = await startService(t);
  const session = service.client.session(direct);
  const locked = new Response('x').body!;
  locked.getReader();
  const cases: [string, FetchOptions?][] = [
    ['not a url'], ['ftp://example.com/'], ['https://user:secret@example.com/'],
    ['https://example.com/', { method: 'BAD METHOD' }],
    ['https://example.com/', { body: 'x' }],
    ['https://example.com/', { signal: {} as AbortSignal }],
    ['https://example.com/', { timeoutMs: 0 }],
    ['https://example.com/', { connectTimeoutMs: 1.5 }],
    ['https://example.com/', { maxResponseBytes: Number.NaN }],
    ['https://example.com/', { headers: [['bad name', 'x']] }],
    ['https://example.com/', { headers: { traceparent: 'x' } }],
    ['https://example.com/', { headers: { 'Content-Length': '1' } }],
    ['https://example.com/', { method: 'POST', body: locked }],
  ];
  for (const [url, options] of cases) {
    await assert.rejects(session.fetch(url, options), (error: unknown) => {
      assert.ok(error instanceof Ja3ProxyError, `${url}: ${String(error)}`);
      assert.deepEqual([error.code, error.sent, error.source], ['INVALID_REQUEST', 'no', 'caller']);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
  }
  const { client } = service;
  const browser = { profile: 'chrome_155' };
  for (const options of [
    {}, { via: 'direct' }, { via: 'proxy:3128', browser }, { via: 'ftp://user:secret@proxy', browser },
    { via: 'direct', browser: {} }, { via: 'direct', browser, cookies: 'managed' }, { via: 'direct', browser, cookies: 'yes' },
    { via: 'direct', browser, partition: 'with space' }, { via: 'direct', browser, idleTimeoutMs: 0 },
  ]) {
    assert.throws(() => client.session(options as never), (error: unknown) =>
      error instanceof Ja3ProxyError && error.code === 'INVALID_REQUEST' && !error.message.includes('secret'));
  }
  assert.deepEqual(service.calls, []);
});

test('calls to the service carry the token and the headers of the current call', async t => {
  let call = 0;
  const service = await startService(t, { headers: () => ({ traceparent: `trace-${++call}`, authorization: 'ignored' }) });
  await service.client.session(direct).fetch('https://example.com/');
  assert.deepEqual(service.headers.map(headers => headers.traceparent), ['trace-1', 'trace-2']);
  assert.ok(service.headers.every(headers => headers.authorization?.startsWith('Bearer test-token')));
});
