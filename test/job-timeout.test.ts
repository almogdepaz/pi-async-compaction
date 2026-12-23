import { describe, expect, test } from "bun:test";
import type { CompactionResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { InvalidationReason } from "../src/constants";
import { startAsyncJobWithDeps } from "../src/job";
import { createRuntimeState } from "../src/runtime-state";
import { getTimeoutMs } from "../src/utils";
import { asyncJobContext, asyncJobDeps, compactableEntries } from "./test-fixtures";

function asyncJobDepsWithCapturedTimeout(overrides: Partial<Parameters<typeof startAsyncJobWithDeps>[2]> = {}): {
	readonly deps: Parameters<typeof startAsyncJobWithDeps>[2];
	readonly triggerTimeout: () => void;
} {
	let timeoutHandler: (() => void) | undefined;
	return {
		deps: asyncJobDeps({
			getTimeoutMs: () => 1,
			setTimeout: (handler) => {
				timeoutHandler = handler;
				return 0 as unknown as ReturnType<typeof setTimeout>;
			},
			clearTimeout: () => undefined,
			...overrides,
		}),
		triggerTimeout: () => {
			if (!timeoutHandler) throw new Error("timeout was not scheduled");
			timeoutHandler();
		},
	};
}


describe("startAsyncJob lifecycle", () => {
	test("the default deadline permits a nine-minute summary without rescanning pending turns", async () => {
		const state = createRuntimeState();
		let usageReads = 0;
		let settingsReads = 0;
		const ctx = asyncJobContext(compactableEntries());
		const counted = { ...ctx, getContextUsage: () => { usageReads++; return ctx.getContextUsage(); } };
		const defaults = asyncJobDeps();
		const deps = asyncJobDeps({
			getCompactionSettings: (ctx) => { settingsReads++; return defaults.getCompactionSettings(ctx); },
			getTimeoutMs,
			setTimeout: (expire, ms) => {
				if (ms <= 540_000) queueMicrotask(expire);
				return 1 as unknown as ReturnType<typeof setTimeout>;
			},
			clearTimeout: () => undefined,
		});
		const previous = process.env.PI_ASYNC_PREFIX_COMPACTION_TIMEOUT_MS;
		delete process.env.PI_ASYNC_PREFIX_COMPACTION_TIMEOUT_MS;
		try {
			expect(startAsyncJobWithDeps(counted, state, deps)).toBe("started");
			expect(startAsyncJobWithDeps(counted, state, deps)).toBe("already_pending");
			await Promise.resolve();
			expect(state.status).toBe("ready");
			expect(usageReads).toBe(1);
			expect(settingsReads).toBe(2); // start and final validation
		} finally {
			if (previous !== undefined) process.env.PI_ASYNC_PREFIX_COMPACTION_TIMEOUT_MS = previous;
		}
	});

	test("warns once on timeout even when the provider rejects on abort", async () => {
		const warnings: string[] = [];
		const ctx = {
			...asyncJobContext(compactableEntries()), hasUI: true,
			ui: { notify: (message: string) => warnings.push(message) },
		} as unknown as ExtensionContext;
		const { deps, triggerTimeout } = asyncJobDepsWithCapturedTimeout({
			buildAsyncCompactionResult: (_preparation, _model, _ctx, _level, signal) =>
				new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
		});
		startAsyncJobWithDeps(ctx, createRuntimeState(), deps);
		triggerTimeout();
		await Promise.resolve();
		await Promise.resolve();
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("timed out");
	});

	test("marks timeout aborts stale with a timeout reason", async () => {
		const state = createRuntimeState();
		const { deps, triggerTimeout } = asyncJobDepsWithCapturedTimeout({
			buildAsyncCompactionResult: (_preparation, _model, _ctx, _thinkingLevel, signal) =>
				new Promise((_, reject) => {
					signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				}),
		});

		startAsyncJobWithDeps(asyncJobContext(compactableEntries()), state, deps);
		triggerTimeout();
		await Promise.resolve();

		expect(state.status).toBe("stale");
		expect(state.reason).toBe(InvalidationReason.TIMEOUT);
	});

	test("a late completion after timeout cannot replace or apply the next job", async () => {
		const ctx = asyncJobContext(compactableEntries());
		const state = createRuntimeState();
		const late = Promise.withResolvers<CompactionResult>();
		let applies = 0;
		const triggerCompaction = () => { applies++; };
		const { deps, triggerTimeout } = asyncJobDepsWithCapturedTimeout({
			buildAsyncCompactionResult: () => late.promise,
			triggerCompaction,
		});
		expect(startAsyncJobWithDeps(ctx, state, deps)).toBe("started");
		triggerTimeout();
		expect(startAsyncJobWithDeps(ctx, state, asyncJobDeps({ triggerCompaction }))).toBe("started");
		await Promise.resolve();
		const replacement = state.ready;
		expect(replacement?.result.summary).toBe("async summary");
		late.resolve({ summary: "expired", firstKeptEntryId: "u2", tokensBefore: 850 });
		await late.promise;
		expect(state.ready).toBe(replacement);
		expect(applies).toBe(1);
	});

	test("manual force uses the configured timeout", async () => {
		const state = createRuntimeState();
		const { deps, triggerTimeout } = asyncJobDepsWithCapturedTimeout({
			buildAsyncCompactionResult: (_preparation, _model, _ctx, _thinkingLevel, signal) =>
				new Promise((_, reject) => {
					signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				}),
		});

		startAsyncJobWithDeps(asyncJobContext(compactableEntries()), state, deps, { force: true });
		triggerTimeout();
		await Promise.resolve();

		expect(state.status).toBe("stale");
		expect(state.reason).toBe(InvalidationReason.TIMEOUT);
	});

	test("timeout clears pending state even when background compaction never settles", () => {
		const state = createRuntimeState();
		const statusValues: Array<string | undefined> = [];
		const never = new Promise<CompactionResult>(() => {});
		const { deps, triggerTimeout } = asyncJobDepsWithCapturedTimeout({
			setCliStatus: (_ctx, _statusKey, text) => statusValues.push(text),
			buildAsyncCompactionResult: () => never,
		});

		startAsyncJobWithDeps(asyncJobContext(compactableEntries()), state, deps);
		triggerTimeout();

		expect(state.status).toBe("stale");
		expect(state.reason).toBe(InvalidationReason.TIMEOUT);
		expect(statusValues).toEqual(["built-in Pi compaction: preparing", undefined]);
	});
});
