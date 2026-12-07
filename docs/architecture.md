# Architecture

Status: M0 proposal v2 (2026-10-22, updated for the PM decisions). Implements the requirements in
`docs/requirements.md`; decisions are recorded in `docs/DECISIONS.md` (ADR-0001 … ADR-0015).

## 1. Shape: a modular monolith with a separate worker process

```
 Mobile app (iOS / Android)
   │  HTTPS (TLS 1.2+/1.3, HSTS), JSON, Bearer access token
   ▼
 Edge: provider load balancer (TLS termination, per-IP limits)   ── private network ──┐
   │                                                                                   │
   ▼                                                                                   ▼
 ┌──────────────────────────────┐        ┌──────────────────────────────┐   ┌──────────────────────┐
 │ questline-api (Fastify)      │        │ questline-worker             │   │ 1Password Connect    │
 │  /health, /v1/*              │        │  outbox → SMTP relay         │   │ (self-hosted): KEK   │
 │  role: questline_app (RLS)   │        │  retention, settlement jobs  │   │ read once at startup │
 └──────────────┬───────────────┘        │  role: questline_worker      │   └──────────────────────┘
                │ parameterized SQL      └──────────────┬───────────────┘
                ▼                                       ▼
 ┌─────────────────────────────────────────────────────────────────────┐   ┌──────────────────────┐
 │ PostgreSQL 17 (private, encrypted disk, encrypted backups ≤ 30 d)   │   │ SMTP relay (TLS)     │
 │ migrations by role questline_migrator (separate job)                │   │ approved processor,  │
 └─────────────────────────────────────────────────────────────────────┘   │ operator TBD (O-02)  │
                                                                           └──────────────────────┘
```

- One codebase, two entrypoints (`src/server.ts`, `src/worker.ts`), one container image, started with a
  different command. Both are stateless; all state is in PostgreSQL.
- No Redis, no message queue, no object storage in v1 (ADR-0009). Everything that needs shared state goes
  through PostgreSQL behind small interfaces so it can be swapped later.
- The server never calls user-supplied URLs; its only outbound connections are PostgreSQL, the self-hosted
  1Password Connect server (API process, once at startup to load the KEK — ADR-0013) and the SMTP relay (worker
  only — ADR-0014), allowlisted at the network level in M6.

## 2. Layers inside a module

Each feature module (`src/modules/<feature>/`) is organised the same way; dependencies point inwards.

```
 routes.ts    HTTP: Fastify routes, Zod request/response schemas (strict, allowlisted), problem mapping
    │
 service.ts   Use cases: transactions, authorization context, calls domain functions, writes audit/outbox/XP
    │
 repository.ts  Persistence: Drizzle queries, ALWAYS scoped by user_id (type-enforced), field encryption
    │
 src/domain/*  Pure functions: progress, resets, XP, levels, ranks, gambles, streaks, state machines. No I/O, no Date.now(), no randomness.
```

Rules enforced by lint/tests:

- `src/domain/**` imports nothing from `src/platform` or `src/modules` (dependency-cruiser rule) and has no side
  effects — this is the part covered by Stryker mutation testing. Its tests (`src/domain/*.test.ts`) may import only
  the domain, Vitest and `fast-check` (rule `domain-tests-use-only-the-domain-and-test-tools`); property tests run
  with a fixed seed (`test/helpers/fast-check-setup.ts`).
- Only `src/platform/db` and repository files (`*repository.ts`) use the query builder (`drizzle-orm`); the drivers
  and every SQL fragment stay in `src/platform/db` (dependency-cruiser + ESLint, ADR-0003 amendment). Services and
  routes call repositories.
- Goal-content repositories (M3) are built per transaction for one user and their data key
  (`achievementsRepository(tx, userId, dataKey)`); there is no API to build one without a user ID, and every query
  filters by it. Before a user is known (registration, verification, login, password reset) the account
  repositories read only the RLS-exempt tables — `users` by email blind index, `one_time_tokens` and
  `session_tokens` by token hash, and (M5) `webauthn_challenges` and `second_factor_challenges` by the hash of the
  challenge or token. Cross-user access exists only in worker-role code: the retention jobs
  (`src/modules/privacy/retention*.ts`) and the outbox delivery (`src/platform/email/delivery.ts`).
- Every transaction is bound to its user with a transaction-local `app.user_id` (RLS, ADR-0003) before it reads or
  writes an RLS table; pre-authentication transactions bind as soon as the account is identified. Worker
  transactions set `app.user_id` to the user being processed, or run as `questline_worker`, whose policies see every
  row, for retention and the outbox.
- Output goes through a Zod response schema (`.strict().parse`) before serialisation, so a new column can never
  leak into a response by accident.

## 3. Request lifecycle (API)

| Step | Component | Behaviour |
|------|-----------|-----------|
| 1 | `request-context` plugin | Generates a random UUID request ID (client-supplied IDs are ignored), attaches a child logger with only `request_id`, `method`, `route` (pattern, not raw URL). |
| 2 | Body parsing | JSON only (`415` otherwise), `bodyLimit` 64 KiB, `onProtoPoisoning: 'error'`, `onConstructorPoisoning: 'error'`. |
| 3 | `security-headers` plugin | HSTS, `X-Content-Type-Options`, CSP `default-src 'none'; frame-ancestors 'none'`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Cross-Origin-Resource-Policy: same-origin`, `X-Frame-Options: DENY`; `Cache-Control: no-store, Pragma: no-cache` when the route is authenticated. Never sets CORS headers. |
| 4 | `rate-limit` (`src/modules/rate-limit`) | Token buckets and failure backoff in PostgreSQL (`rate_limit_buckets`, ADR-0009), keyed by HMAC(key of the UTC day, `scope:subject`) — never a raw address or email (Q-14). After the auth guard, an `onRequest` hook takes the per-client bucket on public routes (IPv4 address, IPv6 /64) and the per-user bucket on every authenticated route (the contract documents `429` on every `/v1` operation, Q-30 — like the guard, nothing to opt into, so no route can be forgotten); handlers add per-address mail limits, login backoff per submitted address and re-auth/password-change backoff per user. Decisions are pure functions (`policy.ts`); the store locks the bucket row. `429` + `Retry-After`, logged with the scope only. Values: A-31. |
| 5 | `auth-guard` (`src/modules/sessions/guard.ts`) | Deny by default: an `onRequest` hook on the `/v1` scope (before body parsing) requires `Authorization: Bearer <access token>` (scheme case-insensitive) on every route whose config is not `public: true` — exactly the operations with `security: []` in the contract, checked by `contract/deny-by-default.test.ts`. Two queries: the token's SHA-256 in `session_tokens` (RLS-exempt, unexpired), then — bound to that user — the session in `sessions` (RLS; not revoked, before its absolute expiry). Attaches `request.principal = { userId, sessionId, lastReauthAt }`. Missing/invalid → `401` `unauthorized` with `WWW-Authenticate: Bearer`. |
| 6 | `reauth-guard` (selected routes) | `requireRecentReauth(principal, now)` (`src/modules/sessions/guard.ts`): the user signed in or re-authenticated (`POST /v1/auth/reauth`: the password — with TOTP on, plus a code — or a passkey, ADR-0019) less than 10 min ago — at exactly 10 min it is not — else `403 urn:questline:problem:reauthentication-required` (R-AUTH-06). |
| 7 | Validation | Zod `strict()` schemas for headers (`Idempotency-Key`, `If-Match`), params, query, body. Failures → `400` problem with `errors[{pointer,message}]`; values are never echoed. |
| 8 | `idempotency` (create routes) | The route reads `Idempotency-Key` and digests path parameters and body; the service runs the request through `runIdempotent` inside its own transaction, which replays a stored success, refuses a body mismatch with `422`, or runs the work and stores its response with it (ADR-0008, Q-39). |
| 9 | Handler → service | Runs in one transaction with `SET LOCAL app.user_id`; domain functions compute progress/XP/streaks; writes `xp_events`, `audit_events`, `email_outbox` in the same transaction. |
| 10 | Response | Zod response schema parse → JSON; `ETag` from `version` for mutable resources. |
| 11 | Error handler | Maps known errors to problem types; everything else → `500 urn:questline:problem:internal` (no detail); logs `error.name`, `request_id`, route — never the body. |

## 4. Cross-cutting components (`src/platform`)

### 4.1 Configuration (`platform/config`)

- A single Zod schema parses `process.env` at startup; the process exits with a clear message (no secret values)
  if anything is missing or weak.
- Secret strength checks. A key is base64 or base64url of 32 bytes for a KEK and of 32 to 64 bytes for the
  blind-index and rate-limit keys, not one repeated byte, and different from the other keys. A production password
  (the database roles, the SMTP relay) has 16 characters or more, more than one distinct character, is not the user
  name, and holds none of the words of a value that was never replaced: `change`, `example`, `placeholder`,
  `password`, `replace`, `secret`. So the example values of `docker/.env.example` are refused; a test reads that
  file.
- `APP_ENV=production` additionally refuses `KEK_SOURCE=env` (the KEK must come from 1Password Connect, R-ENC-05),
  `LOG_LEVEL=debug|trace`, missing `TRUST_PROXY_HOPS`, any `DATABASE_URL` without `sslmode=verify-full`, any
  SMTP setting without TLS, and a missing `WEBAUTHN_RP_ID` or `WEBAUTHN_ORIGINS` or a reserved or local RP ID
  (`localhost`, `.test`, `.example`, `.invalid`, `.local`; Q-51).
- Variables (final list in M1): `APP_ENV`, `PORT`, `LOG_LEVEL`, `TRUST_PROXY_HOPS`, `PUBLIC_LINK_BASE_URL`,
  `DATABASE_URL_APP`, `DATABASE_URL_WORKER`, `DATABASE_URL_MIGRATOR` (migration job and maintenance commands), `KEK_SOURCE`
  (`env` | `onepassword-connect`), `LOCAL_KEK` (dev/test only), `OP_CONNECT_URL`, `OP_CONNECT_TOKEN`,
  `OP_KEK_VAULT_ID`, `OP_KEK_ITEM_ID`, `BLIND_INDEX_KEY`, `RATE_LIMIT_KEY`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_TLS`
  (`starttls` | `implicit`), `SMTP_USER`, `SMTP_PASSWORD`, `EMAIL_FROM`; since M5 `WEBAUTHN_RP_ID` and
  `WEBAUTHN_ORIGINS` (API); since M6 `PREVIOUS_LOCAL_KEK` (development) and `OP_PREVIOUS_KEK_ITEM_ID` (another item in the vault of the current KEK), for `rewrap-data-keys` only, `PREVIOUS_BLIND_INDEX_KEY` for `reindex-email-blind-index` only, `REPLACED_DATABASE_URL` (`replay-after-restore` only: the database a restore
    replaced, read only), `INCIDENT_NOTICE_FILE` (`preview-incident-notice` and `send-incident-notice` only: the path
    of the notice, ADR-0021), and `RATE_LIMIT_SCALE` (API, development and test only, refused in production: an integer from 1 to
  1000 that multiplies every rate-limit bucket and the free wrong passwords, never a block; the DAST stack sets 1000 so
  that the active ZAP scan is not answered with 429, Q-60). Secrets are injected as environment
  variables (from 1Password or the host's secret store); only the KEK is fetched from Connect at runtime.
- The passkey relying party (API, ADR-0019, Q-51): `WEBAUTHN_RP_ID` is a lower-case domain name, not an IP address;
  `WEBAUTHN_ORIGINS` lists, comma-separated, at most 10 origins: `https://` the RP ID or one of its subdomains,
  with a port if it is not 443, and `android:apk-key-hash:` with the base64url SHA-256 of an Android app's signing
  certificate (iOS apps sign in as the site, by their associated domain). Outside production they default to
  `questline.test` and `https://questline.test`.
- The worker's email variables (`SMTP_*`, `EMAIL_FROM`, `PUBLIC_LINK_BASE_URL`) are all or none. Outside production,
  none set means email delivery is off and emails stay queued (the integration tests); the local Compose stack sends
  every email to its mail catcher, Mailpit, over implicit TLS with a throw-away certificate that the worker trusts
  through `NODE_EXTRA_CA_CERTS` (ADR-0018). Production requires them, a strong `SMTP_PASSWORD` and an `https`
  `PUBLIC_LINK_BASE_URL` without credentials, query or fragment. `SMTP_TLS` has no plaintext value; its port defaults
  to 587 (`starttls`) or 465 (`implicit`).

### 4.2 Database (`platform/db`)

- Drizzle ORM schema in `platform/db/schema/*.ts`; migrations generated by `drizzle-kit` into
  `platform/db/migrations/` and applied by the migration job (role `questline_migrator`).
- Hand-written SQL only for RLS policies, roles/grants and the token-bucket upsert, each in a migration file
  and always parameterized when executed at runtime.
- Connection pools: small (≤ 10 per instance), statement timeout 5 s, idle-in-transaction timeout 10 s.
- Lists of IDs that grow with a user's data go in batches of 1 000 (`batches.ts`), far below PostgreSQL's 65 535
  parameters per statement (the archive has no limit, Q-40).
- Two drivers' worth of config: `questline_app` for the API, `questline_worker` for the worker.

### 4.3 Cryptography (`platform/crypto`)

| Component | Responsibility |
|-----------|---------------|
| `KeyWrapper` (interface) | `wrap(dek, userId) → {blob, kekId, kekVersion}`, `unwrap(blob, userId, kekId)`. Implementation: `LocalKeyWrapper` (XChaCha20-Poly1305 in-process, AD = `questline|v1|dek|<user_id>`, so a wrapped key never opens as a field value) using the KEK from a `KekSource`; a `KmsKeyWrapper` can be added later if the PM's hosting offers a KMS (ADR-0013). `selfTestKeyWrapper` runs once at the start of the API and of the worker: it wraps a fresh data key, opens it again and compares, and a failure stops the start with `KekSelfTestError` and the step only. It shows that the process can use its key, not that the key is the one the stored data keys were wrapped with (R-ENC-05). |
| `KekSource` (interface) | Provides the 32-byte KEK once at startup: `EnvKekSource` (dev/test, `LOCAL_KEK`) and `OnePasswordConnectKekSource` (production: `GET /v1/vaults/{vault}/items/{item}` on the self-hosted Connect server with Node's built-in `fetch`; the KEK is the item's field labelled `kek`, base64 of 32 bytes, and the item `version` becomes `kek_version`; redirects refused so the token never leaves for another host, timeout, 64 KiB response limit, vault/item IDs validated as 26-character 1Password IDs). Unwrapping checks only the item (`kek_id`): its version rises with every edit of the item and is kept for information (ADR-0020, Q-56). Any failure → the process refuses to start with a `KekSourceError` that carries only a code (`connect_http_401`, `connect_timeout`, `invalid_kek`, …). The KEK lives only in `sodium_malloc` guarded memory and is never logged (R-ENC-05). |
| `KeyService` | `DataKeys` (`data-keys.ts`): creates a user's DEK at registration (the caller stores the wrapped form in `user_keys`) and unwraps a stored DEK into guarded memory for one unit of work, wiping it afterwards even on failure. No plaintext DEK cache while the KEK is local (ADR-0006 as amended); destroyed on account deletion with the `user_keys` row. |
| `FieldCipher` | `encryptText`/`decryptText` (`field-cipher.ts`) over `aead.ts` (`seal`/`open`, one uniform `DecryptionError` for every failure): `0x01‖nonce‖ct‖tag`, AD = user, record, column. Decimals are canonical strings (data-model §1). |
| `PasswordHasher` | Argon2id (ADR-0005) with `needsRehash` for parameter upgrades; NFKC before hashing; at most N hashes at once with a bounded queue (`Semaphore`, D-01 — overflow is refused, not queued forever); `verify(undefined, …)` does the same work against a startup dummy hash, so unknown accounts take as long as known ones. |
| `BlindIndex` | HMAC-SHA256(`BLIND_INDEX_KEY`, NFKC-normalised, lower-cased, trimmed email). |
| `Tokens` | Random tokens with type prefixes, SHA-256 digests, constant-time comparison. `ql_vt_` serves email verification and email-change confirmation; the stored `purpose` keeps them apart; `ql_sf_` is the second step of a login with TOTP on (M5). |
| `Totp` (M5) | RFC 6238 (`totp.ts`): HOTP over HMAC-SHA1 — the one SHA-1 in the code base, as authenticator apps require it; SHA-1's collisions do not weaken HMAC (RFC 6194 §3), and the Semgrep rule against weak hashes is suppressed on that line only. 160-bit secrets, 6 digits, 30-second steps, one step of drift either way, each candidate compared in constant time, no step accepted twice; the `otpauth://` URI for the QR code. |
| `RecoveryCodes` (M5) | `recovery-codes.ts`: 10 codes of 80 random bits, Crockford base32 in groups of four (`base32.ts`), stored as SHA-256 digests; typed codes are read in any case, with or without hyphens and spaces, O as 0 and I or L as 1. |

### 4.4 HTTP utilities (`platform/http`)

Problem details factory (ADR-0007), security headers, auth guard, re-auth guard, pagination (opaque base64url
cursor `{created_at, id}` validated by Zod), idempotency, optimistic concurrency (`If-Match` ↔ `version`),
content-type enforcement.

Pagination (`pagination.ts`, M3): every list is newest first, ordered by `created_at desc, id desc`. A repository
reads `limit + 1` rows after the cursor's position with `afterPosition` (`platform/db/expressions.ts`: one row
comparison `(created_at, id) < (…)`, served by an index ending in `(created_at, id)`); `pageOf` drops the extra row
and encodes the last returned row as `next_cursor`. Keyset pages neither repeat nor skip rows when rows are created or
deleted between requests. A cursor that does not decode to a canonical instant and a UUID v4 → `400` (pointer
`/cursor`, static message); `limit` accepts plain decimals 1–100 only, default 20 (R-IN-01).

Idempotency (`idempotency.ts` with the store in `platform/idempotency`, M3): `idempotentRequest` checks the
`Idempotency-Key` (one UUID v4, else `400`) and digests the canonical JSON of path parameters and body;
`runIdempotent` takes a transaction-scoped advisory lock on (user, route, key) inside the service's transaction,
replays a live record with the same digest, answers `key_reused` for another digest, or runs the work and stores
its response (headers and body, encrypted with the user's data key) in the same transaction. `sendIdempotent` adds
`Idempotency-Replayed: true` to replays and turns `key_reused` into `422 idempotency-key-reused` (ADR-0008, Q-39).

### 4.5 Logging (`platform/logging`)

- Pino JSON logs. The default Fastify request/response serializers are replaced by an **allowlist** serializer:
  `request_id`, `method`, `route`, `status`, `duration_ms`, `user_present` (boolean), `client` (enum).
- No headers, no URL query strings, no bodies, no emails, no IDs other than `request_id` are logged. Pino
  `redact` is configured as a second line of defence for common key names (`password`, `token`, `email`, …).
- Successful health probes are not logged (route config `quietOnSuccess`, Q-28): Docker and load balancers call
  them every few seconds. A failed probe logs its `503` request line and a warning with the reason.
- Fastify's own "Server listening at <address>" announcements (one per network interface, with internal IP
  addresses) are dropped by a pino `logMethod` hook; the API logs one `api listening` line with the port (Q-28).
- Audit events are **not** logs: they are rows in `audit_events` with minimal, allowlisted metadata.
- Worker lines carry only `template`, `attempt`, `error_code`, `pause_ms`, `email_delivery`, `job` and `processed`
  besides the message: never an address, token or account ID. A job run that processed nothing logs at `debug`.
- Test harness captures every log line of the whole run (API + worker) and asserts that no seeded secret or
  personal value appears (R-LOG-02).

### 4.6 Time (`platform/time`)

- `Clock` interface (`now(): Date`) injected everywhere; tests use `FakeClock` (`test/helpers/fake-clock.ts`), which
  accepts only instants with `Z` or an explicit offset and moves only through `set`/`advance`. ESLint forbids
  `Date.now()`, `new Date()`, `Date()` and `Temporal.Now` in `src/` outside `platform/time`.
- `time-zones.ts`: `canonicalTimeZone` (A-02) and `localDateOf(instant, timeZone)` — the calendar date of an instant
  in the user's zone, via `Intl` (ADR-0011); all date arithmetic happens on calendar dates in `src/domain/dates.ts`.

### 4.7 Background work (`platform/jobs`)

- `Outbox`: rows inserted inside business transactions; the worker polls every 5 s (`platform/jobs/poller.ts`, a
  round never overlaps the previous one) and claims one due email at a time with `FOR UPDATE SKIP LOCKED`. The claim
  counts the attempt and leases the row for 5 min (`next_attempt_at`), so an email whose worker died is retried when
  the lease ends and a crash loop still reaches the attempt limit. The payload is decrypted with the user's data key
  and rendered from fixed templates (`platform/email/templates.ts`; only an incident notice's subject and body are an
  operator's, checked again before sending, ADR-0021). A link email is sent only while its token still
  works — a replaced, used or expired link is deleted unsent (D-05) — while security notices are always sent. An
  email queued after its account asked for deletion is deleted unsent too, except the deletion notice, a reset
  link the owner asked for, which brings the account back (A-22, Q-46, Q-48), and an incident notice (Q-61);
  one queued before still goes out, so the owner hears of an address or password change that preceded it. After
  sending, the row is deleted; a failure is retried after 1, 2, 4 … 64 min and dead-lettered after the 8th attempt
  (dead letters keep the encrypted payload for 7 days); a permanent refusal of the recipient or message, or an
  unreadable payload, is dead-lettered at once. A failure of the relay itself pauses all delivery for 60 s, so a
  broken relay or wrong credentials are not hammered (D-07). `last_error_code` holds only a class such as
  `smtp_eenvelope_550`, `payload_unreadable` or `send_failed`.
- `Scheduler` (`platform/jobs/scheduler.ts`, M2): the worker checks every 60 s which jobs are due. A job runs in one
  transaction that first takes `pg_try_advisory_xact_lock` named after the job, so only one worker instance runs it
  at a time, and then reads `job_runs`: the last run of any outcome decides when it is due again, so all instances
  share one schedule and a failing job is retried after its interval instead of every minute. The work and its
  `job_runs` row commit together; a failure rolls the work back and is recorded with an error class only
  (`pg_57014`). Retention jobs (`modules/privacy/retention.ts`, hourly, R-PRIV-07) delete in batches of 1 000 (at
  most 100 per run): unverified accounts after 7 d (cascade), accounts 30 d after their deletion request (R-PRIV-06:
  cascade with the wrapped data key, a tombstone in the same transaction, `deactivated_at` checked again at the
  delete; 100 accounts per batch, at most 10 batches per run), used or expired one-time tokens, session token
  generations whose refresh token expired (rotated ones are kept until then for reuse detection; revocation deletes
  a session's tokens at once), sessions 7 d after revocation, absolute expiry or the end of their refresh lifetime,
  WebAuthn and second-factor challenges when their 5 minutes are over and TOTP secrets not confirmed within 24 h
  (M5, ADR-0019, Q-53: the worker's policy shows it only unconfirmed ones, and the delete checks again), audit events
  after 90 d, rate-limit buckets untouched for 24 h, idempotency records when their 24 h are over (M3),
  dead letters after 7 d, tombstones after 35 d and job runs after 30 d. The **daily goal evaluation**
  (`modules/goals/daily-evaluation.ts`, M3, A-20, A-21) runs every minute and takes the users whose next local
  midnight has come (`goal_evaluations.due_at`, computed with `Intl`, ADR-0011) and who have an active achievement
  that time alone can change — a habit, or a pending gamble — never-evaluated and longest-waiting first, at most 50 per
  run and none after 5 s, so the scheduler's waiting transaction never reaches its idle timeout. Each user runs in
  their own transaction under their goal lock with their context set: the goal engine syncs those achievements (a
  missed period resets the habit, a passed target date loses the gamble), then records the day and the next due
  instant. A failing user is logged with an error class only and stays due.
- Email sending is the worker's only outbound call: `SmtpEmailSender` (`nodemailer`, TLS required — STARTTLS on
  587 or implicit TLS on 465, ADR-0014). Tests use `FakeEmailSender`, which exposes delivered messages (so tests
  can extract verification links), and a local SMTP test server for the real sender.

### 4.8 Passkeys (`platform/webauthn`, M5)

- `webauthn.ts`, the only importer of `@simplewebauthn/server` (dependency-cruiser), knows no database: callers
  find, store and consume challenges and passkeys (ADR-0019).
- Challenges: 32 random bytes, sent as unpadded base64url, stored as their SHA-256; a response finds its challenge
  by the one it signed (`claimedChallenge`, `claimedAssertion` — read before anything is verified, so the caller
  can consume the challenge and bind the account the user handle names; anything not canonical base64url, a
  challenge not 32 bytes, or a user handle not the 16 bytes of a v4 UUID — which every user ID is — claims nothing).
- Options are built here, exactly as the contract describes them (the library's own add members the closed schemas
  refuse): creation with a discoverable credential, user verification required, attestation `none`, EdDSA, ES256
  and RS256, the account's passkeys excluded, the user handle the account ID's 16 bytes; requests without a
  credential list. Timeout and challenge lifetime: 5 minutes.
- Verification by the library against the configured RP ID and origins (§4.1): the type of ceremony, the challenge,
  user presence and verification, the offered algorithms, the signature; on top, the credential ID the platform
  names must be the registered (or stored) one, and a credential ID over 1 023 bytes or a key over 2 048 bytes is
  refused (the columns' limits). Unknown transports are dropped. The library's counter check is turned off because
  it runs before the signature check: only a valid signature is judged by its counter, which must grow unless it
  stayed 0, so a forgery is never mistaken for a clone (`counter_not_increased`).
- Tests run real ceremonies against a software authenticator written from the spec (`test/helpers`), not with the
  library: CBOR, authenticator data, `none` and `packed` attestations, ES256, EdDSA, RS256 — and every field a
  verifier must check bent in turn.

### 4.9 Sign-in methods and step-up (`modules/sessions`, `modules/sign-in-methods`, M5)

- `sign-in-methods` owns passkeys, TOTP and recovery codes: their management routes (re-authenticated), the code
  check (`second-factor.ts`: a matching code is used up under a lock on the account's secret, a recovery code also
  tells the owner), the passkey check (`passkey-assertion.ts`: looked up by its owner, verified, counter, backup
  state and last use stored) and the notice of every change. `sessions` builds the sign-ins and the step-up on
  them; every way in ends in one `signIn` (reactivation within 30 days, the session limit, the session's
  `auth_method`, `login_succeeded`).
- Lock order: each sign-in and step-up transaction takes the account row before any of its child rows, as the
  deletion's cascade does, so a race with the hard delete waits instead of deadlocking; it also serialises one
  account's second steps and step-ups.
- A WebAuthn challenge is used up first, in the transaction that answers — a refused result returns instead of
  throwing, so the consumption commits. The user handle only names the account: the passkey is looked up under that
  account at sign-in and under the session's at step-up, where a handle naming anyone else is refused.
- Backoff (S-01): at login, wrong second-factor codes count against the address's backoff, which the first step
  does not clear; at step-up, wrong passwords and codes count against the user's. With TOTP on, the step-up names a
  missing code (`second-factor-required`) before the password is checked, and that answer neither counts nor
  clears. Passkeys stay outside both backoffs — they cannot be guessed.
- At rest: the TOTP secret encrypted with the user's data key (bound to the user and `secret_enc`); recovery codes,
  second-factor tokens and challenges only as SHA-256; passkeys as public keys.

## 5. Domain engine (`src/domain`)

Pure, exhaustively tested functions:

| File | Functions |
|------|-----------|
| `constants.ts` | Every tunable number in one place (ADR-0015): size XP 10/25/50, duration-factor table, level base 100 and factor 3, rank thresholds and multipliers, lateness window 30 d, −10 per lost gamble, back-dating limit 7 d |
| `dates.ts` | Calendar dates `YYYY-MM-DD` as day numbers (proleptic Gregorian, years 0000–9999): `toDayNumber`, `fromDayNumber`, `addDays`, `daysBetween`, `isoWeekday` — no instants, no `Date` |
| `check-in-dating.ts` | `checkInDating(localDate, today)` → `counts` (today), `history` (1–7 days back), `too_old`, `future` (R-CHK-04); "today" comes from `platform/time` (`localDateOf`) |
| `progress.ts` | `oneTimeProgress`, `targetProgress(start, target, current)` (thousandths), `habitProgress(metPeriods, K)`, `achievementProgress(quests)` (weighted by effective XP; exactly 1 only when every required quest is complete — a floating-point sum can never round an incomplete achievement up to 1) |
| `decimal.ts` | `parseDecimal`/`formatDecimal`: target and check-in values as exact integer thousandths, canonical strings (`"80.5"`), ≤ 3 fractional digits, \|value\| ≤ 10^9 (A-05) |
| `habit-reset.ts` | `evaluateHabit(habit, countingDates, today)` → `running` (met periods and the open period, Q-35), `completed` (as soon as the K-th period is met, without waiting for it to close) or `reset` (the first closed period with < N counting check-ins → `needs_restart`); a pure function, so lazy (read/write) and daily-job evaluation give the same result (A-21) |
| `periods.ts` | `periodKeyFor(localDate, period, weekStart)`, `enumeratePeriods(start, until, period, weekStart)`; weeks start on `monday`, `sunday` or `saturday` (R-QST-09); a habit's first weekly period runs to the end of the first full week (Q-33) and a run keeps the week start it began with (Q-34) |
| `duration.ts` | `durationFactor(quest)` from the habit span in days, `effectiveXp(size, factor)` (R-XP-02) |
| `streak.ts` | `habitStreak(evaluation, bestOfEndedRuns)` → current (met periods of the open or completed run, 0 after a reset) and best; `bestAfterRunEnds` (stored per quest as `habit_best_streak` when a run ends by a reset or pause); `topStreaks` for the stats (best, then current, then quest ID) |
| `xp.ts` | `xpThreshold(level)` (`100 × 3^(L−2)`), `levelForXp`, `xpToNextLevel`, safe-integer assertions (R-XP-03/04) |
| `rank.ts` | `executionScore(...)` (two decimals), `isFlawless(...)`, `rankForScore(score, flawless)`, `rankBonus(requiredXp, rank, achievementAgeMs)` (0 under 7 × 24 h, A-34), `deadlineAfterTargetChange` (the attempt's deadline, A-35) (R-RANK-01…03, Q-31) |
| `gamble.ts` | `placeGamble(...)` (guards in the contract's order, stake = XP above the level threshold, one pending gamble per user — Q-31), `settleOnUnlock` (won on/before the target date, at most the required XP, +0 under 7 × 24 h; lost after it), `settleAsLost` (at most the XP above the threshold), `targetDatePassed` (A-20), `revertWin`, `assertGambleTransition` (pending → won/lost, won → pending; a loss is final) (R-GMB-*) |
| `transitions.ts` | `statusChange` (`active ↔ paused`, `completed` system-only and read-only), `questState` (`locked`, `available`, `needs_restart`, `completed`), `checkPrerequisite` (same achievement, no cycles — corrupt stored links refused too — chains ≤ 20 links, A-16), `habitStructureEditable` (Q-37, Q-38), `habitStartOnUnlock` (Q-38), `targetValuesEditable` (A-37) |
| `quest-evaluation.ts` | `evaluateQuest(quest, today)`: one quest from its definition and the counting check-ins of the current attempt → effective XP and duration factor, progress, completion, state, the current target value (latest by date, then creation), streak, the open period (Q-35) and a `reset` signal with the new best streak when a closed period was missed (the service stores it); a locked habit is evaluated from the unlock day, so it never resets (Q-38). `summarizeAchievement` → progress and `xp_required_total` (R-ACH-03) |
| `effects.ts` | **Reconciliation**: every path compares the XP the ledger credits (per quest, rank bonus) with what the state deserves and appends only the difference — `reconcile` (check-in, undo, quest edit, daily job: a pending gamble lost once its target date passed or a habit reset, quest XP, unlock with score/rank/bonus and a won gamble, re-lock with revocation and a reverted win), `pauseEffects`, `deleteQuestEffects` (may unlock), `deleteAchievementEffects`, and the `xp_floor` adjustment (A-38). Idempotent and exactly inverse by construction |

The goal engine (`src/modules/goals/engine.ts`) loads the (decrypted) state of one achievement, evaluates its quests
with `quest-evaluation`, stores what that found (habit resets, a run moved to the unlock day — Q-38, completion),
calls `effects`, and stores the outcome (ledger events, unlock or re-lock with the badge, gamble settlement) — all in
one transaction under a per-user transaction lock (`goals:<user>`), which the worker's jobs take too. That lock is
what makes XP and gamble settlement exactly-once under concurrency (T-06), also across achievements, since the total
XP limits gamble losses. Active achievements are evaluated live; completed ones as of their unlock day (A-40);
paused ones as reset, changing nothing (A-39). Reads go through it as well, so a missed period is stored the first
time anyone looks (A-21). A change syncs the achievement first — the request is checked against that state, its
`If-Match` against the version after it — then applies itself and syncs again; the response's `Effects` report both
syncs, so a gamble lost since the last request shows up too. The second sync is told which quests were locked
before, so a habit unlocked by the change (a prerequisite removed or deleted) starts its run today (Q-38).
`deleteQuest` reconciles the remaining quests with the quest's credit revoked (`deleteQuestEffects`), detaches the
quests that required it and deletes it last, so its revocation still names it. A sync that would return a won gamble
to pending while the user has another one pending raises `PendingGambleConflict`, which rolls the whole transaction
back; only an undo can cause it, and it answers `409 gamble-pending` (Q-43). `pauseAchievement` loses a pending
gamble, revokes the attempt's XP and resets the quests (nothing completed, no restart pending, no resets counted; a
habit's run ends with its streak kept as the best); `resumeAchievement` starts attempt n + 1 with the target date as
its deadline (A-35) and starts a habit whose start date has passed today (A-39); `deleteAchievement` loses a pending
gamble, revokes all the achievement's XP and deletes it with everything below it.

The stats (`modules/stats`, R-STA-01, A-43) take the same lock: they sync the active achievements that time alone
can change — the daily job's selection — so totals include what a missed period or a passed target date changed, then
read the ledger per local day, the counts, the newest badges and the gamble record. Best streaks come from the synced
achievements and from `restingHabitQuests`, which evaluates the habits of paused and completed achievements with the
same code as a sync — which stores nothing for them — but in a fixed number of queries per thousand achievements, as
the archive has no limit (Q-40).

## 6. Folder structure

```
.
├── .github/workflows/ci.yml           # every gate on each push + nightly (test-strategy §7)
├── docker/
│   ├── Dockerfile                     # multi-stage; distroless Node 26 runtime (no shell), non-root, read-only FS;
│   │                                  # without the system OpenSSL, zstd and zlib that nothing uses (ADR-0017)
│   ├── compose.yml                    # local dev: postgres → db-init → migrate → api + worker
│   └── .env.example                   # placeholders only (copy to docker/.env)
├── docs/                              # see README documentation map
├── openapi/openapi.yaml               # contract (source of truth)
├── scripts/
│   ├── build-api-reference.ts         # static API reference from the contract (`npm run docs:api`), loads nothing
│   ├── build-password-filter.ts       # Bloom filter from pinned list (ADR-0012)
│   ├── remove-image-packages.ts       # image build step: takes unused Debian packages out of the runtime (ADR-0017)
│   └── offline.ts, offline-preload.ts # development tools run with every outbound connection refused (ADR-0016)
├── src/
│   ├── app.ts                         # buildApp(deps): Fastify instance with all plugins and modules
│   ├── server.ts                      # API entrypoint
│   ├── worker.ts                      # worker entrypoint (also migrate.ts, bootstrap-db.ts, maintenance.ts; logic in main/)
│   ├── domain/                        # pure functions (see §5), *.test.ts colocated
│   ├── platform/
│   │   ├── config/
│   │   ├── crypto/
│   │   ├── db/{bootstrap.ts, client.ts, migrate.ts, batches.ts, schema/, migrations/}   # roles, grants, RLS helpers
│   │   ├── email/                     # EmailSender, SmtpEmailSender (nodemailer), templates, outbox repository + delivery
│   │   ├── http/
│   │   ├── jobs/                      # poller (outbox, scheduler tick), scheduler with advisory locks and job_runs
│   │   ├── logging/
│   │   ├── time/
│   │   └── webauthn/                  # passkey options and verification, the only user of @simplewebauthn/server (M5)
│   └── modules/
│       ├── health/
│       ├── accounts/                  # register, verify, login, refresh, logout, password, email change, reauth, sessions
│       ├── consents/
│       ├── achievements/
│       ├── quests/
│       ├── check-ins/
│       ├── gambles/
│       ├── goals/                     # the goal engine: evaluate, reconcile, store — under the user's lock; XP ledger
│       ├── stats/                     # XP per day, counts, badges, best streaks, gamble record (R-STA-01)
│       ├── sign-in-methods/           # passkeys, TOTP and recovery codes (M5), the owner's notice of every change
│       ├── audit/
│       └── privacy/                   # export, deactivation and deletion, retention jobs
├── test/
│   ├── helpers/                       # testcontainers harness, app factory, fake clock, fake email, log capture, contract validator, software passkey authenticator
│   ├── integration/                   # API + real PostgreSQL
│   ├── contract/                      # OpenAPI conformance & spec coverage
│   ├── security/                      # authz/BOLA, auth flows, abuse cases, RLS, headers, log leakage
│   ├── supply-chain/                  # dependency allowlist, exact versions, no payment SDK, offline tools
│   └── e2e/                           # few smoke flows against the built container
├── .semgrep/                          # custom Semgrep rules + annotated rule tests
├── .gitleaksignore · .semgrepignore · .nvmrc · .npmrc · lefthook.yml · commitlint.config.js · osv-scanner.toml · redocly.yaml
├── .dependency-cruiser.mjs · eslint.config.js · stryker.config.mjs · vitest.config.ts · vitest.unit.config.ts
├── drizzle.config.ts · tsconfig.json · package.json · package-lock.json
```

Unit tests live next to the code they test (`*.test.ts`); integration/contract/security/e2e tests live under
`test/` because they need the shared harness.

## 7. Runtime dependencies (allowlist)

This table is the allowlist: `test/supply-chain/dependency-allowlist.test.ts` fails if `package.json` has a runtime
dependency that is not listed here (T-10, R-SUP-01), if any dependency is not pinned to an exact registry version, or
if a payment SDK appears among the production packages (R-GMB-05). A new runtime dependency needs a row with its
reason here and a line in the next milestone report.

| Package | Version | Why | Alternatives considered |
|---------|---------|-----|------------------------|
| `fastify` | 5.12.7 (M1) | HTTP framework mandated by the stack; schema-driven, fast, plugin encapsulation | – |
| `zod` | 4.6.7 (M1) | Validation mandated by the stack; also used for config and response allowlisting | – |
| `drizzle-orm` | 0.45.4 (M1) | Type-safe, parameterized query layer (ADR-0003) | Kysely (equally good; Drizzle named in the brief) |
| `postgres` (postgres.js) | 3.4.9 (M1) | PostgreSQL driver with zero dependencies, supported by Drizzle | `pg` (more deps) |
| `sodium-native` | 5.2.0 (M2) | Argon2id, XChaCha20-Poly1305, constant-time compare, guarded memory (ADR-0005). Loads its bundled prebuilds through `require-addon` without install scripts; brings 19 further production packages (Holepunch `bare-*` loader, `streamx` family; MIT/Apache-2.0, none with install scripts). The image keeps only its own platform's prebuild (`docker/keep-native-prebuild.mjs`) | `argon2` + `libsodium-wrappers` (two deps); `libsodium-wrappers-sumo` (WASM: no guarded memory, slower Argon2id) |
| `pino` | 10.4.0 (M1) | Structured logging (already a Fastify dependency; used directly by the worker) | – |
| `nodemailer` | 10.2.1 (M2) | SMTP delivery to the PM's relay with mandatory TLS (ADR-0014); mature, no runtime dependencies of its own. Imported only by `platform/email/smtp-sender.ts` (dependency rule) | provider HTTP APIs/SDKs (not chosen: the PM decided on custom SMTP, Q-03) |
| `@simplewebauthn/server` | 14.0.3 (M5) | Passkey (WebAuthn) verification — registration and sign-in ceremonies, COSE public keys, signature counters (ADR-0019; approved by the PM, Q-50). Imported only by `src/platform/webauthn/` (dependency rule). Brings 24 further production packages: Peculiar Ventures' ASN.1 and X.509 packages (attestation certificates; attestation stays `none`), `@levischuck/tiny-cbor`, `@hexagon/base64`, `tsyringe` and `reflect-metadata` (which adds functions to the global `Reflect`), `tslib`; MIT, BSD-3-Clause, Apache-2.0 and 0BSD, none with install scripts, none with a known vulnerability on 2026-11-04 | verifying WebAuthn ourselves (not chosen: own cryptographic verification code) |

No 1Password SDK: the Connect API is called with Node's built-in `fetch` (ADR-0013).

Everything else (`vitest`, `testcontainers`, `drizzle-kit`, `typescript`, `eslint`, `@stryker-mutator/*`, `ajv`,
`ajv-formats`, `yaml`, `@redocly/cli`, `fast-check` (4.10.2 with `pure-rand`, added in M3 for the domain property
tests), `dependency-cruiser`, `@cyclonedx/cyclonedx-npm` (7.0.1 since 2026-12-07; it validates the SBOM it writes
with `ajv`, `ajv-formats` and `ajv-formats-draft2019`, which it no longer brings itself, so the third is listed too),
`@commitlint/*`, `lefthook`, and `smtp-server` 3.21.1 as the local SMTP stand-in, with `punycode.js` and
`ipv6-normalize`, confirmed in M2) is a dev dependency and never ships in the container.

## 8. Deployment & operations view (details: `docs/runbooks/operations.md`)

- One immutable image per commit, signed digest pinned in deployment config; API and worker are the same image.
- The image's file system is that of the pinned distroless Node.js image without its system OpenSSL, zstd and zlib
  (ADR-0017 as amended, proposed on 2026-11-25): 12 Debian packages, Node.js with the OpenSSL, zlib and zstd it
  bundles, and under `/app` the application with its production dependencies. Nothing in the image used the three
  packages, and the build fails if anything that stays needs them (`scripts/remove-image-packages.ts`).
- Containers run as non-root with a read-only root filesystem and `tmpfs` for `/tmp`; no secrets baked in;
  secrets injected as environment variables (from 1Password or the host's secret store); the KEK itself is
  fetched from the self-hosted 1Password Connect server at startup (ADR-0013).
- PostgreSQL: private network only, TLS required (`verify-full`), encrypted volume, automated encrypted backups
  with 30-day expiry, point-in-time recovery if the provider offers it.
- Migrations run as a separate job before the new API version starts (expand/contract strategy for zero
  downtime).
- Maintenance commands (ADR-0020, ADR-0021) run from the same image as one-off jobs with the migrator's role:
  `node dist/maintenance.js <command>`. Each is idempotent and logs only counts; those of ADR-0020 run while the API
  and the worker are stopped, and each refuses while a `questline-api` or `questline-worker` session is connected to a
  database it would read or change.
  `replay-after-restore` follows every restore: it takes over the tombstones of the database the restore replaced
  (`REPLACED_DATABASE_URL`, the migrator's role, read-only transactions) with their dates and deletes every account they name, 100 per
  transaction, with the hard delete's cascade. The restore runbook: `docs/runbooks/restore.md`; the key-rotation runbook: `docs/runbooks/key-rotation.md`. `rewrap-data-keys`
  re-wraps every data key under the current KEK after a rotation: the previous KEK is another 1Password item, and the
  AEAD decides which KEK opens a key, never its label. `reindex-email-blind-index` indexes every address and every
  pending new address again under a new blind-index key; the API must be stopped, since with the old key it would let
  a second account register an address that is already taken. `preview-incident-notice` and `send-incident-notice`
  (ADR-0021, Q-61) only add rows, so they run while the API and the worker run: the second queues an operator's notice
  of an incident for every account, in its language, and records each in an `incident_notified` audit event, so a
  second run tells nobody twice. The breach runbook: `docs/runbooks/breach.md` §7.
- Health: `/health/live` (process up), `/health/ready` (DB reachable, KEK loaded at startup and wrap/unwrap
  self-test passed). The KEK part holds for every answer, because the API listens only after it loaded the KEK and
  `selfTestKeyWrapper` passed; the worker logs `worker ready` only after the same. Both endpoints are outside `/v1`
  and its rate limits; one database check serves every readiness probe of the same second (D-10).
- Observability without personal data: request metrics (count, duration, status by route), job metrics, error
  counts. No third-party APM that receives bodies or identifiers.

## 9. What is deliberately not here

- No admin endpoints, no feature flags service, no caching layer, no GraphQL, no WebSockets, no file storage.
- No multi-tenancy beyond "one user = one tenant"; no sharing of achievements between users (would be a new
  data flow and privacy decision).
