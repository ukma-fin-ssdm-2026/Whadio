# Test Plan

**Test planner:** Andrii

**Baseline:** `main` at `69d178d`, October 2026

**Builds on:** [Testing Strategy](../testing/testing-strategy.md) (levels, coverage gate, merge and release gates)

This plan states when the recording-to-notes path of Whadio counts as verified.

**Scope.** In scope: sign-in, operator-issued registration links and their completion through the API, uploading a recording, the processing pipeline from the queued job to
the stored transcript and notes, access to restricted meetings over every content path, the audit
log, exports, job monitoring, reading results in the web app, and local recovery of completed
extension recordings. Not tested here: features with no API yet (self-service email registration
and emailed password-reset requests in US-001 and
US-020; a workspace's own model provider, US-008; server load and model usage on the admin dashboard, US-019 Test-03); screens the web app
does not have yet (registration, shares, the glossary), so those are tested through the API;
the user-action limit of NFR-005 outside the folder and meeting Undo flows mapped below is not
measured; live capture in Google Meet
(US-003 Test-01 through Test-04, NFR-004); recognition quality scores (WER needs a reference corpus we do not have); real
models or paid services in CI.

**Exit criteria.** Every row marked CI passes in its suite on `main`, with a link to the run.
Backend tests run in `uv run task test:cov` and meet the strategy's 85% line and branch coverage
thresholds. Tests pass consistently. Every row marked GPU machine has a recorded run in
[Results](#results) at a stated commit. No defect labelled Blocking is open against a row.

**Risks, most expensive first.** (1) A restricted meeting's content reaches someone outside its
audience. (2) Someone gets in without valid credentials, or a revoked MCP key or ended session
still works. (3) A meeting is lost, processed twice or stuck in `processing` after a worker fails.
(4) An auditable change leaves no record, or a record carries meeting content. (5) Invalid input
reaches the workers. (6) Meeting lists get slow. The table follows this order, then covers the
other built features story by story, and ends with the checks that need the real models.

## Test cases

One row is one test case. Requirements are the user stories and NFRs in
[`rtm.md`](../requirements/rtm.md), with the story's `Test-NN` case where one matches. Unit rows
appear only where they guard a risk above; the strategy's coverage gate keeps the rest of the unit
suite broad.

Most pipeline cases come in pairs: CI checks the wiring with stub models (states, retries,
refusals, nothing lost), and the GPU machine checks what only the real models decide (language,
speakers, preset sections, time). A pass in one never stands in for the other.

| ID | Component / function | Level | Type | Expected result / acceptance criterion | Owner | Requirement | Runs in / status |
|---|---|---|---|---|---|---|---|
| TC-ACL-01 | Access Policy: reading a restricted meeting | Unit | Negative | A member without a grant is told the restricted meeting is missing, as if it did not exist. | Valeriia | US-015 (Test-01, Test-02), NFR-007 | CI, exists |
| TC-ACL-02 | Every path that returns meeting content | Integration | Negative | For a meeting restricted to its Owner, a member gets `404` and no content from the meeting, transcript, notes, both exports, the recording link and the transcript revisions; the meeting list, the MCP tools and other meetings' notes context omit it. Zero content on 100% of the paths (NFR-007, NFR-009). | Valeriia | US-015 (Test-02, Test-03), US-007 (Test-03), US-018 (Test-04), NFR-007, NFR-009 | CI, exists |
| TC-ACC-01 | Accounts: signing in | Integration | Negative | A wrong password and an unknown address are refused the same way and start no session; a session token is stored only as its hash. | Denys | US-001 (Test-02), NFR-012 | CI, exists |
| TC-ACC-02 | Sessions and MCP keys over HTTP | Integration | Negative | A wrong password gets `401 INVALID_CREDENTIALS`; a request without a session, with a signed-out cookie or with a revoked or expired MCP key is refused, and a signed-out visitor opening a meeting link gets `401` and none of its content; an MCP key is shown once and stored only as its hash. | Denys | US-001 (Test-02, Test-03), US-018 (Test-01, Test-03), NFR-012 | CI, exists |
| TC-ACC-03 | Accounts: operator-issued registration | Integration | Positive | The CLI issues a 24-hour link with only its token hash stored, and refuses an existing account with exit code 1 and an error on stderr. Completing a link through the API with a name, strong password and Terms acceptance atomically creates the account, personal workspace, Owner membership, default folder and browser session. The SPA completes an operator-issued link, sends the fragment token only in the request body, replaces any cached account data and opens the signed-in workspace view. Email delivery remains pending #188. | Valeriia | US-001 (Test-01 completion only, Test-08), NFR-012 | CI, exists |
| TC-ACC-04 | Accounts: registration link lifecycle | Unit, Integration | Negative | Unknown, wrong-token, expired, used and replaced links, and links whose address has since acquired an account, return the same `404 LINK_INVALID`. Expiry includes the exact 24-hour boundary; a link works just before it. The scheduler deletes expired pending registrations, preserves valid ones, and continues other jobs after a cleanup failure. Repeated cleanup is harmless. Reissue replaces the previous token case-insensitively. Concurrent redemption has one winner, and failure creating the default folder rolls back the account and restores the pending registration. | Valeriia | US-001 (Test-04, Test-08), NFR-012 | CI, exists |
| TC-ACC-05 | Accounts: registration validation | Unit, Integration | Negative | A weak password or Terms acceptance other than explicit true returns `422 VALIDATION_ERROR`; the offending field is named and the link remains unconsumed. The password schema publishes and enforces the 12-128 length bounds. Accepted passwords retain surrounding spaces, including at the bounds. The registration form refuses weak passwords and submission without Terms acceptance; validation errors appear beneath the relevant input. | Valeriia | US-001 (Test-09), NFR-012 | CI, exists |
| TC-ACC-06 | Accounts: instance admission mode | Unit, Integration | Negative | The default is invite-only. Public `GET /instance` reports the injected mode and application API version without reloading configuration. The composition root shares its cached web settings with startup validation. Unit tests cover both admission modes with and without SMTP: only verified mode without SMTP is refused. An isolated startup test checks that the guard is wired in without connecting to external services. Hiding registration controls in the SPA is not covered yet. | Valeriia | US-001 (Test-06 backend only) | CI, exists |
| TC-ACC-07 | Accounts: operator password reset | Integration | Positive | The CLI issues a one-hour link for an existing account, storing only its hash. API completion works in both modes, preserves password spaces, clears the cookie, ends every browser and extension session, preserves MCP keys and other accounts, and requires sign-in with the new password. The SPA submits the new password, clears cached account data and returns to sign-in with a confirmation. Emailed requests remain pending #189. | Valeriia | US-020 (Test-02, Test-07), FR-048, FR-049, NFR-012 | CI, exists |
| TC-ACC-08 | Accounts: reset link lifecycle | Integration | Negative | Unknown, wrong, expired, replaced and consumed links return 404 LINK_INVALID. Exact expiry is refused and just-before expiry works. Weak passwords yield a password field error without consuming the link. Rollback restores password, sessions and link. Concurrent redemption has one winner and a sign-in waiting for reset cannot use the old password. | Valeriia | US-020 (Test-03), FR-048, NFR-012 | CI, exists |
| TC-ACC-09 | Accounts: expired session cleanup | Unit, Integration | Negative | The scheduler deletes browser and extension sessions by its own clock once they expire, including the exact boundary, and preserves sessions that are still valid. Each run deletes in its own transaction and continues other jobs after a cleanup failure. Repeated cleanup is harmless. | Andrii | FR-003, US-001 | CI, exists |
| TC-ADM-01 | Admin & Monitoring: job monitoring | Integration | Negative | An administrator reads each job's state, waiting time and known failure reason, and nothing from a recording, transcript or notes; a workspace role grants no admin access, and a revoked administrator is refused at once. The `/admin` page shows the same to administrators only, with unknown waits, type/state/workspace URL filters, cursor paging, desktop comparison tables and phone cards, warning counts with explanations, per-page observation times, automatic refresh and session expiry, and hides all monitoring data after a refusal. | Valeriia | US-019 (Test-01, Test-02, Test-04) | CI, exists |
| TC-PIPE-01 | Processing pipeline, upload to notes | Integration | Positive | Real PostgreSQL, RabbitMQ and SeaweedFS, stub ASR and notes models: a recording uploaded while no worker runs stays `queued`; once the workers start, the meeting reaches `processed` and the API returns one transcript and one set of notes. | Andrii | US-004 (Test-01), US-005 (Test-02), US-006 (Test-02), NFR-014 | CI, planned |
| TC-PIPE-02 | Processing pipeline, notes provider failure | Integration | Negative | A provider that refuses the key or the request: the meeting ends `failed` with `provider_rejected`, the transcript stays readable, no further notes job is queued. A provider unavailable on every attempt: at most 5 attempts (`MAX_ATTEMPTS`), then `failed` with `provider_unavailable`. | Andrii | US-004 (Test-03), NFR-014 | CI, planned |
| TC-NFR-01 | Processing pipeline, worker crash | Integration | Negative | The ASR worker is killed after it reports `job_started`; after a restart the meeting reaches `processed` with exactly one transcript (NFR-014: 100% of received meetings stay stored, visible and processable). | Andrii | NFR-014, US-004 | CI, planned; also on the GPU machine |
| TC-PROC-01 | Processing: repeated results | Unit | Negative | A duplicate or late result of a finished job queues nothing more and leaves the meeting unchanged. | Denys | NFR-014, US-004 | CI, exists |
| TC-PROC-02 | Processing: retry limit | Unit | Negative | A retryable failure past the attempt limit fails the meeting with its reason; the job is not published again. | Denys | US-004 (Test-03) | CI, exists |
| TC-PROC-03 | Processing: the transcription job's state table | Unit | Negative | Each of the 25 state and event pairs in [Бонуси](#бонуси) leaves the job in the state the table names; an event the state does not accept changes nothing. | Andrii | US-004 (Test-03) | CI, exists |
| TC-PROC-04 | Processing: notices of a meeting's outcome | Unit | Positive | The uploader is notified once when the meeting is processed and once when its processing finally fails (a permanent failure, a retryable one at the attempt limit, a dead letter, a job that cannot be published); nobody is notified for a retry below the limit, a transcript still waiting for notes, a late result, an uploader who can no longer read the meeting, or a requested regeneration of the notes, whether it succeeds, fails or is dead-lettered. | Andrii | US-009 (Test-01, Test-03) | CI, exists |
| TC-PROC-05 | Processing notices in the outbox | Integration | Negative | A notice is reserved for its recipient as `processing_finished` or `processing_failed` with only the meeting's ID and name, and a repeated outcome is reserved once; the readers check follows the access policy, so a member left out of a restricted meeting and an outsider are refused, and passes on any failure but a missing meeting. A worker's result, handled through the production composition, commits the job, the meeting state and the notice together; a replay reserves nothing more. | Andrii | US-009 (Test-02), NFR-007 | CI, exists |
| TC-PROC-06 | Processing: recovering lost jobs | Unit, Integration | Negative | A `queued` job published longer than the unstarted limit ago is handed back to the publisher with one more attempt, and one published exactly at the limit is left; unpublished, running and finished jobs are left, and one pass hands back at most its batch, oldest first. A job that comes back with its attempts used is failed as `processing_timeout`, recorded as `stalled`, and its uploader is notified once. A `running` job is handed back with its attempts only once it is 1 µs past its type's limit, and a start reported again for it moves its start forward, never back, without an attempt. Fault injection over the real job table: a broker that loses every job and a worker that never answers both get the job published again, and a job lost on every publish fails its meeting with one notice after 5 rounds. A late result of a handed-back job is applied once, and a failure that finished before the current attempt started is dropped (one at the start still counts), so a handed-back attempt's late `timed_out` leaves its replacement to finish. The scheduler recovers jobs after retention and before mail delivery, and a database error in recovery is counted while the other jobs still run. | Andrii | NFR-014, US-004 (Test-03) | CI, exists |
| TC-REG-01 | Processing: regenerating notes | Unit, Integration | Positive, Negative | A member's request queues one notes job with the chosen preset, or the workspace's default, and the requester, shows the meeting as `processing`, counts the request and reports the configured provider; the job is written from the current transcript revision, edits included, even after the recording was deleted. It is refused, queuing nothing, without a transcript, with a notes job queued or running, at the limit or with a limit of 0, for a meeting the caller cannot read and for the built-in model; a request one below the limit, or for a meeting whose notes failed, is queued. Over HTTP it answers `202` with `Location`, `409` with each code, `422` for an unknown preset or field, `404` for a meeting the caller cannot read and `503` without a broker. A finished run makes the new notes current, keeps the earlier ones and audits the requester; a failed one saves no notes, keeps the previous ones current, audits nothing and leaves the meeting `failed` with the request counted. Two concurrent requests queue one job. | Andrii | US-010 (Test-01 to Test-04) | CI, exists |
| TC-MTG-02 | Meetings: accepting an upload | Integration | Positive | A supported file creates one `queued` meeting, a privately stored recording and one transcription job in the outbox; nothing is published inside the request. | Valeriia | US-004 (Test-01), NFR-014 | CI, exists |
| TC-NFR-04 | Core features during a processing outage | Integration | Positive | The API runs with no processing integration and no storage, which is how it sees a stopped worker, broker or LLM runtime. 20 requests go to each function NFR-015 names: sign-in, the workspace list, the meeting list, a processed meeting's transcript, and the sharing settings (its access and its shares). At least 95% of each function's requests succeed; any response but `2xx` counts as a failure. Recovery after the restart is TC-PIPE-01 and TC-NFR-01. | Andrii | NFR-015 | CI, exists |
| TC-AUD-01 | Audit: a change and its record | Unit | Positive | Renaming a meeting writes one audit event with the actor, the action and the meeting. | Denys | US-013, NFR-010 | CI, exists |
| TC-AUD-02 | Audit: every NFR-010 change the API offers | Integration | Positive | Meeting creation, renames, moves, deletions and evictions, transcript edits and speaker renames, notes regeneration, restrictions and grants, shares, share-request decisions, member role changes and removals, workspace deletion and MCP key changes each write exactly one record (actor, action type, target, time) in the same transaction, which a failed write rolls back; `details` holds no transcript, notes or recording content. Joining through an invitation is audited under TC-INV-02, and role changes and removals under TC-MEM-01 and TC-MEM-02; provider configuration has no API yet. | Denys | NFR-010 | CI, exists |
| TC-AUD-03 | Audit: history cannot change | Integration | Negative | The application's database role cannot delete, update or truncate audit events, and an event survives its workspace's deletion. | Denys | NFR-010 | CI, exists |
| TC-MTG-01 | Meetings: upload validation | Unit | Negative | Bytes that do not decode as audio are refused with `415`, and no meeting is created. | Valeriia | US-004 (Test-02) | CI, exists |
| TC-MTG-03 | Meetings: the name the notes propose | Unit | Positive, Negative | A displayable proposed name replaces the date-and-time name; one a member could not give (only a Hangul filler, a Braille blank or a combining mark, or one holding a control character) leaves that name, and the notes are still saved; a name a member gave is never replaced. The notes worker accepts a title with an invisible format character (a soft hyphen, a joined emoji, a direction mark) and refuses one with a control character as `invalid_output`. | Andrii | US-013 (Test-07), FR-033 | CI, exists |
| TC-MTG-04 | Web app: the suggested meeting name | Unit | Positive, Negative | Vitest with Testing Library and a mocked API: the recorder of a processed meeting whose name is generated is asked to keep or rename it, also when the meeting finishes while it is open; nobody else is asked, nor is anyone about a name a member gave or a meeting that failed or is still being processed; keeping sends the name unchanged, and the meeting stops asking; renaming starts from the generated name and refuses a blank one without a request; a dismissed prompt asks again when the meeting is opened again. | Andrii | US-013 (Test-06, Test-07 web app), FR-033 | CI, exists |
| TC-NFR-02 | Meeting and workspace lists under load | System | Positive | k6, 50 virtual users for 30 s per list endpoint, one uvicorn worker: p95 at most 200 ms and no failed request, the API's share of NFR-001's 2-second page budget (QA-1). It does not time a page in the browser, so NFR-001 is covered only in part. | Zlata | NFR-001, US-013 | Manual, `tests/performance/test_lists.js` with k6 from its Docker image |
| TC-WS-01 | Accounts: creating and deleting a workspace | Integration | Positive | A new workspace has its creator as Owner and a default folder; a Member cannot delete a workspace, and nobody can delete a personal one. | Denys | US-002 (Test-01, Test-04) | CI, exists |
| TC-WS-02 | Web app: creating a workspace | Unit | Positive, Negative | Vitest with Testing Library and a mocked API: the dialog sends the name and the chosen notes preset, adds the server's copy to the cached list and opens the new workspace; an empty, blank or over-100-character name is refused without a request; a `422` shows each detail on its field, and any other failure shows the server's message under the form. | Zlata | US-002 (Test-01 web app) | CI, exists |
| TC-WS-03 | Web app: deleting a workspace | Component, Route | Positive, Negative | Vitest with Testing Library and a mocked API: only an Owner is offered deletion, a personal workspace explains that it cannot be deleted, confirmation names the workspace and every kind of content removed, Cancel sends nothing, and success removes the workspace from cached lists and its switcher before opening the workspace list. The API's `403`, `404` and `409 PERSONAL_WORKSPACE` messages are shown without removing the workspace. Tests: `WorkspaceSettings.test.tsx`, `workspaces.test.tsx`, `App.routing.test.tsx`. | Zlata | US-002 (Test-04 web app), FR-008 | CI, exists |
| TC-INV-01 | Accounts: moderator invitation management | Unit, Integration | Positive, Negative | A Moderator or Owner creates a seven-day invite-only link whose token is stored only as a hash; replacing a pending invitation preserves its id and rotates its stored token hash; list responses expose no link and report creator authority; cancellation is audited and cannot be repeated; Members are refused; personal workspaces, existing members and a 21st daily invitation are refused, with rate limits returning `Retry-After`. Verified-mode email delivery is not covered yet; backend redemption and decline are covered by TC-INV-02. | Valeriia | US-002 (Test-02 backend invite, Test-08 stored-token rotation only, Test-12 limits, Test-13), NFR-010, NFR-018 | CI, exists |
| TC-INV-02 | Accounts: invitation redemption | Unit, Integration | Positive, Negative | Preview only reads; accept, register and decline validate token, expiry, status and creator authority before disclosure and revalidate under write locks. Malformed Unicode tokens, consumed, expired, rotated and cancelled links, creator removal/demotion, email mismatch, existing accounts/members and stale membership retries are refused. Registration requires a valid name/password and Terms acceptance and leaves no account on refusal. Success responses use no-store; retries audit joining once. Independent committed transactions cover double register/accept, register versus cancel, token rotation after the precheck and workspace lock contention. SPA coverage is recorded in TC-INV-03; verified-mode invitation mail remains pending. | Valeriia | US-002 (Test-05 through Test-11 backend), FR-002, FR-006, NFR-010, NFR-018 | CI, exists |
| TC-INV-03 | Accounts: workspace invitation SPA | Component, Route | Positive, Negative | Owner/Moderator management visibility; personal workspace and Member exclusions; Member/Moderator role selection; one-time links; cursor pagination and cancellation on later pages; pending-list refresh after create/cancel; fragment-only tokens; existing-account sign-in, expired-session account switching, retry or local sign-in after failed account lookup; matching email regardless of case; accept/register/decline invalid-link refusals; required Terms, valid name and password bounds; registration and acceptance redirects; workspace cache refresh and account cache isolation; refused-session feedback after registration and local sign-in; management errors and stale cancellation; disposal of one-time links from the mutation cache. Tests: `InvitationPanel.test.tsx`, `InvitationRedemption.test.tsx`, `WorkspaceMembersPage.test.tsx`, `Invitations.test.tsx`. Browser checks use synthetic API data and do not establish email delivery or a live-backend end-to-end flow. | Valeriia | FR-002, FR-006, US-002 (invitation UI, Test-03, Test-05 through Test-11) | CI, exists |
| TC-MEM-01 | Accounts: the member list and role changes | Unit, Integration | Positive, Negative | Any member lists the workspace's members with their name, email, role and joining time, oldest first and ties by user id. A page's cursor continues past its last member, and another caller's cursor is refused with `422`. A Moderator or the Owner switches a member between Member and Moderator, a Moderator's own role included. Each change writes one `member_role_changed` with the old and new role, a failed audit write leaves the role unchanged, and the new role applies from that member's next request. Giving a member the role they have changes and records nothing. The Owner's role answers `409 OWNER_IMMUTABLE` and `owner` in the body `422`; a Member gets `403` before the target is looked at, and an outsider or an unknown member `404`, a member of another workspace included. In independent committed transactions, a Moderator's role change waits for a concurrent demotion of that Moderator and is then refused, the other order lets both through, and a Moderator demoting themselves waits for a concurrent move of a restricted meeting they were selected for instead of deadlocking. | Andrii | US-002 (Test-02 and Test-03 member list, Test-03 API, Test-14, Test-15 role), FR-007, NFR-010 | CI, exists |
| TC-MEM-02 | Accounts: removing a member | Unit, Integration | Positive, Negative | A Moderator or the Owner removes a member, a Moderator's own membership included. The member's grants and membership go in one transaction with one `member_removed` holding their role, a failed audit write keeps the member, and the removed account is told the workspace is missing. A restricted meeting others were selected for stays restricted to them, and the member's membership and grants in another workspace stay. Removing the only recipient of a restricted meeting answers `409 RESTRICTED_MEETING_REQUIRES_RECIPIENT` and changes nothing: the member stays, the meeting stays restricted to them, and the Owner gains no access. The Owner answers `409 OWNER_IMMUTABLE`; a Member gets `403`, and an outsider or someone outside the workspace `404`. A removed Moderator's invitation link is refused. In independent committed transactions, a removal and a concurrent grant to the departing member serialize in either order, with no integrity failure and no grant left for them; an access change or a removal involving a recipient of a restricted meeting being moved waits for the move instead of deadlocking. | Andrii | US-002 (Test-02 removal, Test-11, Test-15 removal, Test-16), FR-007, NFR-010 | CI, exists |
| TC-MEM-03 | Web app: workspace members | Component, Route | Positive, Negative | Vitest with Testing Library and a mocked API: the workspace header's members button opens and closes the members page and is pressed while it is open; a personal workspace has no members button, and its members page shows Page not found without reading the members. Any member sees the list, each member with their name, email, joining date and role; Load more asks for the page after the cursor and appends it, and a failed load shows the server's message. The invitations appear on the members page only to the Owner and Moderators, and no longer on the workspace settings. Only the Owner and Moderators get a role select and a remove button on a member's row, and nobody gets them on the Owner's row. A chosen role is sent for that member and shows once the list is refreshed. A Moderator demoting themselves confirms first, Cancel sends nothing, and once confirmed the page drops member and invitation management. A removal confirms first, naming the person, Cancel sends nothing, and a confirmed removal takes them off the list. A refused role change or removal shows the server's message; the restricted-meeting refusal names no meeting. Leaving the workspace yourself goes Home and asks nothing more of it. | Andrii | US-002 (member list; Test-02 and Test-03, web app) | CI, exists |
| TC-ACL-03 | Access Policy: who may restrict | Unit | Negative | A Member cannot restrict a meeting or change its access list, an outsider is refused before any workspace lock is taken, and access cannot be granted to someone outside the workspace. | Valeriia | US-015 (Test-04) | CI, exists |
| TC-ACL-04 | Web app: meeting access | Component | Positive, Negative | Vitest with Testing Library and a mocked API: only a Moderator or Owner gets Access in a meeting's actions. The dialog opens with the current setting and its selected members; restricting sends the chosen members, and opening the meeting to the workspace sends none. Restricting to nobody cannot be saved, leaving yourself out warns that you lose access and, once saved, leaves the meeting. A refused change shows the server's message and keeps the old setting. | Denys | US-015 (web app; Test-04) | CI, exists |
| TC-SHR-01 | Access Policy: external shares | Integration | Negative | A share only reads: no export, recording, MCP or edit. It binds to the one approved account, the creator gets the access request, and a declined or revoked share reads nothing, nor does a signed-out visitor; a redacted share names the speakers Speaker 1, Speaker 2. | Valeriia | US-016 (Test-01 to Test-06), NFR-008, NFR-009 | CI, exists |
| TC-SHR-02 | Web app: sharing a meeting | Component | Positive, Negative | Vitest with Testing Library and a mocked API: any member gets Share in a meeting's actions. The dialog lists the member's own shares, loading further pages on request, as without an approved recipient, approved or revoked, with the creation date and whether speaker names are hidden. It offers Revoke only on a live share; after confirmation, that share is revoked and reads as revoked. A new share hides speaker names only when asked to; its link is shown once to copy, and no second link is offered in the same dialog. A refused share shows the server's message. | Denys | US-016 (web app; Test-03, Test-04) | CI, exists |
| TC-SHR-03 | Web app: a shared meeting's recipient and creator | Component | Positive, Negative | Vitest with Testing Library and a mocked API: a share link asks a signed-out person to sign in and shows neither the token nor any content, and offers no registration; a signed-in person requests access with the token only in the request body, and sees a clear state for a sent request, one already sent, an unusable or tokenless link, and access they already have, where the share's bound recipient opens the shared meeting and a workspace member is sent to Meetings; an expired session sends them to sign in again, and switching account signs them out and shows the sign-in form. The creator's requests page lists each requester with what was decided, loading further pages on request, and approves or declines that request, offering only Decline once one is approved; the share dialog's Requests opens that share's requests page; anyone else, or a share that does not exist, is told so. An approved recipient finds the meeting under Shared with me, labelled by the date it was shared and loading further pages on request, and reads its notes and transcript with no recording, export, share or edit action; a revoked share, or one bound to another account, shows no content. | Denys | US-016 (web app; Test-01, Test-02, Test-03, Test-05, Test-06, Test-07) | CI, exists |
| TC-EDIT-01 | Meetings: transcript edits | Integration | Positive | Editing text or a speaker name makes a new revision marked edited; the original and the earlier revisions stay readable and cannot be relabelled; an edit of a stale revision is refused. | Valeriia | US-005 (Test-03), US-011 (Test-03), NFR-011 | CI, exists |
| TC-EDIT-02 | Web app: correcting a transcript and renaming speakers | Unit | Positive, Negative | Vitest with Testing Library and a mocked API: editing is offered on the current revision of a meeting that is not in progress, never on the original of an edited transcript or while its notes are written; several corrections and renames, an emptied segment among them, are saved together as one revision of the shown one, and text typed back to what it was is no change; Escape puts a segment's text back; a renamed speaker labels every one of their segments, a name is saved trimmed, and a blank one or one over 200 characters, counted in code points, is refused without a request, while the server's refusal shows on that speaker's field; the saved revision shows without another request, the meeting is marked edited and the original stays one action away; a draft outlives a refetch that finds its revision replaced, and a stale revision says that someone else edited the transcript, reloads it, shows the current one and keeps no unsaved change; any other refusal shows the server's message and keeps the changes; with unsaved changes, opening the notes tab, leaving the meeting or closing the page asks first, while the recording tab keeps the editor. | Andrii | US-005 (Test-03 web app), US-011 (Test-03 web app), NFR-006 | CI, exists |
| TC-REG-02 | Web app: regenerating notes and earlier versions | Component, Route | Positive, Negative | Vitest with Testing Library and a mocked API: regeneration is offered on a meeting that is not in progress and has a transcript, a meeting whose first notes failed included, and never on one in progress or one that could not be transcribed; the dialog sends no preset without a choice, so the server uses the workspace default, and the chosen one otherwise; its preset select shows the workspace default, offers every preset and still offers them when the default cannot be loaded, saying why; a queued request closes the dialog, says so, shows the meeting as regenerating before the next poll and marks the workspace's meeting lists for a refetch; a refusal (the limit, a run already in progress, no transcript, no broker) shows the server's message and keeps the dialog open, a refusal as already running or not transcribed reloads the meeting and stays on screen once the meeting shows its run, and a refusal at the limit leaves the meeting as it was; cancelling sends nothing. A meeting whose notes are being regenerated keeps showing them and says the current notes stay until the new ones are ready; a failed run shows its reason, says the previous notes are still current and keeps showing them; when a run ends while the meeting is open, the new notes replace the earlier ones without a reload; opening a meeting asks for its notes once, cached or not, and a run that starts asks for them no more; the version list is offered only when an earlier version exists, during a run too, asks for nothing before it is opened, shows its first page with the current version marked, loads the next page on request until the last and shows the server's message when it fails; choosing an earlier version shows its notes, and the current notes are one action away. | Andrii | US-010 (Test-01 to Test-04 web app) | CI, exists |
| TC-EXP-01 | Export: transcript and notes files | Unit | Positive | The current transcript exports with its corrections and says it was edited, the original never does; Markdown can leave out timestamps; a notes export exists only once notes do; every file carries the sharing notice and the Whadio attribution. | Valeriia | US-017 (Test-01 to Test-05), US-011 (Test-04), NFR-011 | CI, exists |
| TC-FLD-01 | Meetings: folders | Integration | Positive | Deleting a folder moves its meetings, with their recording, transcript, notes and grants, to the default folder; a meeting cannot move to another workspace's folder; a Member cannot delete someone else's meeting. | Valeriia | US-014 (Test-02 to Test-04) | CI, exists |
| TC-FLD-02 | Web app: folders and meeting actions | Unit | Positive, Negative | Vitest with Testing Library and a mocked API: only a Moderator or Owner is offered folder management, and the default folder no delete; an empty, blank or over-100-character folder name, or a meeting name over 200, is refused without a request, and a taken folder name on its field; deleting a folder explains where its meetings go, and its notice restores it with one Undo action; moving a meeting takes one Undo action to return it to its previous folder, refreshes the meeting and folder lists, and a refused Undo shows the error without moving it; both reversals stay below NFR-005's three-action limit; renaming a meeting offers only its name; deletion is offered to the recorder, a Moderator and the Owner and needs confirmation; the folder stays in the URL, and a link to a folder that no longer exists falls back to all meetings; each change refreshes its workspace's meeting and folder lists. | Zlata | US-013 (Test-05), US-014 (Test-02 to Test-04 web app), NFR-005 (meeting move and folder deletion) | CI, exists |
| TC-LIB-01 | Web app: the meeting library | Unit | Positive, Negative | Vitest with Testing Library and a mocked API: a workspace without meetings says so; the name filter reaches the server once typing settles and a filter that matches nothing says so; Load more appends the next page; a folder lists only its meetings. | Zlata | US-013 (Test-01, Test-03 paging, Test-04 name filter) | CI, exists |
| TC-CTX-01 | Notes context from the folder | Integration | Positive | A notes job carries the folder's other transcribed meetings that are not restricted, including one whose notes failed, while a meeting without a transcript takes no place in it; the notes record the meetings they used, and a meeting alone in its folder still gets notes. | Valeriia | US-007 (Test-01 to Test-04) | CI, exists |
| TC-CTX-02 | Web app: meetings used as notes context | Component | Positive | Vitest with Testing Library and MSW: notes list several context meetings by their recorded names; existing meetings link to their pages; a deleted meeting (`meeting_id: null`) keeps its recorded name without a link; notes generated without context say so instead of showing an empty list. | Zlata | US-007 (Test-02) | CI, exists |
| TC-PRE-01 | Notes presets: the prompt stays private | Unit | Negative | Creating or updating a workspace refuses a `prompt` field, and the import-linter contract "Runtimes are independent of each other" keeps the API from importing the notes worker, where the prompts live. | Andrii | US-006 (Test-03) | CI, exists |
| TC-PRE-02 | Notes preset on upload | Unit, Integration | Positive, Negative | The upload API saves a Member's chosen preset. If the field is omitted, Processing sends the workspace default to the notes worker. If a preset was saved, Processing sends that preset. An unsupported, empty or repeated preset gets `422 VALIDATION_ERROR` and creates no meeting. | Valeriia | FR-018, US-006 (Test-01, Test-02, Test-04) | CI, exists |
| TC-PRE-03 | Web app: notes preset on upload | Unit | Positive | Vitest with Testing Library and MSW checks that a Member's upload dialog starts at the workspace default. Picking another preset sends it with the recording. Leaving the default selected omits the field, and reopening a cancelled upload shows the default again. Switching workspaces closes the open upload dialog. | Valeriia | FR-018, US-006 (Test-01, Test-02) | CI, exists |
| TC-GLO-01 | Meetings: workspace glossary | Integration | Positive | Terms are kept per workspace, a term differing only in case is refused, and the next transcription job hands the glossary to the recognizer. | Valeriia | US-012 (Test-01 to Test-03) | CI, exists |
| TC-RET-01 | Retention: deleting a recording | Integration | Positive | Once retention deletes a recording, its transcript and notes stay readable. | Valeriia | US-011 (Test-02) | CI, exists |
| TC-CAP-01 | Meetings: hosted capacity | Integration | Positive | A meeting queued past the hosted limit evicts the earliest meeting across the uploader's owned workspaces, audited and attributed to the uploader; a failed upload rolls the eviction back; an open capture does not count. | Valeriia | NFR-003 | CI, exists |
| TC-CAP-02 | Chrome extension: local recovery of completed recordings | Unit, Component, Browser | Positive, Negative | A `401` on upload or completion still triggers a local download attempt unless a different account or server is signed in. If saving fails, a recovery copy survives a Chrome restart. The original account on the original server can retry or confirm discard with an unexpired sign-in, including offline. Other accounts, servers, and expired sessions see a generic notice without access to the recording. Meet content scripts cannot invoke recovery. A session change during preparation is checked again before an action takes effect. A failed backup write is marked temporary, and retry errors remain visible through a list refresh. The manual Chromium check uses synthetic audio to verify restart persistence, downloaded bytes and confirmed discard. | Valeriia | US-003 (Test-05), FR-010 | CI, `uv run task extension:test` (unit and component). Manual, `node tests/reliability/extension-recovery.mjs` (Chromium). |
| TC-PIPE-03 | Whole stack with real models | System | Positive | A 10-minute Ukrainian recording with several speakers, uploaded in the web app, reaches `processed`; the transcript is in `uk` with at least two speakers (Speaker 1, Speaker 2…); the notes have the workspace's default preset sections and name the configured model; the list, transcript, notes and playback show in the web app. Once with Claude, once with Ollama. | Andrii | US-004 (Test-01), US-005 (Test-02), US-006 (Test-01, Test-02), US-013 (Test-02) | GPU machine, manual |
| TC-ASR-01 | ASR worker: real models | Integration | Positive | The `models` tests pass: Parakeet and Whisper recognize their reference clips, and the diarizing slot tells two speakers apart. | Andrii | US-005 (Test-02) | GPU machine, `pytest -m models` |
| TC-ASR-02 | ASR worker: glossary with Whisper | System | Positive | A glossary term Parakeet misspelled appears in its preferred form in a Whisper transcript of the same clip. | Andrii | US-012 (Test-02) | GPU machine, manual |
| TC-NOTES-01 | Notes worker: real Ollama limits | Integration | Negative | A prompt longer than the context window and an answer that runs out of it fail as `transcript_too_long`; an answer cut by the answer limit fails as `invalid_output`; a short answer succeeds. | Andrii | US-006 | GPU machine, `pytest -m slow` with Ollama |
| TC-NFR-03 | Transcription time | System | Positive | A 60-minute public Ukrainian recording, alone in the queue, has its transcript ready within 900 s of being queued in each of three runs; one miss fails. The three runs are a smoke check of NFR-002's budget: they cannot show its 90%, which the 20-recording benchmark in the [traceability matrix](../architecture/traceability-matrix.md) verifies. | Andrii | NFR-002 | GPU machine, manual |
| TC-NFR-05 | ASR pipeline: transcription time | Integration | Positive | The ASR pipeline (download, decoding, diarization, recognition) transcribes a 59–61 minute recording within 900 s, with diarization on CUDA, in each of three runs; one miss fails. The three runs are a smoke check: like TC-NFR-03's, they cannot show NFR-002's 90%. Queueing and the upload are left out, which TC-NFR-03 times. | Andrii | NFR-002 | GPU machine, `pytest -m models` |

## Entry criteria

- The case's feature is on `main`, and its requirement has an ID in `rtm.md`.
- The Compose services run with migrations applied, and `WHADIO_TEST_DATABASE_URL` is set.
- GPU machine runs: a team member's machine with a 12 GB NVIDIA GPU, both Compose profiles, and
  `COMPOSE_FILE=compose.yaml:compose.cuda.yaml` with `WHADIO_ASR__DIARIZATION__DEVICE=cuda`, which
  put diarization on the GPU; recognition stays on the CPU. Models downloaded, nothing else
  transcribing, and the commit, GPU, driver, CUDA version, models and configuration noted before
  the run.
- Recordings are never committed. A transcript goes to Anthropic only if everyone recorded agreed;
  otherwise the run uses the public recording.

## Manual and GPU runs

Start the full stack as in the [README](../../README.md), with `uv run task llm:up` for the Ollama
runs, and record each run in [Results](#results).

- **TC-PIPE-03.** Upload a 10-minute clip of a team meeting in the web app and wait for
  `processed`. Check the speakers, language and preset sections, and play the recording. Then set
  `WHADIO_NOTES__LLM__PROVIDER=ollama` and a model, recreate the notes worker, restart the web, and
  repeat; note the
  notes time and peak GPU memory.
- **TC-ASR-02.** Add a term Parakeet got wrong in TC-PIPE-03 to the glossary, set
  `WHADIO_ASR__RECOGNIZER=whisper`, recreate the ASR worker, and transcribe a 3-minute clip that
  contains it.
- **TC-NFR-01, system run.** Kill the `asr-worker` container while a meeting is `processing`,
  check that it is still listed with its state, start the worker, and wait for `processed`.
- **TC-NFR-03.** Upload the 60-minute recording into an empty queue and time `queued` to transcript
  ready; three runs, one at a time. Also note how its notes end: written from parts, or a clean
  `transcript_too_long` failure.

## Results

| Case | Date | Commit | Configuration | Result | Measured | Defects |
|---|---|---|---|---|---|---|
| Every row marked CI, exists | 2026-10-27 | `main` at `07c55e4` | GitHub Actions, [CI/CD run 40464159113](https://github.com/ukma-fin-ssdm-2026/Whadio/actions/runs/40464159113): `uv run task test:cov` with PostgreSQL, RabbitMQ and SeaweedFS from `task infra:up`, without the `models` tests | Pass | 1386 passed, 4 skipped; line and branch coverage 91.09% against the 85% gate | None. TC-PIPE-01, TC-PIPE-02 and TC-NFR-01 are marked CI, planned: they have no test yet, so no run |
| TC-ASR-01, CPU | 2026-10-25 | `0a7db9f` | GPU machine (i5-10400F, RTX 4070 12 GB, WSL2), all models on the CPU | Pass | — | None |
| TC-ASR-01, CUDA | 2026-10-26 | #151 at `813db7e`, which contains `main` at `fd016a4` | GPU machine (i5-10400F, RTX 4070 12 GB, WSL2), driver 595.97 (CUDA 13.2), `cuda` extra with torch 2.14.1+cu130; Parakeet TDT 0.6B v3 int8 and Whisper large-v2 int8 on the CPU, pyannote community-1 on the GPU in the `[cuda]` case | Pass, 5 of 5 | The `[cuda]` speaker case took 8.4 s against 18.0 s for `[cpu]`; GPU memory peaked at 848 MiB | None |
| TC-NOTES-01 | 2026-10-25 | `0a7db9f` | Ollama in Compose, `gemma4:12b-it-qat` | Pass, 4 of 4 | 138 s, mostly model loading | None |
| TC-NFR-02 | 2026-10-26 | `35fac12` | Windows, k6 0.54.0 in Docker, one uvicorn worker, 50 virtual users for 30 s per endpoint | Fail | Workspace list: p95 460.56 ms, 28 of 1227 requests failed (2.28%); meeting list: p95 637.83 ms, 29 of 1191 failed (2.43%) | [#162](https://github.com/ukma-fin-ssdm-2026/Whadio/issues/162): QA-1's 200 ms API budget exceeded, and requests failed. It does not show NFR-001 failing, which TC-NFR-02 does not measure |
| TC-PIPE-03 | 2026-10-25 | `0a7db9f` | GPU machine, ASR on the CPU; a 10-minute team meeting; Claude, then `gemma4:12b-it-qat` in Compose | Pass, both | Transcript in 420 s and 443 s; notes in 13 s (Claude) and 21 s (gemma4, 8.5 GB of GPU memory at a 32k context) | None |
| TC-PIPE-03, model comparison | 2026-10-25, 2026-10-26 | #151 at `a8eb270`; its later commits add only a test, CI and documentation | GPU machine, diarization on the GPU; a 19.5-minute team meeting with 4 speakers, `summary` and `detailed` presets; Claude, `gemma4:12b-it-qat`, `gemma4:12b-it-q4_K_M`, `qwen3:8b` | Pass, 8 of 8 valid at the first try, in Ukrainian with the preset's sections | Notes in s (summary / detailed): Claude 8 / 17, qat 18 / 18, q4_K_M 33 / 12, qwen3 33 / 18; peak GPU memory with the ASR worker 9.7, 10.3 and 10.6 GB | None. Diarization found 3 of the 4 speakers; Claude invented nothing, the local models added tasks or dates nobody said |
| TC-NFR-01, system run | 2026-10-25 | #151 at `a8eb270` | GPU machine, Compose; a 19.5-minute team meeting, `gemma4:12b-it-qat` | Pass | ASR worker killed 60 s into the job; after the restart the job was delivered again: 1 job, 1 transcript, 1 set of notes | None |
| TC-NFR-04, system run | 2026-10-25 | #151 at `a8eb270` | GPU machine, Compose with `asr-worker`, `notes-worker` and `llm-runtime` stopped | Pass | Sign-out and sign-in, both lists, transcript, notes, access, shares, the recording link and the web app all answered `200`; an upload stayed `queued` and was processed 50 s after the restart | None |
| TC-ASR-02 | 2026-10-26 | #151 at `39b46b3` | Whisper large-v2 int8 on the CPU; a 3-minute team clip | Pass | Parakeet and Whisper without the glossary misspelled "Ollama"; with the term in the glossary Whisper spelled it right; Whisper took 88–110 s for 180 s | None |
| TC-NFR-03 | 2026-10-25 | #151 at `a8eb270`; the first run on an earlier revision of #151 | GPU machine (i5-10400F, RTX 4070 12 GB, WSL2), Compose with `compose.cuda.yaml`: pyannote community-1 on the GPU, Parakeet TDT 0.6B v3 int8 on the CPU, 1 slot | Pass, 3 of 3 | Queued to transcript ready in 434 s, 425 s and 437 s, against 900 s. The first run spent 67 s in pyannote and 351 s in Parakeet. Notes came from 1 part at `num_ctx` 32768 and from 4 parts at 20480; at 17800 a team meeting failed cleanly as `transcript_too_long` at the reduce step, with its transcript kept | Without a GPU it misses: transcription takes 0.70–0.74 of the recording's length (#150) |
| TC-NFR-05 | 2026-10-27 | #153 at `37afed5`, whose tree equals `main` at `6bc9a84` | GPU machine (i5-10400F, RTX 4070 12 GB, WSL2), driver 595.97 (CUDA 13.2), `cuda` extra with torch 2.14.1+cu130, `WHADIO_ASR__DIARIZATION__DEVICE=cuda`: pyannote community-1 on the GPU, Parakeet TDT 0.6B v3 int8 on the CPU; the 60.1-minute recording behind TC-NFR-03 | Pass, 3 of 3 | 390 s, 388 s and 382 s against 900 s, with the models loaded beforehand (about 22 s, not timed); GPU memory peaked at 1.0 GiB | None |

## AI Usage

OpenAI Codex documented the upload preset tests for the API and web app (#362).

The #183 invitation SPA case was updated with OpenAI Codex.
The TC-CAP-02 recovery case and its scope were drafted with OpenAI Codex for #287.

Drafted with Claude Code (Claude Opus 5.5) from Zlata's initial draft (OpenAI Codex) and the GPU
machine runs, and checked against the code at `69d178d`. The team reviews it before merging. Claude Code
later narrowed the membership statements to what has no API at `bc3ec99`, for #257.

The registration scope and TC-ACC-03 through TC-ACC-06 were drafted by Valeriia with OpenAI Codex.

The SPA completion checks in TC-ACC-03, TC-ACC-05 and TC-ACC-07 were updated with OpenAI Codex for #170.

TC-WS-02 was drafted by Zlata with OpenAI Codex and revised with Claude Code (Claude Opus 5.5)
after review in pull request #258.

TC-WS-03 was drafted with OpenAI Codex for #356.

OpenAI Codex added the #180 SPA monitoring validation mapping.

TC-FLD-02 and TC-LIB-01 were written with Claude Code (Claude Opus 5.5) after review in pull request
#259, from tests Zlata wrote with OpenAI Codex.

OpenAI Codex extended TC-FLD-02 with the NFR-005 move and folder-deletion action counts for #299.
OpenAI Codex added TC-CTX-02 for #357.

TC-MEM-01, TC-MEM-02 and TC-ACL-03's clause on the workspace lock were drafted with Claude Code
for #184.
TC-MEM-03 was drafted with Claude Code for #184.

TC-PROC-06 was drafted with Claude Code for #294.

TC-REG-01 was drafted with Claude Code for #291.

TC-ACL-04, TC-SHR-02 and TC-SHR-03 were drafted with Claude Code (Claude Opus 5.5) for #187.

TC-ACC-09 was drafted with Claude Code for #294.

TC-MTG-03 and TC-MTG-04 were drafted with Claude Code for #191.

TC-EDIT-02 and the web-app scope of transcript edits and speaker renames were written with Claude
Code for #186.

TC-REG-02 was drafted with Claude Code for #291.

## Бонуси

### 2. State-transition table

`processing/test_services.py::test_transcription_job_follows_the_state_table` applies state
transition testing to the transcription job. Each cell below is one parametrized case with the ID
shown. The states and events come from `ProcessingService.handle` and `dead_lettered`, with
`MAX_ATTEMPTS` = 5. A cell where the state stays the same is a transition the job refuses: the
test checks that it leaves the job's status, attempts, publication and failure reason, the
meeting's state, its transcript and the other jobs all as they were. Every other cell must
change exactly what it names, such as ST-08 queueing the job to be published again. ST-06 and
ST-11 also move the job's start time forward, which restarts its running limit (TC-PROC-06); the
start time is not among what the table compares, so they read as running.

| State \ event | Started | Transcript ready | Retryable failure | Permanent failure | Dead-lettered |
|---|---|---|---|---|---|
| Queued | ST-01: running | ST-02: succeeded | ST-03: queued | ST-04: queued | ST-05: failed |
| Running, attempt 1 of 5 | ST-06: running | ST-07: succeeded | ST-08: queued, retried | ST-09: failed | ST-10: failed |
| Running, attempt 5 of 5 | ST-11: running | ST-12: succeeded | ST-13: failed | ST-14: failed | ST-15: failed |
| Succeeded | ST-16: succeeded | ST-17: succeeded | ST-18: succeeded | ST-19: succeeded | ST-20: succeeded |
| Failed | ST-21: failed | ST-22: failed | ST-23: failed | ST-24: failed | ST-25: failed |

Run it with `uv run pytest src/whadio/processing/test_services.py -k state_table -v`.

### 3. Tests as a specification for an agent

The processing e-mails of FR-024 (US-009, TC-PROC-04 and TC-PROC-05) were specified as tests
before any code sent them, and an AI agent then wrote the code from those tests alone.

1. `8ed4d71`, `test(#87): [RED] specify the processing notices`. Eleven service tests and six
   adapter cases, written by hand. The 13 that describe missing behaviour are strict xfails, which
   pass the commit hook without bypassing it; the 4 refusals already held and pass. It also adds
   the two Protocols and adapters that raise `NotImplementedError`, so the tests can run.
2. `761a0c2`, `feat(#87): send processing notices from the outbox`. The implementation, with the
   xfail marks removed and no test changed.

**Використання ШІ.** A Claude Code agent (Claude Opus 5.5) wrote `761a0c2`, given only the red
tests and `AGENTS.md`. The tests were green on its first run, with every static check passing; no
code was fixed by hand. It also merged the three final-failure paths into `_finally_failed`, and
reported three points: a second failure of a re-queued meeting would not be mailed (no path
re-queues a failed meeting today), `database.md` still called the notices unfinished (now
updated), and one untested re-raise in `PolicyMeetingReaders.can_read` (tested since the review). Its review against the AI-code
checklist goes into `review-log.md`.

### 4. Executable non-functional test

`workers/asr/test_slot.py::test_hour_recording_is_transcribed_within_the_nfr_002_budget` is
TC-NFR-05, a test of NFR-002's threshold. The ASR pipeline must transcribe a 59–61 minute
recording within 900 s, in each of three runs, with diarization on CUDA. The models load before the timed part, as they do
once per worker in production.

- **Threshold:** 900 s, NFR-002's 15 minutes for a recording of up to one hour.
- **Measured:** the time of each run, in [Results](#results), row TC-NFR-05.
- **Run** on the GPU machine, with the `cuda` extra installed and diarization on the GPU:

  ```bash
  WHADIO_TEST_HOUR_RECORDING=<a 59-61 minute recording> WHADIO_ASR__DIARIZATION__DEVICE=cuda \
    uv run --extra asr --extra cuda pytest -m models src/whadio/workers/asr/test_slot.py -k nfr_002 \
    --durations=3
  ```

  `--durations` prints each run's time. Without the recording the test skips; a recording outside
  59–61 minutes, or diarization set to anything but `cuda`, fails it before the timing starts.
  Three runs cannot show NFR-002's 90%; the 20-recording benchmark in the traceability matrix
  does.
