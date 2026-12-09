import assert from "node:assert/strict";
import type readline from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { Models } from "@earendil-works/pi-ai";
import type { ConversationId, ModelRef } from "@earendil-works/pi-durable";
import type { LoadedPiConfig } from "../src/pi-models.ts";
import type { PrShepherd } from "../src/shepherd.ts";
import type { TuiContext } from "../src/tui/handlers/context.ts";
import { handlePaletteKey } from "../src/tui/handlers/palette.ts";
import {
	availablePaletteActions,
	PALETTE_ACTIONS,
	PALETTE_VIEWS,
	type PaletteEnv,
	rankPaletteActions,
	renderPaletteModal,
} from "../src/tui/palette.ts";
import { createTuiState } from "../src/tui/state.ts";
import type { ViewMode } from "../src/tui/types.ts";
import { runInteractiveTui, stripAnsi } from "../src/tui.ts";

const MODEL: ModelRef = { provider: "anthropic", modelId: "claude-sonnet-4-5" };

const baseEnv: PaletteEnv = {
	mode: "table",
	detailTab: "findings",
	repoDetailTab: "prs",
	hasPr: true,
	hasApproval: false,
	hasRun: false,
	hasRepo: false,
	multiSelected: 0,
};
const ids = (env: Partial<PaletteEnv>) => availablePaletteActions({ ...baseEnv, ...env }).map((a) => a.id);

test("palette registry: unique ids, and single-character hotkeys match the key they send", () => {
	const seen = new Set<string>();
	for (const action of PALETTE_ACTIONS) {
		assert.ok(!seen.has(action.id), `duplicate id ${action.id}`);
		seen.add(action.id);
		assert.ok(action.views.length > 0, `${action.id} has no views`);
		if (action.hotkey.length === 1) assert.equal(action.send.str, action.hotkey, `${action.id} sends the wrong key`);
		for (const view of action.views) assert.ok(PALETTE_VIEWS.includes(view) || view === "skills" || view === "models");
	}
	assert.ok(!PALETTE_ACTIONS.some((a) => a.views.includes("skills") || a.views.includes("models")));
});

test("palette ranking: empty query keeps registry order, best match first, fuzzy letters, multi-word, no match", () => {
	const actions = availablePaletteActions(baseEnv);
	assert.deepEqual(
		rankPaletteActions(actions, "").map((r) => r.action.id),
		actions.map((a) => a.id),
	);
	assert.equal(rankPaletteActions(actions, "agents")[0]?.action.id, "agents");
	assert.equal(rankPaletteActions(actions, "thinking")[0]?.action.id, "thinking");
	assert.ok(
		rankPaletteActions(actions, "thk").some((r) => r.action.id === "thinking"),
		"in-order letters match",
	);
	assert.equal(rankPaletteActions(actions, "open repos")[0]?.action.id, "repos-hub");
	assert.ok(
		rankPaletteActions(actions, "clipboard").some((r) => r.action.id === "pr-copy"),
		"keywords are searchable",
	);
	assert.ok(
		rankPaletteActions(actions, "ctrl+c").some((r) => r.action.id === "quit"),
		"hotkey text is searchable",
	);
	assert.deepEqual(rankPaletteActions(actions, "zzzzqq"), []);
	assert.deepEqual(rankPaletteActions(actions, "agents zzzzqq"), [], "every word must match");
	// A word-start match beats a mid-word match.
	const merge = rankPaletteActions(actions, "merge").map((r) => r.action.id);
	assert.equal(merge[0], "pr-merge");
});

test("palette availability depends on view, selection, approvals, tabs, and multi-select", () => {
	assert.ok(ids({}).includes("pr-merge"));
	assert.ok(!ids({ hasPr: false }).includes("pr-merge"), "PR actions need a selected PR");
	assert.ok(!ids({}).includes("pr-reject"), "reject needs a pending approval");
	assert.ok(ids({ hasApproval: true }).includes("pr-reject"));
	assert.ok(!ids({}).includes("batch-review"));
	const multi = ids({ multiSelected: 2 });
	assert.ok(multi.includes("batch-review") && multi.includes("batch-abort"));
	assert.ok(
		!multi.includes("pr-abort") && !multi.includes("pr-merge"),
		"single-PR actions are hidden while multi-selecting",
	);
	assert.ok(multi.includes("clear"));

	assert.ok(ids({ mode: "detail", detailTab: "changes" }).includes("diff-layout"));
	assert.ok(!ids({ mode: "detail", detailTab: "findings" }).includes("diff-layout"));
	assert.ok(ids({ mode: "detail", detailTab: "ci" }).includes("ci-rerun"));
	assert.ok(ids({ mode: "detail", detailTab: "comments" }).includes("comment-reply"));
	assert.ok(!ids({ mode: "detail", detailTab: "ci" }).includes("comment-reply"));

	assert.ok(!ids({ mode: "repo-detail", hasRun: false }).includes("repo-abort"));
	assert.ok(ids({ mode: "repo-detail", hasRun: true, hasRepo: true }).includes("repo-abort"));
	assert.ok(ids({ mode: "repo-detail", repoDetailTab: "skills", hasRepo: true }).includes("repo-reload-skills"));

	for (const mode of PALETTE_VIEWS) {
		assert.ok(ids({ mode, hasPr: false }).includes("help"), `${mode} lists help`);
		assert.ok(ids({ mode, hasPr: false }).includes("quit"), `${mode} lists quit`);
	}
	assert.deepEqual(ids({ mode: "events" }).includes("events-close"), true);
});

test("palette modal renders the query, hotkeys, selection marker, and an empty state", () => {
	const items = availablePaletteActions(baseEnv).slice(0, 6);
	const box = renderPaletteModal({
		query: "ag",
		items,
		selectedIndex: 1,
		totalCount: 40,
		viewLabel: "PR Table",
		cols: 100,
		rows: 30,
	});
	const plain = box.lines.map(stripAnsi).join("\n");
	assert.match(plain, /Command palette/);
	assert.match(plain, /PR Table/);
	assert.match(plain, /› ag/);
	assert.match(plain, /▸ .*\S/);
	assert.match(plain, /6\/40 actions/);
	const empty = renderPaletteModal({
		query: "zz",
		items: [],
		selectedIndex: 0,
		totalCount: 40,
		viewLabel: "PR Table",
		cols: 100,
		rows: 30,
	});
	assert.match(empty.lines.map(stripAnsi).join("\n"), /No matching action/);
});

function makeCtx(mode: ViewMode, overrides: Partial<TuiContext> = {}) {
	const ui = createTuiState({ notifyEnabled: false, eventHistory: [] });
	ui.mode = mode;
	const sent: Array<{ str: string; key: readline.Key }> = [];
	let renders = 0;
	const ctx = {
		ui,
		options: {},
		render: () => {
			renders += 1;
		},
		dispatchKey: (str: string, key: readline.Key) => sent.push({ str, key }),
		selectedRow: () => ({ ref: { key: "acme/web#1" } }),
		selectedAgent: () => undefined,
		pendingApprovalFor: () => undefined,
		selectedRepoRun: () => ({ ref: { id: "run-1" } }),
		activeRepoForDetail: () => ({ ownerRepo: "acme/web" }),
		...overrides,
	} as unknown as TuiContext;
	return { ctx, ui, sent, renders: () => renders };
}
const press = (ctx: TuiContext, str: string, key: Partial<readline.Key> = {}) =>
	handlePaletteKey(ctx, str, key as readline.Key);
const type = (ctx: TuiContext, text: string) => {
	for (const ch of text) press(ctx, ch, { name: ch });
};

test("Ctrl+K opens the palette in every main view and not in pickers; Esc and Ctrl+K close it", () => {
	for (const mode of PALETTE_VIEWS) {
		const { ctx, ui } = makeCtx(mode);
		assert.equal(press(ctx, "\x0b", { ctrl: true, name: "k" }), true, `${mode} opens`);
		assert.deepEqual(ui.palette, { query: "", index: 0 });
		assert.equal(press(ctx, "", { name: "escape" }), true);
		assert.equal(ui.palette, undefined);
		press(ctx, "\x0b", { ctrl: true, name: "k" });
		press(ctx, "\x0b", { ctrl: true, name: "k" });
		assert.equal(ui.palette, undefined, `${mode}: Ctrl+K again closes`);
	}
	for (const mode of ["skills", "models"] as const) {
		const { ctx, ui } = makeCtx(mode);
		assert.equal(press(ctx, "\x0b", { ctrl: true, name: "k" }), false, `${mode} ignores Ctrl+K`);
		assert.equal(ui.palette, undefined);
	}
	const closed = makeCtx("table");
	assert.equal(press(closed.ctx, "j", { name: "j" }), false, "closed palette does not consume keys");
});

test("running a palette action sends exactly the hotkey's key to the dispatcher", () => {
	const cases: Array<{ mode: ViewMode; query: string; id: string }> = [
		{ mode: "table", query: "agents", id: "agents" },
		{ mode: "table", query: "merge", id: "pr-merge" },
		{ mode: "table", query: "event log", id: "events" },
		{ mode: "table", query: "inspect", id: "inspect" },
		{ mode: "detail", query: "re-run failed", id: "ci-rerun" },
		{ mode: "agents", query: "quit", id: "quit" },
		{ mode: "repos", query: "launch", id: "repos-run" },
		{ mode: "events", query: "close event", id: "events-close" },
	];
	for (const c of cases) {
		const { ctx, ui, sent } = makeCtx(c.mode, c.mode === "detail" ? {} : {});
		ui.detailTab = "ci";
		press(ctx, "\x0b", { ctrl: true, name: "k" });
		type(ctx, c.query);
		press(ctx, "\r", { name: "return" });
		const action = PALETTE_ACTIONS.find((a) => a.id === c.id)!;
		assert.equal(ui.palette, undefined, `${c.id}: palette closes before the action runs`);
		assert.equal(sent.length, 1, `${c.id}: one key is dispatched`);
		assert.equal(sent[0]?.str, action.send.str, `${c.id}: same str as the hotkey`);
		assert.equal(sent[0]?.key.name, action.send.key?.name, `${c.id}: same key name as the hotkey`);
		assert.equal(Boolean(sent[0]?.key.shift), Boolean(action.send.key?.shift), `${c.id}: same shift state`);
	}
});

test("palette navigation: arrows move the highlight, typing resets it, Backspace and Ctrl+U edit the query", () => {
	const { ctx, ui, sent } = makeCtx("table");
	press(ctx, "\x0b", { ctrl: true, name: "k" });
	press(ctx, "", { name: "down" });
	press(ctx, "", { name: "down" });
	assert.equal(ui.palette?.index, 2);
	press(ctx, "", { name: "up" });
	assert.equal(ui.palette?.index, 1);
	press(ctx, "", { name: "up" });
	press(ctx, "", { name: "up" });
	assert.equal(ui.palette?.index, 0, "does not go above the first row");

	press(ctx, "", { name: "down" });
	type(ctx, "po");
	assert.equal(ui.palette?.query, "po");
	assert.equal(ui.palette?.index, 0, "typing resets the highlight");
	press(ctx, "", { name: "backspace" });
	assert.equal(ui.palette?.query, "p");
	press(ctx, "\x15", { ctrl: true, name: "u" });
	assert.equal(ui.palette?.query, "");

	// Enter with no match keeps the palette open and sends nothing.
	type(ctx, "zzzzqq");
	press(ctx, "\r", { name: "return" });
	assert.ok(ui.palette, "palette stays open");
	assert.equal(sent.length, 0);

	// Unknown control keys are consumed while open.
	assert.equal(press(ctx, "\x01", { ctrl: true, name: "a" }), true);
});

// --- Full TUI: Ctrl+K -> type -> Enter behaves like the hotkey.
async function withTui(run: (api: { write: (s: string) => Promise<void>; lastFrame: () => string }) => Promise<void>) {
	const fakeInput = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (raw: boolean) => void };
	fakeInput.isTTY = true;
	fakeInput.setRawMode = () => {};
	const frames: string[] = [];
	const fakeOutput = new PassThrough() as PassThrough & { isTTY?: boolean; columns?: number; rows?: number };
	fakeOutput.isTTY = true;
	fakeOutput.columns = 132;
	fakeOutput.rows = 34;
	fakeOutput.on("data", (chunk) => frames.push(chunk.toString("utf8")));
	const inertWatch = () => ({ value: { docs: {}, tasks: {} }, start() {}, async stop() {} });
	const fakeShepherd = {
		harness: { watchDoc: async () => inertWatch(), watchTaskGraph: async () => inertWatch() },
		getDefaultModel: () => MODEL,
		getPostComments: () => false,
		getThinkingLevel: () => undefined,
		getBudget: () => undefined,
		sandboxNotice: () => undefined,
		getSandboxStatus: () => ({
			configuredMode: "off" as const,
			executionKind: "off" as const,
			network: "deny" as const,
		}),
		getTuiSnapshot: async () => ({
			rows: [],
			repos: [{ ownerRepo: "acme/web", localPath: "/tmp/acme-web", addedAt: 0 }],
			repoRuns: [],
			approvals: [],
			activity: {
				workingCount: 0,
				awaitingApprovalCount: 0,
				polling: false,
				workingConversationIds: new Set<ConversationId>(),
				workingAgents: [],
			},
			overview: {
				agents: [],
				sessionUsage: {
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					totalTokens: 0,
					totalCost: 0,
					byModel: [],
				},
				workingCount: 0,
				awaitingApprovalCount: 0,
				polling: false,
			},
		}),
	} as unknown as PrShepherd;
	const done = runInteractiveTui({
		shepherd: fakeShepherd,
		models: { getModels: () => [], getModel: () => undefined, getAvailable: async () => [] } as unknown as Models,
		piConfig: { agentDir: "/tmp", loadedProviders: [], authProviders: [], enabledModels: [] } as LoadedPiConfig,
		currentModel: () => MODEL,
		onModelChanged: () => {},
		input: fakeInput as unknown as NodeJS.ReadStream,
		output: fakeOutput as unknown as NodeJS.WriteStream,
	});
	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
	await wait(80);
	const api = {
		write: async (s: string) => {
			fakeInput.write(s);
			await wait(60);
		},
		lastFrame: () => stripAnsi(frames[frames.length - 1] ?? ""),
	};
	try {
		await run(api);
	} finally {
		fakeInput.write("\x03");
		await done;
	}
}

test("TUI: Ctrl+K opens the palette; typing + Enter opens the same views as the g, L and w hotkeys", async () => {
	await withTui(async ({ write, lastFrame }) => {
		assert.match(lastFrame(), /\^K/, "legend advertises the palette");

		await write("\x0b");
		assert.match(lastFrame(), /Command palette/);
		assert.match(lastFrame(), /PR Table/);

		// Palette route vs. hotkey route for the Agents view.
		await write("agents");
		assert.match(lastFrame(), /› agents/);
		await write("\r");
		assert.doesNotMatch(lastFrame(), /Command palette/);
		const viaPalette = lastFrame();
		await write("\x1b");
		await write("g");
		const viaHotkey = lastFrame();
		assert.equal(
			/Esc\/g/.test(viaPalette),
			/Esc\/g/.test(viaHotkey),
			"both routes land on the Agents view (its legend shows Esc/g)",
		);
		assert.match(viaPalette, /Esc\/g/);
		await write("\x1b");

		// Event log.
		await write("\x0b");
		await write("event log");
		await write("\r");
		assert.match(lastFrame(), /Esc\/L/);
		await write("L");

		// Repos Hub.
		await write("\x0b");
		await write("repos hub");
		await write("\r");
		assert.match(lastFrame(), /Repos Hub/);
	});
});

test("TUI: palette Esc closes without side effects, and Ctrl+K inside an input prompt stays a text edit", async () => {
	await withTui(async ({ write, lastFrame }) => {
		await write("\x0b");
		await write("\x1b");
		assert.doesNotMatch(lastFrame(), /Command palette/);

		// '/' opens the PR search prompt; Ctrl+K there must not open the palette.
		await write("/");
		await write("abc");
		await write("\x0b");
		assert.doesNotMatch(lastFrame(), /Command palette/);
		await write("\x1b");
	});
});
