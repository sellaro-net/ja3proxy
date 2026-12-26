import {
  createClient, exchangeOf, headerPairsOf, Ja3ProxyError,
  type Client, type CookieSession, type CookieSnapshot, type Diagnostics, type FetchOptions, type Session,
} from '@sellaro/ja3proxy';

// Compiled, never run: the published types as a consumer sees them.
async function use(): Promise<void> {
  await using client: Client = createClient({
    url: 'http://127.0.0.1:8080', token: 'token', headers: () => ({ traceparent: '00' }), fetch: globalThis.fetch,
  });
  const session: Session = client.session({ via: 'direct', browser: { profile: 'chrome_155' } });
  const options: FetchOptions = {
    method: 'POST', headers: [['a', '1']], body: 'text', signal: AbortSignal.timeout(1),
    timeoutMs: 1, connectTimeoutMs: 1, maxResponseBytes: 1, headerOrder: 'browser', attempt: 1,
  };
  const response: Response = await session.fetch(new URL('https://example.com/'), options);
  const diagnostics: Diagnostics = await exchangeOf(response);
  const pairs: readonly (readonly [string, string])[] = headerPairsOf(response);
  // Libraries that take a fetch implementation accept the one of a session.
  const compatible: typeof globalThis.fetch = session.fetch;
  void [diagnostics.delivery, pairs, compatible];

  const cookies: CookieSession = client.session({
    via: new URL('socks5://proxy.example:1080'), browser: { profile: 'chrome_155', userAgent: 'x', emulateHeaders: false },
    cookies: 'managed', origins: ['https://example.com'],
  });
  const snapshot: CookieSnapshot = await cookies.cookies.export();
  await cookies.cookies.import(snapshot);
  await cookies.update({ via: 'direct' });
  // @ts-expect-error A session without managed cookies has no jar.
  void session.cookies;
  // @ts-expect-error The egress is always explicit.
  client.session({ browser: { profile: 'chrome_155' } });
  // @ts-expect-error Unknown values are rejected.
  client.session({ via: 'direct', browser: { profile: 'chrome_155' }, cookies: 'automatic' });
}

function handle(error: unknown): string {
  if (!(error instanceof Ja3ProxyError)) throw error;
  if (error.code === 'PROXY_ERROR' && error.proxyReason === 'credentials_rejected') return 'credentials';
  if (error.source === 'service' || error.sent === 'no') return error.message;
  // @ts-expect-error The codes are a closed set.
  if (error.code === 'NOT_A_CODE') return 'never';
  return error.diagnostics?.requestId ?? 'none';
}
void [use, handle];
