import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompactionResult } from "@earendil-works/pi-coding-agent";
import { handOffReadyJob, startAsyncJobWithDeps } from "../src/job";
import { asyncJobContext, asyncJobDeps, compactableEntries, extensionHarness, readyJob, settings, turnEndEvent, validationEvent } from "./test-fixtures";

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
	["handoff", "pi-handoff-v1"],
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
			usage: { input: 20, output: 4, totalTokens: 24, cacheRead: 0, cacheWrite: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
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
	expect(events[1]).toMatchObject({ durationMs: expect.any(Number) });
	expect(events[2]).toMatchObject({ readyWaitMs: expect.any(Number) });
	expect(events[3]).toMatchObject({ event: "committed", source: "session", strategy: "pi",
		inputTokens: 20, outputTokens: 4, summaryChars: 14, previousSummaryChars: 0,
		estimatedTokensBefore: expect.any(Number), estimatedTokensAfter: expect.any(Number) });
	// Pi 1.10 finds the first entry with matching summary text, even for a later commit.
	entries.push({ ...entry, id: "native", parentId: "c", fromHook: false, details: undefined });
	handlers.get("session_compact")!({ fromExtension: false, compactionEntry: entry }, ctx);
	expect(records(dir)[4]).toMatchObject({ event: "committed", source: "native", previousSummaryChars: 14 });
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
	entries.push({ ...ready.result, type: "compaction", id: "c", parentId: "u2", timestamp: new Date(0).toISOString() });
	handlers.get("turn_start")!({}, ctx);
	handlers.get("turn_start")!({}, ctx);
	expect(records(dir).slice(1)).toEqual([expect.objectContaining({ event: "committed", source: "boundary" })]);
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
	expect(events[1]).toMatchObject({ event: "failed", phase: "background" });
	expect(events[3]).toMatchObject({ event: "invalidated", reason: "sync_fallback" });
});
