import { averageRecordImprovements } from './stats.js';

let worker;
let serial = 0;
const pending = new Map();

function finish(id, records, error) {
  const request = pending.get(id);
  if (!request) return;
  pending.delete(id);
  clearTimeout(request.timeout);
  if (error) request.reject(error);
  else request.resolve(records);
}

function stopWorker(current, error) {
  if (worker !== current) return;
  current.terminate();
  worker = null;
  for (const id of pending.keys()) finish(id, null, error);
}

function getWorker() {
  if (worker) return worker;
  const current = new Worker(new URL('./solve-records.worker.js', import.meta.url), { type: 'module' });
  const stop = () => stopWorker(current, new Error('Average records worker stopped'));
  current.addEventListener('error', stop);
  current.addEventListener('messageerror', stop);
  current.addEventListener('message', ({ data: { id, records, error } }) => {
    finish(id, records, error && new Error(error));
  });
  worker = current;
  return worker;
}

const resultFields = ({ timeMs, penalty, fmcMoves }) => ({ timeMs, penalty, fmcMoves });

export async function solveAverageRecords(solves, solve, sizes) {
  if (sizes.some(n => n >= 50 && solves.length - n >= 250)) {
    // Snapshot just the fields used in the math. Edits and session switches
    // can happen while the worker is checking this solve's records.
    const snapshot = solves.map(resultFields);
    const result = resultFields(solve);
    try {
      const current = getWorker();
      return await new Promise((resolve, reject) => {
        const id = ++serial;
        const timeout = setTimeout(() => stopWorker(current, new Error('Average records worker timed out')), 15000);
        pending.set(id, { resolve, reject, timeout });
        try { current.postMessage({ id, solves: snapshot, solve: result, sizes }); }
        catch (error) { finish(id, null, error); }
      });
    } catch {
      return averageRecordImprovements(snapshot, result, sizes);
    }
  }
  return averageRecordImprovements(solves, solve, sizes);
}
