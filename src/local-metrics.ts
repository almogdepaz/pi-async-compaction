import { randomUUID } from "node:crypto";
import { closeSync, constants, openSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import { buildSessionProjection, getLatestCompactionEntry } from "@earendil-works/pi-coding-agent";
import type {
	CompactionEntry, ContextWithSystemEvent, ExtensionContext, ProjectedSessionEntry, SessionBeforeCompactEvent, SessionCompactEvent,
	SessionCompactFailedEvent, SessionEntry, TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { BUILTIN_ADAPTER_ID, HANDOFF_PROMPT_VERSION, SUMMARY_PROMPT_VERSION } from "./constants";
import type { AsyncCompactionLifecycleEvent } from "./diagnostics";
import type { ReadyJob } from "./types";
import { estimateMessagesTokens, getAsyncCompactionMarker } from "./utils";

const MAX_BYTES = 1_048_576;
type CommitSource = "boundary" | "session" | "native";

function nonnegativeCount(value: number | undefined): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function usageFields(usage: Usage | undefined) {
	// Pi may synthesize each missing count as zero. Only cost has an explicit provenance flag.
	const cost = usage?.cost;
	const total = cost && typeof cost === "object" && "totalFromProvider" in cost && cost.totalFromProvider === true
		? cost.total : undefined;
	const providerCost = typeof total === "number" && Number.isFinite(total) && total >= 0 ? total : undefined;
	return {
		inputTokens: nonnegativeCount(usage?.input) || undefined,
		outputTokens: nonnegativeCount(usage?.output) || undefined,
		cacheReadTokens: nonnegativeCount(usage?.cacheRead) || undefined,
		cacheWriteTokens: nonnegativeCount(usage?.cacheWrite) || undefined,
		providerCost,
	};
}

function checkpointStrategy(entry: CompactionEntry) {
	if (!entry.fromHook) return "native";
	const marker = getAsyncCompactionMarker(entry.details);
	if (marker?.adapterId !== BUILTIN_ADAPTER_ID) return undefined;
	if (marker.promptVersion === SUMMARY_PROMPT_VERSION) return "pi";
	if (["pi-handoff-v1", "pi-handoff-v2", HANDOFF_PROMPT_VERSION].includes(marker.promptVersion)) return "handoff";
	return undefined;
}

// Pi projects the checkpoint first, then exactly the retained tail. Use branch order, not
// message timestamps, to distinguish generation from waiting for a safe boundary.
function tailFields(entry: CompactionEntry, entries: readonly ProjectedSessionEntry[], readyLeafId: string | undefined) {
	const first = entries[1]?.sourceEntry;
	if (!first || first.id !== entry.firstKeptEntryId) return;
	const cutoffAgeMs = nonnegativeCount(Date.parse(entry.timestamp) - Date.parse(first.timestamp));
	const snapshotLeafId = getAsyncCompactionMarker(entry.details)?.snapshotLeafId;
	const snapshot = entries.findIndex(row => row.sourceEntry.id === snapshotLeafId);
	const ready = entries.findIndex(row => row.sourceEntry.id === readyLeafId);
	let messagesDuringGeneration = 0;
	let tailTaskAssignments = 0;
	let tailTaskCompletions = 0;
	let tailTaskDoneResults = 0;
	for (let i = 1; i < entries.length; i++) {
		const { messages } = entries[i]!;
		if (i > snapshot && i <= ready) messagesDuringGeneration += messages.length;
		for (const message of messages) {
			// A worker's terminal intent is not proof that the task origin accepted completion.
			if (message.role === "toolResult" && message.toolName === "agent_task_done" && !message.isError) {
				tailTaskDoneResults++;
			}
			if (message.role !== "custom" || message.customType !== "pi-tasks-event") continue;
			const details = message.details;
			if (!details || typeof details !== "object" || !("event" in details)) continue;
			const event = details.event;
			if (!event || typeof event !== "object" || !("type" in event)) continue;
			if (event.type === "task.created" || event.type === "task.reassigned") tailTaskAssignments++;
			if (event.type === "task.completed") tailTaskCompletions++;
		}
	}
	return {
		cutoffAgeMs, tailTaskAssignments, tailTaskCompletions, tailTaskDoneResults,
		messagesDuringGeneration: snapshot > 0 && ready >= snapshot ? messagesDuringGeneration : undefined,
	};
}

interface ObservedContext {
	readonly sessionId: string;
	readonly checkpointId: string;
	readonly leafId: string;
	readonly leafIndex: number;
}

/** Only the built-in registration uses this sink. Never serialize an event, entry or provider object directly. */
export function createLocalMetrics(strategy: "pi" | "handoff") {
	const directory = process.env.PI_ASYNC_PREFIX_COMPACTION_DIAGNOSTICS_DIR;
	if (!directory || !isAbsolute(directory)) return undefined;
	const file = join(directory, `async-compaction-${randomUUID()}.jsonl`);
	let bytes = 0;
	let readyMs: number | undefined;
	let readyLeafId: string | undefined;
	let job = 0;
	// Only session_before_compact opens this slot. A turn_end draft has its own confirmation path.
	let proposal: { jobId: string; sessionId: string; leafId: string; reason: SessionBeforeCompactEvent["reason"] } | undefined;
	let unconfirmedJobId: string | undefined;
	const seenFailures = new WeakSet<SessionCompactFailedEvent>();
	// At most one key per committed line in this capped file. Never retain messages or summaries.
	const committed = new Map<string, number | undefined>();
	let commitSession: string | undefined;
	let turnIndex: number | undefined;
	let observed: ObservedContext | undefined;

	function resetTurn() {
		turnIndex = undefined;
		observed = undefined;
	}

	function disable() {
		bytes = MAX_BYTES;
		console.warn("async compaction diagnostics unavailable; disabled for this registration");
	}

	function record(fields: () => Record<string, string | number | undefined> | undefined) {
		if (bytes >= MAX_BYTES) return;
		try {
			const data = fields();
			if (!data) return;
			const line = JSON.stringify({ atMs: Date.now(), strategy, ...data }) + "\n";
			const length = Buffer.byteLength(line);
			if (bytes + length > MAX_BYTES) {
				bytes = MAX_BYTES;
				return;
			}
			const flag = constants.O_WRONLY | constants.O_NOFOLLOW |
				(bytes === 0 ? constants.O_CREAT | constants.O_EXCL : constants.O_APPEND);
			const fd = openSync(file, flag, 0o600);
			try {
				writeFileSync(fd, line);
			} finally {
				closeSync(fd);
			}
			bytes += length;
		} catch {
			disable();
		}
	}

	function unconfirmed() {
		if (!proposal) return;
		unconfirmedJobId = proposal.jobId;
		proposal = undefined;
		return { event: "session_unconfirmed", job, wastedWork: "possible" };
	}

	function followsProposal(branch: readonly SessionEntry[], session: string, entryId: string) {
		if (!proposal || proposal.sessionId !== session) return false;
		const { leafId } = proposal;
		const index = branch.findIndex(entry => entry.id === leafId);
		return index >= 0 && branch.some((entry, i) => i > index && entry.type === "compaction" && entry.id === entryId);
	}

	return {
		onGenerationReady(ctx: ExtensionContext) {
			if (bytes >= MAX_BYTES) return;
			try {
				readyLeafId = ctx.sessionManager.getLeafId() ?? undefined;
			} catch {
				disable();
			}
		},
		onSessionProposal(ctx: ExtensionContext, ready: ReadyJob, event: SessionBeforeCompactEvent) {
			if (bytes >= MAX_BYTES) return;
			try {
				const leafId = ctx.sessionManager.getLeafId();
				if (leafId) proposal = { jobId: ready.jobId, sessionId: ready.sessionId, reason: event.reason, leafId };
			} catch {
				disable();
			}
		},
		onOtherSessionResult(ctx: ExtensionContext, event: SessionCompactEvent | SessionCompactFailedEvent, entryId?: string) {
			if (!proposal) return;
			record(() => {
				if (!proposal || proposal.reason !== event.reason) return;
				const session = ctx.sessionManager.getSessionId();
				if ("compactionEntry" in event) {
					if (!entryId || !followsProposal(ctx.sessionManager.getBranch(), session, entryId)) return;
				} else {
					// Pi supplies no attempt ID for failures. Exact replays cannot close the next job.
					if (seenFailures.has(event) || proposal.sessionId !== session || proposal.leafId !== ctx.sessionManager.getLeafId()) return;
					seenFailures.add(event);
				}
				return unconfirmed();
			});
		},
		endSession() {
			resetTurn();
			record(unconfirmed);
		},
		onLifecycleEvent(event: AsyncCompactionLifecycleEvent, ready: ReadyJob | undefined) {
			if (event.event === "started") {
				record(unconfirmed);
				job++;
				readyMs = undefined;
				readyLeafId = undefined;
				unconfirmedJobId = undefined;
			}
			if (event.event === "failed" && event.phase === "apply") {
				// ctx.compact may also call onError after Pi's terminal session event.
				if (event.jobId === unconfirmedJobId) return;
				if (event.jobId === proposal?.jobId) proposal = undefined;
			}
			if (event.event === "ready") readyMs = event.durationMs;
			record(() => ({
				event: event.event, job,
				durationMs: event.event === "started" ? undefined : event.durationMs,
				readyWaitMs: event.event === "handed_off" && readyMs !== undefined
					? Math.max(0, event.durationMs - readyMs) : undefined,
				phase: event.event === "failed" ? event.phase : undefined,
				reason: event.event === "invalidated" ? event.reason : undefined,
				wastedWork: event.event === "invalidated" || event.event === "failed" ? event.wastedWork : undefined,
				...(event.event === "ready" ? { usageScope: "generation", ...usageFields(ready?.result.usage) } : {}),
			}));
		},
		onCommitted(ctx: ExtensionContext, source: CommitSource, entryId: string) {
			record(() => {
				const session = ctx.sessionManager.getSessionId();
				if (commitSession !== session) {
					committed.clear();
					commitSession = session;
				}
				if (committed.has(entryId)) return;
				const branch = ctx.sessionManager.getBranch();
				const index = branch.findIndex(entry => entry.id === entryId);
				const entry = branch[index];
				if (entry?.type !== "compaction") return;
				if (source === "native" && (entry.fromHook || getLatestCompactionEntry(branch)?.id !== entryId)) return;
				if (source === "session") {
					if (!entry.fromHook || !followsProposal(branch, session, entryId)) return;
					proposal = undefined;
				}
				const localJob = source === "native" ? undefined : job;
				committed.set(entryId, localJob);
				// Confirmation may arrive after more messages. Compare the same prefix on both sides.
				const before = branch.slice(0, index);
				const after = buildSessionProjection(branch.slice(0, index + 1));
				const previous = getLatestCompactionEntry(before);
				return {
					event: "committed", source, job: localJob,
					summaryChars: nonnegativeCount(entry.summary?.length),
					previousSummaryChars: previous ? nonnegativeCount(previous.summary?.length) : 0,
					usageScope: source === "native" ? "generation" : "generation_copy",
					...usageFields(entry.usage),
					estimatedTokensBefore: nonnegativeCount(estimateMessagesTokens(buildSessionProjection(before).messages)),
					estimatedTokensAfter: nonnegativeCount(estimateMessagesTokens(after.messages)),
					...(source === "native" ? {} : tailFields(entry, after.entries, readyLeafId)),
				};
			});
		},
		resetTurn,
		startTurn(index: number) {
			turnIndex = index;
			observed = undefined;
		},
		// Last portable structured transcript hook; later handlers or transports can still rewrite it.
		onContext(event: ContextWithSystemEvent, ctx: ExtensionContext) {
			observed = undefined;
			if (bytes >= MAX_BYTES || turnIndex === undefined) return;
			try {
				const summary = event.messages.find(message => message.role === "compactionSummary");
				if (!summary || ctx.signal?.aborted) return;
				const branch = ctx.sessionManager.getBranch();
				const checkpoint = getLatestCompactionEntry(branch);
				if (!checkpoint || typeof checkpoint.summary !== "string" || !checkpoint.summary || checkpoint.summary !== summary.summary ||
					checkpoint.tokensBefore !== summary.tokensBefore || Date.parse(checkpoint.timestamp) !== summary.timestamp) return;
				observed = {
					sessionId: ctx.sessionManager.getSessionId(), checkpointId: checkpoint.id,
					leafId: branch[branch.length - 1]!.id, leafIndex: branch.length - 1,
				};
			} catch {
				disable();
			}
		},
		endTurn(event: TurnEndEvent, ctx: ExtensionContext) {
			const request = observed;
			const index = turnIndex;
			resetTurn();
			if (!request || index !== event.turnIndex || event.outcome !== "completed") return;
			record(() => {
				if (ctx.signal?.aborted || ctx.sessionManager.getSessionId() !== request.sessionId) return;
				const branch = ctx.sessionManager.getBranch();
				if (branch[request.leafIndex]?.id !== request.leafId) return;
				const checkpoint = getLatestCompactionEntry(branch);
				if (!checkpoint || checkpoint.id !== request.checkpointId) return;
				// A turn index restarts on retry. Require a newly persisted assistant after this request's leaf.
				const response = branch.find((entry, i) => i > request.leafIndex &&
					entry.type === "message" && entry.message.role === "assistant");
				if (response?.type !== "message" || response.id !== event.messageEntryId || response.message.role !== "assistant") return;
				return {
					event: "checkpoint_context", checkpointStrategy: checkpointStrategy(checkpoint),
					job: request.sessionId === commitSession ? committed.get(checkpoint.id) : undefined,
					usageScope: "downstream", ...usageFields(response.message.usage),
				};
			});
		},
	};
}
