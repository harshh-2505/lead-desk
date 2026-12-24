# Lead Desk incident report

All six reports were investigated against Lead Desk 1.4.0 (5f0bd3d). The evidence below comes from local tests with SQLite and the supplied outbox. I did not access live users, logs, Lambda or an email provider.

## Investigation log

| Step | Action | Reason and outcome |
|---|---|---|
| 1 | Read the brief, cloned the upstream history, checked the README, scripts and installed dependencies. | Establish the application contract and deployment assumptions before changing code. The local runtime was Node 22.14.0 on Windows. I discarded incidental lockfile changes from npm install. |
| 2 | Ran npm test, then node --test. | The original command treated the test directory as a module and failed with MODULE_NOT_FOUND. Built-in discovery ran the four original tests and loaded the helper file. Commit b09f399 changes only the script. |
| 3 | Traced form, dashboard and list requests through Express to SQLite. Compared schema defaults, seed inserts, role comments, migrations and the async mailer. | Separate what the UI displays from what the database stores. The old suite passed despite all six reports. |
| 4 | Added HTTP and migration tests in test/incidents.test.js before editing application code. | Commit 8543ca2 reproduced eight failures, including three distinct data access paths. Each test creates its own database and uses deterministic data. |
| 5 | Fixed date handling and stats, then list queries and access rules, then notes, then submissions. Ran npm test after each group. | Failure counts went from 8 to 6 to 2 to 1 to 0. This isolates the effect of each commit. A ninth regression test checks upgrading historical duplicates. |
| 6 | Seeded a new database, repeated migration, inspected stored content, built the web app and repeated the suite with three host time zones. | Exercise fresh installs as well as upgrades and catch assumptions about the host. Results and reproduction steps follow below. |

## 1. Missing leads in the morning digest

**Evidence.** SQLite stores ISO UTC strings. In server/lib/digest.js the old start had no offset, while the end used +05:30. A region name does not set the JavaScript process time zone. For the 09:00 IST run on 1 January 2026, I inserted four UTC timestamps.

| UTC instant | Local time in India | Expected |
|---|---|---|
| Dec 30 18:29:59.999 | Dec 30 23:59:59.999 | Exclude |
| Dec 30 18:30:00.000 | Dec 31 00:00:00.000 | Include |
| Dec 31 18:29:59.999 | Dec 31 23:59:59.999 | Include |
| Dec 31 18:30:00.000 | Jan 1 00:00:00.000 | Exclude |

**Diagnosis.** The UTC reproduction returned only row 3. It skipped the first 5½ hours of the Indian day. The late-evening row itself was present. The report points to a date-boundary defect, but this reproduction does not establish a separate late-evening loss. If that persists, compare the affected UTC timestamps with the actual scheduler invocation and database commit times.

**Change and proof (a9725ef).** Compute the Indian date with the fixed IST offset, parse midnight with explicit +05:30 and use the next midnight as an exclusive end. Adjacent days cannot share a row. The digest test forces UTC, checks IDs 2 and 3 and checks the outbox summary. The DB comparisons rely on the application's normalized ISO UTC format.

## 2. Dashboard counter resets

**Evidence.** I inserted a lead directly into the shared data store, simulating a write outside this app instance. The endpoint returned 0 instead of 1. Each createApp closure started at zero. Different workers could disagree, a restart discarded the count and the old reset ran only on a new submission.

**Change and proof (a9725ef).** Count persisted rows on every stats request using the same IST bounds as the digest, shifted to today. Migration 004 indexes created_at so the query can use a range without converting each stored timestamp. The POST route uses the injected clock for creation so writes and reads agree. The test expects counts 1, 0, 1, 0 across a preexisting row, midnight, an API submission and another idle midnight. The metric remains global as in the original dashboard.

## 3. Slow lead list

**Evidence.** Instrumented SQLite get and all executions during one authenticated request. With 400 leads and 200 assigned owners the original route executed 1 user lookup + 1 list + 200 owner lookups + 400 note counts = 602 statements. At the README's approximate 10 ms per sequential round trip, that implies about 6.02 seconds in round trips alone. This is an estimate, not measured production latency.

**Change and proof (9b35971).** Join users and notes once, group by lead ID and count non-null note IDs. LEFT JOIN keeps unassigned leads and leads with no notes. Counting all rows would incorrectly report one note for an unmatched join. Migration 005 indexes notes.lead_id. The same request now executes two statements including authentication, returns all 400 leads and preserves the owner name, null owner, two-note and zero-note cases. Sorting remains newest first. Large responses still have serialization and transfer costs.

## 4. Cross-team visibility

**Evidence.** Compared the policy in server/lib/access.js with its SQL. Managers took the admin branch. Detail and add-note handlers fetched by ID alone. Separately, the scheduler returned full records to callers even though Dashboard.jsx uses only date and count.

**Change and proof (9b35971).** Apply one parameterized scope to the list and both ID lookups. Use the same 404 for missing and inaccessible rows. Return only summary metadata from the endpoint while keeping the full email for the configured sales head.

| Role in fixture | Expected visible IDs |
|---|---|
| Sales manager | 1, 2, 3 |
| Sales member assigned lead 2 | 2 and unassigned 3 |
| Accounts manager | 4 |
| Admin | All teams |

The tests exercise both manager directions, member filtering, denial of cross-team reads and writes, successful in-team note creation and the digest response shape. The existing admin path stays unrestricted. The README's selectable x-user-id is a demo identity mechanism. Production would need trusted authentication and a protected scheduler trigger. This patch does not implement either system.

## 5. Empty note text

**Evidence.** Replayed migrations 001 and 002 in a temporary directory, inserted notes, then ran 003. The new column starts NULL. The old update selected only non-NULL content, so no historical text was copied. The API reads content. The seed script also wrote only body after migrations finished.

**Change and proof (ba7ccad).** Leave applied migrations untouched. Migration 006 copies body only where content IS NULL. This preserves edits and deliberately empty strings. The seed script now writes both columns like the note endpoint because body is still required. The upgrade test recovers “legacy”, retains “edited” and verifies a second migration run does nothing. All 399 notes from a fresh seed contained content.

## 6. Duplicate leads and thank-you messages

**Evidence.** The form already kept a UUID until success. The route awaited mail before an unconditional insert. Concurrent requests could each send mail, and even a later retry could insert again. A button guard alone cannot coordinate different workers.

**Change and proof (00e6219).**

1. Migration 007 retains the lowest lead ID for each existing key. It archives displaced key-to-lead mappings in legacy_submission_ids and clears only those duplicate keys. This permits a unique index without deleting leads or orphaning notes. Review legacy duplicates before any manual merge.
2. Insert with ON CONFLICT(submission_id) DO NOTHING before awaiting mail. SQLite chooses a single winner across connections. Only that request sends and returns 201. Replays return 200 with the existing ID. Missing keys remain supported as independent enquiries. Empty or non-string keys are rejected.
3. Disable Send during submission. Keep the UUID for a retry and rotate it on success. The database remains authoritative.
4. Three concurrent requests and one later retry now yield one ID, one row and one outbox entry. A different key and two unkeyed requests create three more receipts. A separate upgrade test checks the archive, preserved note, unique constraint and foreign keys.

**Limit.** The key identifies one logical request. Reusing it with changed fields returns the original ID. A crash or provider failure after insertion can leave the lead without mail. A retry will not resend. Guaranteed recovery would require a durable delivery queue and provider-side idempotency. The assignment's local outbox simulates successful delivery only.

## Reproduce and deploy

Use Node 22.13 or later. Run from the repository root. Use a fresh local database for the seed command.

```sh
npm install
npm test
npm run seed
npm run migrate
npm run build
```

Local checks passed with 14 runner entries (4 original tests, 9 new tests and the helper module), zero failures under UTC, Asia/Kolkata and America/Los_Angeles. The digest case explicitly selects UTC in each run. The fresh seed produced 5 users and 400 leads. The second migrate reported nothing to apply. Vite built successfully. Node reported its experimental SQLite warning and Vite warned that the output directory is outside the web root.

To inspect the failing suite without changing the working tree, make a separate checkout and run the following from the current repository.

```sh
git worktree add --detach ../lead-desk-before 8543ca2
cd ../lead-desk-before
npm ci
npm test
```

Expect eight failures there. Return to the fixed checkout for normal use. For an existing database, back it up and rehearse the upgrade on a copy. Pause writes, run npm run migrate once, deploy all API workers and the web build together, then resume writes. Do not seed a live database. Check PRAGMA foreign_key_check, the archive and the count of NULL note content. If rollback is needed, restore the matching application and database backup together before reopening writes. The previous API sends mail before insert and cannot safely handle the new uniqueness constraint.
