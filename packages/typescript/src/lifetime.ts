import { setMaxListeners } from 'node:events';
import { Ja3ProxyError } from './errors.js';

/** Reject as soon as the signal aborts; the promise itself keeps running. */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** `AbortSignal.timeout()` is a time budget as well, also inside `AbortSignal.any()`. */
function timedOut({ reason }: AbortSignal): boolean {
  return reason instanceof Error && reason.name === 'TimeoutError';
}

/**
 * Everything that can end one request early: its deadline, the caller's signal and the closing
 * of its session. `signal.reason` is the matching `Ja3ProxyError`.
 */
export class Cancellation {
  readonly #controller = new AbortController();
  readonly #deadline: number;
  readonly #cleanup: (() => void)[] = [];
  #timer: NodeJS.Timeout;

  constructor(timeoutMs: number, caller: AbortSignal | undefined, session: AbortSignal) {
    this.#deadline = performance.now() + timeoutMs;
    this.#timer = this.#expire(timeoutMs);
    this.#listen(session, () => new Ja3ProxyError({ code: 'SESSION_CLOSED', sent: 'no', source: 'caller' }));
    if (caller) {
      this.#listen(caller, () => new Ja3ProxyError({
        code: timedOut(caller) ? 'TIMEOUT' : 'CANCELLED', sent: 'no', source: 'caller', cause: caller.reason,
      }));
    }
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** Milliseconds left for the service. The local timer then only guards against its silence. */
  handOver(graceMs: number): number {
    const remaining = Math.max(1, Math.floor(this.#deadline - performance.now()));
    clearTimeout(this.#timer);
    this.#timer = this.#expire(remaining + graceMs);
    return remaining;
  }

  dispose(): void {
    clearTimeout(this.#timer);
    for (const cleanup of this.#cleanup.splice(0)) cleanup();
  }

  #expire(ms: number): NodeJS.Timeout {
    return setTimeout(() => {
      this.#controller.abort(new Ja3ProxyError({ code: 'TIMEOUT', sent: 'no', source: 'service' }));
    }, ms);
  }

  #listen(signal: AbortSignal, reason: () => Ja3ProxyError): void {
    const abort = () => this.#controller.abort(reason());
    if (signal.aborted) return abort();
    // Many requests may share a signal without that being a leak; fetch raises the limit, too.
    setMaxListeners(0, signal);
    signal.addEventListener('abort', abort, { once: true });
    this.#cleanup.push(() => signal.removeEventListener('abort', abort));
  }
}

/** Many holders at once, or one piece of work alone. Work waits for holders before it, and holders for work. */
export class Gate {
  readonly #holders = new Set<Promise<void>>();
  #work: Promise<unknown> | undefined;

  async enter(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    while (this.#work) await abortable(this.#work, signal);
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#holders.add(promise);
    return () => {
      this.#holders.delete(promise);
      resolve();
    };
  }

  alone<T>(work: () => Promise<T>): Promise<T> {
    const result = Promise.all([this.#work, ...this.#holders]).then(work);
    const settled = result.then(() => undefined, () => undefined).then(() => {
      if (this.#work === settled) this.#work = undefined;
    });
    this.#work = settled;
    return result;
  }
}
