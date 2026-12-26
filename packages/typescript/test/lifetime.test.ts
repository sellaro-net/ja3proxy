import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createClient, exchangeOf, Ja3ProxyError } from '../src/index.ts';
import { TOKEN, direct, managed, startService, type FakeService, type Upstream } from './fake-service.ts';

async function failure(promise: Promise<unknown>): Promise<Ja3ProxyError> {
  const error = await promise.then(() => assert.fail('must reject'), (error: unknown) => error);
  assert.ok(error instanceof Ja3ProxyError, String(error));
  return error;
}

/** Let the next request reach the service and stay there. */
function hold(service: FakeService, script: (upstream: Upstream) => unknown = () => undefined): Promise<Upstream> {
  return new Promise(resolve => {
    service.onRequest = upstream => {
      script(upstream);
      resolve(upstream);
    };
  });
}

const count = (service: FakeService, call: string) => service.calls.filter(entry => entry === call).length;

test('aborting before the headers stops the work at the service', async t => {
  const service = await startService(t);
  const controller = new AbortController();
  const arrived = hold(service);
  const cancelled = service.nextCall(/^DELETE \/requests/);
  const promise = service.client.session(direct).fetch('https://example.com/', { signal: controller.signal });
  const upstream = await arrived;
  controller.abort(new Error('changed my mind'));
  const error = await failure(promise);
  assert.deepEqual([error.code, error.sent, error.source], ['CANCELLED', 'maybe', 'caller']);
  assert.equal((error.cause as Error).message, 'changed my mind');
  await Promise.all([upstream.dropped, cancelled]);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('aborting during the body fails the reader and the exchange', async t => {
  const service = await startService(t);
  const controller = new AbortController();
  const arrived = hold(service, upstream => upstream.head().data('first'));
  const response = await service.client.session(direct).fetch('https://example.com/', { signal: controller.signal });
  const reader = response.body!.getReader();
  assert.equal(Buffer.from((await reader.read()).value!).toString(), 'first');
  const cancelled = service.nextCall(/^DELETE \/requests/);
  controller.abort();
  const error = await failure(reader.read());
  assert.deepEqual([error.code, error.sent, error.source], ['CANCELLED', 'yes', 'caller']);
  assert.equal(await failure(exchangeOf(response)), error);
  await Promise.all([(await arrived).dropped, cancelled]);
});

test('cancelling the body early ends cleanly and frees the service', async t => {
  const service = await startService(t);
  const arrived = hold(service, upstream => upstream.head().data('first'));
  const response = await service.client.session(direct).fetch('https://example.com/');
  const cancelled = service.nextCall(/^DELETE \/requests/);
  await response.body!.cancel();
  await Promise.all([(await arrived).dropped, cancelled]);
  assert.equal((await failure(exchangeOf(response))).code, 'CANCELLED');
});

test('a finished request leaves no listener and is not cancelled', async t => {
  const service = await startService(t);
  const controller = new AbortController();
  const session = service.client.session(direct);
  for (let index = 0; index < 20; index++) {
    await (await session.fetch('https://example.com/', { signal: controller.signal })).text();
  }
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  controller.abort();
  await session.close();
  assert.equal(count(service, 'DELETE /requests/*'), 0);
  assert.equal(count(service, 'POST /contexts'), 1);
  assert.equal(service.contexts.size, 0);
});

test('an aborted signal and an expired deadline stop a request that waits for its context', async t => {
  const service = await startService(t);
  const session = service.client.session(direct);
  const aborted = await failure(session.fetch('https://example.com/', { signal: AbortSignal.abort() }));
  assert.deepEqual([aborted.code, aborted.sent], ['CANCELLED', 'no']);
  assert.deepEqual(service.calls, []);

  let answer!: () => void;
  service.onControl = call => call === 'POST /contexts' ? new Promise(resolve => { answer = () => resolve(undefined); }) : undefined;
  const late = await failure(session.fetch('https://example.com/', { timeoutMs: 40 }));
  assert.deepEqual([late.code, late.sent, late.source], ['TIMEOUT', 'no', 'service']);
  answer();
  service.onControl = () => undefined;
  await (await session.fetch('https://example.com/')).text();
  assert.equal(count(service, 'POST /contexts'), 1, 'The context opened for the first request is used.');
  assert.equal(count(service, 'POST /request'), 1);
});

test('the client gives up on a service that misses its own deadline', async t => {
  const service = await startService(t);
  void hold(service, upstream => upstream.head());
  const response = await service.client.session(direct).fetch('https://example.com/', { timeoutMs: 100 });
  const started = performance.now();
  const error = await failure(response.text());
  assert.deepEqual([error.code, error.sent], ['TIMEOUT', 'yes']);
  assert.ok(performance.now() - started > 1_500, 'The service gets time to report the timeout itself.');
});

test('a signal that times out is a timeout, not a cancellation', async t => {
  const service = await startService(t);
  const session = service.client.session(direct);
  const arrived = hold(service);
  let error = await failure(session.fetch('https://example.com/', { signal: AbortSignal.timeout(100) }));
  assert.deepEqual([error.code, error.sent, error.source], ['TIMEOUT', 'maybe', 'caller']);
  assert.equal((error.cause as Error).name, 'TimeoutError');
  await (await arrived).dropped;
  const expired = AbortSignal.any([AbortSignal.abort(new DOMException('Too late.', 'TimeoutError'))]);
  error = await failure(session.fetch('https://example.com/', { signal: expired }));
  assert.deepEqual([error.code, error.sent, error.source], ['TIMEOUT', 'no', 'caller']);
});

test('a control call without an answer in time is a timeout of the service', async t => {
  const service = await startService(t);
  service.onControl = () => new Promise(() => undefined);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', () => timeout(50));
  for (const call of [
    () => service.client.capabilities(),
    () => service.client.session(direct).fetch('https://example.com/'),
  ]) {
    const error = await failure(call());
    assert.deepEqual([error.code, error.sent, error.source], ['TIMEOUT', 'no', 'service']);
  }
  // Also when the answer started and then stalled.
  await using client = createClient({
    url: service.url, token: TOKEN,
    fetch: async (_input, init) => new Response(new ReadableStream({
      start(controller) {
        init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason));
      },
    })),
  });
  const error = await failure(client.capabilities());
  assert.deepEqual([error.code, error.sent, error.source], ['TIMEOUT', 'no', 'service']);
});

test('a failing upload is the error of the caller and is never repeated', async t => {
  const service = await startService(t);
  const arrived = hold(service);
  async function* broken() {
    yield Buffer.from('start');
    await arrived;
    throw new Error('disk error');
  }
  const session = service.client.session(direct);
  const error = await failure(session.fetch('https://example.com/', { method: 'POST', body: broken() }));
  assert.deepEqual([error.code, error.sent, error.source], ['UPLOAD_FAILED', 'maybe', 'caller']);
  assert.equal((error.cause as Error).message, 'disk error');
  assert.equal(count(service, 'POST /request'), 1);
});

test('a request that ends early releases its upload', async t => {
  const service = await startService(t);
  const session = service.client.session(direct);
  let released = false;
  const endless = () => new ReadableStream<Uint8Array>({
    async pull(controller) {
      await delay(5);
      controller.enqueue(new Uint8Array(10));
    },
    cancel() { released = true; },
  });
  service.onRequest = upstream => upstream.fail('CONNECT_ERROR', { phase: 'upstream', delivery: 'not_started' });
  const error = await failure(session.fetch('https://example.com/', { method: 'POST', body: endless() }));
  assert.deepEqual([error.code, error.sent], ['CONNECT_ERROR', 'no']);
  assert.equal(released, true);

  released = false;
  await failure(session.fetch('https://example.com/', { method: 'POST', body: endless(), signal: AbortSignal.abort() }));
  assert.equal(released, true);
});

test('concurrent requests share one lazily opened context', async t => {
  const service = await startService(t);
  const session = service.client.session({ ...direct, partition: 'mine', idleTimeoutMs: 90_000 });
  assert.deepEqual(service.calls, []);
  await Promise.all(Array.from({ length: 5 }, async () => (await session.fetch('https://example.com/')).text()));
  assert.equal(count(service, 'POST /contexts'), 1);
  assert.deepEqual(service.created[0], {
    partition: 'mine', cookieMode: 'external', allowedOrigins: [], ttlMs: 450_000,
    connection: { egress: { mode: 'direct' }, identity: { tlsProfile: 'chrome_155', emulateHeaders: true } },
  });
});

test('many requests on one signal are not mistaken for a leak', async t => {
  const service = await startService(t);
  const warnings: Error[] = [];
  const listener = (warning: Error) => warnings.push(warning);
  process.on('warning', listener);
  t.after(() => process.off('warning', listener));
  const { signal } = new AbortController();
  const session = service.client.session(direct);
  await Promise.all(Array.from({ length: 30 }, async () => (await session.fetch('https://example.com/', { signal })).text()));
  await delay(5);
  assert.deepEqual(warnings.map(({ name }) => name), []);
});

test('a context is replaced before the service ends it for its age', async t => {
  const service = await startService(t);
  const session = service.client.session(managed);
  await session.cookies.set('https://example.com/', 'login=yes');
  const now = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => now() + 61 * 60_000);
  await Promise.all(Array.from({ length: 3 }, async () => (await session.fetch('https://example.com/')).text()));
  assert.equal(count(service, 'POST /contexts'), 2);
  assert.deepEqual((await session.cookies.get('https://example.com/')).map(({ value }) => value), ['yes']);
});

test('an idle session releases its context, but not under a running body', async t => {
  const service = await startService(t);
  const session = service.client.session({ ...direct, idleTimeoutMs: 30 });
  const arrived = hold(service, upstream => upstream.head().data('slow'));
  const response = await session.fetch('https://example.com/');
  await delay(100);
  assert.equal(service.contexts.size, 1);
  const released = service.nextCall(/^DELETE \/contexts/);
  (await arrived).succeed();
  assert.equal(await response.text(), 'slow');
  await released;
  service.onRequest = upstream => upstream.head().succeed();
  await (await session.fetch('https://example.com/')).text();
  assert.equal(count(service, 'POST /contexts'), 2);
});

test('a lost context fails one request; the next one opens another', async t => {
  const service = await startService(t);
  const session = service.client.session(direct);
  await (await session.fetch('https://example.com/')).text();
  service.contexts.clear();
  const error = await failure(session.fetch('https://example.com/', { method: 'POST', body: 'once' }));
  assert.deepEqual([error.code, error.sent, error.source], ['CONTEXT_NOT_FOUND', 'no', 'service']);
  assert.equal(count(service, 'POST /request'), 2, 'Nothing is sent again.');
  await (await session.fetch('https://example.com/')).text();
  assert.equal(count(service, 'POST /contexts'), 2);
});

test('closing aborts running requests, releases everything and is idempotent', async t => {
  const service = await startService(t);
  let kept: Promise<Ja3ProxyError>;
  let session;
  {
    await using scoped = service.client.session(managed);
    session = scoped;
    void hold(service);
    kept = failure(scoped.fetch('https://example.com/'));
    await service.nextCall(/^POST \/request$/);
  }
  const error = await kept;
  assert.deepEqual([error.code, error.sent, error.source], ['SESSION_CLOSED', 'maybe', 'caller']);
  assert.equal(service.contexts.size, 0);
  await session.close();
  assert.equal(count(service, 'DELETE /contexts/*'), 1);
  assert.equal((await failure(session.fetch('https://example.com/'))).code, 'SESSION_CLOSED');
  assert.equal((await failure(session.cookies.export())).code, 'SESSION_CLOSED');
});

test('closing the client closes its sessions, also the ones that were idle', async t => {
  const service = await startService(t);
  const busy = service.client.session(direct);
  const unused = service.client.session(direct);
  service.onRequest = upstream => upstream.head().data('unread');
  const response = await busy.fetch('https://example.com/');
  await Promise.all([service.client.close(), service.client.close()]);
  assert.equal((await failure(response.text())).code, 'SESSION_CLOSED');
  assert.equal(service.contexts.size, 0);
  assert.equal((await failure(unused.fetch('https://example.com/'))).code, 'SESSION_CLOSED');
  assert.throws(() => service.client.session(direct), Ja3ProxyError);
});

test('closing never rejects, even if the service is gone', async t => {
  const service = await startService(t);
  const session = service.client.session(direct);
  await (await session.fetch('https://example.com/')).text();
  service.onControl = () => ({ status: 500, body: {} });
  await session.close();
});

test('closing a session does not wait for a call another session still has at the service', async t => {
  const service = await startService(t);
  const [slow, other] = [service.client.session(direct), service.client.session(direct)];
  for (const session of [slow, other]) await (await session.fetch('https://example.com/')).text();
  const { promise: released, resolve: release } = Promise.withResolvers<undefined>();
  const { promise: hanging, resolve: hangs } = Promise.withResolvers<void>();
  service.onControl = () => {
    service.onControl = () => undefined;
    hangs();
    return released;
  };
  const slowClose = slow.close();
  await hanging;
  const first = await Promise.race([other.close().then(() => 'closed'), delay(2_000, 'still waiting', { ref: false })]);
  release(undefined);
  await slowClose;
  assert.equal(first, 'closed');
});

test('a session whose request was aborted while it opened still releases itself', async t => {
  const service = await startService(t);
  const session = service.client.session({ ...direct, idleTimeoutMs: 30 });
  const controller = new AbortController();
  service.onControl = call => {
    if (call.startsWith('POST /contexts')) controller.abort();
    return undefined;
  };
  const released = service.nextCall(/^DELETE \/contexts/);
  assert.equal((await failure(session.fetch('https://example.com/', { signal: controller.signal }))).code, 'CANCELLED');
  assert.notEqual(await Promise.race([released, delay(2_000, 'still open', { ref: false })]), 'still open');
  assert.equal(count(service, 'POST /request'), 0);
});
