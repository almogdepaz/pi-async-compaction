import { describe, expect, test } from "bun:test";
import { contentText } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { buildSessionProjection, compact } from "@earendil-works/pi-coding-agent";
import { createHandoffAdapter } from "../src/handoff";
import { prepareAsyncCompaction } from "../src/preparation";
import { estimateContextUsageTokens } from "../src/utils";
import {
	assistantEntry,
	assistantToolEntry,
	asyncJobContext,
	compactionEntry,
	deterministicStreamFn,
	estimatePiContextTokens,
	expectAsyncPreparationToMatchPi,
	preparePiCompaction,
	realLongEdcEntries,
	settings,
	testModel,
	timestamp,
	userEntry,
} from "./test-fixtures";

const explicitRealParityTest = process.env.PI_RUN_REAL_COMPACTION_PARITY === "1" ? test : test.skip;

describe("Pi preparation parity sentinels", () => {
	test("matches Pi's normal preparation shape", () => {
		const entries: SessionEntry[] = [
			userEntry("u1", null, "old request"),
			assistantToolEntry("a1", "u1", "read", "old.ts"),
			userEntry("u2", "a1", "recent request"),
			assistantEntry("a2", "u2", "recent response"),
		];

		expectAsyncPreparationToMatchPi(entries, { ...settings, keepRecentTokens: 1 });
	});

	test("matches Pi's split-turn preparation shape", () => {
		const entries: SessionEntry[] = [
			userEntry("u1", null, "do the large task"),
			assistantEntry("a1", "u1", "x".repeat(1_000)),
		];

		expectAsyncPreparationToMatchPi(entries, settings);
	});

	test("matches Pi's previous-compaction preparation shape for Pi-generated compactions", () => {
		const entries: SessionEntry[] = [
			userEntry("u1", null, "kept from previous compaction"),
			assistantToolEntry("a1", "u1", "read", "kept-before-previous.ts"),
			compactionEntry("c1", "a1", undefined, {
				readFiles: ["pi-read.ts"],
				modifiedFiles: ["pi-edit.ts"],
			}),
			userEntry("u2", "c1", "new work"),
			assistantToolEntry("a2", "u2", "write", "new-write.ts"),
			userEntry("u3", "a2", "recent tail"),
		];

		expectAsyncPreparationToMatchPi(entries, { ...settings, keepRecentTokens: 1 });
	});

	test("matches Pi's no-op preparation behavior when no messages need summarizing", () => {
		const entries = [userEntry("u1", null, "short request")];
		const largeKeepRecentSettings = { ...settings, keepRecentTokens: 100_000 };

		expectAsyncPreparationToMatchPi(entries, largeKeepRecentSettings);
	});

	test("matches Pi's zero-usage fallback when estimating context tokens", () => {
		const messages = [
			assistantEntry("a1", "u1", "old usage", 12_345).message,
			userEntry("u2", "a1", "tail").message,
			assistantEntry("a2", "u2", "x", 0).message,
		];

		expect(estimateContextUsageTokens(messages)).toBe(estimatePiContextTokens(messages).tokens);
	});

	explicitRealParityTest("keeps Pi file metadata and the raw tail across four offline handoffs", async () => {
		const entries = realLongEdcEntries();
		const branch: SessionEntry[] = [];
		const adapter = createHandoffAdapter();
		const requests: string[] = [];
		const stream: typeof deterministicStreamFn = (model, context, options) => {
			const user = context.messages.find(message => message.role === "user");
			if (!user) throw new Error("missing serialized prefix");
			requests.push(contentText(user.content));
			return deterministicStreamFn(model, context, options);
		};
		const config = { ...settings, keepRecentTokens: 10_000 };
		const ctx = {
			...asyncJobContext(branch, 200_000, 400_000),
			modelRegistry: {
				getApiKeyAndHeaders: async () => ({ ok: true }),
				streamSimple: stream,
			},
		} as unknown as ExtensionContext;

		let previous: string | undefined;
		let next = 0;
		for (let round = 1; round <= 4; round++) {
			const end = Math.floor(round * entries.length / 4);
			for (const entry of entries.slice(next, end)) {
				branch.push({ ...entry, parentId: branch.at(-1)?.id ?? null });
			}
			next = end;
			const prepared = adapter.prepare({ ctx, settings: config });
			if (!prepared) throw new Error("expected compactable prefix");
			expect(prepared.preparation.previousSummary).toBe(previous);
			const snapshot = adapter.createSnapshot({ ctx, jobId: String(round), prepared, settings: config });
			const signal = new AbortController().signal;
			const result = await adapter.run({ ctx, prepared, signal });
			expect(requests).toHaveLength(round);
			if (previous) expect(requests.at(-1)).toContain(previous);
			expect(result.summary).not.toBe(previous);
			const pi = await compact(prepared.preparation, prepared.model, "test-key", {}, undefined, signal, "off", deterministicStreamFn);
			expect(result.details).toEqual(pi.details);
			if (!result.details || typeof result.details !== "object") throw new Error("missing file metadata");
			expect(pi.summary).toContain("<read-files>");
			expect(result.summary).not.toMatch(/<read-files>|<modified-files>/);
			expect(result.firstKeptEntryId).toBe(pi.firstKeptEntryId);
			const before = buildSessionProjection(branch).entries;
			const cut = before.findIndex(entry => entry.sourceEntry.id === result.firstKeptEntryId);
			expect(cut).toBeGreaterThan(0);
			branch.push({
				...result, id: `checkpoint-${round}`, type: "compaction", parentId: branch.at(-1)!.id, timestamp, fromHook: true,
				details: { ...result.details, asyncPrefixCompaction: { ...snapshot, adapterId: adapter.id } },
			});
			const tail = buildSessionProjection(branch).entries.slice(1);
			expect(tail.flatMap(entry => entry.messages)).toEqual(before.slice(cut).flatMap(entry => entry.messages));
			previous = result.summary;
		}
	});

	explicitRealParityTest("produces the same deterministic compaction result as Pi for a real long edc conversation", async () => {
		const entries = realLongEdcEntries();
		const contextWindow = 400_000;
		const maxRecordedTokens = Math.max(
			...entries.map((entry) =>
				entry.type === "message" && entry.message.role === "assistant" ? (entry.message.usage?.totalTokens ?? 0) : 0,
			),
		);
		expect(maxRecordedTokens).toBeGreaterThan(contextWindow / 2);

		const compactionSettings = { ...settings, keepRecentTokens: 20_000 };
		const asyncPreparation = prepareAsyncCompaction(entries, compactionSettings);
		const piPreparation = preparePiCompaction([...entries], compactionSettings);
		if (!asyncPreparation || !piPreparation) throw new Error("Expected both preparation paths to produce compaction input");

		const [asyncResult, piResult] = await Promise.all([
			compact(asyncPreparation, testModel(contextWindow), "test-key", {}, undefined, new AbortController().signal, "off", deterministicStreamFn),
			compact(piPreparation, testModel(contextWindow), "test-key", {}, undefined, new AbortController().signal, "off", deterministicStreamFn),
		]);

		expect(asyncResult).toEqual(piResult);
	});
});
