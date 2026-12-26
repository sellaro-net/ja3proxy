import type { Diagnostics, RequestMetadata, ResponseMetadata } from './generated/wire.js';
import { Ja3ProxyError, fromService, sentBy, type Sent } from './errors.js';
import {
  CONTENT_TYPE, FrameReader, RESPONSE_DATA, RESPONSE_FAILURE, RESPONSE_METADATA, RESPONSE_SUCCESS,
  decodeJson, encodeRequest, encodeUpload, toStream, type Frame,
} from './frames.js';
import type { Cancellation } from './lifetime.js';
import type { RequestBody } from './request.js';
import { asServiceError, resent, type Service } from './service.js';
import { WireError, parseDiagnostics, parseRequestStatus, parseResponseMetadata, parseTransportError } from './wire.js';

const noop = () => undefined;
const BODYLESS = new Set([204, 205, 304]);

export type HeaderPairs = readonly (readonly [name: string, value: string])[];

interface Exchange {
  completion: Promise<Diagnostics>;
  headers: HeaderPairs;
}
const exchanges = new WeakMap<Response, Exchange>();

function exchange(response: Response): Exchange {
  const known = exchanges.get(response);
  if (!known) throw new TypeError('This response does not come from a ja3proxy session.');
  return known;
}

/**
 * The outcome of the exchange behind a response. Resolves with the service's diagnostics once
 * the body was read to its end and the service confirmed it; rejects with the `Ja3ProxyError`
 * that ended the exchange. An unread body keeps it pending until the request's timeout.
 */
export function exchangeOf(response: Response): Promise<Diagnostics> {
  return exchange(response).completion;
}

/** The response headers in the order received, which `Response.headers` does not keep. */
export function headerPairsOf(response: Response): HeaderPairs {
  return exchange(response).headers;
}

export interface ExchangeOptions {
  service: Service;
  metadata: RequestMetadata;
  body: RequestBody;
  cancellation: Cancellation;
  /** Last word on an error before the caller sees it. */
  failed: (error: Ja3ProxyError) => Ja3ProxyError;
  /** Called once, when nothing of this exchange is running anymore. */
  finished: () => void;
}

/** Send one request to the service, now. Resolves when the target's response headers arrived. */
export async function startExchange(options: ExchangeOptions): Promise<Response> {
  const { service, metadata, body, cancellation } = options;
  const { promise: completion, resolve, reject } = Promise.withResolvers<Diagnostics>();
  completion.catch(noop); // Reading it is optional.
  const link = new AbortController();
  const upload = body.kind === 'stream' ? body.reader : undefined;
  let consumer: ReadableStreamDefaultController<Uint8Array> | undefined;
  let sent: Sent = 'maybe';
  let settled = false;

  const settle = (outcome: Diagnostics | Ja3ProxyError) => {
    if (settled) return;
    settled = true;
    cancellation.signal.removeEventListener('abort', cancelled);
    cancellation.dispose();
    upload?.cancel().catch(noop);
    if (outcome instanceof Ja3ProxyError) {
      outcome = options.failed(outcome);
      reject(outcome);
      consumer?.error(outcome);
    } else {
      resolve(outcome);
    }
    options.finished();
  };
  /** End an exchange the service may still be working on. */
  const abandon = (error: Ja3ProxyError) => {
    if (settled) return;
    settle(error);
    link.abort();
    // An intermediary may keep the dropped connection open, so say it explicitly.
    void service.discard(`/requests/${metadata.requestId}`, metadata.partition);
  };
  /**
   * The connection to the service broke, or its answer made no sense. If the service refuses a
   * request while its body is still being sent, the answer can get lost with the connection.
   * The service remembers the outcome, so ask before reporting less than it knows.
   */
  const broken = async (cause: unknown) => {
    let error = asServiceError(cause, sent);
    const lost = error.code === 'SERVICE_DISCONNECTED' || (error.code === 'SERVICE_UNREACHABLE' && error.sent !== 'no');
    if (!settled && lost) {
      const status = await service.control(
        'POST', `/requests/${metadata.requestId}/status`, { partition: metadata.partition }, parseRequestStatus,
      ).catch(noop);
      if (status?.error && status.error.code !== 'CANCELLED') error = fromService(status.error, sent);
      else if (status?.state === 'failed' || status?.state === 'complete') error = resent(error, sentBy[status.diagnostics.delivery]);
    }
    abandon(error);
  };
  const cancelled = () => abandon(resent(cancellation.signal.reason as Ja3ProxyError, sent));
  cancellation.signal.addEventListener('abort', cancelled);

  async function* uploadChunks(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<Uint8Array> {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        // Cancelled by settle(): a cut-off body must not get a regular end.
        if (done && settled) throw new Error('The exchange is over.');
        if (done) return;
        if (!(value instanceof Uint8Array)) throw new TypeError('A request body must consist of Uint8Array chunks.');
        yield value;
      }
    } catch (cause) {
      abandon(new Ja3ProxyError({ code: 'UPLOAD_FAILED', sent, source: 'caller', cause }));
      throw cause;
    }
  }

  let frames: FrameReader;
  /** The next frame. A missing or failed terminal frame ends the exchange here. */
  const nextFrame = async (): Promise<Frame> => {
    const frame = await frames.next();
    if (!frame) throw new Error('The stream ended without a terminal frame.');
    if (frame.kind !== RESPONSE_FAILURE) return frame;
    const error = fromService(parseTransportError(decodeJson(frame.payload)), sent);
    settle(error);
    frames.next().catch(noop); // Read to the end, so the connection can be used again.
    throw error;
  };

  const open = async (): Promise<ResponseMetadata> => {
    const answer = await service.send('POST', '/request', {
      type: CONTENT_TYPE, signal: link.signal,
      body: upload
        ? toStream(encodeUpload(metadata, uploadChunks(upload)))
        : encodeRequest(metadata, body.kind === 'bytes' ? body.bytes : undefined),
    });
    if (answer.headers.get('content-type') !== CONTENT_TYPE || !answer.body) throw new WireError('Unexpected media type.');
    frames = new FrameReader(answer.body);
    const frame = await nextFrame();
    if (frame.kind !== RESPONSE_METADATA) throw new WireError('Unexpected frame.');
    const received = parseResponseMetadata(decodeJson(frame.payload));
    if (received.requestId !== metadata.requestId) throw new WireError('Answer to another request.');
    sent = 'yes';
    return received;
  };

  /** The next piece of the body, or `undefined` once the service confirmed its end. */
  const receive = async (): Promise<Uint8Array | undefined> => {
    let frame = await nextFrame();
    while (frame.kind === RESPONSE_DATA && frame.payload.length === 0) frame = await nextFrame();
    if (frame.kind === RESPONSE_DATA) return frame.payload;
    if (frame.kind !== RESPONSE_SUCCESS) throw new WireError('Unexpected frame.');
    const diagnostics = parseDiagnostics(decodeJson(frame.payload));
    if (await frames.next()) throw new WireError('Data after the terminal frame.');
    settle(diagnostics);
    return undefined;
  };

  try {
    const { status, headers: pairs } = await open();
    const headers = toHeaders(pairs);
    let stream: ReadableStream<Uint8Array> | null = null;
    if (metadata.method === 'HEAD' || BODYLESS.has(status)) {
      // Nobody reads a body here, so confirm the exchange before handing out the response.
      while (await receive());
    } else {
      stream = new ReadableStream<Uint8Array>({
        start(controller) {
          consumer = controller;
        },
        async pull(controller) {
          try {
            const chunk = await receive();
            if (chunk) controller.enqueue(chunk);
            else controller.close();
          } catch (cause) {
            await broken(cause);
          }
        },
        cancel(reason) {
          abandon(new Ja3ProxyError({ code: 'CANCELLED', sent, source: 'caller', cause: reason }));
        },
      }, { highWaterMark: 0 });
    }
    // Response accepts 200 to 599 only, but targets do send other codes.
    const accepted = status >= 200 && status <= 599 ? status : 200;
    return describe(new Response(stream, { status: accepted, headers }), status, metadata.url, { completion, headers: pairs });
  } catch (cause) {
    await broken(cause);
    throw await completion.then(noop, (error: unknown) => error);
  }
}

function toHeaders(pairs: HeaderPairs): Headers {
  const headers = new Headers();
  try {
    for (const [name, value] of pairs) headers.append(name, value);
  } catch {
    throw new WireError('Invalid response header.');
  }
  return headers;
}

/** Add what the Response constructor cannot set, also on clones. */
function describe(response: Response, status: number, url: string, details: Exchange): Response {
  exchanges.set(response, details);
  return Object.defineProperties(response, {
    url: { value: url },
    status: { value: status },
    ok: { value: status >= 200 && status <= 299 },
    clone: { value: () => describe(Response.prototype.clone.call(response), status, url, details) },
  });
}
