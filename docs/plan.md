# Milestone plan and effort

Status: M0 proposal (2026-10-22). Effort is given in focused engineering days (senior-engineer equivalent) and
includes writing tests first, docs and reports; calendar time depends on how fast PM decisions arrive. Each
milestone ends with a status report and waits for the PM's "go". All work is pushed directly to `master` (ADR-0001 as
amended on 2026-10-22).

## Summary

| Milestone | Scope | Effort (days) | Needs from PM before start |
|-----------|-------|---------------|----------------------------|
| M0 Plan | this document set | done in 1 | – |
| M1 Walking skeleton | repo, tooling, Docker, CI gates, config/secrets, health, Testcontainers + contract harness | 4–6 | "go" (Q-20 Node 26, Q-21 RLS, Q-22 housekeeping are decided) |
| M2 Accounts & sessions | crypto platform, registration/verification/login/refresh/reset, sessions, re-auth, consent, audit, rate limiting, outbox/worker, email adapter | 10–14 | none: built against local stand-ins for the SMTP relay and the Connect server (Q-27); O-02/O-03 needed before M6 (Q-02/03/06/07/09/14/15/23 are decided) |
| M3 Core domain | domain engine (+ Stryker), achievements/quests/check-ins, field encryption, idempotency, concurrency, stats, ownership tests for every endpoint | 13–17 (+1 for Q-30/Q-31, 2026-10-29) | none: O-05 (Q-32), O-06 (Q-31) and O-07 (Q-30) were decided at the M2 review on 2026-10-29; A-26…A-28 accepted (Q-04/05/08/12/16/17/18/24 are decided) |
| M4 Privacy rights | export, deletion + crypto-shredding + tombstones, consent withdrawal effects, retention jobs, data-inventory guard test; first the M3 review follow-ups (Q-44, Q-45) | 6.5–9.5 (5–7 + 1.5–2.5 for Q-44/Q-45, 2026-11-02) + 1 after its review (Q-47/Q-48) | – (Q-10/11/13 are decided) |
| M5 Auth hardening | passkeys (WebAuthn), optional TOTP 2FA, recovery codes, step-up | 7–10 | approved on 2026-11-04: the WebAuthn library (Q-50); the RP ID as a production setting until the domain exists (Q-51, Q-19) |
| M6 Hardening & handover | DAST (ZAP) + load/limits (k6) on staging, deployment config for the chosen provider, runbooks (ops, key rotation, restore drill, breach), API docs, DP-expert review package (`client-security.md` moved to M4, Q-45) | 5.5–8.5 (+1.5 for Q-57, 2026-11-05) | started on 2026-11-05 with the PM's "go" before these, with the work that needs none of them; still needed for staging and its scans: O-01 hosting named (accounts/credentials for staging), O-02, O-03, the domain (Q-19) and a budget; for the review package: O-04 consent and policy texts |
| **Total** | | **55.5–77.5** (was 44–62 before the PM's decisions of 2026-10-22, see §Change log; +1 on 2026-10-29 for Q-30/Q-31; +1–2 on 2026-11-02 for Q-44/Q-45; +1 at the M4 review for Q-47/Q-48; +1.5 in M6 for Q-57) | |

## Change log 2026-10-22 — impact of the PM's decisions (Q-01…Q-24)

| Decision | Impact | Effort delta |
|----------|--------|--------------|
| Q-04/Q-17 habit reset, pause = reset, attempts, no archiving | New `attempt`/`reset_count`/`needs_restart` columns, `counts_for_progress`; effects engine handles resets and pause revocation; daily job closes periods | M3 +2 d |
| Q-05 ranks, execution score, duration factor, ×3 level curve, gambles | New `gambles` table, rank/score fields, badge rank, XP `bigint`; new endpoint to place a gamble; settlement job; many new domain tests | M3 +4–5 d |
| Q-08 back-dated check-ins are history only | `counts_for_progress` flag; simpler streak repair logic | M3 ±0 |
| Q-11 30-day deletion grace | `deactivated_at`, login reactivation, hourly hard-delete job | M4 +1 d |
| Q-18 week-start setting | `users.week_start`, period helpers parameterised | M3 +0.5 d |
| Q-02 1Password Connect KEK source | Connect client + startup checks (no SDK) | M2 +1 d |
| Q-03 custom SMTP | `nodemailer` sender + local SMTP test server | M2 +0.5 d |
| Q-01 hosting deferred | None for M1–M5; M6 depends on the host being named | – |
| Q-24 encrypted target_date | trivial | – |

Document updates after this change: done on 2026-10-22 (OpenAPI v2, `data-inventory.yaml` v2, test strategy,
architecture, cross-reference fixes — see `docs/PROGRESS.md`). O-06 (rank/gamble integrity) was decided on
2026-10-29 (Q-31, the full package): M3 +1 day together with Q-30 (`429` on every authenticated operation).

Risk buffer: +15 % recommended for unknowns in external interfaces (1Password Connect, SMTP relay) and Node 26 native-module prebuilds.

## Change log 2026-11-02 — M3 review (Q-44, Q-45)

| Decision | Impact | Effort delta |
|----------|--------|--------------|
| Q-44 no gamble won without the work | `409 gamble-pending` for three quest changes while a gamble is pending; additive contract text | M4 +0.5 d (first) |
| Q-45 the mobile app starts now | contract frozen as `0.3.0`; a mail catcher in the local Compose stack; `docs/client-security.md` moved from M6 | M4 +1–2 d (before M4's own work), M6 −0.5 d |

## Change log 2026-11-02 — M4 review (Q-47…Q-49)

| Decision | Impact | Effort delta |
|----------|--------|--------------|
| Q-47 no work taken away while a gamble is pending | `409 gamble-pending` for quest changes that lower what the achievement's open required quests ask for; additive contract text | M4 +0.5 d (before M5) |
| Q-48 a password reset reactivates an account pending deletion | forgot-password and reset for accounts pending deletion, the worker sends their reset links, the deletion notice's copy; additive contract text | M4 +0.5 d (before M5) |
| Q-49 dependency exceptions extended to 2027-01-31 | `osv-scanner.toml`; re-checked at every milestone | – |

## Change log 2026-11-05 — M6 (Q-57)

| Decision | Impact | Effort delta |
|----------|--------|--------------|
| Q-57 changes since the restore point re-applied after a restore (O-13) | the maintenance command `replay-after-restore` takes over deletion states, passwords, addresses, sign-in methods and consents from the replaced database and revokes every session; migration 0010 (the migrator's policies) | M6 +1.5 d |

## Change log 2026-12-07 — M6 (Q-65)

| Decision | Impact | Effort delta |
|----------|--------|--------------|
| Q-65 two more dependency exceptions until 2027-01-31, for `glob` and `minimatch` (O-23) | `osv-scanner.toml`: two new entries, and the reasons of the two of Q-49 brought up to date; re-checked at every milestone, and brought up to date again with the update of ESLint and typescript-eslint, which follows under the 7-day rule | – |

## M1 — Walking skeleton (4–6 days)

Deliverables

- `package.json` with pinned Node 26 LTS (`.nvmrc`, `engines`, `engine-strict`), TypeScript strict config, ESLint
  (typescript-eslint strict, regexp, security rules), Prettier, dependency-cruiser, commitlint, lefthook (gitleaks
  pre-commit).
- `buildApp()` with: request context + request IDs, allowlist logger, security headers, JSON-only body parsing with
  limits, RFC 9457 error handler, `/health/live` + `/health/ready`.
- Config module (Zod) with secret-strength checks and production guards; `.env.example` with placeholders only.
- Drizzle + `drizzle-kit`; migration 0001: roles/grants script, RLS helper functions, `job_runs`.
- Testcontainers harness (template DB per run, DB per test file), `FakeClock`, `LogCapture`, contract validator
  hook (Ajv against `openapi.yaml`), spec-coverage reporter (allowing "not yet implemented" operations only via an
  explicit list that shrinks each milestone).
- Dockerfile (multi-stage, distroless or Alpine, non-root, read-only FS), `compose.yml` (postgres + api + worker).
- CI: lint, typecheck, unit, integration (Docker), coverage thresholds, Stryker (scaffold), Semgrep, osv-scanner,
  gitleaks, Trivy, CycloneDX SBOM, e2e smoke (health through the built image).

Exit criteria: all gates green on `master`; `docker compose up` serves `/health/ready`; tests prove config refusal,
headers, problem format, log allowlist, RLS fail-closed on a sample table, app role has no DDL.

## M2 — Accounts & sessions (10–14 days)

Deliverables (each test-first): `platform/crypto` (AEAD, envelope, `LocalKeyWrapper`, `KekSource` with the 1Password
Connect client, Argon2id hasher with semaphore, blind index, tokens), `users`/`user_keys`, register → verify → login → refresh →
logout/logout-all, sessions list/revoke, `reauth`, password change/forgot/reset, email change (two-step),
consents (grant/withdraw record; content deletion effect lands in M4 or here if M3 tables exist), audit events,
rate limiting with progressive backoff (PostgreSQL store, two-instance test), outbox + worker + `SmtpEmailSender`
(`nodemailer`), retention job for unverified accounts and expired tokens, security test suites
S-01…S-12, E-01…E-03, E-07…E-08, E-11, E-12, I-02, I-03, I-07, headers, enumeration, log leakage.

Exit criteria: ASVS L2 authentication/session checks covered by tests; coverage ≥ 85 %; mutation ≥ 80 % on crypto;
no personal data in captured logs; processors.md updated with the named SMTP relay operator and the 1Password details.

## M3 — Core domain (13–17 days)

Deliverables: `src/domain/*` with property tests and Stryker ≥ 80 %; achievements, quests (incl. prerequisites,
ordering), check-ins + undo, effects engine (exactly-once XP, unlock/relock, rank badges, pause resets), habit resets,
ranks and execution score, gambles with daily settlement, streaks with attempts and DST vectors, stats; the rank and
gamble integrity rules (Q-31); `429` on every authenticated operation (Q-30); field-level encryption for all listed
fields (incl. `target_date`, Q-24); idempotency keys;
optimistic concurrency; cursor pagination; limits; spec-driven ownership and deny-by-default tests covering every
operation; encryption-at-rest test; consent guard.

Exit criteria: every operation in `openapi.yaml` implemented and exercised; domain branch coverage ≥ 95 %;
ownership test matrix green; `GET /v1/me/stats` correct against seeded scenarios.

## M4 — Privacy rights (6.5–9.5 days)

First, the M3 review follow-ups: the Q-44 gamble guard; the contract frozen as `0.3.0` (Q-45); a mail catcher in the
local Compose stack; `docs/client-security.md` (MASVS-aligned, moved from M6).

Deliverables: export (complete, re-auth, rate-limited, audited), account deletion (30-day deactivation with
reactivation by login, then cascade, DEK destruction, tombstone, re-registration possible), consent withdrawal
deleting goal content, retention jobs (deactivated accounts 30 d, audit 90 d, idempotency 24 h, tombstones 35 d,
dead letters 7 d, sessions 7 d), data-inventory guard test, export-completeness test, deletion-completeness test,
DPIA update. Already done in earlier milestones: the data-inventory guard (M2), every retention job but the
deactivated accounts (M2; the idempotency purge in M3), reactivation by login within the 30 days (M2), consent
withdrawal deleting goal content (M3).

## M5 — Auth hardening (7–10 days)

Deliverables: passkeys (registration + authentication ceremonies, multiple credentials per user, `sign_count`
checks, attestation "none"), optional TOTP (RFC 6238, encrypted secrets, recovery codes hashed), step-up
re-authentication with passkey/TOTP, session list showing auth method, audit events, threat-model update.
Dependency decision for the PM: `@simplewebauthn/server` (vetted, widely used) vs. implementing WebAuthn
verification ourselves (not recommended — "never implement crypto yourself").

## M6 — Hardening & handover (5.5–8.5 days)

Deliverables: staging deployment on the chosen provider (IaC in `deploy/`), ZAP API scan with the OpenAPI spec and
zero high findings, k6 tests proving limits and backoff under load, restore drill with tombstone replay, key
rotation runbook (KEK re-wrap, blind-index key re-index), breach-notification runbook (FDPIC / GDPR 72 h),
operations runbook, API reference (Redoc build of the spec), review
package for the data-protection expert (DPIA, inventory, threat model, processors, test evidence). (`docs/client-security.md`
moved to M4, Q-45.)

## Cross-cutting schedule risks

| Risk | Impact | Mitigation |
|------|--------|-----------|
| Open items O-02/O-03 (SMTP relay operator, Connect deployment) arrive late | Real adapters untested against the real services | Decided (Q-27): M2 builds against local stand-ins; wiring the real services is a task before staging (M6) |
| Node 26 prebuilds missing for `sodium-native` | M1/M2 delay | Fallback to Node 24 or `libsodium-wrappers-sumo` (ADR-0005), reported immediately |
| Testcontainers in CI (Docker-in-Docker, pull limits) | CI flakiness | Pin image by digest, use GitHub-hosted Docker, cache layers |
| 1Password Connect not available in CI | Cannot integration-test the real KEK source | Contract tests against a local Connect stub; one manual verification on staging in M6 |
| Scope creep from app-team requests (e.g. reorder endpoint, templates sync) | schedule | Change-request protocol: restate, impact, plan update, test-first |
