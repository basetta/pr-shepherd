import assert from "node:assert/strict";
import type readline from "node:readline";
import { test } from "node:test";
import type { TuiContext } from "../src/tui/handlers/context.ts";
import { handleEventsKey } from "../src/tui/handlers/events.ts";
import { handleGlobalKeys } from "../src/tui/handlers/global.ts";
import { handleReposKey } from "../src/tui/handlers/repos.ts";
import { handleTableKey } from "../src/tui/handlers/table.ts";
import { createTuiState } from "../src/tui/state.ts";

function makeCtx(overrides: Partial<TuiContext> = {}) {
	const ui = createTuiState({ notifyEnabled: false, eventHistory: [] });
	const calls = { render: 0, finish: [] as string[] };
	const ctx = {
		ui,
		options: {},
		render: () => {
			calls.render += 1;
		},
		finish: (action: string) => {
			calls.finish.push(action);
		},
		filteredRows: () => [],
		availableFilterRepos: () => [],
		...overrides,
	} as unknown as TuiContext;
	return { ctx, ui, calls };
}

const key = (name?: string, extra: Partial<readline.Key> = {}): readline.Key => ({ name, ...extra });

test("handlers: ':' leaves the TUI for the REPL", () => {
	const { ctx, calls } = makeCtx();
	assert.equal(handleGlobalKeys(ctx, ":", key()), true);
	assert.deepEqual(calls.finish, ["repl"]);
});

test("handlers: 'L' opens the Events view and remembers the return mode, then closes it", () => {
	const { ctx, ui, calls } = makeCtx();
	ui.mode = "detail";
	assert.equal(handleGlobalKeys(ctx, "L", key()), true);
	assert.equal(ui.mode, "events");
	assert.equal(ui.eventsReturnMode, "detail");
	assert.equal(handleGlobalKeys(ctx, "L", key()), true);
	assert.equal(ui.mode, "detail");
	assert.equal(calls.render, 2);
});

test("handlers: events view handles Escape and ignores other views", () => {
	const { ctx, ui } = makeCtx();
	ui.mode = "table";
	assert.equal(handleEventsKey(ctx, "x", key()), false);
	ui.mode = "events";
	ui.eventsReturnMode = "agents";
	assert.equal(handleEventsKey(ctx, "", key("escape")), true);
	assert.equal(ui.mode, "agents");
});

test("handlers: events scrolling never goes below zero", () => {
	const { ctx, ui } = makeCtx();
	ui.mode = "events";
	assert.equal(handleEventsKey(ctx, "k", key("up")), true);
	assert.equal(ui.eventsScrollOffset, 0);
	assert.equal(handleEventsKey(ctx, "j", key("down")), true);
	assert.equal(ui.eventsScrollOffset, 1);
});

test("handlers: Repos Hub Escape returns to the PR table", () => {
	const { ctx, ui } = makeCtx();
	ui.mode = "repos";
	assert.equal(handleReposKey(ctx, "", key("escape")), true);
	assert.equal(ui.mode, "table");
});

test("handlers: PR table does not consume unknown keys", () => {
	const { ctx, ui } = makeCtx();
	ui.mode = "table";
	assert.equal(handleTableKey(ctx, "\u0001", key(), undefined), false);
});
