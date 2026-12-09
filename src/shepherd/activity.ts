import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId, LiveState, TaskId, UsageState } from "@earendil-works/pi-durable";
import { inferModelPricing } from "../pi-models.ts";
import { CreatePrApproval, PostReviewApproval, PushChangesApproval, type TrackedPrRef } from "../state.ts";
import { extractAssistantText } from "./transcript.ts";
import type { LiveTaskLike, ModelUsageSummary, UsageSummary } from "./types.ts";

export function summarizeUsageState(state: UsageState | undefined): UsageSummary {
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheWriteTokens = 0;
	let totalTokens = 0;
	let totalCost = 0;
	const byModel: ModelUsageSummary[] = [];

	if (state) {
		for (const [model, u] of Object.entries(state.models ?? {})) {
			const inp = u.input ?? 0;
			const out = u.output ?? 0;
			const cr = u.cacheRead ?? 0;
			const cw = u.cacheWrite ?? 0;
			const tot = u.totalTokens ?? inp + out + cr + cw;
			let cost = u.cost?.total ?? 0;
			if (cost === 0 && tot > 0) {
				const rates = inferModelPricing(model);
				cost = (inp * rates.input + out * rates.output + cr * rates.cacheRead + cw * rates.cacheWrite) / 1_000_000;
			}
			inputTokens += inp;
			outputTokens += out;
			cacheReadTokens += cr;
			cacheWriteTokens += cw;
			totalTokens += tot;
			totalCost += cost;
			byModel.push({
				model,
				inputTokens: inp,
				outputTokens: out,
				cacheReadTokens: cr,
				cacheWriteTokens: cw,
				totalTokens: tot,
				cost,
			});
		}
		for (const u of Object.values(state.tools ?? {})) {
			const inp = u.input ?? 0;
			const out = u.output ?? 0;
			const cr = u.cacheRead ?? 0;
			const cw = u.cacheWrite ?? 0;
			const tot = u.totalTokens ?? inp + out + cr + cw;
			const cost = u.cost?.total ?? 0;
			inputTokens += inp;
			outputTokens += out;
			cacheReadTokens += cr;
			cacheWriteTokens += cw;
			totalTokens += tot;
			totalCost += cost;
		}
	}

	byModel.sort((a, b) => b.cost - a.cost || b.totalTokens - a.totalTokens || a.model.localeCompare(b.model));

	return {
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalTokens,
		totalCost,
		byModel,
	};
}

export const APPROVAL_SIGNAL_NAMES = new Set<string>([
	PostReviewApproval.name,
	PushChangesApproval.name,
	CreatePrApproval.name,
]);

export function isApprovalParkedTask(task: LiveTaskLike): boolean {
	if (task.kind !== "pi.tool" || task.state.status !== "sleeping") return false;
	return Boolean(task.state.signals?.some((s) => APPROVAL_SIGNAL_NAMES.has(s.signal)));
}

export function summarizeTaskActivity(tasks: readonly LiveTaskLike[]): {
	readonly workingConversationIds: ReadonlySet<ConversationId>;
	readonly awaitingApprovalConversationIds: ReadonlySet<ConversationId>;
	readonly polling: boolean;
} {
	const working = new Set<ConversationId>();
	const awaitingApproval = new Set<ConversationId>();
	let polling = false;

	const byId = new Map<TaskId, LiveTaskLike>();
	for (const t of tasks) byId.set(t.id, t);

	for (const task of tasks) {
		if (task.kind === "pr-shepherd.poller") {
			if (task.state.status === "running" || task.state.status === "pending") {
				polling = true;
			}
			continue;
		}

		if (isApprovalParkedTask(task)) {
			awaitingApproval.add(task.conversationId);
			continue;
		}

		const status = task.state.status;
		if (status === "running" || status === "pending" || status === "completing") {
			working.add(task.conversationId);
			continue;
		}

		if (status === "sleeping") {
			if (task.kind === "pi.generation" || task.kind === "pi.compaction" || task.kind === "pi.tool") {
				working.add(task.conversationId);
			}
			continue;
		}

		if (status === "waiting") {
			const waited = task.state.on ?? [];
			const hasNonApprovalChild = waited.some((childId) => {
				const child = byId.get(childId);
				return child !== undefined && !isApprovalParkedTask(child);
			});
			if (hasNonApprovalChild) {
				working.add(task.conversationId);
			}
		}
	}

	for (const convId of working) {
		awaitingApproval.delete(convId);
	}

	return {
		workingConversationIds: working,
		awaitingApprovalConversationIds: awaitingApproval,
		polling,
	};
}

export function formatLiveActivity(live: LiveState | undefined): string | undefined {
	if (!live?.run) return undefined;
	const activeTools = (live.tools ?? []).filter((t) => t.status === "running" || t.status === "pending");
	if (activeTools.length > 0) {
		return `running ${activeTools.map((t) => t.name).join(", ")}`;
	}
	if (live.compactions && live.compactions.length > 0) {
		return "compacting";
	}
	if (live.generation?.retry) {
		return `retrying (attempt ${live.generation.attempt})`;
	}
	const turn = live.run.turns > 0 ? `turn ${live.run.turns}` : "starting";
	return live.generation?.message ? `streaming (${turn})` : `thinking (${turn})`;
}

export function extractLiveDetail(live: LiveState | undefined): string | undefined {
	if (!live?.run) return undefined;
	// Prefer latest output line from an active running tool
	for (const tool of live.tools ?? []) {
		if ((tool.status === "running" || tool.status === "pending") && tool.output) {
			const lastLine = lastNonEmptyLine(tool.output);
			if (lastLine) return `${tool.name}: ${lastLine}`;
		}
	}
	const partial = live.generation?.message as AssistantMessage | undefined;
	if (partial) {
		const text = extractAssistantText(partial);
		const lastText = lastNonEmptyLine(text);
		if (lastText) return lastText;

		const thinking = partial.content.flatMap((block) => (block.type === "thinking" ? [block.thinking] : [])).join("");
		const lastThinking = lastNonEmptyLine(thinking);
		if (lastThinking) return `thinking: ${lastThinking}`;
	}
	if (live.generation?.retry?.error) {
		return `retry: ${lastNonEmptyLine(live.generation.retry.error) ?? live.generation.retry.error}`;
	}
	return undefined;
}

export function extractLiveSteps(live: LiveState | undefined, maxSteps = 4): string[] {
	if (!live?.run) return [];
	const steps: string[] = [];
	if (live.generation?.retry?.error) {
		const err = lastNonEmptyLine(live.generation.retry.error) ?? live.generation.retry.error;
		steps.push(`retry #${live.generation.attempt}: ${err}`);
	}
	for (const tool of (live.tools ?? []).slice(-3)) {
		const mark =
			tool.status === "running" || tool.status === "pending"
				? "⚙"
				: tool.status === "waiting" || tool.status === "sleeping"
					? "⏳"
					: "✓";
		const out = tool.output ? lastNonEmptyLine(tool.output) : undefined;
		steps.push(out ? `${mark} ${tool.name}: ${out}` : `${mark} ${tool.name} (${tool.status})`);
	}
	const partial = live.generation?.message as AssistantMessage | undefined;
	if (partial) {
		const textLines = extractAssistantText(partial)
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean);
		for (const line of textLines.slice(-2)) {
			steps.push(line.length > 140 ? `${line.slice(0, 139)}…` : line);
		}
		if (textLines.length === 0) {
			const thinking = partial.content.flatMap((block) => (block.type === "thinking" ? [block.thinking] : [])).join("");
			const lastThinking = lastNonEmptyLine(thinking);
			if (lastThinking) steps.push(`thinking: ${lastThinking}`);
		}
	}
	return steps.slice(-maxSteps);
}

export function lastNonEmptyLine(text: string): string | undefined {
	const lines = text
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	const last = lines[lines.length - 1];
	if (!last) return undefined;
	return last.length > 160 ? `${last.slice(0, 159)}…` : last;
}

export function resolvePrUrl(ref: Pick<TrackedPrRef, "ownerRepo" | "number" | "url">): string {
	return ref.url?.trim() || `https://github.com/${ref.ownerRepo}/pull/${ref.number}`;
}
