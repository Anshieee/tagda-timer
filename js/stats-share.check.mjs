import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import worker from '../worker.js';
import { statsShare, digest, limiter, projectSolve, projectSource, responseSnapshot, MAX_ROWS, STATS_READER_UID } from './stats-share-worker.js';
import { watchStatsSharing, changesSolves } from './stats-share-client.js';

const owner = 'owner000000000000000000';
const other = 'other000000000000000000';
const forged = 'forged00000000000000000';
const reader = 'reader00000000000000000';
const env = { RTDB_URL: 'https://example.invalid', RTDB_NS: 'test' };
const uid = 'owner1';
const user = { uid };
const permissive = () => ({ read: limiter({ limit: 1000 }), refresh: limiter({ limit: 1000 }) });
const fixture = ({ limits = permissive() } = {}) => {
  let state = null, version = 0, mint = true, beforePut = null, failSource = false;
  let source = { a: { id: 'a', event: '333', createdAt: 100, timeMs: 9000, penalty: '+2', comment: 'PRIVATE', scramble: 'PRIVATE', sessionId: 'PRIVATE' } };
  const calls = [];
  const response = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers });
  const fetcher = async (url, init = {}) => {
    const u = new URL(url), path = u.pathname.slice(1, -5), token = u.searchParams.get('auth'), method = init.method || 'GET';
    calls.push({ path, method, token, query: u.searchParams, init });
    if (token === reader) {
      // Mirror the intended rules: the published snapshot, of the active digest,
      // and only while the share is not marked out of date.
      const prefix = `users/${uid}/statsShare/snapshots/`;
      const hash = path.startsWith(prefix) ? path.slice(prefix.length) : '';
      const published = hash && !state?.stale && hash === state?.digest && state.snapshots?.[hash];
      return method === 'GET' && published ? response(published) : response(null, 401);
    }
    // Emulate the intended owner-only rules, not Firebase's rule engine.
    if (token !== owner || !path.startsWith(`users/${uid}/`)) return response(null, 401);
    if (path === `users/${uid}/solves` && method === 'GET') return failSource ? response(null, 500) : response(source);
    if (path !== `users/${uid}/statsShare`) return response(null, 401);
    if (method === 'GET') return response(state, 200, { etag: `"${version}"` });
    if (method === 'DELETE') { state = null; version++; return response(null); }
    if (method === 'PUT') {
      if (beforePut) { const f = beforePut; beforePut = null; await f(); }
      if (init.headers['If-Match'] !== `"${version}"`) return response(null, 412);
      state = JSON.parse(init.body);
      if (state.snapshots?.[state.digest]) state.snapshots[state.digest].updatedAt = 500 + version++;
      version++;
      return response(state);
    }
    return response(null, 405);
  };
  const claims = token => ({ sub: token === other ? 'other1' : uid, firebase: { sign_in_provider: 'google.com' } });
  const customToken = async (e, id) => { assert.equal(id, STATS_READER_UID); return mint ? reader : null; };
  const req = (path, method = 'GET', token, headers = {}) => statsShare(new Request(`https://tagda.invalid/api/v1/stats${path}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers } }), env, { claims, customToken, fetcher, limits });
  return { req, calls, get state() { return state; }, set source(x) { source = x; }, set mint(x) { mint = x; }, set beforePut(x) { beforePut = x; }, set failSource(x) { failSource = x; } };
};
async function enable(f) { const r = await f.req('/share', 'POST', owner); assert.equal(r.status, 200); return (await r.json()).token; }

test('default off; malformed and missing bearer rejected without database access', async () => {
  const f = fixture();
  for (const t of [undefined, 'bad', owner]) assert.equal((await f.req('', 'GET', t)).status, 401);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await (await f.req('/share', 'GET', owner)).json(), { enabled: false, stale: false, updatedAt: null });
  assert.equal((await f.req('/refresh', 'POST', owner)).status, 200);
  assert.equal(f.calls.filter(c => c.path.endsWith('/solves')).length, 0);
});
test('opt-in publishes hash only, read-only credential returns allowlisted results', async () => {
  const f = fixture(), token = await enable(f), hash = await digest(token);
  assert.match(token, /^tt1\.owner1\.[0-9a-f]{64}$/);
  assert.equal(f.state.digest, hash);
  assert.ok(!JSON.stringify(f.state).includes(token));
  assert.ok(!JSON.stringify(f.state).includes('PRIVATE'));
  const r = await f.req('', 'GET', token);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('cache-control'), /no-store/);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual((await r.json()).solves, [{ event:'333', createdAt:100, unit:'ms', value:9000, penalty:'+2', result:11000 }]);
  assert.equal(f.calls.at(-1).token, reader);
  assert.equal(f.calls.at(-1).path, `users/${uid}/statsShare/snapshots/${hash}`);
  assert.equal((await f.req('', 'POST', token)).status, 405);
  assert.equal((await f.req('/share', 'POST', token)).status, 401);
});
test('forged Google claims and another account cannot publish for owner', async () => {
  const f = fixture();
  assert.equal((await f.req('/share', 'POST', forged)).status, 401);
  assert.equal((await f.req('/share', 'POST', other)).status, 401);
  assert.equal(f.state, null);
  assert.equal(f.calls.filter(c => c.method === 'PUT').length, 0);
});
test('management is same origin only and refuses credentials in URLs', async () => {
  const f = fixture();
  assert.equal((await f.req('/share', 'POST', owner, {Origin:'https://bad.invalid'})).status, 403);
  assert.equal((await f.req('?token=bad', 'GET', owner)).status, 400);
  assert.equal(f.calls.length, 0);
  const r = await f.req('', 'OPTIONS');
  assert.equal(r.status, 204);
  assert.equal(r.headers.get('access-control-allow-headers'), 'Authorization');
  assert.equal((await f.req('/share','OPTIONS')).status,405);
});
test('rotation and revocation invalidate old tokens and status never reveals secret', async () => {
  const f = fixture(), a = await enable(f), b = await enable(f);
  assert.notEqual(a,b);
  assert.equal((await f.req('', 'GET', a)).status,404);
  assert.equal((await f.req('', 'GET', b)).status,200);
  const status = await (await f.req('/share','GET',owner)).json();
  assert.deepEqual(Object.keys(status).sort(), ['enabled','stale','updatedAt']);
  assert.equal((await f.req('/share','DELETE',owner)).status,200);
  assert.equal((await f.req('', 'GET', b)).status,404);
  assert.equal(f.state,null);
});
test('stale refresh loses its conditional write after revoke', async () => {
  const f = fixture(), token = await enable(f);
  f.beforePut = async () => { assert.equal((await f.req('/share','DELETE',owner)).status,200); };
  assert.equal((await f.req('/refresh','POST',owner)).status,409);
  assert.equal(f.state,null);
  assert.equal((await f.req('', 'GET', token)).status,404);
});
test('refresh updates data and keeps token; empty history is valid', async () => {
  const f = fixture(), token = await enable(f);
  f.source = null;
  assert.equal((await f.req('/refresh','POST',owner)).status,200);
  const r = await f.req('', 'GET', token);
  assert.deepEqual((await r.json()).solves, []);
  assert.equal(f.calls.find(c => c.path.endsWith('/solves')).query.get('limitToLast'), String(MAX_ROWS+1));
});
test('unconfigured reader fails closed', async () => {
  const f = fixture(); f.mint = false;
  assert.equal((await f.req('/share','POST',owner)).status,503);
  assert.equal(f.state,null);
});
test('FMC, DNF, invalid data and deterministic capped history', () => {
  const rows = { a: { event:'333fm', createdAt:2, fmcMoves:27, timeMs:1800000, penalty:'none' }, b: { event:'333', createdAt:1, penalty:'DNF' }, c: { event:'PRIVATE', createdAt:0, timeMs:100 } };
  const output = responseSnapshot({updatedAt:5,payload:JSON.stringify(projectSource(rows))});
  assert.deepEqual(output.solves.map(s => [s.unit,s.value,s.result]), [['ms',null,null],['moves',27,27]]);
  assert.equal(projectSolve({event:'333',createdAt:3,timeMs:-1}),null);
  const many = Object.fromEntries(Array.from({length:MAX_ROWS+1},(_,i)=>[String(i),{event:'333',createdAt:i,timeMs:1000}]));
  const p = projectSource(many);
  assert.equal(p.truncated,true); assert.equal(p.rows.length,MAX_ROWS); assert.equal(p.rows[0].createdAt,1);
  assert.equal(responseSnapshot({updatedAt:1,payload:'not json'}),null);
});
test('reader projects untrusted snapshot again; does not echo nested or arbitrary fields', () => {
  const s = responseSnapshot({ updatedAt:5, payload:JSON.stringify({truncated:false, rows:[{event:'333',createdAt:1,timeMs:1000,private:'SECRET',recon:{secret:'SECRET'}}]}) });
  assert.ok(!JSON.stringify(s).includes('SECRET'));
  assert.equal(s.solves[0].result,1000);
});
test('sync notifications detect only owner solve paths', () => {
  assert.equal(changesSolves({kind:'update',updates:{'users/owner1/solves/a':null}},uid),true);
  assert.equal(changesSolves({kind:'update',updates:{'users/owner1/sessions/a':null}},uid),false);
  assert.equal(changesSolves({kind:'remove',path:'users/other1/solves/a'},uid),false);
  assert.equal(changesSolves({kind:'set',path:'users/owner1/solves'},uid),true);
});
test('watcher waits for opt-in, coalesces refresh and stops on revocation or sign-out', async () => {
  let listener, unsub = false, calls = 0;
  const sdk = {auth:{currentUser:user}, db:{}, ref:(_,p)=>p, onValue:(p,fn)=>{ assert.equal(p,`users/${uid}/statsShare/digest`); listener=fn; return ()=>{unsub=true;}; }};
  const w = watchStatsSharing(sdk,user,{delay:5,retry:5,request:async()=>{calls++;}});
  const wait = () => new Promise(resolve=>setTimeout(resolve,30));
  try {
    listener({val:()=>null}); w.changed(); await wait(); assert.equal(calls,0);
    listener({val:()=> 'a'.repeat(64)}); w.changed(); w.changed(); await wait(); assert.equal(calls,1);
    w.changed(); listener({val:()=>null}); await wait(); assert.equal(calls,1);
    listener({val:()=> 'b'.repeat(64)}); sdk.auth.currentUser=null; await wait(); assert.equal(calls,1);
  } finally { w.stop(); }
  assert.equal(unsub,true);
});

test('stale refresh cannot restore a rotated token', async () => {
  const f = fixture(), first = await enable(f);
  let rotated;
  f.beforePut = async () => { rotated = await enable(f); };
  assert.equal((await f.req('/refresh', 'POST', owner)).status, 409);
  assert.equal(f.state.digest, await digest(rotated));
  assert.equal((await f.req('', 'GET', first)).status, 404);
  assert.equal((await f.req('', 'GET', rotated)).status, 200);
});

test('large private record fails closed without publishing any snapshot', async () => {
  const f = fixture();
  f.source = { a: { event: '333', createdAt: 100, timeMs: 9000, comment: 'x'.repeat(8 * 1024 * 1024) } };
  assert.equal((await f.req('/share', 'POST', owner)).status, 413);
  assert.equal(f.state, null);
});

test('forged claim with wrong provider and unsupported management paths are denied', async () => {
  const f = fixture();
  assert.equal((await f.req('/rotate', 'POST', owner)).status, 404);
  const r = await statsShare(new Request('https://tagda.invalid/api/v1/stats/share', {
    method: 'POST', headers: { authorization: `Bearer ${owner}` },
  }), env, { claims: () => ({ sub: uid, firebase: { sign_in_provider: 'anonymous' } }),
    customToken: async () => assert.fail('unexpected mint'), fetcher: async () => assert.fail('unexpected database call') });
  assert.equal(r.status, 401);
});


test('actual Worker dispatch protects API routes and preserves static asset fallback', async () => {
  const env = { ASSETS: { fetch: async () => new Response('asset') } };
  const req = (path, method = 'GET', headers = {}) =>
    worker.fetch(new Request('https://tagda.invalid' + path, { method, headers }), env);
  const missing = await req('/api/v1/stats');
  assert.equal(missing.status, 401);
  assert.match(missing.headers.get('cache-control'), /no-store/);
  const preflight = await req('/api/v1/stats', 'OPTIONS', { origin: 'https://dashboard.invalid' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.equal((await req('/api/v1/stats/share')).status, 401);
  assert.equal((await req('/api/v1/stats/unknown')).status, 404);
  assert.equal(await (await req('/')).text(), 'asset');
});

test('actual service worker never intercepts or caches statistics requests', async () => {
  const listeners = new Map();
  const context = {
    URL,
    self: {
      location: { origin: 'https://tagda.invalid' },
      addEventListener(type, handler) { listeners.set(type, handler); },
    },
  };
  const source = await readFile(new URL('../sw.js', import.meta.url), 'utf8');
  const cacheable = runInNewContext(source + '\n;isCacheable', context);
  for (const path of ['/api/v1/stats', '/api/v1/stats/share', '/api/v1/stats/refresh']) {
    const request = new Request('https://tagda.invalid' + path);
    assert.equal(cacheable(new URL(request.url), request), false);
    listeners.get('fetch')({ request, respondWith: () => assert.fail('API request intercepted') });
  }
  assert.equal(cacheable(new URL('https://tagda.invalid/js/stats.js'), { method: 'GET' }), true);
});

/* Two consenting owners and the read-only identity the Worker mints: a token
 * must reach its own owner's active snapshot and nothing else. */
function multi() {
  const response = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers });
  const states = new Map(), versions = new Map();
  const sources = new Map([
    ['alice0000000000000001', { a: { id: 'a', event: '333', createdAt: 10, timeMs: 8000, comment: 'ALICE-PRIVATE' } }],
    ['bob000000000000000001', { b: { id: 'b', event: '333', createdAt: 20, timeMs: 9000, comment: 'BOB-PRIVATE' } }],
  ]);
  const calls = [];
  const fetcher = async (url, init = {}) => {
    const u = new URL(url), path = u.pathname.slice(1, -5), auth = u.searchParams.get('auth'), method = init.method || 'GET';
    calls.push({ path, method, auth });
    if (auth === reader) {
      const m = /^users\/([A-Za-z0-9]+)\/statsShare\/snapshots\/([a-f0-9]{64})$/.exec(path);
      if (!m) return response(null, 401);
      const state = states.get(m[1]);
      if (!state || state.stale || state.digest !== m[2] || !state.snapshots?.[m[2]]) return response(null, 401);
      return response(state.snapshots[m[2]]);
    }
    // Owner-only, exactly as the rules are: the token's own uid, its own subtree.
    if (!auth || !sources.has(auth) || !path.startsWith(`users/${auth}/`)) return response(null, 401);
    if (path === `users/${auth}/solves`) return response(sources.get(auth));
    if (path !== `users/${auth}/statsShare`) return response(null, 401);
    if (method === 'GET') return response(states.get(auth) ?? null, 200, { etag: `"${versions.get(auth) ?? 0}"` });
    if (method === 'PUT') {
      if (init.headers['If-Match'] !== `"${versions.get(auth) ?? 0}"`) return response(null, 412);
      const next = JSON.parse(init.body);
      if (next.snapshots?.[next.digest]) next.snapshots[next.digest].updatedAt = 100;
      states.set(auth, next); versions.set(auth, (versions.get(auth) ?? 0) + 1);
      return response(next);
    }
    return response(null, 405);
  };
  const claims = token => (sources.has(token) ? { sub: token, firebase: { sign_in_provider: 'google.com' } } : null);
  const customToken = async (e, id) => { assert.equal(id, STATS_READER_UID); return reader; };
  const req = (path, method = 'GET', token) => statsShare(new Request(`https://tagda.invalid/api/v1/stats${path}`, {
    method, headers: token ? { Authorization: `Bearer ${token}` } : {} }), env, { claims, customToken, fetcher, limits: permissive() });
  return { req, calls };
}
const until = async (check, ms = 500) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return true; await new Promise(r => setTimeout(r, 5)); }
  return check();
};

test('a share token reads only the consenting owner\'s published results', async () => {
  const f = multi();
  const alice = (await (await f.req('/share', 'POST', 'alice0000000000000001')).json()).token;
  const bob = (await (await f.req('/share', 'POST', 'bob000000000000000001')).json()).token;
  assert.match(alice, /^tt1\.alice0000000000000001\.[a-f0-9]{64}$/);
  assert.match(bob, /^tt1\.bob000000000000000001\.[a-f0-9]{64}$/);
  const a = await (await f.req('', 'GET', alice)).json();
  assert.deepEqual(a.solves, [{ event: '333', createdAt: 10, unit: 'ms', value: 8000, penalty: 'none', result: 8000 }]);
  const b = await (await f.req('', 'GET', bob)).json();
  assert.deepEqual(b.solves.map(s => s.createdAt), [20]);
  assert.ok(!JSON.stringify(a).includes('BOB-PRIVATE') && !JSON.stringify(a).includes('ALICE-PRIVATE'));
  assert.ok(!JSON.stringify(b).includes('ALICE-PRIVATE') && !JSON.stringify(b).includes('BOB-PRIVATE'));
  // Each read used the read-only identity, on exactly its own owner's active snapshot.
  const reads = f.calls.filter(c => c.auth === reader);
  assert.deepEqual(reads.map(c => c.path), [
    `users/alice0000000000000001/statsShare/snapshots/${await digest(alice)}`,
    `users/bob000000000000000001/statsShare/snapshots/${await digest(bob)}`,
  ]);
  // A key that names one account cannot reach another account's share, even
  // when the other account's digest is pasted into it.
  const borrowed = `tt1.bob000000000000000001.${alice.split('.')[2]}`;
  assert.equal((await f.req('', 'GET', borrowed)).status, 404);
  assert.equal(f.calls.at(-1).path, `users/bob000000000000000001/statsShare/snapshots/${await digest(borrowed)}`);
  assert.equal(f.calls.at(-1).auth, reader);
});

test('rotation and revocation cut off the old key at the database, not only at the route', async () => {
  const f = fixture();
  const first = await enable(f), firstHash = await digest(first);
  assert.deepEqual(Object.keys(f.state.snapshots), [firstHash]);
  const second = await enable(f), secondHash = await digest(second);
  assert.notEqual(first, second);
  assert.deepEqual(Object.keys(f.state.snapshots), [secondHash]);
  assert.equal((await f.req('', 'GET', first)).status, 404);
  // The old key resolves to a path the reader account is refused, not to a copy.
  assert.equal(f.calls.at(-1).path, `users/${uid}/statsShare/snapshots/${firstHash}`);
  assert.equal(f.calls.at(-1).token, reader);
  assert.equal((await f.req('', 'GET', second)).status, 200);
  assert.equal((await f.req('/share', 'DELETE', owner)).status, 200);
  assert.equal(f.state, null);
  assert.equal((await f.req('', 'GET', second)).status, 404);
});

test('deleting a solve removes it from the shared feed on the next refresh', async () => {
  const f = fixture();
  f.source = {
    a: { id: 'a', event: '333', createdAt: 100, timeMs: 9000, penalty: '+2' },
    b: { id: 'b', event: '333', createdAt: 200, timeMs: 12000, penalty: 'none' },
  };
  const token = await enable(f);
  assert.deepEqual((await (await f.req('', 'GET', token)).json()).solves.map(s => s.createdAt), [100, 200]);
  f.source = { b: { id: 'b', event: '333', createdAt: 200, timeMs: 12000, penalty: 'none' } };
  assert.equal((await f.req('/refresh', 'POST', owner)).status, 200);
  const feed = await (await f.req('', 'GET', token)).json();
  assert.deepEqual(feed.solves.map(s => s.createdAt), [200]);
  assert.ok(!JSON.stringify(f.state).includes('9000'), 'the deleted solve is not left in the shared record');
});

test('a failed refresh stops serving the old copy and reports the share out of date', async () => {
  const f = fixture();
  const token = await enable(f);
  assert.equal((await f.req('', 'GET', token)).status, 200);
  f.source = {};          // the owner deleted the solve
  f.failSource = true;    // and this refresh cannot read the source
  assert.equal((await f.req('/refresh', 'POST', owner)).status, 502);
  assert.equal((await f.req('', 'GET', token)).status, 404, 'the stale copy is no longer served');
  assert.deepEqual(await (await f.req('/share', 'GET', owner)).json(), { enabled: true, stale: true, updatedAt: null });
  assert.equal(f.state.stale, true);
  assert.equal(f.state.snapshots, undefined);
  assert.ok(!JSON.stringify(f.state).includes('9000'));
  // The owner keeps the same token; the next good refresh publishes again.
  f.failSource = false;
  assert.equal((await f.req('/refresh', 'POST', owner)).status, 200);
  const status = await (await f.req('/share', 'GET', owner)).json();
  assert.equal(status.enabled, true);
  assert.equal(status.stale, false);
  assert.equal(typeof status.updatedAt, 'number');
  assert.deepEqual((await (await f.req('', 'GET', token)).json()).solves, []);
});

test('the watcher reports a failed refresh as out of date and clears it after a good one', async () => {
  let listener, calls = 0, fail = true;
  const notices = [];
  const sdk = { auth: { currentUser: user }, db: {}, ref: (_, p) => p, onValue: (p, fn) => { listener = fn; return () => {}; } };
  const w = watchStatsSharing(sdk, user, { delay: 5, retry: 5, notify: stale => notices.push(stale),
    request: async () => { calls++; if (fail) throw new Error('refresh-failed'); } });
  try {
    listener({ val: () => 'a'.repeat(64) });
    assert.equal(await until(() => notices.at(-1) === true), true, 'a failed refresh is reported');
    assert.equal(calls > 0, true);
    fail = false;
    w.changed();
    assert.equal(await until(() => notices.at(-1) === false), true, 'a good refresh clears it');
  } finally { w.stop(); }
});

test('server-side rate limits cap public reads and refreshes before Firebase is touched', async () => {
  let clock = 1_000_000;
  const now = () => clock;
  const f = fixture({ limits: { read: limiter({ limit: 2, now }), refresh: limiter({ limit: 2, now }) } });
  const token = await enable(f);                                        // one refresh call
  assert.equal((await f.req('', 'GET', token)).status, 200);
  assert.equal((await f.req('', 'GET', token)).status, 200);
  const beforeRead = f.calls.length;
  const limited = await f.req('', 'GET', token);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
  assert.equal(limited.headers.get('access-control-allow-origin'), '*');
  assert.equal(f.calls.length, beforeRead, 'a limited read never reaches Firebase');
  assert.equal((await f.req('/refresh', 'POST', owner)).status, 200);    // second refresh call
  const beforeRefresh = f.calls.length;
  assert.equal((await f.req('/refresh', 'POST', owner)).status, 429);
  assert.equal(f.calls.length, beforeRefresh, 'a limited refresh never reads the source');
  clock += 60_000;                                                       // a fresh window
  assert.equal((await f.req('', 'GET', token)).status, 200);
  assert.equal((await f.req('/refresh', 'POST', owner)).status, 200);
});
