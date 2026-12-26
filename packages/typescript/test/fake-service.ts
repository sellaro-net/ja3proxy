import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { createClient, type Client, type ClientOptions } from '../src/index.ts';
import type { CookieSnapshot, CreateContext, Diagnostics, RequestMetadata } from '../src/generated/wire.ts';

// A scripted stand-in for the service on a real socket. The real one is covered by
// scripts/interop-smoke.mjs.

export const TOKEN = 'test-token-with-enough-characters-32';

export function frame(kind: number, payload: Uint8Array | object = new Uint8Array()): Buffer {
  const bytes = payload instanceof Uint8Array ? payload : Buffer.from(JSON.stringify(payload));
  const header = Buffer.alloc(5);
  header.writeUInt8(kind);
  header.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([header, bytes]);
}

export function diagnostics(metadata: RequestMetadata, changes: Partial<Diagnostics> = {}): Diagnostics {
  return {
    requestId: metadata.requestId, attempt: metadata.attempt,
    traceId: '0123456789abcdef0123456789abcdef', spanId: '0123456789abcdef',
    phase: 'complete', delivery: 'response_started', tlsProfile: 'chrome_155',
    queueMs: 0, headersMs: 1, bodyMs: 1, totalMs: 2, requestBytes: 0, responseBytes: 0, ...changes,
  };
}

/** One upstream request as the service sees it. */
export class Upstream {
  readonly metadata: RequestMetadata;
  /** The complete request body; rejects if the client breaks off. */
  readonly body: Promise<Buffer>;
  /** Resolves when the client drops the connection before the response is complete. */
  readonly dropped: Promise<void>;
  readonly #response: ServerResponse;

  constructor(metadata: RequestMetadata, body: Promise<Buffer>, response: ServerResponse) {
    this.metadata = metadata;
    this.body = body;
    this.body.catch(() => undefined);
    this.#response = response;
    this.dropped = new Promise(resolve => response.once('close', () => {
      if (!response.writableFinished) resolve();
    }));
  }

  /** Bytes as they are, to break the framing on purpose. */
  raw(...chunks: Uint8Array[]): this {
    if (!this.#response.headersSent) this.#response.writeHead(200, { 'content-type': 'application/vnd.ja3proxy' });
    for (const chunk of chunks) this.#response.write(chunk);
    return this;
  }

  head(status = 200, headers: [string, string][] = []): this {
    return this.raw(frame(1, {
      requestId: this.metadata.requestId, status, headers,
      diagnostics: diagnostics(this.metadata, { phase: 'body', bodyMs: null }),
    }));
  }

  data(text: string | Uint8Array): this {
    return this.raw(frame(2, typeof text === 'string' ? Buffer.from(text) : text));
  }

  succeed(changes?: Partial<Diagnostics>): void {
    this.raw(frame(3, diagnostics(this.metadata, changes)));
    this.#response.end();
  }

  fail(code: string, changes: Partial<Diagnostics> = {}, extra: object = {}): void {
    this.raw(frame(4, { code, message: 'Fehler im Dienst', diagnostics: diagnostics(this.metadata, changes), ...extra }));
    this.#response.end();
  }

  end(): void {
    this.#response.end();
  }

  /** Refuse with a JSON error instead of a stream. */
  refuse(status: number, body: string): void {
    this.#response.writeHead(status, { 'content-type': 'application/json' }).end(body);
  }
}

interface FakeContext {
  spec: CreateContext;
  jar: CookieSnapshot;
  revision: number;
}

export interface FakeService {
  url: string;
  client: Client;
  /** `METHOD /path` of every call, IDs shortened to `*`. */
  calls: string[];
  contexts: Map<string, FakeContext>;
  created: CreateContext[];
  headers: IncomingMessage['headers'][];
  onRequest: (upstream: Upstream) => unknown;
  /** What the service remembers about a request; nothing by default. */
  outcome?: object | undefined;
  /** Return a value to answer a control call differently. */
  onControl: (call: string) => { status: number; body: object } | undefined | Promise<{ status: number; body: object } | undefined>;
  /** Resolves with the next call matching the pattern, counting from now. */
  nextCall(pattern: RegExp): Promise<string>;
}

async function readFrames(request: IncomingMessage, started: (metadata: RequestMetadata, body: Promise<Buffer>) => void): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  promise.catch(() => undefined);
  let pending = Buffer.alloc(0);
  const parts: Buffer[] = [];
  try {
    for await (const chunk of request) {
      pending = Buffer.concat([pending, chunk as Buffer]);
      while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
        const payload = pending.subarray(5, 5 + pending.readUInt32BE(1));
        const kind = pending[0];
        pending = pending.subarray(5 + payload.length);
        if (kind === 1) started(JSON.parse(payload.toString()) as RequestMetadata, promise);
        if (kind === 2) parts.push(payload);
        if (kind === 3) resolve(Buffer.concat(parts));
      }
    }
    reject(new Error('The upload ended without its last frame.'));
  } catch (error) {
    reject(error);
  }
}

export async function startService(test: TestContext, options: Partial<ClientOptions> = {}): Promise<FakeService> {
  let lastId = 0;
  const waiting = new Set<{ pattern: RegExp; resolve: (call: string) => void }>();
  const service: Omit<FakeService, 'url' | 'client'> = {
    calls: [], contexts: new Map(), created: [], headers: [],
    onRequest: upstream => upstream.head().succeed(),
    onControl: () => undefined,
    nextCall: pattern => new Promise(resolve => waiting.add({ pattern, resolve })),
  };

  const control = async (method: string, path: string, body: any): Promise<{ status: number; body?: object }> => {
    const notFound = { status: 404, body: { code: 'CONTEXT_NOT_FOUND', message: 'Nicht da' } };
    if (path === '/contexts') {
      const id = `context-${++lastId}`;
      service.created.push(body);
      service.contexts.set(id, { spec: body, revision: 0, jar: { partitionKey: 'https://example.com', cookies: [] } });
      return { status: 201, body: { contextId: id, revision: 0, partition: body.partition, expiresAtMs: 0, cookieMode: body.cookieMode, identity: body.connection.identity } };
    }
    const context = service.contexts.get(path.split('/')[2]!);
    if (path.endsWith('/status')) return service.outcome ? { status: 200, body: service.outcome } : notFound;
    if (path.startsWith('/requests/')) return { status: 200, body: {} };
    if (!context) return notFound;
    if (method === 'DELETE') {
      service.contexts.delete(path.split('/')[2]!);
      return { status: 204 };
    }
    if ('expectedRevision' in body && body.expectedRevision !== context.revision) {
      return { status: 409, body: { code: 'CONTEXT_CONFLICT', message: 'Konflikt' } };
    }
    switch (body.operation) {
      case 'select': return { status: 200, body: { revision: context.revision, cookies: context.jar.cookies } };
      case 'export': return { status: 200, body: { revision: context.revision, snapshot: context.jar } };
      case 'import':
        context.jar = body.snapshot;
        break;
      default:
        for (const line of body.cookies as string[]) {
          const [name, value] = line.split(';')[0]!.split('=') as [string, string];
          context.jar.cookies = [...context.jar.cookies.filter(cookie => cookie.name !== name), {
            name, value, domain: 'example.com', path: '/', secure: true, httpOnly: false, hostOnly: true, partitioned: false,
          }];
        }
    }
    return { status: 200, body: { revision: ++context.revision } };
  };

  const server = createServer(async (request, response) => {
    const path = request.url!;
    const call = `${request.method} ${path.replace(/(contexts|requests)\/[^/]+/, '$1/*')}`;
    service.calls.push(call);
    service.headers.push(request.headers);
    for (const waiter of waiting) {
      if (!waiter.pattern.test(call)) continue;
      waiting.delete(waiter);
      waiter.resolve(call);
    }
    if (path === '/request') {
      await readFrames(request, (metadata, body) => {
        const upstream = new Upstream(metadata, body, response);
        if (service.contexts.has(metadata.contextId!)) void service.onRequest(upstream);
        else upstream.fail('CONTEXT_NOT_FOUND', { phase: 'preparing', delivery: 'not_started' });
      });
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const answer = await service.onControl(call) ?? await control(request.method!, path, body);
    response.writeHead(answer.status, { 'content-type': 'application/json' }).end(answer.body ? JSON.stringify(answer.body) : undefined);
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = createClient({ url, token: TOKEN, ...options });
  test.after(async () => {
    service.outcome = undefined;
    await client.close();
    server.closeAllConnections();
    server.close();
  });
  return Object.assign(service, { url, client });
}

export const direct = { via: 'direct', browser: { profile: 'chrome_155' } } as const;
export const managed = { ...direct, cookies: 'managed', origins: ['https://example.com'] } as const;
