# Review package for the data-protection expert (M6)

Status: 2026-11-25 (first issued on 2026-11-05). Since 2026-11-25 with English drafts of the privacy policy and the
consent text, written by engineering (Q-62) and not yet approved by the PM. On 2026-12-09 the DPIA, the data
inventory and the policy draft were corrected against the code, and §2 and §3 of this package with them: what
the documents say changed, not what the service does. Still missing: the controller's identity, the approved
texts with their translations, and the terms of use (O-04, DPIA open items 3 and 5). Questline has not launched:
no real personal data has been processed.

## 1. Questline in brief

A goal-tracking app (iOS and Android) with this backend: users set achievements, break them into quests and record
check-ins; XP, levels, streaks and ranks reward progress. The controller is Swiss; the app is offered in German,
French, Italian and English to people aged 13 or older in Switzerland and the EU, so both the FADP and the GDPR apply
(requirements §4). Goals may reveal health data. No analytics, no advertising, no third-party SDKs (R-PRIV-02).

## 2. The documents

| Document | What it holds | Status |
|----------|---------------|--------|
| `docs/privacy/dpia.md` | The DPIA: necessity, the processing, risks R-1 to R-17 with measures and residual risk, open items | v0.8 (2026-12-09) |
| `docs/privacy/privacy-policy.md` | The privacy policy in English, with what the PM and the expert still have to fill in or settle, the source of each statement, and what drafting it brought up | draft v0.1, not approved |
| `docs/privacy/consent-text.md` | The consent text for goal content in English: the question, the privacy summary and the withdrawal dialog; how it is recorded; the version rule; a check against the conditions for a valid consent | draft v0.1, not approved |
| `docs/privacy/data-inventory.md`, `data-inventory.yaml` | Every data category (C1–C15): purpose, legal basis, retention, export and deletion; a test fails when a table or column holding user data is missing from it | v2, reviewed in M6, corrected against the code on 2026-12-09 |
| `docs/privacy/processors.md` | Four entries: 1Password (holds the key-encryption key, no personal data), the SMTP relay, the hosting provider, and Cloudflare for DNS only (its scope still to be confirmed) | host and relay not yet named (O-01, O-02) |
| `docs/security/threat-model.md` | STRIDE threats, each with its mitigation; the Test column names the tests for it or says why there is none, and `test/security/traceability.test.ts` fails when a threat has neither a test whose title carries its ID nor an entry with its reason in the list of that test (four threats today: R-03, I-20, I-21, D-12) — it reads the titles and cannot tell whether a test proves its threat; accepted residual risks RR-1 to RR-8, of which RR-5 is put to the PM again as O-27 | corrected against the code on 2026-12-08 |
| `docs/runbooks/breach.md` | Breach notification to the FDPIC and the EU authorities, and to the people concerned | new in M6 |
| `docs/runbooks/restore.md` | Restoring a backup, then deleting again what users deleted and re-applying what they changed since (Q-13, Q-57) | M6, rehearsed |
| `docs/runbooks/key-rotation.md` | Rotating the key-encryption key and the blind-index key | M6, rehearsed |
| `docs/runbooks/operations.md` | Running the service: processes, releases, what to watch, background jobs | M6 |
| `docs/requirements.md` §4 and §6 | The privacy requirements and every product decision with its date | current |
| `docs/client-security.md` | What the apps must do: secure storage, no content in notifications | M4 |
| `docs/architecture.md`, `docs/DECISIONS.md` | How the data flows and is protected; the architecture decisions | current |
| The API reference (`npm run docs:api`; a CI artifact of every commit) | Every operation of the API, including export, consent and deletion | current |

## 3. The evidence

- **Automated tests on every change**: 2 580 tests in 154 files (unit, integration, contract, security), 98.81 %
  of statements and 96.63 % of branches covered (the run of 2026-12-08); mutation testing of the domain,
  cryptography and passkey code (`platform/crypto`: every mutant detected).
- **Privacy in particular**: the inventory guard (`test/privacy/data-inventory-guard.test.ts`); no address, nickname,
  device label, password, token or goal content readable in any table (`test/integration/encryption-at-rest.test.ts`);
  the hard delete of an account: no row of it is left, in the account's own table or in any table that has a
  `user_id`, the tombstone aside, for an account that the test requires to have had rows in 11 tables
  (`test/integration/account-deletion.test.ts`), which does not require a row in `passkeys`, `totp_secrets`,
  `recovery_codes`, `gambles`, `badges` or `goal_evaluations`, so that its assertions do not show that rows of
  those six are deleted, while the inventory guard asserts through the foreign keys that every table with a user
  relation is deleted with the account; the export (`test/privacy/export.test.ts`,
  `test/security/export.test.ts`); consent and its withdrawal (`test/integration/consents.test.ts`,
  `test/security/consent.test.ts`); the log lines that the tests under `test/` make the code write in a run of
  `npm test` are captured and searched after the last test, and the run fails if one holds a token, an email
  address or a value that the run used (`test/helpers/log-capture.ts`, `test/security/log-capture.test.ts`;
  `test/security/log-leakage.test.ts` for the request line itself; R-LOG-02). Outside that search, among other
  limits (`docs/test-strategy.md` §3): the unit tests in `src/`, the smoke test of the built image, which searches
  its containers' logs itself, and values shorter than eight characters or in an encoded form.
- **Drills in the built image on every CI run** (`test/e2e/smoke.test.ts`): a restore with the replay, a KEK rotation
  and a blind-index key rotation; since 2026-11-19 also the notice that tells every account of an incident (breach
  runbook §7).
- **Load test and DAST** (2026-11-05, local stack): the limits per user, per client and on wrong passwords hold
  under bursts, and ordinary use meets none; a
  ZAP API scan, passive and active and signed in, reached every operation, raised no high alert and caused no server
  error. Its one low warning is by design: the export shows the user their own truncated network prefix.
- **Supply chain in CI**: static analysis (Semgrep), vulnerable dependencies (osv-scanner), the container image
  (Trivy, with SBOMs), secrets in the history (gitleaks).

## 4. Questions for the expert

1. **Minimum age 13, self-declared** (DPIA R-12, open item 2): is the consent of 13- to 15-year-olds valid where an
   EU member state sets the age of digital consent higher (GDPR Art. 8)? What should the terms say?
2. **Gambling-like mechanics** (R-15): XP stakes without money or chance; the PM's product review (Q-32) keeps them
   for every user aged 13 or older. Acceptable for minors?
3. **Goal content as possible health data** (R-4): explicit, unticked, versioned consent before any content is
   stored, withdrawal deletes the content (R-PRIV-04). Enough under GDPR Art. 9(2)(a) and FADP Art. 6 para. 7?
4. **Erasure** (R-6, R-16): an account is deactivated at once and hard-deleted after 30 days (Q-11), with its data
   key (crypto-shredding); backups expire after 30 days, and after a restore the replay deletes again every account
   deleted since (Q-13, Q-57). Enough for GDPR Art. 17 and FADP Art. 32?
5. **Breach notification** (`docs/runbooks/breach.md`): are its legal statements right? Without an EU establishment,
   is an EU representative needed (GDPR Art. 27), and which authorities must be notified? Does a leaked database
   without keys — pseudonymous activity data and ciphertext — need an EU notification?
6. **Retention** (data inventory §3): audit events 90 days, tombstones 35 days, dead letters 7 days, unverified
   accounts 7 days. Appropriate?
7. **Processors** (R-7, R-9): once the PM names the host and the SMTP relay; a US relay would receive addresses
   and one-time links only.
8. **Passkeys and two-step sign-in** (R-17, open item 8): an account whose owner loses every authenticator and
   recovery code stays locked; how should the privacy policy describe it? The draft's answer: `privacy-policy.md` §10.
9. **Correcting and erasing single items** (`privacy-policy.md` §8 and note C1): a completed achievement is read-only
   and cannot be deleted on its own, and a check-in is final after its day (R-ACH-07, Q-36) — both keep XP, ranks and
   gambles honest. Everything can still be erased together, by withdrawing the consent or deleting the account. Is
   that enough for GDPR Art. 16 and 17 and FADP Art. 32? What must the controller do with a request to correct one
   such item, and with the other requests the app cannot serve (O-16)?
10. **The consent text** (`consent-text.md`): is the statement "Store my goals – they may include health information
    – so the app can work" explicit enough for storing the goals and for working out progress from them? Must the
    first screen name the legal entity? At sign-up, should the app say that the user accepts the privacy policy, or
    only point to it (§4)? And when the consent text changes in meaning, how must existing users be asked again
    (O-15)?
11. **A data protection officer**: possible health data of many people — does the GDPR require one here
    (Art. 37(1)(c))?

## 5. Not in this package

- The approved privacy policy and consent texts in the four languages, and the controller's identity (O-04; DPIA
  open items 3 and 5): the English drafts are in §2.
- The terms of use: not written, and nobody is charged with them yet (O-04).
- The host and the SMTP relay (O-01, O-02), and so the staging deployment and its tests.