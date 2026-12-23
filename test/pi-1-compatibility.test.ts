import { describe, expect, test } from "bun:test";
import type { ContextEditEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { buildSessionProjection } from "@earendil-works/pi-coding-agent";
import { proposeBoundaryCompaction, startAsyncJobWithDeps } from "../src/job";
import { createRuntimeState } from "../src/runtime-state";
import { prepareAsyncCompaction } from "../src/preparation";
import { validateReadyJob } from "../src/validation";
import { assistantEntry, assistantToolEntry, asyncJobContext, asyncJobDeps, expectAsyncPreparationToMatchPi, preparePiCompaction, readyJob, settings, timestamp, userEntry, validationContext, validationEvent } from "./test-fixtures";

function entries(): SessionEntry[] {
	return [userEntry("u1", null, "old prefix"), assistantEntry("a1", "u1", "old response"), userEntry("u2", "a1", "retained input"), assistantEntry("a2", "u2", "retained response")];
}

function edit(replacement: ContextEditEntry["replacement"]): ContextEditEntry {
	return { type: "context_edit", id: "edit", parentId: "a2", timestamp, targetId: "u1", replacement };
}

function failedAttempt(id: string, parent: string): SessionEntry {
	const entry = assistantToolEntry(id, parent, "read", "omitted.ts");
	if (entry.message.role !== "assistant") throw new Error("expected assistant");
	return { ...entry, message: { ...entry.message, stopReason: "error" } };
}

function omit(id: string, parentId: string, targetId: string): ContextEditEntry {
	return { type: "context_edit", id, parentId, timestamp, targetId, replacement: null };
}

describe("Pi 1.x compatibility", () => {
	test("omitted failed attempts never enter summaries, file lists or the raw cut candidate", async () => {
		const branch = [
			userEntry("u1", null, "old request"), failedAttempt("error", "u1"), omit("edit", "error", "error"),
			assistantEntry("a1", "edit", "successful retry"), userEntry("u2", "a1", "recent request"),
		];
		const prepared = prepareAsyncCompaction(branch, settings);
		expect(prepared?.firstKeptEntryId).toBe("u2");
		expect(JSON.stringify(prepared)).not.toContain("omitted.ts");
		expect(prepared?.fileOps.read.size).toBe(0);
		expectAsyncPreparationToMatchPi(branch, settings);
		const state = createRuntimeState();
		const ctx = { ...asyncJobContext(branch), isIdle: () => false, signal: new AbortController().signal };
		expect(startAsyncJobWithDeps(ctx, state, asyncJobDeps())).toBe("started");
		await Promise.resolve();
		expect(state.status).toBe("ready");
		const draft = proposeBoundaryCompaction(ctx, state, {
			outcome: "completed", continues: true, entries: [], contextEntries: buildSessionProjection(branch).entries,
		}, asyncJobDeps());
		expect(draft?.firstKeptEntryId).toBe("u2");
	});

	test("a retained omission still resolves its error target before the previous cut", () => {
		const branch: SessionEntry[] = [
			userEntry("u1", null, "old"), failedAttempt("error", "u1"), userEntry("u2", "error", "kept"),
			omit("edit", "u2", "error"),
			{ type: "compaction", id: "c", parentId: "edit", timestamp, summary: "summary", firstKeptEntryId: "u2", tokensBefore: 100 },
			assistantEntry("a2", "c", "retry"), userEntry("u3", "a2", "tail"),
		];
		expect(prepareAsyncCompaction(branch, settings)?.firstKeptEntryId).toBe("u3");
	});

	test("only the built-in job may survive new error omissions strictly inside its retained tail", () => {
		const branch = [...entries(), failedAttempt("error", "a2"), omit("edit", "error", "error")];
		const ctx = validationContext(branch);
		expect(validateReadyJob(readyJob(), validationEvent(), ctx)).toBeUndefined();
		expect(validateReadyJob(readyJob({ adapterId: "other" }), validationEvent(), ctx)).toBe("context_edited");
		for (const target of ["u2", "a1"]) {
			const changed = entries().map((e) => e.id === target ? failedAttempt(target, e.parentId!) : e);
			expect(validateReadyJob(readyJob(), validationEvent(), validationContext([...changed, omit("edit", "a2", target)]))).toBe("context_edited");
		}
	});

	test("Pi gets a fresh cut for its single overflow retry, but not for a normal threshold handoff", () => {
		const ctx = validationContext([...entries(), failedAttempt("error", "a2"), omit("edit", "error", "error")]);
		const event = validationEvent();
		expect(validateReadyJob(readyJob(), { ...event, reason: "threshold" }, ctx)).toBeUndefined();
		expect(validateReadyJob(readyJob(), { ...event, reason: "overflow", willRetry: true }, ctx)).toBe("context_edited");
	});

	test("unknown targets and replacements of failed messages still defer to Pi", () => {
		const branch = [...entries(), failedAttempt("error", "a2")];
		expect(prepareAsyncCompaction([...branch, omit("edit", "error", "missing")], settings)).toBeUndefined();
		expect(prepareAsyncCompaction([...branch, { ...omit("edit", "error", "error"), replacement: { content: "new" } }], settings)).toBeUndefined();
	});

	test.each([null, { content: "corrected input" }])("defers context-edited branches to Pi's projected synchronous compaction (%j)", (replacement) => {
		const branch = [...entries(), edit(replacement)];
		expect(preparePiCompaction(branch, settings)).toBeDefined();
		expect(prepareAsyncCompaction(branch, settings)).toBeUndefined();
	});

	test.each([null, { content: "corrected input" }])("rejects a summary prepared before a context edit (%j)", (replacement) => {
		const branch = [...entries(), edit(replacement)];
		expect(validateReadyJob(readyJob(), validationEvent(), validationContext(branch))).toBe("context_edited");
	});

	test("resumes async preparation after Pi compacts past the context edits", () => {
		const branch: SessionEntry[] = [
			...entries(), edit(null),
			userEntry("u3", "edit", "kept input"),
			{ type: "compaction", id: "compact", parentId: "u3", timestamp, summary: "native summary", firstKeptEntryId: "u3", tokensBefore: 100 },
			assistantEntry("a3", "compact", "new response"),
			userEntry("u4", "a3", "recent input"),
		];
		expect(prepareAsyncCompaction(branch, settings)).toBeDefined();
		expectAsyncPreparationToMatchPi(branch, settings);
	});

	test("matches Pi when the transcript contains a system message", () => {
		const branch: SessionEntry[] = [
			{ type: "message", id: "system", parentId: null, timestamp, message: { role: "system", content: [{ type: "text", text: "system instructions" }], timestamp: Date.parse(timestamp) } },
			...entries(),
		];
		expectAsyncPreparationToMatchPi(branch, settings);
	});

	test("tracks nested file operations from codemode tool results like Pi", () => {
		const branch: SessionEntry[] = [
			userEntry("u1", null, "inspect files"),
			assistantToolEntry("a1", "u1", "codemode", "unused"),
			{ type: "message", id: "t1", parentId: "a1", timestamp, message: {
				role: "toolResult", toolCallId: "a1-tool", toolName: "codemode", content: [{ type: "text", text: "done" }], isError: false, timestamp: Date.parse(timestamp),
				nestedCalls: { complete: true, calls: [
					{ id: "a1-tool/1", name: "read", arguments: { path: "nested-read.ts" }, status: "ok", durationMs: 1 },
					{ id: "a1-tool/2", name: "edit", arguments: { path: "nested-edit.ts" }, status: "ok", durationMs: 1 },
				] },
			} },
			userEntry("u2", "t1", "recent input"),
		];
		expectAsyncPreparationToMatchPi(branch, settings);
	});
});
