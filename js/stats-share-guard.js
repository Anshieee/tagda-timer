/* The two things about the statistics API that must not live in a Worker
 * isolate: the rate-limit counters and the "stop serving this share" flag.
 * A Durable Object is the one place every isolate, every colo and every deploy
 * of the Worker agrees on, so a limit counted here is one global limit and a
 * marker written here survives a failed Realtime Database write.
 *
 * Objects are named by what they guard, so unrelated credentials and shares
 * never queue behind each other:
 *   read:<token digest>  one fixed one-minute window of public reads
 *   refresh:<uid>        one fixed one-minute window of refreshes
 *   share:<uid>          the share's out-of-date flag and refresh ordering
 *
 * State is kept in the object's own durable storage (SQLite-backed, the only
 * kind the Workers Free plan offers), so an evicted or restarted object keeps
 * counting and keeps the flag. */

export const LIMITS = { READ: 60, REFRESH: 30, WINDOW_MS: 60_000 };

/* Thrown when the binding is missing or the object cannot answer. Callers fail
 * closed: a request that cannot be counted or cannot learn whether the share is
 * out of date is refused rather than served. */
export class GuardUnavailable extends Error {
  constructor(cause) { super('stats-guard-unavailable', { cause }); this.name = 'GuardUnavailable'; }
}

const reply = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});
const seconds = ms => Math.max(1, Math.ceil(ms / 1000));

/* Fixed one-minute window. One object holds one window, so the object is the
 * window: no per-isolate map, no shard to merge, nothing to reconcile. */
async function spend(storage, { limit, windowMs }) {
  const now = Date.now();
  const size = Number.isSafeInteger(limit) && limit > 0 ? limit : LIMITS.READ;
  const span = Number.isSafeInteger(windowMs) && windowMs > 0 ? windowMs : LIMITS.WINDOW_MS;
  let window = await storage.get('window');
  if (!window || typeof window.reset !== 'number' || now >= window.reset) window = { reset: now + span, count: 0 };
  if (window.count >= size) return { allowed: false, retryAfter: seconds(window.reset - now) };
  window.count += 1;
  await storage.put('window', window);
  return { allowed: true, retryAfter: 0 };
}

const EMPTY = { seq: 0, ok: 0, stale: false, staleSeq: 0 };
async function shareState(storage) {
  const held = await storage.get('share');
  return held && typeof held.seq === 'number' ? held : { ...EMPTY };
}

export class StatsGuard {
  constructor(state) { this.state = state; }

  async fetch(request) {
    let body;
    try { body = await request.json(); } catch { return reply(400, { error: 'body' }); }
    const storage = this.state.storage;
    try {
      switch (body?.op) {
        case 'limit':
          return reply(200, await spend(storage, body));
        case 'begin': {
          const state = await shareState(storage);
          state.seq += 1;
          await storage.put('share', state);
          return reply(200, { seq: state.seq });
        }
        case 'ok': {
          // A publish that completed after the failure it would clear keeps the
          // flag: only a refresh newer than the last failure may serve again.
          const state = await shareState(storage);
          const seq = Number.isSafeInteger(body.seq) ? body.seq : 0;
          if (seq > state.ok) state.ok = seq;
          if (state.stale && seq >= state.staleSeq) state.stale = false;
          await storage.put('share', state);
          return reply(200, { stale: state.stale });
        }
        case 'fail': {
          // Marked before the database is consulted again, and written here, so
          // a refresh that failed because the database write failed still stops
          // the public copy being served.
          const state = await shareState(storage);
          const seq = Number.isSafeInteger(body.seq) ? body.seq : 0;
          if (seq > state.ok) { state.stale = true; state.staleSeq = seq; }
          await storage.put('share', state);
          return reply(200, { stale: state.stale });
        }
        case 'state': {
          const state = await shareState(storage);
          return reply(200, { stale: state.stale, seq: state.seq, ok: state.ok });
        }
        case 'reset': {
          await storage.put('share', { ...EMPTY });
          return reply(200, { stale: false });
        }
        default:
          return reply(400, { error: 'op' });
      }
    } catch {
      return reply(500, { error: 'guard' });
    }
  }
}

function namespace(env) {
  const ns = env?.STATS_GUARD;
  if (!ns || typeof ns.idFromName !== 'function' || typeof ns.get !== 'function') throw new GuardUnavailable('no-binding');
  return ns;
}

async function ask(env, name, body) {
  let response;
  try {
    const ns = namespace(env);
    response = await ns.get(ns.idFromName(name)).fetch('https://stats-guard.invalid/', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch (error) { throw new GuardUnavailable(error); }
  if (!response.ok) throw new GuardUnavailable(`status-${response.status}`);
  try { return await response.json(); } catch (error) { throw new GuardUnavailable(error); }
}

/* Seconds to wait, or 0 when the call may proceed. */
export async function spendLimit(env, kind, key, limit, windowMs = LIMITS.WINDOW_MS) {
  const out = await ask(env, `${kind}:${key}`, { op: 'limit', limit, windowMs });
  return Number.isSafeInteger(out?.retryAfter) && out.retryAfter > 0 ? out.retryAfter : 0;
}
export async function beginShare(env, uid) {
  const out = await ask(env, `share:${uid}`, { op: 'begin' });
  if (!Number.isSafeInteger(out?.seq)) throw new GuardUnavailable('seq');
  return out.seq;
}
export async function sharePublished(env, uid, seq) {
  return (await ask(env, `share:${uid}`, { op: 'ok', seq })).stale === true;
}
export async function shareFailed(env, uid, seq) {
  return (await ask(env, `share:${uid}`, { op: 'fail', seq })).stale === true;
}
export async function shareOutOfDate(env, uid) {
  return (await ask(env, `share:${uid}`, { op: 'state' })).stale === true;
}
export async function forgetShare(env, uid) {
  await ask(env, `share:${uid}`, { op: 'reset' });
}
