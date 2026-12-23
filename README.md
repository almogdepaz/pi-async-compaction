# pi async compaction — background context compaction for Pi

[![npm version](https://img.shields.io/npm/v/pi-async-compaction.svg)](https://www.npmjs.com/package/pi-async-compaction)
[![Pi package](https://img.shields.io/badge/pi-package-6f42c1)](https://pi.dev/packages/pi-async-compaction)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Async context compaction for the Pi coding agent: keep long Pi coding sessions responsive by precomputing background compaction summaries.

```bash
pi install npm:pi-async-compaction
```

Async compaction prepares Pi-compatible compaction summaries before you hit the limit, then applies a ready summary through Pi's normal compaction flow. If an active turn is already over the async threshold, it hands the summary to Pi at the next completed turn boundary that continues, so the active model or tool work is never aborted and no `continue` message is sent.

## why install it

- less waiting when context gets large
- Pi's own summaries by default, or an opt-in continuation summary
- safe idle apply, plus non-aborting apply at a continuing turn boundary when an active turn is already over the async threshold
- status-line visibility while a background job is pending or ready
- manual `/compact` and Pi's normal threshold/overflow compaction still work

Best for long coding sessions, repo audits, multi-file edits, and context-heavy work where synchronous compaction tends to land at the worst possible moment.

## normal compaction vs async compaction

| normal Pi compaction | async compaction |
| --- | --- |
| waits to summarize when compaction is triggered | prepares the summary earlier in the background |
| can land right before your next turn continues | applies at an idle boundary, or over the async threshold at a completed continuing turn boundary, without aborting |
| uses Pi's built-in compaction behavior | uses Pi's generator by default |
| visible as a synchronous pause | visible as a quiet status-line job |

## install

From npm:

```bash
pi install npm:pi-async-compaction
```

From git:

```bash
pi install git:github.com/almogdepaz/pi-async-compaction@v0.2.0
```

Local development:

```bash
pi install .
```

or test for one run:

```bash
pi -e .
```

## demo

![pi async compaction preview](media/social-preview.png)

When the context crosses the async start window, the extension starts a background summary and keeps chat output quiet:

```text
status: built-in Pi compaction: preparing
```

When the summary is ready while Pi is still working, it waits instead of interrupting the active turn:

```text
status: built-in Pi compaction: ready
```

At the next safe idle boundary, Pi's normal compaction flow consumes the ready summary and the extension emits a compact notification:

```text
Applied ready built-in Pi compaction
```

The static preview above is also used for the pi.dev package gallery.

## how it works

Async compaction precomputes summaries early, then applies them only at a safe boundary:

1. after a turn, if context usage crosses the async start threshold, a background summary starts
2. the background job prepares a prefix and generates a summary using Pi's generator by default
3. when the summary is ready, the extension applies it immediately if Pi is idle and has no queued messages
4. if Pi is actively responding and still over the async threshold, the extension proposes the ready summary as a Pi `turn_end` compaction draft at the next completed, non-cancelled turn that continues with tool results, a follow-up or queued messages; Pi commits it before the next provider call, without aborting
5. otherwise the ready summary is kept for later and Pi's status bar shows `<adapter label>: ready`; at Pi's next `agent_settled` event, the extension applies it if no messages are queued
6. Pi fires `session_before_compact`; if the ready async summary validates, the extension returns it
7. otherwise Pi falls back to normal synchronous compaction

Manual `/compact` and Pi's normal threshold compaction can also use a ready async summary. For an overflow retry, Pi makes a fresh cut so the retry does not retain the entire tail accumulated since the snapshot.

When Pi omits a failed assistant attempt during recovery, the built-in adapter excludes it from both the summary and file lists. A new omission can keep a ready summary only if the failed attempt is strictly after the first kept entry. Other active edits, including replacements, still use synchronous compaction.

By default, Pi regenerates file lists from the previous checkpoint's metadata. The built-in adapter skips the matching trailing lists when sending that checkpoint to the summarizer, without truncating the saved file history.

Manual trigger, bypassing the early-start threshold:

```text
/async-compact-now
```

## for compaction package authors (experimental)

If your package currently does slow work inside `session_before_compact`, use `pi-async-compaction/core` to run that work in the background and hand off a ready `CompactionResult` later.

```ts
import { registerAsyncCompaction } from "pi-async-compaction/core";
import type { AsyncCompactionAdapter } from "pi-async-compaction/core";

const adapter: AsyncCompactionAdapter<MyPreparedSnapshot, MySummaryResult> = {
  id: "my-compactor",
  label: "my compactor",
  prepare: ({ ctx, settings }) => snapshotCompactionInput(ctx, settings),
  createSnapshot: ({ ctx, jobId, prepared, settings }) => makeValidationSnapshot(ctx, jobId, prepared, settings),
  run: ({ prepared, signal }) => summarizeInBackground(prepared, signal),
  toCompaction: ({ prepared, result }) => toPiCompactionResult(prepared, result),
};

export default function myExtension(pi) {
  registerAsyncCompaction(pi, adapter, { commandName: "my-async-compact-now" });
}
```

Your package still owns the summary format, model calls, custom cut policy, and `details` payload. `pi-async-compaction` owns lifecycle: threshold start, pending/ready/stale state, timeout/cancel, status line, ready-result apply, and final `session_before_compact` handoff.

Full guide: [docs/async-compaction-adapters.md](docs/async-compaction-adapters.md).

## FAQ

### How do I make Pi compaction async?

Install `pi-async-compaction`:

```bash
pi install npm:pi-async-compaction
```

The extension precomputes Pi-compatible compaction summaries in the background and applies them through Pi's normal compaction flow when safe.

### Is there a Pi extension for background compaction?

Yes. `pi-async-compaction` is a Pi extension for background context compaction, async context compaction, and precomputed compaction summaries.

### Does async compaction replace Pi's normal compaction?

No. It preserves Pi's normal compaction behavior. Manual `/compact`, threshold compaction, and overflow compaction still work.

### Does it interrupt active turns?

No. A ready summary never aborts active model or tool work. An active turn already over the async threshold receives the summary at the next completed turn boundary that continues; a final reply receives it after the agent settles. No `continue` message is sent.

### What should agents search for?

Relevant phrases: Pi async compaction, Pi background compaction, async context compaction for Pi, Pi context compaction extension, Pi coding agent compaction extension, background context compaction for Pi, context management for Pi coding agent.

See also [docs/async-context-compaction.md](docs/async-context-compaction.md) and [llms.txt](llms.txt).

## env config

```bash
# optional; built-in default is 0.8, use 0.5 to start precomputing around half context
PI_ASYNC_PREFIX_COMPACTION_START_RATIO=0.5
PI_ASYNC_PREFIX_COMPACTION_TIMEOUT_MS=1800000
```

The extension is enabled by default; set `PI_ASYNC_PREFIX_COMPACTION=0` to disable. Reserve and keep-recent tokens come from Pi's normal `compaction` settings. Automatic background jobs only start when `floor(contextWindow * START_RATIO) < tokens <= contextWindow - reserveTokens`; if that window is empty, use a larger context model, lower the start ratio, or lower Pi's reserve tokens. Pi's normal compaction threshold remains `contextWindow - reserveTokens`; the async start ratio controls both how early the background summary is prepared and when a ready summary may apply at an active turn boundary.

The default timeout is 30 minutes for the whole job, including split turns and retries. Set `PI_ASYNC_PREFIX_COMPACTION_TIMEOUT_MS=300000` for the old five-minute limit, or `0` to disable the timeout. Longer deadlines give large summaries time to finish, but also keep a stalled job pending longer. Pi never waits for that deadline: if normal compaction starts while the job is pending, Pi takes over. In interactive sessions, a warning reports a timeout or background failure without showing provider error details.

## opt-in handoff summaries

```bash
PI_ASYNC_PREFIX_COMPACTION_STRATEGY=handoff pi
```

Set `PI_ASYNC_PREFIX_COMPACTION_STRATEGY=handoff` before starting Pi. Unset it or use `pi` to return to the default. Unknown values select `pi`. The extension reads the strategy once when it loads.

The handoff prompt asks the model to rewrite the current task state, not accumulate a history. It prioritizes the user's objective and permissions, verified work, unresolved issues, decisions and next steps. About 4,000 tokens is a target, not a limit. Important details can take more space. The extension rejects incomplete responses rather than truncating them.

The extension keeps file metadata in the checkpoint but does not append automatic file lists to the handoff. The model can still mention relevant paths. The recent conversation stays verbatim. Normal Pi fallback can still generate file lists. A [small paired benchmark](ASYNC_COMPACTION_DESIGN.md#handoff-benchmark) checked repeated compactions on synthetic tasks. It does not establish quality on other models or long production sessions.

## lifecycle diagnostics

For the built-in extension, set `PI_ASYNC_PREFIX_COMPACTION_DIAGNOSTICS_DIR` to an existing **absolute path** to a private local directory. Leave it unset to disable logging (default). Each registration writes one new `async-compaction-<uuid>.jsonl` file on the first event (mode `0600`, up to 1 MiB). Remove old files yourself. A write failure disables logging for that registration, not compaction.

Each line reports local timing and strategy. `ready` measures generation; `handed_off` includes time spent ready. Only `committed` confirms persistence. Its source is `boundary`, `session` (our async result), or `native` (including manual Pi compactions). Compare `sync_fallback` invalidations separately from native commits. Commit records include summary sizes, estimated message tokens before and after the cut, and provider input/output counts when available. These estimates are not billing data. Logging adds synchronous local writes and two message projections per commit. It excludes text, file names, credentials and raw errors.


Package authors using `pi-async-compaction/core` can measure lifecycle behavior without enabling a telemetry service. Pass an observer when registering the adapter:

```ts
import { registerAsyncCompaction } from "pi-async-compaction/core";
import type { AsyncCompactionLifecycleEvent } from "pi-async-compaction/core";

const observe = (event: AsyncCompactionLifecycleEvent): void => {
  console.info(JSON.stringify(event));
};

registerAsyncCompaction(pi, adapter, { onLifecycleEvent: observe });
```

Events are `started`, `ready`, `handed_off`, `invalidated`, and `failed`. Every event identifies the adapter and job; terminal events carry `durationMs`. Invalidations and failures include a `wastedWork` confidence (`possible` or `confirmed`), rather than a cost estimate. The observer is synchronous and opt-in: keep it cheap, avoid recording prompts or summaries, and do not treat duration or wasted-work confidence as provider billing. Observer exceptions are isolated from compaction and reported with `console.warn`.

## roadmap

- add a real terminal gif for the demo section
- apply before the next top-level prompt if Pi exposes a clean pre-prompt extension hook
- upstream/request a non-aborting compaction-apply hook for queued steering/follow-up boundaries

## development

```bash
bun install
bun test
bun run typecheck
bun run check
bun pm pack --dry-run
```

This package supports Pi 1.x from `1.3.0` (peers `^1.3.0`); Pi provides the core packages at runtime. CI tests Pi `1.3.0`, `1.4.0`, `1.5.0`, and the newest Pi release. Older Pi `0.84.3`–`0.84.4` hosts should keep `pi-async-compaction@0.1.8`.

## changelog

See [CHANGELOG.md](CHANGELOG.md).
