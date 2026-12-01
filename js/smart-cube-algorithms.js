import { OLL, PLL } from './algs.js';
import { OLL_ALGS, PLL_ALGS } from './algsets.js';
import { analyse, canonical, expandFaceTurns, FACES, IDENTITY_FRAME, OPP } from './cube3.js';
import { phases, replayStates } from './smart-cube-core.js';

const frameKey = frame => FACES.map(face => frame[face]).join('');
const frames = new Map();
const queue = [{ rotation: '', frame: IDENTITY_FRAME }];
for (let i = 0; i < queue.length; i++) {
  const { rotation, frame } = queue[i];
  const key = frameKey(frame);
  if (frames.has(key)) continue;
  frames.set(key, { rotation, frame });
  for (const turn of ['x', "x'", 'x2', 'y', "y'", 'y2', 'z', "z'", 'z2']) {
    queue.push({ rotation: [rotation, turn].filter(Boolean).join(' '), frame: expandFaceTurns(turn, frame).frame });
  }
}
const relabel = (move, frame) => FACES.find(face => frame[face] === move[0]) + move.slice(1);
const axisOf = face => [face, OPP[face]].sort().join('');
const sliceFace = { M: 'L', E: 'D', S: 'F' };
const faceSlice = { L: 'M', R: "M'", D: 'E', U: "E'", F: 'S', B: "S'" };
const sliceFor = (face, suffix) => faceSlice[face].length === 1 || suffix === '2'
  ? faceSlice[face][0] + suffix : faceSlice[face][0] + (suffix ? '' : "'");

// Opposite faces commute. The firmware can interleave their turns or report
// halves as separate quarters. Include the per-face QTM to reject extra turns
// that happen to cancel or produce the same final position.
function signature(turns) {
  const out = [];
  let axis, totals;
  for (const [face, suffix] of turns) {
    const pair = axisOf(face);
    if (pair !== axis) {
      axis = pair;
      totals = [0, 0, 0, 0, axis];
      out.push(totals);
    }
    const i = axis.indexOf(face);
    const amount = suffix === '2' ? 2 : suffix === "'" ? 3 : 1;
    totals[i] += amount === 2 ? 2 : 1;
    totals[i + 2] = (totals[i + 2] + amount) % 4;
  }
  return out.join('|');
}

function sliceRanges(notation, observed, start, frame) {
  const groups = [];
  let axis;
  for (const token of notation.split(' ')) {
    const expanded = expandFaceTurns(token, frame);
    const slice = sliceFace[token[0]];
    for (const [part, turn] of expanded.turns.entries()) {
      const nextAxis = axisOf(turn[0]);
      if (nextAxis !== axis) {
        axis = nextAxis;
        groups.push(slice ? sliceFor(frame[slice], token.slice(1)) : null);
      } else if (part === 0) {
        // An adjacent turn shares this run. The match does not tell us which
        // of the interleaved sensor events belong to the slice.
        groups[groups.length - 1] = null;
      }
    }
    frame = expanded.frame;
  }
  const ranges = [];
  let group = 0;
  for (let first = 0, end = 1; end <= observed.length; end++) {
    if (end < observed.length && axisOf(observed[first][0]) === axisOf(observed[end][0])) continue;
    const move = groups[group++];
    if (move) ranges.push({ move, startIndex: start + first, endIndex: start + end - 1 });
    first = end;
  }
  return ranges;
}

const indexes = new Map();
function algorithmIndex(kind, cross) {
  const key = kind + cross;
  if (indexes.has(key)) return indexes.get(key);
  const entries = kind === 'PLL' ? PLL : OLL;
  const alternatives = kind === 'PLL' ? PLL_ALGS : OLL_ALGS;
  const index = new Map();
  for (const { frame } of frames.values()) {
    if (frame.D !== cross) continue;
    for (const entry of entries) {
      for (const value of [entry.alg, ...(alternatives[entry.id] || alternatives[Number(entry.name)] || [])]) {
        const tokens = canonical(value)?.split(' ');
        if (!tokens?.length) continue;
        const firstTurn = tokens.findIndex(token => !/^[xyz]/.test(token));
        if (firstTurn < 0) continue;
        const afterSetup = expandFaceTurns(tokens.slice(0, firstTurn).join(' '), frame).frame;
        const notation = tokens.slice(firstTurn).join(' ');
        const expanded = expandFaceTurns(notation, afterSetup);
        const sig = signature(expanded.turns);
        if (!index.has(sig)) index.set(sig, []);
        index.get(sig).push({
          id: entry.id, notation,
          startFrame: frames.get(frameKey(afterSetup)),
          endFrame: expanded.frame,
          slice: tokens.some(token => /^[MES]/.test(token)),
        });
      }
    }
  }
  indexes.set(key, index);
  return index;
}

function exactMatch(kind, moves, start, end, cross) {
  const observed = moves.slice(start, end);
  const index = algorithmIndex(kind, cross);
  const top = OPP[cross];
  const candidates = [];
  for (let before = 0; before <= 2 && before < observed.length; before++) {
    if (before && observed[before - 1][0] !== top) break;
    for (let after = 0; after <= 2 && before + after < observed.length; after++) {
      if (after && observed.at(-after)[0] !== top) break;
      const split = observed.length - after;
      const matches = index.get(signature(observed.slice(before, split)));
      for (const match of matches || []) {
        const notation = [
          ...observed.slice(0, before).map(move => relabel(move, match.startFrame.frame)),
          match.notation,
          ...observed.slice(split).map(move => relabel(move, match.endFrame)),
        ].join(' ');
        candidates.push({ ...match, notation, auf: before + after });
      }
    }
  }
  if (!candidates.length) return null;
  const caseIds = [...new Set(candidates.map(match => match.id))];
  // Prefer an ordinary face-turn match when the data support one. Only show
  // slice notation for a single named case and a matched slice sequence.
  candidates.sort((a, b) => Number(a.slice) - Number(b.slice) || a.auf - b.auf ||
    a.startFrame.rotation.length - b.startFrame.rotation.length);
  const best = candidates[0];
  const rotation = best.startFrame.rotation;
  const restore = frames.get(FACES.map(face => FACES.find(f => best.endFrame[f] === face)).join('')).rotation;
  const inferred = caseIds.length === 1 && best.slice ? best.notation : null;
  return {
    phase: kind, startIndex: start, endIndex: end - 1, caseIds, observed: observed.join(' '),
    inferred, reconstruction: inferred ? [rotation, inferred, ...(end < moves.length ? [restore] : [])].filter(Boolean).join(' ') : null,
    slices: inferred ? sliceRanges(inferred, observed, start, best.startFrame.frame) : [],
    confidence: caseIds.length === 1 ? 'exact' : 'ambiguous',
  };
}

// The view stays in one spatial frame. A slice moves the centres, so later
// sensor turns (named by centre colour) need to follow those centres.
export function sliceReplayMoves(capture, matches) {
  const slices = new Map(matches.flatMap(match => match.slices).map(slice => [slice.startIndex, slice]));
  if (!slices.size) return [];
  let frame = IDENTITY_FRAME;
  const moves = [];
  for (let index = 0; index < capture.moves.length; index++) {
    const range = slices.get(index);
    let move;
    if (range) {
      const [sensorSlice] = range.move;
      const face = FACES.find(face => frame[face] === sliceFace[sensorSlice]);
      move = sliceFor(face, range.move.slice(1));
      frame = expandFaceTurns(move, frame).frame;
      index = range.endIndex;
    } else {
      move = relabel(capture.moves[index].move, frame);
    }
    moves.push({ move, index, timeMs: capture.moves[index].timeMs, rotation: frames.get(frameKey(frame)).rotation });
  }
  return moves;
}

function findLandmark(kind, moves, states, cross, end) {
  const isStart = kind === 'PLL' ? state => state.oll && !state.solved : state => state.f2l && !state.oll;
  if (kind === 'PLL' ? !states[end].solved : !states[end].oll) return null;
  let first = null;
  for (let start = Math.max(0, end - 64); start < end; start++) {
    if (!isStart(states[start])) continue;
    const match = exactMatch(kind, moves, start, end, cross);
    if (!match) continue;
    if (!first) first = match;
    // A leading AUF may be present in the algorithm or supplied separately.
    // If those matches agree on the case, use the boundary before setup.
    else if (match.caseIds.join() !== first.caseIds.join() ||
        moves.slice(first.startIndex, start).some(move => move[0] !== OPP[cross])) return null;
  }
  return first;
}

export function lastLayerLandmarks(capture, cross = capture.analysisConfig?.crossFace || 'D', states) {
  if (capture.analysisConfig?.profile !== 'cfop' || !FACES.includes(cross) || capture.completeness !== 'complete') return {};
  const trace = states || replayStates(capture).map(state => analyse(state, cross));
  const moves = capture.moves.map(move => move.move);
  const pll = findLandmark('PLL', moves, trace, cross, moves.length);
  const ollEnd = capture.analysisConfig.phaseBoundaries?.OLL ?? pll?.startIndex ??
    phases(capture, cross, trace).find(phase => phase.inferredPhase === 'OLL').endIndex + 1;
  const oll = Number.isInteger(ollEnd) && trace[ollEnd] && findLandmark('OLL', moves, trace, cross, ollEnd);
  return { ...(pll && { PLL: pll }), ...(oll && { OLL: oll }) };
}

export function matchAlgorithms(capture, phaseRows, cross = capture.analysisConfig?.crossFace || 'D') {
  const moves = capture.moves.map(move => move.move);
  return phaseRows.filter(phase => ['OLL', 'PLL'].includes(phase.name) && phase.endIndex >= phase.startIndex)
    .map(phase => exactMatch(phase.name, moves, phase.startIndex, phase.endIndex + 1, cross))
    .filter(Boolean);
}

export function cfopOptions(config) {
  const defaultCross = (config?.profile === 'unknown' || !config?.profile) && config?.crossFace === 'D';
  return {
    profile: ['cfop', 'other'].includes(config?.profile) ? config.profile : 'auto',
    crossFace: !defaultCross && FACES.includes(config?.crossFace) ? config.crossFace : 'auto',
  };
}

export function analyzeCFOP(capture) {
  const options = cfopOptions(capture.analysisConfig);
  const empty = { cross: null, rows: [], matches: [] };
  if (capture.completeness !== 'complete' || options.profile === 'other') return empty;
  const config = { ...capture.analysisConfig, profile: 'cfop', lastLayerLandmarks: {} };
  const cfop = { ...capture, analysisConfig: config };
  const uncorrected = { ...cfop, analysisConfig: { profile: 'cfop' } };
  const states = replayStates(capture);
  const faces = options.crossFace === 'auto' ? ['D', ...FACES.filter(face => face !== 'D')] : [options.crossFace];
  const candidates = faces.map(cross => {
    const trace = states.map(state => analyse(state, cross));
    const rows = phases(uncorrected, cross, trace);
    const [crossEnd, f2lEnd, ollEnd] = rows.map(row => row.endIndex + 1);
    const score = Number(crossEnd < f2lEnd) + Number(f2lEnd < ollEnd) + Number(ollEnd < capture.moves.length);
    return { cross, trace, score, f2lEnd, crossEnd };
  }).sort((a, b) => b.score - a.score || a.f2lEnd - b.f2lEnd || a.crossEnd - b.crossEnd);
  let best = candidates[0];
  let landmarks;
  if (options.profile === 'auto' && options.crossFace === 'auto' && best.score < 2) {
    // A last-layer-only solve can still give exact evidence for its cross.
    const matches = candidates.filter(candidate => candidate.f2lEnd < capture.moves.length)
      .map(candidate => ({ candidate, landmarks: lastLayerLandmarks(cfop, candidate.cross, candidate.trace) }))
      .filter(result => result.landmarks.OLL?.confidence === 'exact' || result.landmarks.PLL?.confidence === 'exact');
    if (matches.length !== 1) return empty;
    ({ candidate: best, landmarks } = matches[0]);
  }
  const cross = best.cross;
  config.crossFace = cross;
  config.lastLayerLandmarks = landmarks || lastLayerLandmarks(cfop, cross, best.trace);
  const rows = phases(cfop, cross, best.trace);
  const matches = matchAlgorithms(cfop, rows, cross);
  return { cross, rows, matches };
}
