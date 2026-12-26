import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createClient } from '../packages/typescript/src/index.ts';
import * as wire from '../packages/typescript/src/wire.ts';

// The fixtures are written by the Rust service from its own types. This suite holds the SDK
// against them: its checks accept what the service sends, and it sends what the service accepts.
const json = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
const { fixtures } = await json('./fixtures/wire.json');
const { fixtures: semantics } = await json('./fixtures/request-semantics.json');

const parsers = {
  responseMetadata: wire.parseResponseMetadata,
  diagnostics: wire.parseDiagnostics,
  transportError: wire.parseTransportError,
  contextInfo: wire.parseContextInfo,
  cookieRecord: wire.parseCookie,
  cookieSnapshot: wire.parseSnapshot,
  cookieReply: wire.parseCookieReply,
  capabilities: wire.parseCapabilities,
  requestStatus: wire.parseRequestStatus,
};
// Where the SDK is more tolerant than the schema, on purpose.
const tolerated = new Set([
  // Must not hide a failure that a newer service describes with a new word.
  'transportError-unknown-error-code', 'transportError-proxy-unknown-reason',
  // Fields the SDK does not use, or only hands on.
  'contextInfo-unknown-cookie-mode',
  'capabilities-unsafe', 'capabilities-negative', 'capabilities-fraction',
]);

for (const { name, contract, value, valid, reason } of fixtures) {
  const parse = parsers[contract];
  if (!parse) continue;
  test(name, () => {
    if (valid || tolerated.has(name)) parse(value);
    else assert.throws(() => parse(value), wire.WireError, reason);
  });
}

test('every tolerated fixture still exists', () => {
  const names = new Set(fixtures.filter(({ valid }) => !valid).map(({ name }) => name));
  for (const name of tolerated) assert.ok(names.has(name), name);
});

test('unknown codes and reasons stay failures', () => {
  assert.equal(wire.parseTransportError({ code: 'NEW', message: '' }).code, 'UNKNOWN');
  assert.equal('proxyReason' in wire.parseTransportError({ code: 'PROXY_ERROR', message: '', proxyReason: 'new' }), false);
});

/** Collect what the SDK sends while a stub answers like the service. */
async function outgoing(use) {
  const sent = { contexts: [], cookies: [], requests: [] };
  const cookieReply = fixtures.find(({ name }) => name === 'cookieReply-rust-serialized').value;
  const client = createClient({
    url: 'http://service.invalid', token: 'contract-test-token',
    async fetch(input, init) {
      const { pathname } = new URL(input);
      if (pathname === '/request') {
        const bytes = Buffer.from(await new Response(init.body).arrayBuffer());
        const length = bytes.readUInt32BE(1);
        sent.requests.push(JSON.parse(bytes.subarray(5, 5 + length)));
        return Response.json({ code: 'BUSY', message: '' }, { status: 429 });
      }
      if (init.method === 'DELETE') return new Response(null, { status: 204 });
      if (pathname.endsWith('/cookies')) {
        sent.cookies.push(JSON.parse(init.body));
        return Response.json(cookieReply);
      }
      sent.contexts.push(JSON.parse(init.body));
      return Response.json(fixtures.find(({ name }) => name === 'contextInfo-rust-serialized').value, { status: 201 });
    },
  });
  try {
    await use(client);
  } finally {
    await client.close();
  }
  return sent;
}

function assertShape(value, schema) {
  for (const name of schema.required) assert.ok(name in value, `Missing ${name}`);
  for (const name of Object.keys(value)) assert.ok(name in schema.properties, `Unknown to the service: ${name}`);
}

test('everything the SDK sends has the shape the service demands', async () => {
  const browser = { profile: 'chrome_155', userAgent: 'Fixture' };
  const sent = await outgoing(async client => {
    const session = client.session({ via: 'http://proxy.invalid:3128', browser, cookies: 'managed', origins: ['https://example.com'] });
    await session.cookies.get('https://example.com/');
    await session.cookies.set('https://example.com/', 'a=1');
    await session.cookies.import(await session.cookies.export());
    await assert.rejects(session.fetch('https://example.com/', {
      method: 'POST', body: 'text', headers: [['a', '1']], connectTimeoutMs: 2_500, attempt: 1,
    }), { code: 'BUSY' });
    await assert.rejects(session.fetch('https://example.com/'), { code: 'BUSY' });
  });
  assert.equal(sent.requests.length, 2);
  for (const request of sent.requests) assertShape(request, await json('./schemas/requestMetadata.schema.json'));
  for (const context of sent.contexts) assertShape(context, await json('./schemas/createContext.schema.json'));
  const { oneOf: operations } = await json('./schemas/cookieOperation.schema.json');
  assert.deepEqual([...new Set(sent.cookies.map(({ operation }) => operation))].sort(), ['export', 'import', 'select', 'set']);
  for (const cookie of sent.cookies) {
    const schema = operations.find(({ properties }) => properties.operation.const === cookie.operation);
    assertShape(cookie, schema);
  }
});

for (const { name, value, errorCode } of semantics) {
  test(`request semantics: ${name}`, async () => {
    const { url, method, headers, headerOrder, timeoutMs, connectTimeoutMs, maxResponseBytes, attempt, hasBody, bodyLength } = value;
    const { requests } = await outgoing(async client => {
      const session = client.session({ via: 'direct', browser: { profile: 'chrome_133' } });
      const promise = session.fetch(url, {
        method, headers, headerOrder, timeoutMs, connectTimeoutMs, maxResponseBytes, attempt,
        body: hasBody ? new Uint8Array(bodyLength) : null,
      });
      await assert.rejects(promise, error => error.code === 'BUSY' || error.code === errorCode);
    });
    for (const request of requests) {
      // The SDK always works with contexts. What the service would refuse is refused earlier or
      // cannot be expressed.
      assert.equal(typeof request.contextId, 'string');
      assert.equal('connection' in request, false);
      assert.ok(request.timeoutMs > 0 && request.maxResponseBytes > 0);
      assert.equal(request.bodyLength ?? 0, hasBody ? bodyLength : 0);
    }
    if (['zero-timeout', 'zero-response-limit'].includes(name)) assert.equal(requests.length, 0);
  });
}
