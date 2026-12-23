import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBuiltinPiCompactionAdapter } from "./adapter";
import { registerAsyncCompaction } from "./core";
import type { AsyncCompactionCoreDependencies } from "./core";
import { createHandoffAdapter } from "./handoff";
import { buildAsyncCompactionResult } from "./job";
import { createLocalMetrics } from "./local-metrics";

export default function asyncPrefixCompaction(
	pi: ExtensionAPI,
	injectedDeps: Partial<AsyncCompactionCoreDependencies> = {},
): void {
	const strategy = process.env.PI_ASYNC_PREFIX_COMPACTION_STRATEGY === "handoff" ? "handoff" : "pi";
	const metrics = createLocalMetrics(strategy);
	registerAsyncCompaction(
		pi,
		strategy === "handoff" ? createHandoffAdapter() : createBuiltinPiCompactionAdapter(buildAsyncCompactionResult),
		{ commandName: "async-compact-now", onLifecycleEvent: metrics?.onLifecycleEvent },
		{ onCommitted: metrics?.onCommitted, ...injectedDeps },
	);
}
