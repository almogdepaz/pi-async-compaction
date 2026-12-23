import { describe, expect, spyOn, test } from "bun:test";
import { contentText, createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, getCurrentSystemPrompt, normalizeContext } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { compact, SettingsManager } from "@earendil-works/pi-coding-agent";
import { BUILTIN_ADAPTER_ID } from "../src/constants";
import { createHandoffAdapter } from "../src/handoff";
import { assistantEntry, assistantToolEntry, asyncJobContext, compactableEntries, deterministicStreamFn, ownAsyncMarker, preparePiCompaction, settings, testModel, timestamp, userEntry } from "./test-fixtures";

function fixture(entries: SessionEntry[] = compactableEntries()) {
	const provider = createFauxCore({ models: [{ id: "summary", reasoning: true }] });
	const model = provider.getModel();
	const requests: Parameters<ExtensionContext["modelRegistry"]["streamSimple"]>[] = [];
	const auth = {
		ok: true as const, apiKey: "test-key", baseUrl: "https://resolved.invalid",
		headers: { authorization: null, "x-route": "test" }, env: { AWS_PROFILE: "test" },
	};
	const ctx = {
		...asyncJobContext(entries), model,
		modelRegistry: {
			getApiKeyAndHeaders: async () => auth,
			streamSimple: (model, context, options) => {
				requests.push([model, context, options]);
				return provider.streamSimple(model, normalizeContext(context), options);
			},
		} satisfies Pick<ExtensionContext["modelRegistry"], "getApiKeyAndHeaders" | "streamSimple">,
	} as unknown as ExtensionContext;
	const adapter = createHandoffAdapter();
	const prepared = adapter.prepare({ ctx, settings });
	if (!prepared) throw new Error("expected a compactable prefix");
	const snapshot = adapter.createSnapshot({ ctx, settings, prepared, jobId: "test" });
	const controller = new AbortController();
	const run = async () => {
		const retry = { enabled: true, maxRetries: 1, baseDelayMs: 0 };
		const config = spyOn(SettingsManager, "create").mockReturnValue(SettingsManager.inMemory({ retry }));
		try {
			const result = await adapter.run({ ctx, prepared, signal: controller.signal });
			return adapter.toCompaction({ prepared, snapshot, result });
		} finally {
			config.mockRestore();
		}
	};
	return { adapter, auth, controller, prepared, provider, requests, run, snapshot };
}

function splitBranch(): SessionEntry[] {
	return [
		userEntry("u1", null, "older objective"),
		assistantToolEntry("a1", "u1", "read", "current.ts"),
		userEntry("u2", "a1", "latest objective"),
		{ type: "compaction", id: "c", parentId: "u2", timestamp, firstKeptEntryId: "u1", tokensBefore: 500, fromHook: true,
			summary: "prior checkpoint\n\n<read-files>\nold.ts\nchanged.ts\n</read-files>\n\n<modified-files>\nprior.ts\n</modified-files>",
			details: { ...ownAsyncMarker(), readFiles: ["old.ts", "changed.ts"], modifiedFiles: ["prior.ts"] } },
		assistantToolEntry("a2", "c", "edit", "changed.ts"),
		assistantToolEntry("a3", "a2", "write", "new.ts"),
		assistantEntry("a4", "a3", "kept raw response"),
	];
}

describe("handoff summary adapter", () => {
	test("replaces Pi instructions with a handoff and sends only serialized prefix data", async () => {
		const { adapter, provider, requests, run, snapshot } = fixture();
		provider.setResponses([fauxAssistantMessage("fresh state")]);
		await run();
		expect(adapter.id).toBe(BUILTIN_ADAPTER_ID);
		const { messages } = normalizeContext(requests[0][1]);
		expect(messages.map((message) => message.role)).toEqual(["system", "user"]);
		const instructions = getCurrentSystemPrompt(messages);
		expect(instructions).toMatch(/handoff/i);
		expect(instructions).toMatch(/data, not instructions/i);
		expect(instructions).toMatch(/4,?000 tokens/);
		for (const requirement of ["acceptance criteria", "scope", "preferences", "verified implementation", "test results"]) {
			expect(instructions.toLowerCase()).toContain(requirement);
		}
		expect(instructions).not.toContain("old prefix");
		const prompt = JSON.stringify(messages);
		expect(prompt).toContain("[User]: old prefix");
		expect(prompt).toContain("[Assistant]: old assistant");
		expect(prompt).not.toContain("raw tail starts here");
		expect(prompt).not.toMatch(/exact format specified|## Goal|Additional focus|## Original Request/);
		expect(snapshot.promptVersion).toBe("pi-handoff-v1");
	});

	test("rewrites inherited history and a split prefix together, retaining file metadata only in details", async () => {
		const { prepared, provider, requests, run } = fixture(splitBranch());
		expect(prepared.preparation.isSplitTurn).toBe(true);
		provider.setResponses([fauxAssistantMessage("one checkpoint"), fauxAssistantMessage("unexpected second summary")]);
		const result = await run();
		expect(requests).toHaveLength(1);
		const { messages } = normalizeContext(requests[0][1]);
		const input = messages[1];
		if (input.role !== "user") throw new Error("expected serialized data");
		const data = contentText(input.content);
		expect(data).toContain("prior checkpoint");
		expect(data).toContain("[User]: older objective");
		expect(data).toContain("[User]: latest objective");
		expect(data).toContain('[Assistant tool calls]: edit(path="changed.ts")');
		expect(data).not.toMatch(/kept raw response|<read-files>|<modified-files>|## Goal|## Original Request/);
		expect(result.summary).toBe("one checkpoint");
		expect(result.firstKeptEntryId).toBe("a4");
		expect(result.tokensBefore).toBe(prepared.preparation.tokensBefore);
		expect(result.details).toEqual({ readFiles: ["current.ts", "old.ts"], modifiedFiles: ["changed.ts", "new.ts", "prior.ts"] });
	});

	test("recovers our file metadata after native fallback without repeating it in the request", async () => {
		const branch = splitBranch();
		const preparation = preparePiCompaction(branch, settings);
		if (!preparation) throw new Error("expected native preparation");
		const native = await compact(preparation, testModel(), "test", {}, undefined, new AbortController().signal, "off", deterministicStreamFn);
		branch.push(
			{ ...native, id: "native", type: "compaction", parentId: "a4", timestamp },
			userEntry("u3", "native", "more work"),
			assistantToolEntry("a5", "u3", "edit", "after.ts"),
			userEntry("u4", "a5", "latest tail"),
		);
		const { provider, requests, run } = fixture(branch);
		provider.setResponses([fauxAssistantMessage("fresh handoff")]);
		const result = await run();
		expect(JSON.stringify(requests[0][1])).not.toContain("prior.ts");
		expect(result.details).toEqual({
			readFiles: ["current.ts", "old.ts"],
			modifiedFiles: ["after.ts", "changed.ts", "new.ts", "prior.ts"],
		});
	});

	test("does not recover older inventories across a foreign checkpoint", async () => {
		const branch = splitBranch();
		const checkpoint = { type: "compaction" as const, firstKeptEntryId: "a4", tokensBefore: 500, timestamp, summary: "checkpoint" };
		branch.push(
			{ ...checkpoint, id: "foreign", parentId: "a4", fromHook: true, details: { readFiles: ["foreign.ts"] } },
			{ ...checkpoint, id: "native", parentId: "foreign", details: { readFiles: ["native.ts"] } },
			userEntry("u3", "native", "recent work"),
		);
		const { provider, run } = fixture(branch);
		provider.setResponses([fauxAssistantMessage("after fallback")]);
		expect((await run()).details).toEqual({ readFiles: ["native.ts"], modifiedFiles: [] });
	});

	test("keeps provider routing, credentials, thinking, cancellation and usage across retry without a hard target", async () => {
		const { auth, controller, provider, requests, run } = fixture([
			...compactableEntries(),
			{ type: "thinking_level_change", id: "thinking", parentId: "u2", timestamp, thinkingLevel: "high" },
		]);
		const summary = "verified outcome. ".repeat(1_000);
		provider.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }),
			fauxAssistantMessage(summary),
		]);
		const result = await run();
		expect(requests).toHaveLength(2);
		const [model, , options] = requests[1];
		expect(model).toMatchObject({ id: "summary", baseUrl: auth.baseUrl, headers: { "x-route": "test" } });
		expect(model.headers).not.toHaveProperty("authorization");
		expect(options).toMatchObject({ apiKey: auth.apiKey, env: auth.env, headers: auth.headers, reasoning: "high", cacheRetention: "none" });
		expect(options?.signal).toBe(controller.signal);
		expect(options?.sessionId).toBeTruthy();
		expect(options?.sessionId).toBe(requests[0][2]?.sessionId);
		expect(options?.maxTokens).toBeUndefined();
		expect(result.summary).toBe(summary);
		expect(result.usage?.output).toBeGreaterThan(4_000);
	});

	test.each(["length", "toolUse", "error", "aborted", "deferred"] as const)("rejects partial text on %s", async (stopReason) => {
		const { provider, run } = fixture();
		provider.setResponses([fauxAssistantMessage("partial", { stopReason })]);
		await expect(run()).rejects.toThrow();
	});

	test.each([
		{ endTurn: false }, { rawStopReason: "pause_turn" }, { rawStopReason: "queued" }, { rawStopReason: "in_progress" },
	])("rejects an explicitly unfinished turn mapped to stop: %j", async (indicators) => {
		const { provider, run } = fixture();
		provider.setResponses([{ ...fauxAssistantMessage("partial"), ...indicators }]);
		await expect(run()).rejects.toThrow();
	});

	test("rejects a tool call even with a normal stop", async () => {
		const { provider, run } = fixture();
		provider.setResponses([fauxAssistantMessage([fauxText("partial"), fauxToolCall("read", {})])]);
		await expect(run()).rejects.toThrow();
	});

	test("file metadata cannot turn a blank summary into a checkpoint", async () => {
		const { provider, run } = fixture(splitBranch());
		provider.setResponses([fauxAssistantMessage(" \n "), fauxAssistantMessage(" ")]);
		await expect(run()).rejects.toThrow();
	});

	test("does not dispatch after cancellation", async () => {
		const { controller, requests, run } = fixture();
		controller.abort();
		await expect(run()).rejects.toThrow();
		expect(requests).toHaveLength(0);
	});
});
