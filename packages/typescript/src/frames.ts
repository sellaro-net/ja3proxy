import type { RequestMetadata } from './generated/wire.js';
import { WireError } from './wire.js';

// kind: u8 | payload length: u32 big-endian | payload. See docs/api.md, "Wire format".
export const CONTENT_TYPE = 'application/vnd.ja3proxy';
const HEADER_BYTES = 5;
const MAX_PAYLOAD_BYTES = 65_536;

const REQUEST_METADATA = 1;
const REQUEST_DATA = 2;
const REQUEST_END = 3;

export const RESPONSE_METADATA = 1;
export const RESPONSE_DATA = 2;
export const RESPONSE_SUCCESS = 3;
export const RESPONSE_FAILURE = 4;

export interface Frame {
  kind: number;
  payload: Uint8Array;
}

function encode(kind: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(HEADER_BYTES + payload.length);
  frame[0] = kind;
  new DataView(frame.buffer).setUint32(1, payload.length);
  frame.set(payload, HEADER_BYTES);
  return frame;
}

function* encodeData(bytes: Uint8Array): Generator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += MAX_PAYLOAD_BYTES) {
    yield encode(REQUEST_DATA, bytes.subarray(offset, offset + MAX_PAYLOAD_BYTES));
  }
}

const encodeMetadata = (metadata: RequestMetadata) =>
  encode(REQUEST_METADATA, new TextEncoder().encode(JSON.stringify(metadata)));
const end = () => encode(REQUEST_END, new Uint8Array());

/** A request whose body is known: one buffer, so the service gets an exact length. */
export function encodeRequest(metadata: RequestMetadata, body: Uint8Array | undefined): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.concat([encodeMetadata(metadata), ...encodeData(body ?? new Uint8Array()), end()]));
}

/** A request whose body arrives in pieces. */
export async function* encodeUpload(
  metadata: RequestMetadata, body: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  yield encodeMetadata(metadata);
  for await (const bytes of body) yield* encodeData(bytes);
  yield end();
}

/** The DOM types of TypeScript do not know `ReadableStream.from` yet. */
export function toStream(chunks: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  return (ReadableStream as unknown as { from: typeof toStream }).from(chunks);
}

export function decodeJson(payload: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
  } catch {
    throw new WireError('Invalid JSON payload.');
  }
}

/** Cuts a byte stream into frames, independent of how the bytes were split in transit. */
export class FrameReader {
  readonly #source: ReadableStreamDefaultReader<Uint8Array>;
  #pending: Uint8Array = new Uint8Array();

  constructor(source: ReadableStream<Uint8Array>) {
    this.#source = source.getReader();
  }

  /** The next frame, or `undefined` if the stream ends between two frames. */
  async next(): Promise<Frame | undefined> {
    const header = await this.#take(HEADER_BYTES);
    if (!header) return undefined;
    const length = new DataView(header.buffer, header.byteOffset).getUint32(1);
    if (length > MAX_PAYLOAD_BYTES) throw new WireError('Oversized frame.');
    const payload = length === 0 ? new Uint8Array() : await this.#take(length);
    if (!payload) throw new Error('The stream ended inside a frame.');
    return { kind: header[0]!, payload };
  }

  async #take(length: number): Promise<Uint8Array | undefined> {
    let result: Uint8Array | undefined;
    for (let filled = 0; filled < length;) {
      if (this.#pending.length === 0) {
        const { done, value } = await this.#source.read();
        if (done) {
          if (filled === 0) return undefined;
          throw new Error('The stream ended inside a frame.');
        }
        this.#pending = value;
      }
      const part = this.#pending.subarray(0, length - filled);
      this.#pending = this.#pending.subarray(part.length);
      if (part.length === length) return part; // The usual case: nothing to copy.
      result ??= new Uint8Array(length);
      result.set(part, filled);
      filled += part.length;
    }
    return result;
  }
}
