import assert from "node:assert/strict";
import test from "node:test";
import { LiveDoc } from "@earendil-works/pi-durable";
import { BudgetExceededError } from "../src/extension.ts";
import type { ShepherdCore } from "../src/shepherd/core.ts";
import {
	applyFindingAnswer,
	assertWithinBudget,
	buildFindingAnswerPromptHead,
	deliverHumanInput,
} from "../src/shepherd/shared.ts";
import type { PrFinding } from "../src/state.ts";

const CONTEXT = {} as never;

function finding(overrides: Partial<PrFinding> & { id: string }): PrFinding {
	return {
		severity: "major",
		title: `Title ${overrides.id}`,
		details: "details",
		status: "open",
		...overrides,
	} as PrFinding;
}

function makeCore(options: {
	approvals?: Array<{
		conversationId: number;
		kind: "push" | "review" | "create_pr";
		taskId: number;
		signalKey: string;
	}>;
	live?: { run?: unknown };
	signalResult?: string;
	budget?: { maxSessionCost?: number };
	sessionCost?: number;
}) {
	const signals: Array<{ token: unknown; key: string; payload: unknown }> = [];
	const core = {
		self: { listPendingApprovals: async () => options.approvals ?? [] },
		budgetRef: { current: options.budget },
		now: () => Date.parse("2026-12-01T10:00:00Z"),
		root: { commit: async () => undefined },
		harness: {
			signal: async (_task: unknown, token: unknown, key: string, payload: unknown) => {
				signals.push({ token, key, payload });
				return options.signalResult ?? "delivered";
			},
			snapshot: async (doc: unknown) => (doc === LiveDoc ? options.live : undefined),
			usage: async () => ({ models: { m: { input: 0, output: 0, cost: { total: options.sessionCost ?? 0 } } } }),
		},
	} as unknown as ShepherdCore;
	const submitted: unknown[] = [];
	const conv = {
		submit: async (message: unknown) => {
			submitted.push(message);
		},
	} as never;
	return { core, conv, signals, submitted };
}

test("shared: applyFindingAnswer records the answer, clears the agent reply, and lists other open findings", () => {
	const doc = {
		findings: [
			finding({ id: "F1", agentResponse: "old reply", file: "a.ts", line: 3 }),
			finding({ id: "F2", file: "b.ts" }),
			finding({ id: "F3", status: "resolved" }),
		],
	};
	const { findingInfo, otherOpen } = applyFindingAnswer(doc, "F1", "my answer", "missing");
	assert.equal(doc.findings[0]?.userResponse, "my answer");
	assert.equal(doc.findings[0]?.agentResponse, undefined);
	assert.deepEqual(findingInfo, { id: "F1", severity: "major", title: "Title F1", file: "a.ts", line: 3 });
	assert.deepEqual(
		otherOpen.map((f) => f.id),
		["F2"],
	);
	assert.throws(() => applyFindingAnswer(doc, "NOPE", "x", "Finding NOPE not found"), /Finding NOPE not found/);
});

test("shared: buildFindingAnswerPromptHead uses the caller's heading and formats locations", () => {
	const head = buildFindingAnswerPromptHead({
		findingInfo: { id: "F1", severity: "critical", title: "Bypass", file: "src/a.ts", line: 4 },
		answer: "Fixed it",
		otherOpen: [{ id: "F2", severity: "minor", title: "Nit", file: "b.ts" }],
		otherOpenHeading: "Other currently open findings on this repo run:",
	});
	assert.deepEqual(head, [
		'Human response submitted under finding F1 [critical] "Bypass" (src/a.ts:4):',
		"Fixed it",
		"",
		"Other currently open findings on this repo run:",
		'- F2 [minor] "Nit" (b.ts)',
	]);
	const noOthers = buildFindingAnswerPromptHead({
		findingInfo: { id: "F1", severity: "major", title: "T" },
		answer: "A",
		otherOpen: [],
		otherOpenHeading: "unused",
	});
	assert.deepEqual(noOthers, ['Human response submitted under finding F1 [major] "T":', "A"]);
});

test("shared: deliverHumanInput wakes a parked approval, else steers a busy agent, else follows up", async () => {
	const parked = makeCore({ approvals: [{ conversationId: 7, kind: "push", taskId: 1, signalKey: "sig" }] });
	assert.equal(
		await deliverHumanInput(parked.core, parked.conv, 7 as never, { content: "c", wakeNote: "wake" }, CONTEXT),
		"woke_approval",
	);
	assert.equal(parked.signals.length, 1);
	assert.deepEqual(parked.signals[0]?.payload, { allow: false, note: "wake" });
	assert.equal(parked.submitted.length, 0);

	const busy = makeCore({ live: { run: {} } });
	assert.equal(
		await deliverHumanInput(busy.core, busy.conv, 7 as never, { content: "c", wakeNote: "w" }, CONTEXT),
		"steer",
	);
	assert.deepEqual(busy.submitted, [{ type: "input", content: "c", whenBusy: "steer" }]);

	const idle = makeCore({});
	assert.equal(
		await deliverHumanInput(idle.core, idle.conv, 7 as never, { content: "c", wakeNote: "w" }, CONTEXT),
		"followUp",
	);

	// A different conversation's approval must not be dismissed.
	const other = makeCore({ approvals: [{ conversationId: 99, kind: "review", taskId: 2, signalKey: "x" }] });
	assert.equal(
		await deliverHumanInput(other.core, other.conv, 7 as never, { content: "c", wakeNote: "w" }, CONTEXT),
		"followUp",
	);
	assert.equal(other.signals.length, 0);
});

test("shared: assertWithinBudget is a no-op without a budget and throws when the budget is used up", async () => {
	const none = makeCore({ sessionCost: 100 });
	await assertWithinBudget(none.core, undefined, CONTEXT);

	const under = makeCore({ budget: { maxSessionCost: 10 }, sessionCost: 1 });
	await assertWithinBudget(under.core, undefined, CONTEXT);

	const over = makeCore({ budget: { maxSessionCost: 1 }, sessionCost: 5 });
	await assert.rejects(() => assertWithinBudget(over.core, undefined, CONTEXT), BudgetExceededError);
});
