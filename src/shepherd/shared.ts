import type { Context } from "@earendil-works/chord/context";
import { type Conversation, type ConversationId, LiveDoc } from "@earendil-works/pi-durable";
import { BudgetExceededError, checkBudgetExceeded } from "../extension.ts";
import type { PrFinding } from "../state.ts";
import { dismissParkedApprovalForConv } from "./approvals.ts";
import type { ShepherdCore } from "./core.ts";
import { getBudgetUsageSnapshot } from "./settings.ts";

/**
 * Logic shared by the PR-review path (`pr-ops.ts`) and the repo-run path (`repo-run-ops.ts`).
 * Keep fixes for human-input delivery, budget checks, and finding answers here so both paths get them.
 */

export type HumanInputDelivery = "woke_approval" | "steer" | "followUp";

/**
 * Delivers a human message to an agent conversation.
 * If the agent is parked on an approval gate, the gate is dismissed with `wakeNote` (the agent wakes up).
 * Otherwise `content` is submitted as a steering message (agent busy) or a follow-up (agent idle).
 */
export async function deliverHumanInput(
	core: ShepherdCore,
	conv: Conversation,
	conversationId: ConversationId,
	input: { readonly content: string; readonly wakeNote: string },
	context: Context,
): Promise<HumanInputDelivery> {
	const woke = await dismissParkedApprovalForConv(core, conversationId, input.wakeNote, context);
	if (woke) return "woke_approval";

	const live = await core.harness.snapshot(LiveDoc, conversationId, context);
	const delivery = live?.run ? "steer" : "followUp";
	await conv.submit(
		{
			type: "input",
			content: input.content,
			whenBusy: "steer",
		},
		context,
	);
	return delivery;
}

/** Throws `BudgetExceededError` when the active budget is already used up. No-op without a budget. */
export async function assertWithinBudget(
	core: ShepherdCore,
	conversationId: ConversationId | undefined,
	context: Context,
): Promise<void> {
	const activeBudget = core.budgetRef.current;
	if (!activeBudget) return;
	const usage = await getBudgetUsageSnapshot(core, conversationId, context);
	const budgetCheck = checkBudgetExceeded(activeBudget, usage);
	if (budgetCheck.exceeded) {
		throw new BudgetExceededError(budgetCheck);
	}
}

export interface FindingSummary {
	readonly id: string;
	readonly severity: PrFinding["severity"];
	readonly title: string;
	readonly file?: string;
	readonly line?: number;
}

/**
 * Records a human answer on a finding (clearing any old agent reply) and returns the answered finding
 * plus the other open findings. Call inside a `commit` transaction on a doc that has `findings`.
 */
export function applyFindingAnswer(
	doc: { findings: PrFinding[] },
	findingId: string,
	answer: string,
	notFoundMessage: string,
): { readonly findingInfo: FindingSummary; readonly otherOpen: readonly FindingSummary[] } {
	const target = doc.findings.find((f) => f.id === findingId);
	if (!target) throw new Error(notFoundMessage);
	target.userResponse = answer;
	delete target.agentResponse;
	const otherOpen = doc.findings
		.filter((f) => f.id !== target.id && f.status === "open")
		.map((f) => ({ id: f.id, severity: f.severity, title: f.title, file: f.file, line: f.line }));
	return {
		findingInfo: {
			id: target.id,
			severity: target.severity,
			title: target.title,
			file: target.file,
			line: target.line,
		},
		otherOpen,
	};
}

function formatFindingLocation(f: { readonly file?: string; readonly line?: number }): string {
	return f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
}

/** First lines of the prompt sent to the agent when a human answers a finding. */
export function buildFindingAnswerPromptHead(params: {
	readonly findingInfo: FindingSummary;
	readonly answer: string;
	readonly otherOpen: readonly FindingSummary[];
	/** Heading above the list of other open findings, e.g. "Other currently open findings on this repo run:". */
	readonly otherOpenHeading: string;
}): string[] {
	const { findingInfo, answer, otherOpen } = params;
	const otherOpenBlock =
		otherOpen.length > 0
			? [
					"",
					params.otherOpenHeading,
					...otherOpen.map((f) => `- ${f.id} [${f.severity}] "${f.title}"${formatFindingLocation(f)}`),
				]
			: [];
	return [
		`Human response submitted under finding ${findingInfo.id} [${findingInfo.severity}] "${findingInfo.title}"${formatFindingLocation(findingInfo)}:`,
		answer,
		...otherOpenBlock,
	];
}
