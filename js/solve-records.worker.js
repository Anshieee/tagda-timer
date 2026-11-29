import { averageRecordImprovements } from './stats.js';

self.onmessage = ({ data: { id, solves, solve, sizes } }) => {
  try {
    self.postMessage({ id, records: averageRecordImprovements(solves, solve, sizes) });
  } catch (error) {
    self.postMessage({ id, error: error.message });
  }
};
