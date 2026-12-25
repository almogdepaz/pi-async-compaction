# async compaction design

This Pi extension precomputes Pi-compatible compaction summaries in the background, usually waits for a safe idle boundary before triggering Pi's compaction flow, and supplies the ready summary through Pi's normal compaction hook. If a ready result exists during an active turn over the async threshold, it proposes the summary as a Pi `turn_end` compaction draft at the next completed boundary that continues, without aborting.

Code entrypoint: [`src/index.ts`](./src/index.ts)
Experimental adapter entrypoint for other packages: [`src/core.ts`](./src/core.ts)

## goal

Pi compaction normally prepares a prefix of the active branch, asks the active model to summarize it, persists a `CompactionEntry`, and resumes from:

```text
compaction summary + raw tail from firstKeptEntryId
```

The model call is synchronous and blocks the agent. This extension moves that model call earlier by running the same compaction generation path in the background after a turn. When the background result becomes ready, the extension applies it through Pi's ordinary compaction pipeline when `ctx.isIdle()` and `!ctx.hasPendingMessages()`. If Pi is actively responding and current usage is still above `PI_ASYNC_PREFIX_COMPACTION_START_RATIO`, the extension waits for a `turn_end` whose outcome is `completed`, whose signal is not aborted, and which continues (tool results, `event.continue`, or queued messages). It revalidates the job against the boundary context, rejects unsafe context edits and competing compaction drafts, and returns the summary as a compaction draft. Pi commits the draft before the next provider call. It never aborts active work and sends no `continue` message.

Default quality goal: match Pi compaction. The default strategy reuses Pi's exported `compact()` function for summary generation, including previous-summary merging, split-turn handling, and file-operation tags.

## hooks used

### `turn_end`

Unless a job is already pending, after each turn the extension checks `ctx.getContextUsage()` and Pi compaction settings from a trust-aware `SettingsManager` configured with `ctx.isProjectTrusted()`.

A background job starts when:

```text
contextTokens > contextWindow * PI_ASYNC_PREFIX_COMPACTION_START_RATIO
contextTokens <= contextWindow - piSettings.compaction.reserveTokens
```

`PI_ASYNC_PREFIX_COMPACTION_START_RATIO` is only the early-start threshold. Reserve and keep-recent behavior come from Pi compaction settings.

### `agent_settled`

When a background job is already ready, this hook attempts to apply it after the full user prompt completes or is cancelled with Escape. `turn_end` is not sufficient because a single prompt can contain multiple LLM/tool turns.

Pi emits `agent_settled` after the agent and queued work have settled, so the extension uses that lifecycle boundary directly instead of polling `ctx.isIdle()`. If queued steering/follow-up messages remain, the ready summary stays in memory and the adapter-scoped status line remains `<adapter label>: ready`.

### `session_before_compact`

When Pi runs compaction — either because this extension safely called `ctx.compact()`, because the user ran manual `/compact`, or because Pi auto-compacted — the extension validates the ready job and returns:

```ts
{ compaction: readyCompactionResult }
```

Pi persists it as a normal extension-provided compaction entry. If validation fails, the extension returns nothing and Pi runs default synchronous compaction.

### `session_compact`

Notification only, after Pi persists a compaction supplied by this extension. The notification checks the `details.asyncPrefixCompaction` marker so other extensions' compactions are not misattributed.

### invalidation hooks

The extension stales pending/ready jobs on model changes, thinking-level changes, tree navigation, and session shutdown.

## state model

One in-memory job is tracked:

```text
idle -> pending -> ready -> idle
              \-> stale | failed
```

`/async-compact-now` starts a background job immediately, bypassing the early-start threshold while still respecting the enabled/model/settings/preparation guards. If a reusable ready job already exists, the command requests apply through the same apply gate; active turn-boundary apply still requires current usage above the async threshold.

Pending background work is shown through Pi's CLI status line.

Pi reports context usage as unknown after compaction until a later assistant response provides fresh usage.

No pending/ready metadata is persisted. Only an applied compaction is persisted by Pi as a normal `CompactionEntry`.

## experimental adapter api

Other compaction packages can opt into the same lifecycle by importing `registerAsyncCompaction` from `pi-async-compaction/core` and supplying an `AsyncCompactionAdapter<TPrepared, TResult>`. See the package-author guide in [`docs/async-compaction-adapters.md`](./docs/async-compaction-adapters.md).

The lifecycle boundary is:

1. `prepare()` snapshots package-owned compaction input from the current Pi context
2. `createSnapshot()` records validation metadata such as session id, first-kept id, model key, thinking level, and settings key
3. `run()` performs expensive work in the background with an abort signal
4. `toCompaction()` converts package-specific output into a Pi `CompactionResult`

Core still owns timeout/cancel handling, pending/ready/stale state, status display, ready-result apply, `session_before_compact` handoff, and validation. Adapters own prompt format, summary semantics, custom cut policy, details payload, and output validation beyond the core non-empty-summary guard.

This is opt-in infrastructure, not dynamic wrapping. Packages that mutate live session state directly need their own refactor before they can use it safely.

## snapshot contents

A background job records:

- `jobId`
- `sessionId`
- `snapshotLeafId`
- `firstKeptEntryId`
- `modelKey`
- `thinkingLevel`
- `settingsKey` for resolved compaction settings
- `promptVersion`
- generated `CompactionResult`

Applied entries include these fields under `details.asyncPrefixCompaction`, while preserving Pi's compaction details such as `readFiles` and `modifiedFiles` at top level.

## preparation and summary generation

Pi does not currently export `prepareCompaction()`, so the extension mirrors Pi's preparation structure locally using exported primitives:

- `findCutPoint()` for boundary selection
- `buildSessionProjection()` for the previous checkpoint, retained tail and visible messages, with usage-aware local token accounting
- local file-operation extraction matching Pi's `read`/`write`/`edit` handling

Before selecting a cut, the built-in adapter excludes omitted assistant errors. It checks each active edit against the full branch because an edit can outlive its target in the projected tail. Replacements, unknown targets, and omissions of anything other than a failed assistant message still require native compaction. Custom adapters cannot hand off results with active edits.

When inheriting file metadata, preparation removes only the exact matching trailing file blocks from the previous summary input. Pi regenerates them from the merged file operations. This also avoids duplicate lists when a split turn copies the previous summary verbatim.

The default strategy uses Pi's exported:

```ts
compact(preparation, model, apiKey, headers, undefined, signal, thinkingLevel, streamFn, env, retry)
```

That means async generation uses Pi's built-in prompts and behavior for:

- previous summary update semantics
- split-turn summaries
- file-operation tags
- active model and thinking level
- resolved request headers and environment from Pi's model registry

### experimental handoff strategy

`PI_ASYNC_PREFIX_COMPACTION_STRATEGY=handoff` selects a separate generator at registration. It shares the built-in adapter's preparation, validation and marker ownership but uses prompt version `pi-handoff-v3`. Pi appends custom instructions to its own prompt, so this strategy instead calls the session model registry with a replacement system prompt. It serializes the previous summary, history and any split-turn prefix as data for one request, subject to the usual retries. It never needs the unsummarized tail.

The generator requires a normal stop with nonblank text and no tool calls. It asks for ~4,000 tokens without enforcing a hard output limit. It retains merged file operations in `details`, not an automatic trailer. Pi's synchronous fallback is unchanged. When Pi skips extension metadata, the next handoff recovers the last built-in file inventory across native checkpoints, but not across a foreign extension checkpoint. Before changing the default, compare repeated checkpoints for intent, authorization, outstanding work, implementation state and unsupported claims, then compare context saved and latency. Offline fixtures verify the partition and metadata, not the model's recall.

For handoff only, tool results longer than 2,000 UTF-16 code units share that budget between the beginning, an omission marker and the end. This preserves final errors and artifact references that Pi's head-only serialization can omit. It cannot recover details in the omitted middle or text already filtered by the tool. The original result, raw tail and native serializer are unchanged.

A handoff describes state at the cutoff. The v3 prompt separates completed, pending and uncertain work and limits permissions to the relevant assignment. The extension prepends a fixed warning to the validated text before the normal size check. The warning directs the next assistant to verify current state against later messages before retrying or reporting completion. The stale-assignment fixture projects a deliberately obsolete next step followed by a raw completion and a new assignment. It tests ordering and the warning, not whether a model follows it. Existing v1 and v2 checkpoints remain readable without rewriting them.

The prompt still asks for the decisive result, not just a path to a temporary log. It separates prior reports from directly observed evidence and asks for exact error quotes and artifact references. The synthetic resume case in `test/handoff.test.ts` checks these instructions and the input after a checkpoint. When evaluating generated output, fail the case if it loses the error or durable reference, treats an expired log as proof, revives revoked approval, or repeats an operation whose status is unknown. The test uses a fake provider and cannot establish generation quality.

### handoff benchmark

On 2026-12-23 we compared the extension's default Pi generator and handoff **v1** with GPT-6.3 Astra through Pi 1.10.0. Two synthetic sessions each went through three successive compactions, including one split turn. Each strategy received identical new messages, carried its own previous output forward and retained the same one-message tail. Paired runs ran concurrently with retries off. A separate tool-free request tested continuation after each final checkpoint.

| Across six checkpoints per strategy | Pi | Handoff |
|---|---:|---:|
| Estimated message tokens after compaction, summed | 18,188 | 3,802 |
| Provider input tokens for summarization | 35,023 | 33,407 |
| Provider output tokens for summarization | 4,747 | 3,075 |
| Catalog estimate for summarization only (USD) | $0.4701 | $0.3903 |
| Summary characters excluding automatic lists | 21,606 | 14,869 |
| Summarization requests | 8 | 6 |
| Median elapsed time per checkpoint | 21.7 s | 13.4 s |

These are catalog estimates, not billed amounts. Pi returned zero cache counts for both strategies. These can be defaults, so cache activity is unknown. We did not capture usage for the continuation probes, so we cannot compare total cost per verified outcome.

The file-heavy restart task reached 361 tracked paths. Its final projected context fell from ~7,093 to ~878 tokens. The smaller invoice audit reached 17 paths and fell from ~1,489 to ~595. File inventories accounted for 50,804 of the 57,541 characters saved. Both strategies retained identical structured file metadata at every cut.

In manual review, both strategies proposed checking an existing benchmark before retrying it. Both also respected a later no-tools instruction in the audit. Handoff distinguished reported test results from visible tool evidence. These are single samples on one model, not a production speed or recall guarantee. The token estimates exclude system and tool definitions, and their sum is not a billing measurement. The short retained tail isolates summary overhead; larger tails reduce the percentage saved.

### when does early compaction pay off?

Keep the existing start window and native safety threshold. A smaller context is not necessarily cheaper than retaining an already cached prefix. Do not rewrite history to chase possible cache hits.

For a sensitivity check, compare keeping the prefix for another `N` requests with generating one checkpoint now. Assume unchanged task quality, identical new work, no intervening mandatory compaction and a fixed reusable portion of the context. In units of one uncached input token:

- `B` and `A`: estimated message tokens before and after compaction.
- `G`: summary input plus five times summary output, using the earlier benchmark's catalog price ratio. Treating all summary input as uncached is a modeling assumption, not a verified cache measurement.
- `r`: price of reading the old prefix or reusing the new one. `w`: price of populating the new prefix on first use.
- `p`: probability the checkpoint replaces the prefix for those requests. Otherwise the generation cost is wasted and the old prefix remains.

With no subsequent request, generation costs `G` and saves nothing. For `N ≥ 1`, generating now costs less only if `p × [N × (B − A) × r − A × (w − r)] > G`. This charges for rebuilding the retained tail as well as the summary. The first checkpoints of the two v1 tasks give these illustrative break-even points:

| Task | B → A | G | No cache | Warm cache | Warm cache, 50% usable |
|---|---:|---:|---:|---:|---:|
| Restart | 7,683 → 514 | 11,681 | 2 requests | 17 | 34 |
| Invoice | 672 → 399 | 2,635 | 10 requests | 110 | 207 |

Assumptions: `w = 1`, `r = 1` without caching or `0.1` when warm, `p = 1` unless noted. These are not observed cache hits, billing or estimates of actual remaining session length. Higher write prices, partial hits, model changes and retries change the comparison.

Pressure can override the economics. Replaying `test-fixtures/edc-real-long-session.jsonl` without applying any cuts, we estimated projected message tokens at each assistant response including its adjacent tool results. With a 100,000-token window, 16,384 reserved and 20,000 kept, the first preparable snapshot at a 0.5 ratio left 33,043 tokens before the native threshold (41 more assistant boundaries until crossing). At 0.8 it left 3,419 (3 boundaries). At 128,000 the same trace first reached 0.8 on its **last** response, with no observed subsequent use. These are headroom estimates, not wall-clock predictions. An earlier start buys time to finish before fallback but risks more unused work. A later start preserves the warm prefix longer but can miss the window.

For a deployment comparison, match tasks and verify outcomes independently, including permissions, outstanding work and correct continuation. Divide total request costs across **all** attempts (including discarded generation, retries, fallback and subsequent turns) by the number of verified outcomes. Do not count a committed async summary twice. Report incomplete coverage or zero verified outcomes as unknown, not zero cost. Local diagnostics alone cannot establish task success or complete billing. Downstream usage comes from the persisted assistant message only; Pi can account separately for tools and other work.

## prefix/tail partition

The background summary covers entries before the snapshotted `firstKeptEntryId`. At apply time the rebuilt context is previewed as:

```text
async summary(snapshot prefix) + current branch messages from firstKeptEntryId onward
```

Messages appended after the snapshot remain raw tail, verbatim and ordered, as long as the current branch still contains both `firstKeptEntryId` and `snapshotLeafId` in the expected order.

With [local diagnostics](README.md#lifecycle-diagnostics), capture the branch leaf ID in memory at readiness. At confirmation, reuse the projection ending at the committed checkpoint, not the possibly newer live leaf. Count messages in the interval (snapshot leaf, ready leaf] by branch position, not wall time. Omit that count if either boundary is missing or out of order. Omit negative or invalid cutoff ages. The retained-tail counters recognize `pi-tasks-event` via `details.event.type` (`task.created`, `task.reassigned`, `task.completed`) separately from worker tool results. No task text, task IDs or leaf IDs enter the log.

## apply validation

Before returning a ready result, the extension validates:

1. no custom `/compact <instructions>` were supplied and Pi is not retrying an overflow
2. session id matches
3. active model matches
4. thinking level matches
5. compaction settings match
6. result `firstKeptEntryId` still matches the snapshotted `firstKeptEntryId`
7. current branch contains `firstKeptEntryId`
8. `firstKeptEntryId` is not a `toolResult`
9. current branch contains `snapshotLeafId`
10. `firstKeptEntryId` appears before or at `snapshotLeafId`
11. previewed post-apply context fits under `contextWindow - event.preparation.settings.reserveTokens`
12. no later checkpoint superseded the snapshot
13. any new recovery omission, including an earlier handler's boundary draft, targets a failed assistant message strictly after the first kept entry

If any check fails, the job becomes stale and Pi falls back to synchronous compaction.

## ready-job replacement

A pending background job sets Pi's adapter-scoped extension status to `<adapter label>: preparing`. When the job becomes ready, the extension attempts to apply it if Pi is idle and has no queued messages. If Pi is actively responding, the job remains ready for the next continuing `turn_end` boundary (when usage is over the async threshold) or for `agent_settled`. Otherwise the job remains ready and Pi's extension status becomes `<adapter label>: ready`.

A ready job triggers Pi compaction via `ctx.compact()` from a safe boundary (`agent_settled` or immediate background completion while already idle). During an over-threshold active turn, it is instead returned as a `turn_end` compaction draft appended after earlier handlers' drafts. Pi emits no `session_compact` or `compaction_end` event for that draft, so the extension records the proposal leaf and confirms a matching marker after that leaf at the next `turn_start`, `turn_end` or `agent_settled`; a missing entry records an apply failure. If compaction does not run immediately or the ready job remains around, it is kept while it still validates and its preview fits. If later turns make the ready summary too large to apply, or session/model/thinking/settings drift makes it unusable, a new `turn_end` crossing supersedes it and starts a replacement background job.

The extension skips starting a new job when an earlier handler has proposed an edit or checkpoint that Pi has not yet committed. Pending jobs are not replaced; `/async-compact-now` is a no-op while a job is pending. If Pi compacts while a job is pending, the job is staled with `sync_fallback` and Pi compacts synchronously. Automatic and manual jobs use `PI_ASYNC_PREFIX_COMPACTION_TIMEOUT_MS`, which defaults to 30 minutes for the entire job. Interactive sessions receive a generic warning on timeout or background failure. Boundary drafts include provider usage when available.

## invalidation reasons

Possible reasons:

- `first_kept_missing`
- `first_kept_tool_result`
- `snapshot_leaf_missing`
- `first_kept_after_snapshot`
- `first_kept_mismatch`
- `model_changed`
- `session_changed`
- `thinking_changed`
- `settings_changed`
- `custom_instructions`
- `context_edited`
- `too_large`
- `superseded`
- `sync_fallback`
- `cancelled`
- `timeout`
- `failed`

## configuration

Environment variables:

```bash
# optional; built-in default is 0.8, use 0.5 to start precomputing around half context
PI_ASYNC_PREFIX_COMPACTION_START_RATIO=0.5
PI_ASYNC_PREFIX_COMPACTION_TIMEOUT_MS=1800000
```

Pi compaction settings remain the source of truth for reserve and keep-recent tokens:

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  }
}
```

The extension is enabled by default; `PI_ASYNC_PREFIX_COMPACTION=0` disables it. `TIMEOUT_MS=0` disables the timeout.

For opt-in local diagnostics see [lifecycle diagnostics](README.md#lifecycle-diagnostics). The logger records an applied result only after a matching session event or branch confirmation. It estimates context at the persisted entry rather than at the next turn.

## limitations

- In-memory only: pending/ready summaries do not survive process restart or `/reload`.
- One job only: pending/ready jobs block new jobs until applied, failed, or staled.
- Preparation mirrors Pi's internal `prepareCompaction()` because it is not exported yet; this should be replaced with the real exported function if Pi exposes it.
- Automatic start requires a non-empty token window: `floor(contextWindow * START_RATIO) < tokens <= contextWindow - reserveTokens`.
- Ready summaries usually wait for `ctx.isIdle()` and no pending queued messages; an active turn over the async threshold applies them at a completed continuing `turn_end` boundary and is never aborted.
- No metrics service, provider billing integration, or separate status command. Package authors can opt into synchronous structured lifecycle events through `registerAsyncCompaction(..., { onLifecycleEvent })`; see [the adapter guide](./docs/async-compaction-adapters.md#lifecycle-diagnostics).
- `customInstructions` forces fallback to normal compaction.

## installation and test commands

Local install:

```bash
pi install .
```

One-off run:

```bash
pi -e .
```

Manual async start:

```text
/async-compact-now
```
