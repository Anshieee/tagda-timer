/* Share only a bounded, explicit projection. The reader account can never read
 * users/$uid/solves. The owner authorizes each publication with their ID token. */
import { LIMITS, GuardUnavailable, spendLimit, beginShare, sharePublished, shareFailed,
  shareOutOfDate, forgetShare } from './stats-share-guard.js';
export const STATS_READER_UID = 'tagda-stats-reader';
export const MAX_ROWS = 2000;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_SHARE_BYTES = 1024 * 1024;
const UID = /^[A-Za-z0-9]{1,128}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const TOKEN = /^tt1\.([A-Za-z0-9]{1,128})\.([a-f0-9]{64})$/;
const EVENTS = new Set('333 222 444 555 666 777 333bf 333fm 333oh clock minx pyram skewb sq1 444bf 555bf 333mbf fto 8puzzle custom'.split(' '));
const SHARE = '/api/v1/stats/share';
const READ = '/api/v1/stats';
const REFRESH = '/api/v1/stats/refresh';
/* One Firebase snapshot read per public read, and one source read plus one
 * write per refresh: that is the load these limits exist to bound. The counters
 * live in a Durable Object (js/stats-share-guard.js), so the limit is global
 * rather than per isolate. */
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
export async function digest(token) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))));
}
function issueToken(uid) {
  return `tt1.${uid}.${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
}
function headers(cors = false) {
  return { 'cache-control': 'private, no-store, max-age=0', 'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    ...(cors ? { 'access-control-allow-origin': '*' } : {}) };
}
function json(status, body, cors = false, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...headers(cors), ...extra } });
}
function fail(status, error, cors = false, extra = {}) {
  return json(status, { error }, cors, extra);
}
class TooLarge extends Error {}
async function limitedJson(response, max) {
  const stated = Number(response.headers.get('content-length'));
  if (stated > max) { await response.body?.cancel(); throw new TooLarge(); }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let count = 0, str = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      count += value.byteLength;
      if (count > max) { await reader.cancel(); throw new TooLarge(); }
      str += decoder.decode(value, { stream: true });
    }
    return JSON.parse(str + decoder.decode());
  } finally { reader.releaseLock(); }
}
function validNumber(x, max) { return Number.isFinite(x) && x >= 0 && x <= max; }
/* Never spread a solve or expose free text, IDs, timestamps other than the
 * solve date, or nested objects. Apply this allowlist again at the read edge. */
export function projectSolve(s) {
  if (!s || !EVENTS.has(s.event) || !Number.isSafeInteger(s.createdAt) || s.createdAt < 0) return null;
  const penalty = s.penalty ?? 'none';
  if (!['none', '+2', 'DNF'].includes(penalty)) return null;
  const moves = s.event === '333fm';
  const value = moves ? s.fmcMoves : s.timeMs;
  const valid = moves ? Number.isSafeInteger(value) && validNumber(value, 1000000) : validNumber(value, 36000000);
  if (!valid && penalty !== 'DNF') return null;
  return { event: s.event, createdAt: s.createdAt, penalty,
    ...(moves ? { fmcMoves: valid ? value : null } : { timeMs: valid ? value : null }) };
}
export function projectSource(source) {
  if (source !== null && (typeof source !== 'object' || Array.isArray(source))) throw new Error('invalid source');
  const records = Object.entries(source || {}).filter(([, row]) => row && Number.isFinite(row.createdAt));
  records.sort(([a, x], [b, y]) => x.createdAt - y.createdAt || (a < b ? -1 : a > b ? 1 : 0));
  const rows = records.slice(-MAX_ROWS).map(([, row]) => projectSolve(row)).filter(Boolean);
  return { truncated: records.length > MAX_ROWS, rows };
}
export function responseSnapshot(snapshot) {
  if (!snapshot || !Number.isSafeInteger(snapshot.updatedAt) || snapshot.updatedAt < 0 ||
      typeof snapshot.payload !== 'string' || snapshot.payload.length > MAX_SHARE_BYTES) return null;
  let data;
  try { data = JSON.parse(snapshot.payload); } catch { return null; }
  if (!data || typeof data.truncated !== 'boolean' || !Array.isArray(data.rows) || data.rows.length > MAX_ROWS) return null;
  const solves = data.rows.map(projectSolve).filter(Boolean).map(s => {
    const unit = s.event === '333fm' ? 'moves' : 'ms';
    const value = unit === 'moves' ? s.fmcMoves : s.timeMs;
    return { event: s.event, createdAt: s.createdAt, unit, value, penalty: s.penalty,
      result: s.penalty === 'DNF' ? null : value + (unit === 'ms' && s.penalty === '+2' ? 2000 : 0) };
  });
  return { schemaVersion: 1, updatedAt: snapshot.updatedAt, truncated: data.truncated, solves };
}
/* Keep Firebase ID tokens in ?auth= (never an admin OAuth bearer). The URL
 * comes from trusted deployment config, not the request. Never log it. */
function database(env, path, token, init = {}, query = {}, fetcher = fetch) {
  const base = String(env.RTDB_URL || '').replace(/\/+$/, '');
  if (!base) throw new Error('missing database');
  const q = new URLSearchParams({ auth: token, ...query });
  if (env.RTDB_NS) q.set('ns', env.RTDB_NS);
  return fetcher(`${base}/${path}.json?${q}`, { ...init, headers: { 'content-type': 'application/json', ...init.headers }, redirect: 'error' });
}
function denied(r) { return r.status === 401 || r.status === 403; }
function sharePath(uid) { return `users/${uid}/statsShare`; }
function activeDigest(share) { return typeof share?.digest === 'string' && DIGEST.test(share.digest) ? share.digest : null; }
async function readShare(db, uid, token) {
  const r = await db(sharePath(uid), token, { headers: { 'X-Firebase-ETag': 'true' } });
  if (denied(r)) return { denied: true };
  if (!r.ok) throw new Error('share read');
  const etag = r.headers.get('etag');
  if (!etag) throw new Error('missing etag');
  return { value: await limitedJson(r, MAX_SHARE_BYTES), etag };
}
async function publish(db, uid, token, etag, hash) {
  const r = await db(`users/${uid}/solves`, token, {}, { orderBy: '"createdAt"', limitToLast: String(MAX_ROWS + 1) });
  if (!r.ok) throw new Error('source read');
  const payload = JSON.stringify(projectSource(await limitedJson(r, MAX_SOURCE_BYTES)));
  const value = { digest: hash, snapshots: { [hash]: { updatedAt: { '.sv': 'timestamp' }, payload } } };
  const w = await db(sharePath(uid), token, { method: 'PUT', headers: { 'If-Match': etag }, body: JSON.stringify(value) });
  if (w.status === 412) return false;
  if (!w.ok) throw new Error('share write');
  return true;
}
/* A refresh that fails after the owner deleted a solve must not keep serving
 * the copy that still has it. Drop the published snapshot and keep the digest,
 * so the same token still names the same share and the owner is told it is out
 * of date. A refused conditional write means someone else wrote first, and
 * their state stands. */
async function unpublish(db, uid, token, etag, hash) {
  const r = await db(sharePath(uid), token, { method: 'PUT', headers: { 'If-Match': etag },
    body: JSON.stringify({ digest: hash, stale: true }) });
  return r.ok;
}
async function publishOrPause(db, uid, token, etag, hash, served = true) {
  try {
    return await publish(db, uid, token, etag, hash);
  } catch (error) {
    // Nothing was ever served, so there is no copy to stop serving.
    if (served) await unpublish(db, uid, token, etag, hash).catch(() => {});
    throw error;
  }
}
/* Every publication is bracketed by the guard: a ticket before the database is
 * touched, and either a success or a failure afterwards. The failure ticket is
 * recorded in the Durable Object, so a refresh that fails because the database
 * write itself failed still stops the public copy being served. A conditional
 * write refused by a newer one (false) is not a failure: that writer's state
 * stands. */
async function tracked(env, uid, run) {
  const seq = await beginShare(env, uid);
  let result;
  try { result = await run(); }
  catch (error) {
    await shareFailed(env, uid, seq).catch(() => {});
    throw error;
  }
  if (result !== false) await sharePublished(env, uid, seq);
  return result;
}
/* Dependency injection keeps the Worker route independently testable without
 * Firebase credentials. claims() is only a routing hint until rules accept
 * the exact same token on the owner's private share path. */
export async function statsShare(request, env, { claims, customToken, fetcher = fetch }) {
  const url = new URL(request.url), path = url.pathname, method = request.method;
  const cors = path === READ;
  const db = (p, t, i, q) => database(env, p, t, i, q, fetcher);
  try {
    if (url.search) return fail(400, 'query-not-supported', cors);
    if (path === READ && method === 'OPTIONS') return new Response(null, { status: 204, headers: {
      ...headers(true), 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'Authorization', 'access-control-max-age': '0' } });
    if (path === READ) {
      if (method !== 'GET') return fail(405, 'method', true, { allow: 'GET, OPTIONS' });
      const supplied = /^Bearer (.+)$/.exec(request.headers.get('authorization') || '')?.[1];
      const match = supplied && TOKEN.exec(supplied);
      if (!match) return fail(401, 'share-token-required', true);
      const hash = await digest(supplied);
      const wait = await spendLimit(env, 'read', hash, LIMITS.READ);
      if (wait) return fail(429, 'rate-limited', true, { 'retry-after': String(wait) });
      // The flag lives outside the database precisely because a failed refresh
      // may be unable to write there. Checked before the reader is even minted.
      if (await shareOutOfDate(env, match[1])) return fail(404, 'share-not-found', true);
      const reader = await customToken(env, STATS_READER_UID);
      if (!reader) return fail(503, 'sharing-unavailable', true);
      const r = await db(`${sharePath(match[1])}/snapshots/${hash}`, reader);
      if (denied(r)) return fail(404, 'share-not-found', true);
      if (!r.ok) throw new Error('snapshot read');
      const value = responseSnapshot(await limitedJson(r, MAX_SHARE_BYTES));
      return value ? json(200, value, true) : fail(404, 'share-not-found', true);
    }
    if (path !== SHARE && path !== REFRESH) return fail(404, 'not-found');
    const allowed = path === SHARE ? ['GET', 'POST', 'DELETE'] : ['POST'];
    if (!allowed.includes(method)) return fail(405, 'method', false, { allow: allowed.join(', ') });
    const token = /^Bearer ([\w.-]{20,4096})$/.exec(request.headers.get('authorization') || '')?.[1];
    const who = token && claims(token);
    const uid = who?.sub;
    if (typeof uid !== 'string' || !UID.test(uid) || who?.firebase?.sign_in_provider !== 'google.com') return fail(401, 'account-required');
    // Reject cross-origin management calls; never authorize by cookies.
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) return fail(403, 'origin');
    // Enabling, rotating and refreshing each read the whole solve history.
    if (method === 'POST') {
      const wait = await spendLimit(env, 'refresh', uid, LIMITS.REFRESH);
      if (wait) return fail(429, 'rate-limited', false, { 'retry-after': String(wait) });
    }
    const state = await readShare(db, uid, token);
    if (state.denied) return fail(401, 'account-required');
    const hash = activeDigest(state.value);
    if (path === SHARE && method === 'GET') {
      // The guard is authoritative: a failure it recorded is still reported
      // when the database never received the matching marker.
      const stale = !!hash && (await shareOutOfDate(env, uid) || state.value?.stale === true);
      const snap = !stale && hash && state.value.snapshots?.[hash];
      return json(200, { enabled: !!hash, stale,
        updatedAt: Number.isSafeInteger(snap?.updatedAt) ? snap.updatedAt : null });
    }
    if (path === SHARE && method === 'DELETE') {
      const r = await db(sharePath(uid), token, { method: 'DELETE' });
      if (!r.ok) throw new Error('revoke');
      // Best effort: a leftover flag cannot outlive the next good publication,
      // which clears it by sequence number.
      await forgetShare(env, uid).catch(() => {});
      return json(200, { enabled: false });
    }
    if (path === SHARE) {
      if (!await customToken(env, STATS_READER_UID)) return fail(503, 'sharing-unavailable');
      const secret = issueToken(uid);
      if (!await tracked(env, uid, async () =>
        publishOrPause(db, uid, token, state.etag, await digest(secret), !!state.value))) {
        return fail(409, 'share-changed-retry');
      }
      return json(200, { enabled: true, stale: false, token: secret });
    }
    if (!hash) return json(200, { enabled: false });
    // A stale refresh cannot resurrect revoked or rotated credentials. A CAS
    // failure is retried by the signed-in client using fresh cloud state.
    if (!await tracked(env, uid, () => publishOrPause(db, uid, token, state.etag, hash))) {
      return fail(409, 'share-changed-retry');
    }
    return json(200, { enabled: true, stale: false });
  } catch (error) {
    // Do not log error strings: fetch exceptions can contain a credential URL.
    if (error instanceof GuardUnavailable) return fail(503, 'sharing-unavailable', cors);
    return fail(error instanceof TooLarge ? 413 : 502, error instanceof TooLarge ? 'snapshot-too-large' : 'upstream', cors);
  }
}
