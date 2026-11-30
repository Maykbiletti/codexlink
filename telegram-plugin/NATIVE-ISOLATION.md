# Native Telegram isolation rollout

This draft adds and tests routing, exclusive polling, and an ingress runner against an isolated disk fixture. The launcher and existing sidecars do not use them yet. Do not start a parallel Telegram poller or point the draft at production state.

## What goes where

1. Authenticate and filter Telegram ingress before choosing a destination. Private chats, non-forum groups, and verified forum topics each get a dedicated, operator-approved Codex session. Never assign a mixed legacy session. Unmapped or ambiguous entries stay pending with a reason; they never fall back to the console or another chat. Only trusted Telegram metadata determines whether a message belongs to a topic. A reply chain in a non-forum group is not a topic.
2. Record the route with the incoming item and the native admission receipt. On restart, revalidate the persisted scope against the same startup binding before restoring or acknowledging it. Never reclassify a historical entry using its message text. No route means no model call. Disable general forum topics until their Bot API metadata is covered.
3. Use a single native sender for automatic and manual replies. Reconstruct the verified route from the native turn and its admission, not from caller-provided reply parameters. No cross-chat or cross-topic fallback. Non-forum group quoting is an operator setting (default off); a verified topic reply always pins its topic and reply target. A quoted reply (including a private reply) fails if the original message no longer exists; never retry it without the quote. Channel direct-message chats and direct-message topics are unsupported and never fall back to a normal group route.
4. The Codex session sends selected context to its configured model provider. A Telegram reply leaves the machine through the Bot API. A private conversation must not be used by a group or feed a shared memory store as part of this rollout. Existing Codex memory settings are not changed here.

## Integration and acceptance

- PR #1 and `main` already contain queue/receipt and runtime work. Reuse the native app-server client, queue contracts and test fixtures where appropriate. Do not introduce a second active queue or worker for the same bot.
- PR #2 touches attachments, reply/edit and plugin tools. Keep these APIs separate from the router; every tool that sends outside the process must ultimately enforce the same route. A future merge of either PR needs a fresh conflict and cross-chat proof.
- The legacy poller and the manual `bridge_poll` entry both reach `getUpdates`. The native runner must own the standalone `withNativeTelegramPoller` capability and disable those legacy entrypoints for the same bot before live use. Its `wx` lock is shared under the installation's app home, not an individual channel folder; only the token's SHA-256 digest and a PID are recorded. It uses 25-second Telegram long polling with a 35-second HTTP deadline through the response body, aborts on shutdown and closes the capability on Telegram 401/409. The bridge must pass the next offset only after its durable queue commit. Preserve offsets and the original queue on error.
- `runNativeTelegramIngress` reads the persisted offset under the lease. The host must commit the classified item (or the decision to ignore it) and the next offset in one durable transaction, conditional on the expected previous offset. Blocked, authorized entries stay pending with a reason; denied or unsupported update types advance only the offset, with no payload copied. A stored route is not permission to reply. Failure or lack of a commit confirmation stops polling; a restart reads the store instead of inferring the offset. The production queue adapter and launcher still need this contract wired in.
- A Telegram 429 keeps the lease and cursor while waiting for the supplied `parameters.retry_after` in seconds. Missing or invalid values stop the runner rather than causing an immediate retry. A future supervisor must not auto-restart it on that error.
- Hard process exit leaves the lock in place and the next start fails closed (`TELEGRAM_POLLER_LOCKED`). Never remove a lock merely on age or PID text. Before activation, verify a supervised recovery/cutover path that identifies the exact former owner and proves it no longer polls; the new lock alone does not exclude old launchers that do not use it.
- Test isolated group/DM/topic round trips including retries and process restart, a mixed legacy turn, denied manual replies, topic metadata variants, one poller with two launch attempts, and a synthetic long-poll timeout/shutdown. No real bot tokens or queue data in tests.
- Unknown send outcomes have no automatic retry. Expose a count of unresolved attempts and their age, and an operator disposition of confirmed, not sent (after evidence), or unresolved/closed. Keep the delivery receipt separate from message content. Do not reset delivery offsets or send a replacement merely to clear the warning.
- Operator gate before live use: preserve and hash the rollback files, stop only the designated old poller before starting any replacement, verify that the same bot has exactly one consumer, then verify DM and group separately. No production change from reviewing this draft.

## Proposed retention for review

These are proposals, not active timers. Confirm them before enabling automatic retention.

| Data | Proposal | Rationale |
|---|---|---|
| Downloaded attachments | Up to 7 days after processing; keep pending files until resolved or explicitly discarded | Allows follow-up while limiting disk copies; deleting a pending payload silently would lose a message |
| Bridge copies of inbound/outbound text, loose text drafts and completed manual requests | Up to 7 days; do not copy an answer when a send is blocked | Short local troubleshooting window; the bridge is not a second conversation archive |
| Text-free delivery receipts, closed send outcomes, and operational errors | Up to 30 days; retain unresolved outcomes until operator disposition | Bound duplicate protection and incident investigation without retaining message bodies |
| Backup copies | Same data-type limits, never longer than the source; code-only rollback snapshots tracked separately | Prevent a second, longer-lived copy of user data |
| Routing config and polling offsets | Until channel deletion, independent from message history deletion | Needed to avoid re-consuming Telegram updates; deleting content must not implicitly reset offsets |

The deletion command must support a preview and operate on the selected stopped bridge only. It must include local attachments, queues explicitly selected for deletion, old archives, and backups; reject symlinks/junctions and paths outside the channel root. Reports show counts and categories, not content. The generated `protocol*` schema trees contain technical definitions, not chat history, and are not text drafts. Data in Telegram, the separate Codex session history, model-provider retention and any separately exported files are not deleted by this command and must be documented separately. No automatic deletion or migration of existing data in this draft.
