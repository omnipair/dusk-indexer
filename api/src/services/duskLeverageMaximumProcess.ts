import {
  quoteRuntimeBytes, searchFrozenLeverageMaximum, searchFrozenLeverageSize,
  NativeLeverageRejection, NativeLeverageBalanceRejection, NativeLeverageInputRejection,
  NativeLeverageExecutionError,
} from './duskLeverageMaximumEngine';

type Request = {
  id: string;
  input: Parameters<typeof searchFrozenLeverageMaximum>[0];
  bank: Parameters<typeof searchFrozenLeverageMaximum>[1];
  idl: Parameters<typeof searchFrozenLeverageMaximum>[2];
  programId: string;
  binarySha256: string;
};

// Only the module imports stay warm. Every call loads a verified binary and
// constructs a fresh VM from this request's bank. Never send raw errors to IPC.
function evaluate({ input, bank, idl, programId, binarySha256 }: Request) {
  let stage = 'runtime';
  try {
    const binary = quoteRuntimeBytes(programId, binarySha256);
    const started = performance.now();
    stage = 'evaluation';
    const search = input.size ? searchFrozenLeverageSize : searchFrozenLeverageMaximum;
    const result = search(input, bank, idl, binary);
    return { kind: input.size ? 'size' : 'maximum', ...result, computeMs: performance.now() - started };
  } catch (error) {
    if (error instanceof NativeLeverageRejection) return { kind: 'capacity', rejection: error.rejection };
    if (error instanceof NativeLeverageBalanceRejection) return { kind: 'balance', rejection: error.rejection };
    if (error instanceof NativeLeverageInputRejection) return { kind: 'input', rejection: error.rejection };
    if (error instanceof NativeLeverageExecutionError)
      return { kind: 'unavailable', stage: error.stage, code: error.code };
    return { kind: 'unavailable', stage };
  }
}

process.on('disconnect', () => process.exit(0));
process.on('message', (request: Request) => {
  const result = evaluate(request);
  process.send!({ id: request.id, result, recycle: process.memoryUsage().rss > 220 * 1024 * 1024 });
});
