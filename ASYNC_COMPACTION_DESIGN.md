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

`PI_ASYNC_PREFIX_COMPACTION_STRATEGY=handoff` selects a separate generator at registration. It shares the built-in adapter's preparation, validation and marker ownership but uses prompt version `pi-handoff-v1`. Pi appends custom instructions to its own prompt, so this strategy instead calls the session model registry with a replacement system prompt. It serializes the previous summary, history and any split-turn prefix as data for one request, subject to the usual retries. It never needs the unsummarized tail.

The generator requires a normal stop with nonblank text and no tool calls. It asks for ~4,000 tokens without enforcing a hard output limit. It retains merged file operations in `details`, not an automatic trailer. Pi's synchronous fallback is unchanged. When Pi skips extension metadata, the next handoff recovers the last built-in file inventory across native checkpoints, but not across a foreign extension checkpoint. Before changing the default, compare repeated checkpoints for intent, authorization, outstanding work, implementation state and unsupported claims, then compare context saved and latency. Offline fixtures verify the partition and metadata, not the model's recall.

### handoff benchmark

On 2026-12-23 we compared the extension's default Pi generator and handoff with GPT-6.3 Astra through Pi 1.10.0. Two synthetic sessions each went through three successive compactions, including one split turn. Each strategy received identical new messages, carried its own previous output forward and retained the same one-message tail. Paired runs ran concurrently with retries off. A separate tool-free request tested continuation after each final checkpoint.

| Across six checkpoints per strategy | Pi | Handoff |
|---|---:|---:|
| Estimated message tokens after compaction, summed | 18,188 | 3,802 |
| Provider output tokens for summarization | 4,747 | 3,075 |
| Summary characters excluding automatic lists | 21,606 | 14,869 |
| Summarization requests | 8 | 6 |
| Median elapsed time per checkpoint | 21.7 s | 13.4 s |

The file-heavy restart task reached 361 tracked paths. Its final projected context fell from ~7,093 to ~878 tokens. The smaller invoice audit reached 17 paths and fell from ~1,489 to ~595. File inventories accounted for 50,804 of the 57,541 characters saved. Both strategies retained identical structured file metadata at every cut.

In manual review, both strategies proposed checking an existing benchmark before retrying it. Both also respected a later no-tools instruction in the audit. Handoff distinguished reported test results from visible tool evidence. These are single samples on one model, not a production speed or recall guarantee. The token estimates exclude system and tool definitions, and their sum is not a billing measurement. The short retained tail isolates summary overhead; larger tails reduce the percentage saved.

## prefix/tail partition

The background summary covers entries before the snapshotted `firstKeptEntryId`. At apply time the rebuilt context is previewed as:

```text
async summary(snapshot prefix) + current branch messages from firstKeptEntryId onward
```

Messages appended after the snapshot remain raw tail, verbatim and ordered, as long as the current branch still contains both `firstKeptEntryId` and `snapshotLeafId` in the expected order.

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
