import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { buildSessionProjection, createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type CompactionResult } from "@earendil-works/pi-coding-agent";
import asyncPrefixCompaction from "../src/index";
import { handOffReadyJob, startAsyncJobWithDeps } from "../src/job";
import { assistantEntry, asyncJobContext, asyncJobDeps, compactableEntries, compactionEntry, extensionHarness, ownAsyncMarker, readyJob, settings, timestamp, turnEndEvent, validationEvent } from "./test-fixtures";

const strategy = "PI_ASYNC_PREFIX_COMPACTION_STRATEGY";
const diagnostics = "PI_ASYNC_PREFIX_COMPACTION_DIAGNOSTICS_DIR";
const original = [strategy, diagnostics].map(key => [key, process.env[key]] as const);
let directory: string | undefined;

afterEach(() => {
	for (const [key, value] of original) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	if (directory) rmSync(directory, { recursive: true, force: true });
	directory = undefined;
});

test.each([
	[undefined, "pi-compact-background-v1"],
	["pi", "pi-compact-background-v1"],
	["unknown", "pi-compact-background-v1"],
	["handoff", "pi-handoff-v3"],
] as const)("strategy %s selects a built-in adapter once at registration", (mode, expected) => {
	if (mode === undefined) delete process.env[strategy];
	else process.env[strategy] = mode;
	let version: string | undefined;
	const { handlers } = extensionHarness({
		startAsyncJob: (ctx, _state, options) => {
			const adapter = options?.adapter;
			const prepared = adapter?.prepare({ ctx, settings });
			if (!adapter || !prepared) throw new Error("missing adapter or preparation");
			version = adapter.createSnapshot({ ctx, settings, prepared, jobId: "1" }).promptVersion;
			return "nothing_to_compact";
		},
	});
	delete process.env[strategy];
	handlers.get("turn_end")!(turnEndEvent(), asyncJobContext(compactableEntries()));
	expect(version).toBe(expected);
});

function enableDiagnostics() {
	directory = mkdtempSync(join(tmpdir(), "compaction-diag-"));
	process.env[diagnostics] = directory;
	process.env[strategy] = "pi";
	return directory;
}

function records(dir: string) {
	const files = readdirSync(dir);
	expect(files).toHaveLength(1);
	const file = join(dir, files[0]!);
	expect(statSync(file).mode & 0o777).toBe(0o600);
	const contents = readFileSync(file, "utf8");
	expect(contents).not.toContain("SECRET");
	return contents.trim().split("\n").map(line => JSON.parse(line));
}

const usage = {
	input: 20, output: 4, totalTokens: 34, cacheRead: 8, cacheWrite: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.012, totalFromProvider: true },
	toJSON() { throw new Error("SECRET raw usage"); },
};
const counts = { inputTokens: 20, outputTokens: 4, cacheReadTokens: 8, cacheWriteTokens: 2, providerCost: 0.012 };

test("local metrics separate generation, handoff and confirmed application without recording content", async () => {
	const dir = enableDiagnostics();
	const entries = compactableEntries();
	const context = asyncJobContext(entries);
	const ctx = {
		...context, isIdle: () => false,
		sessionManager: { ...context.sessionManager, getLeafEntry: () => entries.at(-1) },
	};
	const deps = asyncJobDeps({
		buildAsyncCompactionResult: async prep => ({
			firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore,
			summary: "SECRET summary", details: { readFiles: ["SECRET.ts"] },
			usage,
		}),
	});
	const { handlers } = extensionHarness({ startAsyncJob: (context, state) => startAsyncJobWithDeps(context, state, deps) });
	handlers.get("turn_end")!(turnEndEvent(), ctx);
	await Promise.resolve();
	const result = await handlers.get("session_before_compact")!(validationEvent(), ctx) as { compaction: CompactionResult };
	expect(records(dir).map(event => event.event)).toEqual(["started", "ready", "handed_off"]);
	const entry = { ...result.compaction, id: "c", parentId: "u2", timestamp: new Date(0).toISOString(), type: "compaction" as const, fromHook: true };
	entries.push(entry);
	handlers.get("session_compact")!({ fromExtension: true, compactionEntry: entry }, ctx);
	const events = records(dir);
	expect(events[1]).toMatchObject({ durationMs: expect.any(Number), usageScope: "generation", job: 1, ...counts });
	expect(events[2]).toMatchObject({ readyWaitMs: expect.any(Number) });
	expect(events[3]).toMatchObject({ event: "committed", source: "session", strategy: "pi",
		usageScope: "generation_copy", job: 1, ...counts, summaryChars: 14, previousSummaryChars: 0,
		estimatedTokensBefore: expect.any(Number), estimatedTokensAfter: expect.any(Number) });
	expect(events[3]).not.toHaveProperty("cutoffAgeMs"); // commit timestamp precedes the tail
	// Pi 1.10 finds the first entry with matching summary text, even for a later commit.
	entries.push({ ...entry, id: "native", parentId: "c", fromHook: false, details: undefined });
	handlers.get("session_compact")!({ fromExtension: false, compactionEntry: entry }, ctx);
	expect(records(dir).slice(4)).toEqual([expect.objectContaining({ event: "committed", source: "native",
		previousSummaryChars: 14, usageScope: "generation", ...counts })]);
	expect(records(dir).at(-1)).not.toHaveProperty("tailTaskAssignments");
});

test("committed tail metrics separate snapshot, generation, waiting and late confirmation", async () => {
	const dir = enableDiagnostics();
	const entries = compactableEntries();
	const context = asyncJobContext(entries);
	const ctx = { ...context, isIdle: () => false, sessionManager: { ...context.sessionManager, getLeafEntry: () => entries.at(-1) } };
	const deps = asyncJobDeps();
	const { handlers } = extensionHarness({
		startAsyncJob: (ctx, state, options) => startAsyncJobWithDeps(ctx, state, deps, { force: false, ...options, adapter: deps.adapter }),
	});
	const taskEvent = (type: string) => entries.push({
		type: "custom_message", id: "SECRET-" + entries.length, parentId: entries.at(-1)!.id, timestamp,
		customType: "pi-tasks-event", display: true, content: "SECRET task.completed",
		details: { event: { type, taskId: "SECRET" } },
	});
	handlers.get("turn_end")!(turnEndEvent(), ctx);
	taskEvent("task.created");
	entries.push({ type: "custom", id: "meta", parentId: entries.at(-1)!.id, timestamp, customType: "not-a-message", data: {} });
	await Promise.resolve();
	expect(records(dir).at(-1).event).toBe("ready");
	taskEvent("task.reassigned");
	taskEvent("task.completed");
	taskEvent("task.information");
	entries.push({
		type: "message", id: "done", parentId: entries.at(-1)!.id, timestamp,
		message: { role: "toolResult", toolName: "agent_task_done", toolCallId: "SECRET", isError: false,
			content: [], timestamp: Date.parse(timestamp), details: { requestedStatus: "completed", observedCanonicalStatus: "active" } },
	});
	const { compaction } = await handlers.get("session_before_compact")!(validationEvent(), ctx) as { compaction: CompactionResult };
	const entry = { ...compaction, type: "compaction" as const, id: "c", parentId: "done",
		timestamp: new Date(Date.parse(timestamp) + 45_000).toISOString(), fromHook: true };
	entries.push(entry);
	taskEvent("task.created");
	handlers.get("session_compact")!({ fromExtension: true, compactionEntry: entry }, ctx);
	expect(records(dir).at(-1)).toMatchObject({
		event: "committed", cutoffAgeMs: 45_000, messagesDuringGeneration: 1,
		tailTaskAssignments: 2, tailTaskCompletions: 1, tailTaskDoneResults: 1,
	});
});

test("a fork inherits a checkpoint but cannot inherit its local generation number", async () => {
	const dir = enableDiagnostics();
	const entries = compactableEntries();
	const context = asyncJobContext(entries);
	let session = "SECRET original";
	const ctx = { ...context, isIdle: () => false, sessionManager: { ...context.sessionManager,
		getLeafEntry: () => entries.at(-1), getSessionId: () => session } };
	const partial = { ...usage, cacheRead: 0, cacheWrite: 0, cost: { ...usage.cost, total: 0 } };
	const deps = asyncJobDeps({ buildAsyncCompactionResult: async prep => ({
		firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore, summary: "SECRET", usage: partial,
	}) });
	let first = true;
	const { handlers } = extensionHarness({ startAsyncJob: (context, state) => {
		if (!first) return "disabled";
		first = false;
		return startAsyncJobWithDeps(context, state, deps);
	} });
	handlers.get("turn_end")!(turnEndEvent(), ctx);
	await Promise.resolve();
	const result = await handlers.get("session_before_compact")!(validationEvent(), ctx) as { compaction: CompactionResult };
	const entry = { ...result.compaction, id: "SECRET-c", parentId: "u2", timestamp: new Date(0).toISOString(), type: "compaction" as const, fromHook: true };
	entries.push(entry);
	handlers.get("session_compact")!({ fromExtension: true, compactionEntry: entry }, ctx);
	for (const name of [session, "SECRET fork"]) {
		session = name;
		handlers.get("turn_start")!({ turnIndex: 0 }, ctx);
		handlers.get("context_with_system")!({ messages: buildSessionProjection(entries).messages }, ctx);
		const response = assistantEntry(`SECRET-${entries.length}`, entries.at(-1)!.id, "SECRET", 0);
		if (response.message.role === "assistant") response.message.usage = { ...partial, input: 0 };
		entries.push(response);
		handlers.get("turn_end")!(turnEndEvent({ message: response.message, messageEntryId: response.id }), ctx);
	}
	const events = records(dir);
	const turns = events.filter(event => event.event === "checkpoint_context");
	expect(turns.map(event => event.job)).toEqual([1, undefined]);
	expect(turns[0]).not.toHaveProperty("inputTokens");
	for (const row of events.filter(event => event.usageScope)) {
		expect(row).toMatchObject({ outputTokens: 4, providerCost: 0 });
		expect(row).not.toHaveProperty("cacheReadTokens");
		expect(row).not.toHaveProperty("cacheWriteTokens");
	}
});

function sessionAttempts() {
	const dir = enableDiagnostics();
	const entries = compactableEntries();
	const context = asyncJobContext(entries);
	const ctx = { ...context, sessionManager: { ...context.sessionManager, getLeafEntry: () => entries.at(-1) } };
	let onError!: (error: Error) => void;
	const deps = asyncJobDeps({ triggerCompaction: (_ctx, callback) => { onError = callback; } });
	const { handlers } = extensionHarness({ startAsyncJob: (ctx, state) => startAsyncJobWithDeps(ctx, state, deps) });
	const propose = async (before = { ...validationEvent(), branchEntries: [...entries] }) => {
		handlers.get("turn_end")!(turnEndEvent(), ctx);
		await Promise.resolve();
		const result = await handlers.get("session_before_compact")!(before, ctx) as { compaction: CompactionResult };
		return { compaction: result.compaction, onError };
	};
	const persist = (result: CompactionResult, fromExtension = true) => {
		const entry = { ...result, type: "compaction" as const, id: `SECRET-${entries.length}`, parentId: entries.at(-1)!.id,
			timestamp: new Date(0).toISOString(), fromHook: fromExtension };
		entries.push(entry);
		return () => handlers.get("session_compact")!({ fromExtension, reason: "manual", compactionEntry: entry }, ctx);
	};
	return { dir, handlers, ctx, propose, persist };
}

test("session metrics use the persisted leaf, not an earlier handler's mutable branch snapshot", async () => {
	const { dir, propose, persist } = sessionAttempts();
	const first = await propose({ ...validationEvent(), branchEntries: [compactionEntry("SECRET-stale", "u2", false, undefined)] });
	persist(first.compaction)();
	expect(records(dir).at(-1)).toMatchObject({ event: "committed", job: 1, source: "session" });
});

test.each([true, false])("a replacement by extension=%s closes only the pending session metrics once", async fromExtension => {
	const { dir, handlers, ctx, propose, persist } = sessionAttempts();
	const first = await propose();
	const notify = persist({ ...first.compaction, details: { other: "SECRET" } }, fromExtension);
	notify();
	notify();
	// Neither another terminal event nor a delayed apply callback can charge the discarded proposal twice.
	handlers.get("session_compact_failed")!({ reason: "manual", fromExtension: false, aborted: true }, ctx);
	first.onError(new Error("SECRET"));
	const events = records(dir).slice(3);
	expect(events.map(row => row.event)).toEqual(fromExtension ? ["session_unconfirmed"] : ["session_unconfirmed", "committed"]);
	expect(events[0]).toMatchObject({ job: 1, wastedWork: "possible" });
	expect(events[0]).not.toHaveProperty("usageScope");
	if (!fromExtension) {
		expect(events[1]).toMatchObject({ source: "native", usageScope: "generation" });
		expect(events[1]).not.toHaveProperty("job");
	}
});

test("a cancelled session proposal has one weak outcome, even across failure replays and a subsequent job", async () => {
	const { dir, handlers, ctx, propose, persist } = sessionAttempts();
	const cancel = { type: "session_compact_failed", reason: "manual", fromExtension: false, aborted: true };
	const failed = handlers.get("session_compact_failed")!;
	const first = await propose();
	failed({ ...cancel, reason: "threshold" }, ctx);
	expect(records(dir)).toHaveLength(3);
	failed(cancel, ctx);
	failed(cancel, ctx);
	first.onError(new Error("SECRET"));
	expect(records(dir).slice(3)).toEqual([expect.objectContaining({ event: "session_unconfirmed", job: 1, wastedWork: "possible" })]);
	const next = await propose();
	failed(cancel, ctx);
	first.onError(new Error("SECRET"));
	const notify = persist(next.compaction);
	notify();
	notify();
	expect(records(dir).slice(7)).toEqual([expect.objectContaining({ event: "committed", job: 2, source: "session" })]);
});

test("a new job or shutdown closes an unconfirmed session proposal without attributing a stale commit", async () => {
	const { dir, handlers, ctx, propose, persist } = sessionAttempts();
	const first = await propose();
	await propose();
	const shutdown = () => handlers.get("session_shutdown")!({}, ctx);
	shutdown();
	shutdown();
	persist(first.compaction)();
	expect(records(dir).filter(row => row.wastedWork || row.event === "committed")).toEqual([1, 2].map(job =>
		expect.objectContaining({ event: "session_unconfirmed", job, wastedWork: "possible" })));
});

test("a boundary proposal counts only after the matching entry is persisted", () => {
	const dir = enableDiagnostics();
	const entries = compactableEntries();
	const ctx = { ...asyncJobContext(entries), isIdle: () => false };
	const ready = readyJob();
	const { handlers } = extensionHarness({
		proposeBoundaryCompaction: (_ctx, state) => {
			state.boundaryProposal = { ...handOffReadyJob(state, ready), leafId: "u2" };
			return { ...ready.result, type: "compaction" };
		},
	});
	handlers.get("turn_end")!(turnEndEvent(), ctx);
	expect(records(dir).map(event => event.event)).toEqual(["handed_off"]);
	handlers.get("session_compact_failed")!({ reason: "manual", fromExtension: false, aborted: true }, ctx);
	entries.push({ ...ready.result, type: "compaction", id: "c", parentId: "u2", timestamp: new Date(0).toISOString() });
	handlers.get("turn_start")!({}, ctx);
	handlers.get("turn_start")!({}, ctx);
	const [commit] = records(dir).slice(1);
	expect(commit).toMatchObject({ event: "committed", source: "boundary", tailTaskAssignments: 0 });
	expect(commit).not.toHaveProperty("messagesDuringGeneration"); // no observed ready leaf
	expect(records(dir)).toHaveLength(2);
});

test("an unavailable diagnostics directory cannot disrupt fallback or leak errors", async () => {
	const dir = enableDiagnostics();
	process.env[diagnostics] = join(dir, "SECRET-missing");
	const warning = spyOn(console, "warn").mockImplementation(() => {});
	try {
		const deps = asyncJobDeps({ buildAsyncCompactionResult: () => new Promise<never>(() => {}) });
		const { handlers } = extensionHarness({ startAsyncJob: (ctx, state) => startAsyncJobWithDeps(ctx, state, deps) });
		const ctx = asyncJobContext(compactableEntries());
		handlers.get("turn_end")!(turnEndEvent(), ctx);
		expect(await handlers.get("session_before_compact")!(validationEvent(), ctx)).toBeUndefined();
		expect(warning).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(warning.mock.calls)).not.toContain("SECRET");
		expect(readdirSync(dir)).toEqual([]);
	} finally {
		warning.mockRestore();
	}
});

test("a failed job never logs the provider error, and native fallback stays distinguishable", async () => {
	const dir = enableDiagnostics();
	const ctx = asyncJobContext(compactableEntries());
	let attempt = 0;
	const deps = asyncJobDeps({
		buildAsyncCompactionResult: async () => {
			if (++attempt === 1) throw new Error("SECRET provider credential");
			return new Promise<never>(() => {});
		},
	});
	const { handlers } = extensionHarness({ startAsyncJob: (context, state) => startAsyncJobWithDeps(context, state, deps) });
	handlers.get("turn_end")!(turnEndEvent(), ctx);
	await Promise.resolve();
	await Promise.resolve();
	handlers.get("turn_end")!(turnEndEvent(), ctx);
	await handlers.get("session_before_compact")!(validationEvent(), ctx);
	const events = records(dir);
	expect(events[1]).toMatchObject({ event: "failed", phase: "background", wastedWork: "possible" });
	expect(events[3]).toMatchObject({ event: "invalidated", reason: "sync_fallback", wastedWork: "possible" });
});

test("only ready results report generation, including discarded work, not stale completions", async () => {
	const dir = enableDiagnostics();
	const ctx = { ...asyncJobContext(compactableEntries()), isIdle: () => false };
	let release!: (result: CompactionResult) => void;
	const deps = asyncJobDeps({ buildAsyncCompactionResult: () => new Promise(resolve => { release = resolve; }) });
	const { handlers } = extensionHarness({ startAsyncJob: (context, state) => startAsyncJobWithDeps(context, state, deps) });
	const start = () => handlers.get("turn_end")!(turnEndEvent(), ctx);
	const result = { ...readyJob().result, usage };
	start();
	const stale = release;
	handlers.get("model_select")!({}, ctx);
	start();
	stale({ ...result, usage: { ...usage, input: 987654 } });
	release(result);
	await Promise.resolve();
	handlers.get("model_select")!({}, ctx);
	start();
	release(result);
	await Promise.resolve();
	await handlers.get("session_before_compact")!(validationEvent(), ctx);
	handlers.get("session_compact_failed")!({ fromExtension: true, errorMessage: "SECRET failure" }, ctx);
	const events = records(dir);
	expect(events.filter(row => row.usageScope)).toEqual([2, 3].map(job => expect.objectContaining({
		job, event: "ready", usageScope: "generation", ...counts,
	})));
	expect(events.filter(row => row.wastedWork).map(row => [row.event, row.wastedWork])).toEqual([
		["invalidated", "possible"], ["invalidated", "confirmed"], ["failed", "confirmed"],
	]);
});

function nativeMetrics() {
	const dir = enableDiagnostics();
	const entries = compactableEntries();
	const context = asyncJobContext(entries);
	const ctx = { ...context, sessionManager: { ...context.sessionManager, getLeafEntry: () => entries.at(-1) } };
	const { handlers } = extensionHarness();
	const notify = () => handlers.get("session_compact")!({ fromExtension: false, compactionEntry: entries.at(-1) }, ctx);
	return { dir, entries, notify };
}

test("native commit notifications can replay without charging generation twice", () => {
	const { dir, entries, notify } = nativeMetrics();
	entries.push(compactionEntry("SECRET-id", "u2", false, undefined));
	notify();
	notify();
	expect(records(dir)).toHaveLength(1);
});

test("omit each ambiguous zero count and estimated cost but preserve provider-reported zero cost", () => {
	const { dir, entries, notify } = nativeMetrics();
	let reads = 0;
	for (const data of [
		{ ...usage, cost: { ...usage.cost, get total() { return ++reads === 1 ? 3 : NaN; } } },
		{ ...usage, input: -1, output: 0.5, cacheRead: Infinity, cacheWrite: 3, cost: { ...usage.cost, total: NaN } },
		{ ...usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...usage.cost, totalFromProvider: false } },
		{ ...usage, output: 0, cacheRead: 0, cost: { ...usage.cost, totalFromProvider: undefined } },
		{ ...usage, cost: { ...usage.cost, total: 0 } },
	]) {
		const entry = { ...compactionEntry(`SECRET-${entries.length}`, entries.at(-1)!.id, false, undefined), usage: data };
		entries.push(entry);
		notify();
	}
	const fields = records(dir).map(row => Object.fromEntries(Object.entries(row).filter(([key]) => key in counts)));
	expect(fields).toEqual([{ ...counts, providerCost: 3 }, { cacheWriteTokens: 3 }, {},
		{ inputTokens: 20, cacheWriteTokens: 2 }, { ...counts, providerCost: 0 }]);
});

test("malformed persisted metadata cannot escape the scalar allowlist or disable later observations", () => {
	const { dir, entries, notify } = nativeMetrics();
	const malformed = compactionEntry("old", "u2", false, undefined);
	entries.push(Object.assign(malformed, { summary: { length: "SECRET" } }));
	for (const cost of ["SECRET", usage.cost]) {
		const entry = compactionEntry(`SECRET-${entries.length}`, entries.at(-1)!.id, false, undefined);
		entries.push(Object.assign(entry, { usage: { ...usage, cost } }));
		notify();
	}
	const events = records(dir);
	expect(events[0]).not.toHaveProperty("providerCost");
	expect(events[0]).not.toHaveProperty("previousSummaryChars");
	expect(events[1]).toMatchObject(counts);
});

test("disabled diagnostics do not register a request hook", () => {
	process.env[diagnostics] = "relative";
	expect(extensionHarness().handlers.has("context_with_system")).toBe(false);
});

test("checkpoint observations require a fresh matched request and a completed turn on the same branch", () => {
	const dir = enableDiagnostics();
	const entries = compactableEntries();
	entries.push(compactionEntry("SECRET-id", "u2", true, ownAsyncMarker()));
	const controller = new AbortController();
	const ctx = { ...asyncJobContext(entries), signal: controller.signal };
	const { handlers } = extensionHarness({ startAsyncJob: () => "disabled" });
	const messages = buildSessionProjection(entries).messages;
	const summary = messages.find(m => m.role === "compactionSummary")!;
	const request = Object.freeze({ messages: Object.freeze(messages.map(m => Object.freeze(m))) });
	const start = (event: unknown = request) => {
		handlers.get("turn_start")!({ turnIndex: 0 }, ctx);
		expect(handlers.get("context_with_system")?.(event, ctx)).toBeUndefined();
	};
	const finish = (outcome: "completed" | "aborted" | "error" = "completed") => {
		const entry = assistantEntry(`SECRET-${entries.length}`, entries.at(-1)!.id, "SECRET response");
		if (entry.message.role !== "assistant") throw new Error("missing assistant");
		entry.message.usage = usage;
		entries.push(entry);
		const end = turnEndEvent({ messageEntryId: entry.id, message: entry.message, outcome });
		handlers.get("turn_end")!(end, ctx);
		return end;
	};
	for (const patch of [{ timestamp: 1 }, { tokensBefore: 3 }, { summary: "changed" }, { role: "user" }]) {
		start({ messages: [{ ...summary, ...patch }] });
		finish();
	}
	start();
	handlers.get("context_with_system")?.({ messages: [] }, ctx);
	finish();
	start();
	finish("aborted");
	start();
	finish("error");
	start();
	handlers.get("session_tree")!({}, ctx);
	finish();
	start();
	handlers.get("agent_end")?.({}, ctx);
	finish();
	start();
	controller.abort(); // tool cancellation can still produce a completed turn
	finish();
	ctx.signal = new AbortController().signal;
	start();
	expect(readdirSync(dir)).toEqual([]);
	handlers.get("context_with_system")?.(request, ctx);
	const end = finish();
	handlers.get("turn_end")!(end, ctx);
	start();
	handlers.get("turn_end")!(end, ctx);
	start();
	finish();
	entries.push(compactionEntry("new", entries.at(-1)!.id, false, undefined));
	start(); // stale request after replacement
	finish();
	const events = records(dir);
	expect(events).toHaveLength(2);
	for (const event of events) {
		expect(event).toMatchObject({ event: "checkpoint_context", checkpointStrategy: "pi", usageScope: "downstream", ...counts });
		expect(event).not.toHaveProperty("job");
	}
});

test.each(["pi-handoff-v1", "pi-handoff-v2", "pi-handoff-v3"])("stock Pi exposes a resumed %s checkpoint after context filters, before provider conversion", async promptVersion => {
	const dir = enableDiagnostics();
	const cwd = process.cwd();
	const agentDir = join(dir, "virtual");
	const sessionManager = SessionManager.inMemory(cwd);
	const kept = sessionManager.appendMessage({ role: "user", content: "SECRET tail", timestamp: 0 });
	const marker = readyJob().result.details!.asyncPrefixCompaction;
	sessionManager.appendCompaction("SECRET checkpoint", kept, 100, {
		asyncPrefixCompaction: { ...marker, promptVersion },
	}, true);
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	const provider = fauxProvider({ provider: "checkpoint-observation-test" });
	modelRuntime.registerNativeProvider(provider.provider);
	provider.setResponses([fauxAssistantMessage("SECRET first"), fauxAssistantMessage("SECRET second")]);
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
	let filter = true;
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
		noThemes: true, noContextFiles: true, systemPrompt: "diagnostics integration test", appendSystemPrompt: [],
		extensionFactories: [{ name: "diagnostics", factory(pi) {
			asyncPrefixCompaction(pi, { startAsyncJob: () => "disabled" });
			pi.on("context", event => filter ? { messages: event.messages.filter(m => m.role !== "compactionSummary") } : undefined);
		} }],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({ cwd, agentDir, model: provider.getModel(), thinkingLevel: "off",
		modelRuntime, resourceLoader, sessionManager, settingsManager, noTools: "builtin" });
	try {
		await session.prompt("SECRET prompt");
		expect(readdirSync(dir)).toEqual([]);
		filter = false;
		await session.prompt("SECRET next");
		expect(provider.state.callCount).toBe(2);
		const events = records(dir);
		expect(events).toEqual([expect.objectContaining({ event: "checkpoint_context", strategy: "pi",
			checkpointStrategy: "handoff", usageScope: "downstream", outputTokens: expect.any(Number) })]);
		expect(events[0]).not.toHaveProperty("job");
	} finally {
		session.dispose();
		modelRuntime.unregisterProvider(provider.provider.id);
	}
});
