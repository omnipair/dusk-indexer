import { createHash } from 'node:crypto';
import type { LeverageMaximumInput } from './duskLeverageMaximumInput';

const busy = () => Object.assign(new Error('Quote service busy; try again'), { status: 429 });
const cancelled = () => Object.assign(new Error('Quote cancelled'), { status: 499 });

// Only identical validated messages at the same floor can share an in-flight
// read. A size target is not part of the transaction and must be bound here.
export function leveragePreviewKey(input: LeverageMaximumInput) {
  const size = input.size;
  return createHash('sha256').update(JSON.stringify([
    input.deploymentIdentitySha256, input.minimumSourceSlot, input.transaction,
    input.owner, input.market, input.debtAsset, input.marginAmount,
    size ? [size.kind, size.amount, size.multiplierBps] : null,
  ])).digest('hex');
}

type Reader<T> = { finish(error?: unknown, result?: T): void };
type Job<T> = {
  key: string;
  run: (signal: AbortSignal) => Promise<T>;
  controller: AbortController;
  readers: Set<Reader<T>>;
  timeout?: NodeJS.Timeout;
};

/** Bound admission before the RPC capture. No completed quote is cached. */
export function createLeveragePreviewQueue<T>(concurrency = 4, backlog = 8, waitMs = 2_000) {
  const jobs = new Map<string, Job<T>>();
  const waiting = new Set<Job<T>>();
  let active = 0;

  function remove(job: Job<T>) {
    if (jobs.get(job.key) === job) jobs.delete(job.key);
    waiting.delete(job);
    clearTimeout(job.timeout);
  }
  function settle(job: Job<T>, error?: unknown, value?: T) {
    remove(job);
    for (const reader of job.readers) reader.finish(error, value);
  }
  async function start(job: Job<T>) {
    waiting.delete(job);
    clearTimeout(job.timeout);
    active++;
    try { settle(job, undefined, await job.run(job.controller.signal)); }
    catch (error) { settle(job, error); }
    finally {
      active--;
      const next = waiting.values().next().value;
      if (next) void start(next);
    }
  }
  return (key: string, run: Job<T>['run'], signal?: AbortSignal) => new Promise<T>((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    const existing = jobs.get(key);
    if (existing ? existing.readers.size >= 32 : active >= concurrency && waiting.size >= backlog)
      return reject(busy());
    const job: Job<T> = existing ?? { key, run, controller: new AbortController(), readers: new Set() };
    const reader: Reader<T> = {
      finish(error, value) {
        signal?.removeEventListener('abort', abort);
        job.readers.delete(reader);
        if (error !== undefined) reject(error);
        else resolve(value!);
      },
    };
    const abort = () => {
      reader.finish(cancelled());
      if (!job.readers.size) {
        remove(job);
        job.controller.abort();
      }
    };
    job.readers.add(reader);
    signal?.addEventListener('abort', abort, { once: true });
    if (existing) return;
    jobs.set(key, job);
    if (active < concurrency) void start(job);
    else {
      waiting.add(job);
      job.timeout = setTimeout(() => settle(job, busy()), waitMs);
    }
  });
}
