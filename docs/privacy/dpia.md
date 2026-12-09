# Data Protection Impact Assessment (DPIA) — draft

Status: **draft v0.8** (2026-12-09: corrected against the code after a read-only check of the privacy documents, no risk scored anew — the export's re-authentication in the data flow and in R-14, which rights the app serves in §3, what the answers do and do not reveal in R-2 and R-16, what the deletion test shows in R-6, and in R-16 what an account pending deletion can still do and be sent; v0.7 on 2026-11-25: English drafts of the privacy policy and the consent text, Q-62 — transparency and rights in §3, the consultation in §6, open items 3 and 8; the limits on correcting and erasing single items named, open items 9 and 10 added; v0.6 on 2026-11-05, M6: key rotation, restores that re-apply what users changed since the restore point (Q-57), the breach-notification runbook, the load test and the signed-in DAST scan — R-1, R-3 and R-8, open item 6, whose question to the PM the incident notice answered on 2026-11-19, Q-61 and ADR-0021; v0.5 on 2026-11-04, M5: passkeys and optional TOTP with recovery codes, ADR-0019 — necessity, rights,
R-1, R-2 and the new R-17 on being locked out, open item 8; v0.4 on 2026-11-02, M4: the data-subject rights built and tested — export, deletion with the 30-day
window, hard delete with crypto-shredding and tombstone, no email to accounts pending deletion as decided with Q-46;
R-6, R-14 and R-16 updated, open item 7 added and closed by the PM's decision Q-48 at the M4 review; v0.3 on 2026-10-29: the PM's product review of R-15 recorded, Q-32; v0.2 in M0, 2026-10-22, with the PM decisions applied), maintained every milestone; to be reviewed by a data-protection expert
before launch (M6 review package). Legal bases: GDPR Art. 35; Swiss FADP Art. 22 (data protection impact
assessment where processing may entail a high risk, notably large-scale processing of sensitive personal data).

## 1. Is a DPIA required?

Yes. Questline stores free-text goals and measurements that **may** contain health data (weight-loss targets,
therapy goals, addiction recovery), financial or other sensitive information, for a potentially large number of
users, and uses systematic tracking of behaviour over time (check-ins, streaks). Both EDPB criteria "sensitive data"
and "data processed on a large scale / systematic monitoring" apply.

## 2. Description of the processing

| Aspect | Description |
|--------|-------------|
| Controller | Questline (legal entity, address and contact to be provided by the PM for the privacy policy) |
| Data subjects | App users aged **13 or older** (self-declared at registration, no date of birth — Q-23, R-AUTH-11; see R-12) |
| Purposes | (1) Provide the goal-tracking service: achievements, quests, check-ins, progress, XP, streaks, stats. (2) Authenticate users and secure their accounts — by password, and at the user's choice by passkeys and a second factor (TOTP with recovery codes, M5). (3) Fulfil legal obligations (consent proof, data-subject rights). |
| Data categories | See `data-inventory.md` C1–C15. Sensitive: C6 goal content (possible health data). |
| Sources | Only the user, through the mobile app. No third-party data, no enrichment. |
| Recipients | Hosting provider (PM's own option, to be named — O-01), 1Password (holds the KEK only, no personal data — ADR-0013), SMTP relay operator (addresses + one-time links; to be named — O-02). No other recipients; no sale, no advertising, no analytics. |
| Transfers | None outside CH/EU planned by design; a Gmail/Google Workspace SMTP relay would make Google (USA) a processor for email addresses (R-9, O-02). |
| Retention | Account lifetime for content; 7 d unverified accounts; 30 d deactivated accounts (Q-11); 90 d audit; 24 h idempotency; 30 d backups; 35 d tombstones; 24 h rate-limit state (`data-inventory.md` §3). |
| Technology | TypeScript/Fastify API, PostgreSQL, per-user envelope encryption (XChaCha20-Poly1305, DEKs wrapped by a KEK from a self-hosted 1Password Connect server), Argon2id, opaque rotating tokens, RLS. |
| Scale | Consumer app; design target 10⁴–10⁵ users in year 1 (assumption for sizing only). |

### Data flow summary

1. User registers (email, password, timezone/locale, policy version) → account + per-user DEK created → verification
   email via outbox → provider.
2. User grants explicit consent for goal content in the app (unticked checkbox, versioned text) → stored.
3. User creates achievements/quests, records check-ins → content encrypted with the user's DEK before storage;
   engine computes progress/XP/streaks from decrypted values in memory per request.
4. User may export everything (JSON; a sign-in or re-authentication within the last 10 minutes, at most 2 per
   24 hours, audited), revoke sessions, withdraw consent (content deleted), delete the account (deactivated at
   once; hard delete + DEK destroyed after a 30-day reactivation window).

## 3. Necessity and proportionality

| Question | Assessment |
|----------|-----------|
| Is each data element necessary? | Email: account recovery and verification (no username alternative chosen because recovery would be impossible). Password: authentication. Timezone: correctness of local dates/streaks. Locale: email language. Nickname: optional. Goal content: the product itself. Audit/rate-limit data: security, minimised (truncated/hashed IPs). Passkeys and TOTP (M5, optional, chosen by the user): stronger sign-in; stored minimally — a passkey's public key, counter, backup state, transports and an optional name (encrypted), the TOTP secret encrypted, recovery codes and one-time challenges only as digests, and each session's sign-in method; no biometric data ever reaches the service (the device checks it). |
| Could the purpose be achieved with less data? | Considered: no email (device-only accounts) — rejected because of recovery and multi-device needs, but **end-to-end encryption** is evaluated for v2 (threat model §2). No analytics or crash reporters by design. |
| Lawfulness | Contract (service), explicit consent for potentially sensitive content, legitimate interest for security-only processing, legal obligation for consent proof. |
| Transparency | Privacy policy in the app and consent text at the point of collection (English drafts since 2026-11-25: `privacy-policy.md` and `consent-text.md`, Q-62; to be approved by the PM); the export shows exactly what is stored. |
| Data-subject rights | Access, portability, rectification, erasure and the withdrawal of consent are exercisable in the app without manual processing (`data-inventory.md` §5) — except by a user locked out after losing the authenticator with no recovery code left, whose erasure needs a request to the controller (Q-52, R-17). An objection goes to the controller by request, and no operation of the API serves an objection or a restriction as such (O-16; whether the withdrawal of consent answers a request for restriction is for the expert). Single items have limits by design: a completed achievement is read-only and cannot be deleted on its own, and a check-in is final after its day (R-ACH-07, Q-17, Q-36), so correcting or erasing one means withdrawing the consent, deleting the account or a request to the controller — for the expert (review package, question 9); how requests to the controller are handled is open (O-16). |
| Processors | Each requires a DPA, CH/EU location, PM approval and an entry in `processors.md`. |
| International transfers | Avoided by design (Q-01…Q-03). |

## 4. Risks to the rights and freedoms of data subjects

Scale: Likelihood (L) and Severity (S) 1–4; Risk = L × S (≤ 4 low, 5–8 medium, ≥ 9 high).

| ID | Risk | L | S | Inherent | Measures (refs) | Residual |
|----|------|---|---|----------|----------------|----------|
| R-1 | Breach of the database or backups exposes goal content/emails (discrimination, embarrassment, blackmail) | 2 | 4 | 8 medium | Per-user envelope encryption, encrypted email + blind index, hashed tokens, Argon2id, RLS, private DB, encrypted disks/backups, 30-day backup expiry; since M5 TOTP secrets encrypted, recovery codes and challenges as digests, passkeys hold only public keys (R-ENC-*, threat model I-01, I-18, I-24); since M6 the KEK and the blind-index key can be rotated — every data key re-wrapped, every address indexed again (ADR-0020, `docs/runbooks/key-rotation.md`) — a breach-notification runbook (`docs/runbooks/breach.md`), and a signed-in ZAP API scan, passive and active, found no high alert (Q-58–Q-60) | 1 × 4 = **4 low** |
| R-2 | Account takeover (credential stuffing, token theft) gives an attacker read/write access to a user's goals | 3 | 3 | 9 high | Argon2id, breach list, rate limits with backoff, no enumeration by the answers' status or body (answer times still differ: O-21, open), rotating refresh tokens with reuse detection, 15-min access tokens, session list/revocation, re-auth for sensitive actions, audit events; since M5 phishing-resistant passkeys and optional TOTP with single-use recovery codes, kept through a password reset, re-auth by a code or a passkey, every change of the sign-in methods told to the owner (R-AUTH-*, S-01…S-09, S-13…S-19, ADR-0019) | 1 × 3 = **3 low** |
| R-3 | Compromise of the application server (RCE, leaked runtime credentials) → decryption of user data | 1 | 4 | 4 low | Minimal non-root read-only container, SAST/dependency/container scanning, no secrets in images, 1Password Connect access logging, alerting (RR-1). **Updated 2026-10-22:** the KEK is loaded into process memory from a self-hosted 1Password Connect server (PM decision Q-02, ADR-0013), so a compromised process can decrypt all users, not only active ones; accepted by the PM, Connect server kept private; since M6 the KEK rotates with a new 1Password item and a new Connect token, every data key re-wrapped (`docs/runbooks/key-rotation.md`, rehearsed in the e2e suite) | 1 × 4 = **4 low** (E2E for v2) |
| R-4 | Processing health-related content without a valid legal basis | 2 | 3 | 6 medium | Explicit, unticked, versioned consent before any content is stored; withdrawal deletes content; consent proof retained; content guard on create endpoints (R-PRIV-04, E-10) | 1 × 3 = **3 low** |
| R-5 | Inference from plaintext metadata (counts, check-in dates, statuses, habit cadence, ranks) | 2 | 2 | 4 low | Only structural fields are plaintext; no categories/labels in plaintext; `target_date` encrypted (Q-24) | 2 × 1 = **2 low** |
| R-6 | Excessive retention (data kept after deletion, stale tokens, logs) | 2 | 3 | 6 medium | Cascading hard delete, crypto-shredding, retention jobs with tests, data-inventory guard test, tombstone replay after restores (R-PRIV-06/07/08). M4: the hourly hard delete removes every row of the account — audit events included — and its wrapped key, and writes the tombstone in the same transaction; tested: after the hard delete no row of the account is left, in the account's own table or in any table that has a `user_id`, the tombstone aside, for an account that the test requires to have had rows in 11 tables; it does not require a row in `passkeys`, `totp_secrets`, `recovery_codes`, `gambles`, `badges` or `goal_evaluations`, so its assertions do not show that rows of those six are deleted (`integration/account-deletion.test.ts`) — and the inventory guard asserts through the foreign keys that every table with a user relation is deleted with the account (`privacy/data-inventory-guard.test.ts`); bounded batches, so a backlog is worked off over the following hours, not skipped | 1 × 2 = **2 low** |
| R-7 | Processor incident (SMTP relay breach exposes addresses; hosting provider access) | 2 | 3 | 6 medium | Processors under DPA (CH/EU preferred; R-9 for a US relay), minimal data shared (addresses + one-time links; no content), short-lived links, relay retention minimised | 1 × 3 = **3 low** |
| R-8 | Loss or corruption of user data (availability/integrity) | 2 | 2 | 4 low | Managed PostgreSQL with backups/PITR, AEAD integrity, restore drills (M6: rehearsed and automated on the local stack, `docs/runbooks/restore.md`; on staging after O-01; since Q-57 the replay re-applies what users changed after the restore point — deletion requests, consent withdrawals, passwords, addresses, sign-in methods — and ends every session, while data created after it stays lost), idempotent retries, optimistic concurrency | 1 × 2 = **2 low** |
| R-9 | Foreign-government access or transfer outside CH/EU (US CLOUD Act if a US provider hosts the service, or if Gmail/Google Workspace is the SMTP relay) | depends on O-01/O-02 | 3 | – | Prefer Swiss/EU-headquartered providers; a US SMTP relay receives only email addresses and one-time links (no goal content); on a US host, goal content stays encrypted with a KEK held in 1Password, outside the host | **to be assessed once O-01 and O-02 are named** |
| R-10 | Insider access by operators/developers | 1 | 4 | 4 low | No admin endpoints, encrypted content, no production data in dev/test, provider access logging, least-privilege roles | 1 × 3 = **3 low** |
| R-11 | Exposure through the user's own device (shared phone, backups of the device, screenshots) | 2 | 3 | 6 medium | `Cache-Control: no-store`, short tokens, `is_private` hint for the app, `docs/client-security.md` (Keychain/Keystore, no content in notifications) — device security is largely outside backend control | 2 × 2 = **4 low** |
| R-12 | Children using the app and providing sensitive goals without valid consent | 2 | 3 | 6 medium | Minimum age **13**, self-declared at registration (`age_confirmed`, R-AUTH-11, Q-23); no date of birth collected (minimisation); parental consent handled by the terms (O-04). Self-declaration can be bypassed, and in EU member states whose age of digital consent is 14–16 (GDPR Art. 8) a 13–15-year-old's own consent may not be valid without a parent — DP-expert review required | 2 × 3 = **6 medium** (until the DP-expert review) |
| R-13 | Function creep (later use of content for analytics, recommendations, training) | 2 | 3 | 6 medium | Purpose limitation written into the inventory; any new purpose needs a new consent version and DPIA update; no analytics SDKs | 1 × 3 = **3 low** |
| R-14 | Re-identification or interception of export files | 1 | 3 | 3 low | Re-auth, rate limiting, audit, `no-store`; the app should store exports only where the user chooses. M4: a sign-in or re-authentication within the last 10 minutes — by password, with a code when TOTP is on, or by passkey (R-AUTH-06) — at most 2 exports in any 24 hours (rolling), each audited, served as an attachment with `no-store`; only the requester's rows (`security/export.test.ts`); app guidance in `client-security.md` | 1 × 3 = **3 low** |
| R-15 | **Gambling-like mechanics** (double-or-nothing XP stakes, steep rank multipliers) may encourage compulsive behaviour, especially for users aged 13–15 (Q-23) | 2 | 2 | 4 low | XP only — no money, no purchases, no real-world value in v1; no chance element (the outcome depends only on the user finishing their own achievement); one pending gamble per user at a time; a loss removes at most the XP above the current level's threshold, so a level is never lost; a win pays at most the achievement's required XP and nothing within 7 days of the achievement's creation (Q-31); no cancel/re-roll loops. **Product review by the PM on 2026-10-29 (O-05 → Q-32): gambles stay available to all users ≥ 13 with these safeguards.** If a reward currency/coupons arrive in v2, this risk must be re-assessed with legal input (gambling law). | 2 × 1 = **2 low** |
| R-16 | **Deactivated accounts retained 30 days** (Q-11) keeps data longer than an immediate deletion would | 1 | 2 | 2 low | All sessions revoked, account unusable, encrypted at rest, hard-deleted automatically with tombstone; user informed of the deadline. M4: every emailed link void as well; no endpoint accepts the account but a sign-in — the password login, with its second step when TOTP is on, and since M5 the passkey sign-in (Q-52) — and the completed password reset, each of which reactivates it; to a caller who has neither its credentials nor a link sent to its address no answer reveals the account by its status or body, while the time an answer takes can tell that an address has an account, pending deletion or not (O-21, open: measured for active accounts; forgot-password does the same work for an account pending deletion, which is read from the code); no email caused after the request but the deletion notice, a reset link the owner asks for and an incident notice (Q-61), while notices queued before the request still reach the owner (A-22, Q-46). A deletion by someone who knew the password is told to the owner, who can take the account back by resetting the password within the 30 days (Q-48) | 1 × 2 = **2 low** |
| R-17 | **Locked out after losing the authenticator** with TOTP on and no recovery code left: the user loses access to their data and cannot exercise their rights in the app | 1 | 3 | 3 low | TOTP is optional; 10 recovery codes shown once at confirmation, which the app urges the user to keep; `GET /me` shows how many are left, so the app can suggest new ones; a passkey is another way in; no support path around the second factor, which would be the weaker door; erasure then on a request to the controller, handled by hand (Q-52, threat model RR-6) | 1 × 3 = **3 low** |

## 5. Measures summary (mapped to requirements)

- Encryption at rest per user with DEKs wrapped by a KEK from 1Password Connect; TLS in transit (R-ENC-*, R-TLS-*).
- Strong authentication and session management (R-AUTH-*), with optional passkeys and TOTP since M5 (ADR-0019),
  deny-by-default authorization with per-endpoint ownership tests (R-AUTHZ-*).
- Minimisation and retention automation (R-PRIV-01/07), guard test (R-PRIV-08).
- Rights handling in-app (R-PRIV-05/06, consent withdrawal) — built and tested in M4.
- No third parties beyond approved processors (R-PRIV-02/03).
- Secure development: TDD, SAST, dependency and container scanning, secret scanning, SBOM (R-SUP-*).
- Logging without personal data, audit trail with minimal data (R-LOG-*).

## 6. Consultation

| Who | When | Status |
|-----|------|--------|
| PM (controller representative) | each milestone report | ongoing |
| Data-protection expert / DPO | before launch (M6 review package, `docs/privacy/review-package.md`: this DPIA, data inventory, threat model, processors, runbooks, test evidence; since 2026-11-25 the English drafts of the privacy policy and the consent text, Q-62) | package ready 2026-11-05, drafts added 2026-11-25 |
| Users | consent text and privacy policy usability test with the app team | planned (app team) |

## 7. Open items

| # | Item | Owner |
|---|------|-------|
| 1 | Name the hosting option (O-01) and the SMTP relay operator (O-02) → complete R-9 and `processors.md` (KEK source decided: 1Password Connect, Q-02) | PM |
| 2 | Minimum age decided (13, self-declared, Q-23); DP-expert review of R-12; product review of gambling-like mechanics for 13–15-year-olds done by the PM on 2026-10-29 (R-15, Q-32), part of the M6 review package | DP expert |
| 3 | Consent text and version scheme (`YYYY-MM-DD`) and privacy policy text: English drafts of both since 2026-11-25 (`consent-text.md` with the version rule in §6, `privacy-policy.md`; Q-62), to be approved, then translated (O-04) | PM / legal |
| 4 | Encrypt `target_date` (R-5) — decided by the PM: yes (Q-24) | done |
| 5 | Controller identity and contact for the privacy policy | PM |
| 6 | Breach-notification runbook (FADP Art. 24: notify FDPIC "as soon as possible"; GDPR Art. 33: 72 h): written in M6, `docs/runbooks/breach.md`; its legal statements and the question of an EU representative (GDPR Art. 27) for the DP expert. How to inform many users at once: decided by the PM (Q-61) and built on 2026-11-19 — the incident notice, one email per account in its language (ADR-0021, breach runbook §7) | lead engineer → DP expert |
| 7 | Recovering an account deleted by someone who knew the password: decided by the PM on 2026-11-02 — a password reset within the 30 days reactivates it (Q-48, O-12) | done |
| 8 | Privacy policy: describe passkeys, TOTP and recovery codes, and that losing the authenticator with no code left locks the account (R-17, Q-52): drafted in `privacy-policy.md` §10 (2026-11-25) | PM / legal |
| 9 | A newer version of the consent text or of the policy cannot be recorded for an existing account: a second grant answers `409`, and withdrawing first deletes the goal content. R-13's measure — a new purpose needs a new consent version — depends on it (O-15) | PM |
| 10 | Requests the app cannot serve — an objection, the erasure of an account that is locked out or belongs to a child under 13, the correction or erasure of a single item the app keeps final — have no procedure (O-16; review package, question 9) | PM → DP expert |

## 8. Sign-off

| Role | Name | Date | Decision |
|------|------|------|----------|
| PM | | | |
| Data-protection expert | | | |
