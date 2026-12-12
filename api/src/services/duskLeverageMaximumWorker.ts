import { fork, ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { Idl } from '@coral-xyz/anchor';
import type { FrozenLeverageBank, LeverageMaximumInput } from './duskLeverageMaximumInput';

type Worker = { child: ChildProcess; uses: number; idle?: NodeJS.Timeout };
const idle = new Set<Worker>();

function retire(worker: Worker) {
  idle.delete(worker);
  clearTimeout(worker.idle);
  if (!worker.child.killed && worker.child.exitCode === null) worker.child.kill('SIGKILL');
}

function take(): Worker {
  for (const worker of idle) {
    idle.delete(worker);
    clearTimeout(worker.idle);
    if (!worker.child.connected) { retire(worker); continue; }
    worker.child.ref();
    worker.child.channel?.ref();
    return worker;
  }
  const child = fork(resolve(__dirname, 'duskLeverageMaximumProcess.js'), [], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { NODE_ENV: process.env.NODE_ENV, DUSK_PROTOCOL_DIR: process.env.DUSK_PROTOCOL_DIR },
    execArgv: ['--max-old-space-size=256'],
  });
  const worker: Worker = { child, uses: 0 };
  child.on('error', () => retire(worker));
  child.once('exit', () => { idle.delete(worker); clearTimeout(worker.idle); });
  return worker;
}

function park(worker: Worker) {
  if (++worker.uses >= 32 || idle.size >= 4 || !worker.child.connected) return retire(worker);
  idle.add(worker);
  worker.idle = setTimeout(() => retire(worker), 30_000);
  worker.idle.unref();
  worker.child.unref();
  worker.child.channel?.unref();
}

const failure = (message: string, status = 503) => Object.assign(new Error(message), { status });

/** Exactly one job per process at a time. Discard the process on any IPC ambiguity. */
export function runLeverageMaximumProcess(
  input: LeverageMaximumInput, bank: FrozenLeverageBank, idl: Idl,
  programId: string, binarySha256: string, signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  const worker = take(), child = worker.child, id = randomUUID();
  return new Promise((resolveResult, reject) => {
    let done = false;
    function finish(error?: Error, value?: Record<string, unknown>, recycle = false) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      child.removeListener('exit', stopped);
      child.removeListener('error', stopped);
      child.removeListener('message', receive);
      if (error || recycle || value?.kind === 'unavailable') retire(worker);
      else park(worker);
      if (error) reject(error);
      else resolveResult(value!);
    }
    const stopped = () => finish(failure('Native quote worker stopped'));
    const abort = () => finish(failure('Quote cancelled', 499));
    const receive = (reply: { id?: string; result?: Record<string, unknown>; recycle?: boolean }) => {
      if (reply?.id !== id || typeof reply.result?.kind !== 'string') return stopped();
      finish(undefined, reply.result, reply.recycle);
    };
    const timer = setTimeout(() => finish(failure('Native quote timed out')), 10_000);
    child.once('message', receive);
    child.once('error', stopped);
    child.once('exit', stopped);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      child.send({ id, input, bank, idl, programId, binarySha256 }, error => { if (error) stopped(); });
    } catch { stopped(); }
  });
}
