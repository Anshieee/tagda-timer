# Share statistics API (v1)

Sharing is off by default. Sign in with Google, open **Settings > Data > Share statistics API > Manage sharing**, and choose **Enable or rotate token**. Confirm that the latest 2,000 synced solve results and dates may be shared. Copy the token once and store it as a secret in your dashboard. Do not put it in a URL, a repository, a public website's source code, or screenshots. Rotate if lost; revoke to stop access. Signing out does not revoke an existing share.

```sh
curl --fail-with-body 'https://tagdatimer.me/api/v1/stats' \
  -H "Authorization: Bearer $TAGDA_STATS_TOKEN"
```

Use your dashboard's server-side secret store if the dashboard is public. Cross-origin GET is supported; do not embed a token in a publicly served frontend. A token authorizes anyone who possesses it to read this snapshot, not the owner's private Firebase data. Revocation cannot erase previously downloaded copies or cancel a read already authorized in flight.

Example response (illustrative):

```json
{
  "schemaVersion": 1,
  "updatedAt": 1760000000000,
  "truncated": false,
  "solves": [
    { "event": "333", "createdAt": 1759999990000, "unit": "ms", "value": 9000, "penalty": "+2", "result": 11000 },
    { "event": "333fm", "createdAt": 1759999991000, "unit": "moves", "value": 27, "penalty": "none", "result": 27 }
  ]
}
```

Timestamps are Unix milliseconds. Results are penalty-adjusted; a DNF has `result: null`. FMC uses moves, other supported events use milliseconds. Rows are ordered oldest to newest within the capped window. `truncated` indicates more than 2,000 source records were fetched. Invalid/unsupported rows may be omitted. The API intentionally excludes notes, scrambles, session identifiers and names, reconstructions, other nested metadata, settings, and user profile data. This is a bounded results feed, not a complete historical export or a precomputed averages API.

Snapshot creation and refresh use only the signed-in owner's Firebase ID token to read the private solves. The snapshot is refreshed automatically after acknowledged solve changes and remote sync notifications, while the account is signed in on a supported client. It may lag by seconds, remain stale offline or when an older client writes while no supported client is active, and retry on transient errors. Use `updatedAt` to display freshness.

### A share that is out of date

A refresh that fails must not leave a copy on show that still has a solve the owner deleted. When the source cannot be read, the projection is too large, or the snapshot write fails, the Worker marks the share out of date instead of leaving it served. The marker is written to a Durable Object, not only to the database, so it still lands when the failure was the database write itself. Then:

- `GET /api/v1/stats` with the token answers `404` until a refresh succeeds, so nothing stale is readable.
- `GET /api/v1/stats/share` for the owner answers `{"enabled": true, "stale": true, "updatedAt": null}`, and **Settings > Data > Share statistics API** says the share is out of date.
- The token itself is unchanged. The next successful refresh publishes a fresh snapshot, clears the marker, and the same token works again.

Every public read asks the Durable Object before it asks the database, so a copy that is still sitting in the database is not served once its share has failed a refresh. If the Durable Object cannot answer at all, the read answers `503` rather than guessing: an uncounted read, or one that might be stale, is refused. The database marker is kept as well, so the reader account's own rules refuse a snapshot whose share is marked out of date.

A share stays as published while no signed-in client is running to refresh it, which is what `updatedAt` is for. Local-only unsynced solves are never included. Poll no more often than needed (for example once a minute). On 401 check the header format, on 404 check whether the token was revoked or rotated, and on 503/502 retry later with backoff. All API responses are non-cacheable.

## Maintainer setup

Deploy the updated Firebase Realtime Database rules (including the `createdAt` index) and the Worker/client together. Reuse the existing `FIREBASE_SERVICE_ACCOUNT`, `FIREBASE_API_KEY`, `RTDB_URL` and optional `RTDB_NS`/`AUTH_URL` configuration used by Worker custom sign-ins. The service identity `tagda-stats-reader` has a single extra read permission for an exact active snapshot digest. It cannot list users or shares, read another account's private solves, or write another account's share or solve records. Do not grant it administrator privileges. The plaintext random token is never stored; the token's SHA-256 digest is stored under the owner's share record. The token includes the Firebase UID for routing; the UID is not treated as a secret or a source of authorization. Owner writes use Firebase ID tokens in the existing REST auth query parameter; avoid logging auth-bearing request URLs or headers. Enable/rotate and refresh use ETag conditional PUTs so a stale refresh cannot recreate a revoked share. Revoke deletes the share record.

The Worker needs the `STATS_GUARD` Durable Object binding in `wrangler.jsonc`, created by the `v1` migration there (`new_sqlite_classes`, because the Workers Free plan only offers SQLite-backed objects). Deploy the Worker and the migration together with `npx wrangler deploy`; a deployment without the binding answers `503` on every sharing route rather than running without a global limit. Objects are created on first use and cost nothing while idle; the daily request allowance is shared with the rest of the Worker.

The API is available only on a Worker-backed deployment; a purely static server does not implement the routes. The service worker explicitly bypasses all stats API paths. Keep Worker and database quotas in mind: source reads are capped at 2,001 records and 8 MiB; stored snapshots at 1 MiB. The v1 implementation intentionally avoids new server dependencies and scheduled background jobs.

### Rate limits

Every public read costs one Firebase snapshot read, and every refresh costs a source read plus a write, so both are limited before Firebase is touched:

- 60 public reads a minute per token, keyed by the token's SHA-256 digest.
- 30 refreshes a minute per account, which also covers enable and rotate.

Over the limit the answer is `429` with `retry-after`, and no database call is made. The counters live in a Durable Object (`StatsGuard` in `js/stats-share-guard.js`), one object per credential and per account, holding a fixed one-minute window in its own storage. That makes the limit a real global cap: every isolate, colo and deploy counts against the same window, and an object that is evicted or restarted resumes from its stored count. A per-isolate counter was the earlier implementation and was only an approximation.

If the object cannot be reached the request answers `503` instead of passing uncounted. Each limited request costs one object request, so a public read is one Worker request plus two object requests (the read window and the share's out-of-date flag) against the plan's daily allowance. The client coalesces refreshes on its own and backs off exponentially after a failure, so ordinary use stays far below the limits.

## Tests

Run `npm run test:stats-share` (or `node --test js/stats-share.check.mjs`). The mock REST fixture checks application authorization and conditional writes, not the actual Firebase security-rules engine. The Node suite also exercises the actual Worker entrypoint, the service worker cache bypass, two owners with one token each, and a failed refresh after a delete.

The two properties this branch exists for are tested as properties, not as paths:

- **The limit is global.** The test loads `js/stats-share-worker.js` twice under different query strings, so it runs as two module instances that share no memory, and drives 30 reads through each of the same key: the sixty-first read is refused whichever instance makes it, and the refused read never reaches Firebase. The Durable Object runtime in the test is the real `StatsGuard` class over durable storage; `restart()` drops every instance and keeps the storage, and the count still holds, which is what rules out an in-memory counter. What this cannot prove is the Cloudflare runtime itself: it is a faithful fake of the object's contract (one instance per name, serialised requests, storage that outlives the instance), not workerd. Deploying with `wrangler deploy` is what exercises the real object.
- **A failed refresh stops the public copy, whatever failed.** One test fails every database write while the database keeps the published snapshot; the refresh answers `502`, the database is asserted unchanged, and the public read is still `404`. Removing the object check makes exactly that test fail. The rules suite repeats it against the real rules engine and a real database, where the reader account can still read the snapshot directly and only the Worker refuses to serve it. Run `npm run test:stats-share-rules` for the same properties against the real rules engine and a real database. Run `npm run test:stats-share-rules` with a disposable Firebase Realtime Database emulator listening on localhost:9000 (or set `RTDB` to its loopback HTTP URL). This test loads the complete repository rules into a random test namespace, checks real rule evaluation and exercises the Worker routes against the emulator, including conditional writes, rotation and revocation. It uses unsigned emulator-only JWTs; production credentials are neither required nor accepted. It does not exercise real Auth custom-token minting. The test fails rather than skipping if the emulator is unavailable. The existing `node tools/verify-sync-rules.mjs` and `node tools/verify-smart-cube-rules.mjs` should also pass, along with the repository's browser and sync checks. Do not use production credentials or data for these checks.
