import assert from 'node:assert/strict';
import test from 'node:test';
import { Ja3ProxyError, type CookieSnapshot } from '../src/index.ts';
import { direct, managed, startService, type FakeService } from './fake-service.ts';

const rejects = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => {
  assert.ok(error instanceof Ja3ProxyError, String(error));
  assert.equal(error.code, code);
  return true;
});
const jarOf = (service: FakeService) => [...service.contexts.values()].at(-1)!.jar.cookies.map(({ name, value }) => `${name}=${value}`);
const cookie = (name: string, value: string) => ({
  name, value, domain: 'example.com', path: '/', secure: true, httpOnly: false, hostOnly: true, partitioned: false,
});
const snapshot = (...cookies: CookieSnapshot['cookies']): CookieSnapshot => ({ partitionKey: 'https://example.com', cookies });

test('get, set, export and import', async t => {
  const service = await startService(t);
  const { cookies } = service.client.session(managed);
  await cookies.set('https://example.com/', ['a=1; Path=/', 'b=2']);
  await cookies.set(new URL('https://example.com/'), 'a=3');
  assert.deepEqual((await cookies.get('https://example.com/')).map(({ name, value }) => `${name}=${value}`), ['b=2', 'a=3']);
  const exported = await cookies.export();
  const other = service.client.session(managed);
  await other.cookies.import(exported);
  assert.deepEqual(await other.cookies.export(), exported);
  assert.equal(service.created.length, 2);
  assert.deepEqual(service.created[0]!.allowedOrigins, ['https://example.com']);
});

test('a write that meets a changed revision is applied to the new state', async t => {
  const service = await startService(t);
  const session = service.client.session(managed);
  let reads = 0;
  service.onControl = call => {
    if (call === 'POST /contexts/*/cookies' && ++reads === 2) [...service.contexts.values()][0]!.revision = 7;
    return undefined;
  };
  await session.cookies.set('https://example.com/', 'a=1');
  assert.deepEqual(jarOf(service), ['a=1']);
});

test('changing the browser or the proxy keeps the cookies', async t => {
  const service = await startService(t);
  const session = service.client.session(managed);
  await session.cookies.set('https://example.com/', 'login=yes');
  service.onRequest = upstream => upstream.head().data('old');
  const running = await session.fetch('https://example.com/');

  await session.update({ via: 'http://proxy.example:3128', browser: { profile: 'chrome_154', userAgent: 'Custom' } });
  assert.equal(service.contexts.size, 1, 'The running body still needs the old context.');
  service.onRequest = upstream => upstream.head().succeed();
  await (await session.fetch('https://example.com/')).text();
  assert.deepEqual(service.created[1]!.connection, {
    egress: { mode: 'proxy', url: 'http://proxy.example:3128' },
    identity: { tlsProfile: 'chrome_154', emulateHeaders: true, userAgent: 'Custom' },
  });
  assert.deepEqual(jarOf(service), ['login=yes']);
  await running.body!.cancel();
  await session.close();
  assert.equal(service.calls.filter(call => call === 'DELETE /contexts/*').length, 2);
});

test('cookies survive the idle time', async t => {
  const service = await startService(t);
  const session = service.client.session({ ...managed, idleTimeoutMs: 20 });
  const released = service.nextCall(/^DELETE \/contexts/);
  await session.cookies.set('https://example.com/', 'login=yes');
  await released;
  await (await session.fetch('https://example.com/')).text();
  assert.equal(service.created.length, 2);
  assert.deepEqual(jarOf(service), ['login=yes']);
});

test('lost cookies are never replaced silently', async t => {
  const service = await startService(t);
  const session = service.client.session(managed);
  await session.cookies.set('https://example.com/', 'login=yes');
  service.contexts.clear();
  await rejects(session.fetch('https://example.com/'), 'SESSION_LOST');
  await rejects(session.fetch('https://example.com/'), 'SESSION_LOST');
  await rejects(session.cookies.get('https://example.com/'), 'SESSION_LOST');
  await rejects(session.update({ via: 'direct' }), 'SESSION_LOST');
  assert.equal(service.created.length, 1);

  await session.cookies.import(snapshot(cookie('login', 'again')));
  await (await session.fetch('https://example.com/')).text();
  assert.deepEqual(jarOf(service), ['login=again']);
});

test('a context lost while idle is noticed as well', async t => {
  const service = await startService(t);
  const session = service.client.session({ ...managed, idleTimeoutMs: 20 });
  await session.cookies.set('https://example.com/', 'login=yes');
  service.contexts.clear();
  await service.nextCall(/cookies$/);
  await rejects(session.fetch('https://example.com/'), 'SESSION_LOST');
});

test('a failed import keeps the cookies the session had', async t => {
  const service = await startService(t);
  const session = service.client.session(managed);
  await session.cookies.set('https://example.com/', 'login=yes');
  service.onControl = call => call.endsWith('/cookies') ? { status: 400, body: { code: 'INVALID_REQUEST', message: 'Nein' } } : undefined;
  await rejects(session.cookies.import(snapshot()), 'INVALID_REQUEST');
  service.onControl = () => undefined;
  assert.deepEqual((await session.cookies.get('https://example.com/')).map(({ value }) => value), ['yes']);
  // The context of the failed import is released in the background; closing waits for that.
  await session.close();
  assert.equal(service.created.length, 2);
  assert.equal(service.contexts.size, 0);
});

test('cookie work waits for the headers of running requests', async t => {
  const service = await startService(t);
  const session = service.client.session(managed);
  let answer!: () => void;
  service.onRequest = upstream => { answer = () => upstream.head().succeed(); };
  const arrived = service.nextCall(/^POST \/request$/);
  const response = session.fetch('https://example.com/');
  await arrived;
  await new Promise(setImmediate);
  const cookies = session.cookies.get('https://example.com/');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(!service.calls.includes('POST /contexts/*/cookies'));
  answer();
  await (await response).text();
  assert.deepEqual(await cookies, []);
});

test('a session without managed cookies says so', async t => {
  const service = await startService(t);
  const session = service.client.session(direct) as unknown as ReturnType<typeof managedSession>;
  const managedSession = () => service.client.session(managed);
  await rejects(session.cookies.export(), 'INVALID_REQUEST');
  await rejects(session.cookies.import(snapshot()), 'INVALID_REQUEST');
});
