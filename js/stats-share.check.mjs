import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import worker from '../worker.js';
import { statsShare, digest, projectSolve, projectSource, responseSnapshot, MAX_ROWS, STATS_READER_UID } from './stats-share-worker.js';
import { watchStatsSharing, changesSolves } from './stats-share-client.js';

const owner = 'owner000000000000000000';
const other = 'other000000000000000000';
const forged = 'forged00000000000000000';
const reader = 'reader00000000000000000';
const env = { RTDB_URL: 'https://example.invalid', RTDB_NS: 'test' };
const uid = 'owner1';
const user = { uid };
const fixture = () => {
  let state = null, version = 0, mint = true, beforePut = null;
  let source = { a: { id: 'a', event: '333', createdAt: 100, timeMs: 9000, penalty: '+2', comment: 'PRIVATE', scramble: 'PRIVATE', sessionId: 'PRIVATE' } };
  const calls = [];
  const response = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers });
  const fetcher = async (url, init = {}) => {
    const u = new URL(url), path = u.pathname.slice(1, -5), token = u.searchParams.get('auth'), method = init.method || 'GET';
    calls.push({ path, method, token, query: u.searchParams, init });
    if (token === reader) {
      const prefix = `users/${uid}/statsShare/snapshots/`;
      const hash = path.startsWith(prefix) ? path.slice(prefix.length) : '';
      return method === 'GET' && hash && hash === state?.digest ? response(state.snapshots[hash]) : response(null, 401);
    }
    // Emulate the intended owner-only rules, not Firebase's rule engine.
    if (token !== owner || !path.startsWith(`users/${uid}/`)) return response(null, 401);
    if (path === `users/${uid}/solves` && method === 'GET') return response(source);
    if (path !== `users/${uid}/statsShare`) return response(null, 401);
    if (method === 'GET') return response(state, 200, { etag: `"${version}"` });
    if (method === 'DELETE') { state = null; version++; return response(null); }
    if (method === 'PUT') {
      if (beforePut) { const f = beforePut; beforePut = null; await f(); }
      if (init.headers['If-Match'] !== `"${version}"`) return response(null, 412);
      state = JSON.parse(init.body); state.snapshots[state.digest].updatedAt = 500 + version++; return response(state);
    }
    return response(null, 405);
  };
  const claims = token => ({ sub: token === other ? 'other1' : uid, firebase: { sign_in_provider: 'google.com' } });
  const customToken = async (e, id) => { assert.equal(id, STATS_READER_UID); return mint ? reader : null; };
  const req = (path, method = 'GET', token, headers = {}) => statsShare(new Request(`https://tagda.invalid/api/v1/stats${path}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers } }), env, { claims, customToken, fetcher });
  return { req, calls, get state() { return state; }, set source(x) { source = x; }, set mint(x) { mint = x; }, set beforePut(x) { beforePut = x; } };
};
async function enable(f) { const r = await f.req('/share', 'POST', owner); assert.equal(r.status, 200); return (await r.json()).token; }

test('default off; malformed and missing bearer rejected without database access', async () => {
  const f = fixture();
  for (const t of [undefined, 'bad', owner]) assert.equal((await f.req('', 'GET', t)).status, 401);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await (await f.req('/share', 'GET', owner)).json(), { enabled: false, updatedAt: null });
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
  assert.deepEqual(Object.keys(status).sort(), ['enabled','updatedAt']);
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
