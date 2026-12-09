import type readline from "node:readline";
import { BOLD, CYAN, DIM, GREEN, RED, RESET, truncateAnsi, visibleLength, YELLOW } from "./ansi.ts";
import {
	BG_KEYCAP,
	BG_MODAL,
	BG_SELECTED,
	FG_BORDER,
	FG_BORDER_ACTIVE,
	FG_MUTED,
	FG_TEXT,
	padAnsiRight,
} from "./theme.ts";
import type { DetailTab, RepoDetailTab, ViewMode } from "./types.ts";
import type { FloatingBox } from "./views/events.ts";

/**
 * Command palette (Ctrl+K).
 *
 * Each action is just a label plus the key it stands for. Running an action sends that exact key
 * through the normal key dispatcher, so it behaves exactly like pressing the hotkey.
 */

export type PaletteNeeds = "pr" | "approval" | "run" | "repo" | "multi";

export interface PaletteAction {
	readonly id: string;
	readonly label: string;
	/** Hotkey text shown next to the label, e.g. `Enter`, `Ctrl+C`, `w`. */
	readonly hotkey: string;
	/** The key event this action stands for. */
	readonly send: { readonly str: string; readonly key?: readline.Key };
	readonly views: readonly ViewMode[];
	readonly detailTabs?: readonly DetailTab[];
	readonly repoTabs?: readonly RepoDetailTab[];
	/** State the action needs. `multi` = PRs multi-selected in the table; others are hidden while multi-selecting. */
	readonly needs?: PaletteNeeds;
	readonly accent?: "green" | "red" | "yellow";
	/** Extra words that help fuzzy search (not shown). */
	readonly keywords?: string;
}

export interface PaletteEnv {
	readonly mode: ViewMode;
	readonly detailTab: DetailTab;
	readonly repoDetailTab: RepoDetailTab;
	readonly hasPr: boolean;
	readonly hasApproval: boolean;
	readonly hasRun: boolean;
	readonly hasRepo: boolean;
	readonly multiSelected: number;
}

/** Views where the palette can be opened. Pickers (skills/models) use plain typing, so they are excluded. */
export const PALETTE_VIEWS: readonly ViewMode[] = ["table", "detail", "repos", "repo-detail", "agents", "events"];

export const PALETTE_VIEW_LABEL: Record<ViewMode, string> = {
	table: "PR Table",
	detail: "PR Inspector",
	repos: "Repos Hub",
	"repo-detail": "Repo Inspector",
	skills: "Skill Picker",
	models: "Model Picker",
	agents: "Agents & Cost",
	events: "Event Log",
};

const MAIN: readonly ViewMode[] = ["table", "detail", "repos", "repo-detail", "agents"];
const PR_VIEWS: readonly ViewMode[] = ["table", "detail", "agents"];

const k = (str: string, key: Partial<readline.Key> = {}): { str: string; key: readline.Key } => ({
	str,
	key: { name: str.length === 1 ? str.toLowerCase() : str, sequence: str, shift: str !== str.toLowerCase(), ...key },
});
const named = (name: string, str = ""): { str: string; key: readline.Key } => ({
	str,
	key: { name, sequence: str },
});

export const PALETTE_ACTIONS: readonly PaletteAction[] = [
	// --- Global
	{
		id: "help",
		label: "Show keybindings help",
		hotkey: "?",
		send: k("?"),
		views: [...PALETTE_VIEWS],
		keywords: "keys shortcuts",
	},
	{ id: "model", label: "Choose default model", hotkey: "m", send: k("m"), views: MAIN, keywords: "llm switch" },
	{
		id: "model-target",
		label: "Choose model for this PR or run",
		hotkey: "M",
		send: k("M"),
		views: MAIN,
		keywords: "llm override",
	},
	{
		id: "thinking",
		label: "Cycle thinking level",
		hotkey: "T",
		send: k("T"),
		views: MAIN,
		keywords: "reasoning effort",
	},
	{
		id: "budget",
		label: "Edit live budget limits",
		hotkey: "B",
		send: k("B"),
		views: MAIN,
		keywords: "cost spend cap",
	},
	{
		id: "comments",
		label: "Toggle GitHub comments (post reviews)",
		hotkey: "C",
		send: k("C"),
		views: MAIN,
		keywords: "post review",
	},
	{
		id: "notify",
		label: "Toggle desktop and bell notifications",
		hotkey: "N",
		send: k("N"),
		views: MAIN,
		keywords: "notification alert",
	},
	{ id: "poll", label: "Poll GitHub now", hotkey: "p", send: k("p"), views: MAIN, keywords: "refresh sync" },
	{ id: "add-repo", label: "Add a watched repository", hotkey: "+", send: k("+"), views: MAIN },
	{ id: "remove-repo", label: "Remove a watched repository", hotkey: "-", send: k("-"), views: MAIN },
	{
		id: "agents",
		label: "Open Agents and cost view",
		hotkey: "g",
		send: k("g"),
		views: ["table", "detail", "repos", "repo-detail"],
		keywords: "running working",
	},
	{
		id: "repos-hub",
		label: "Open Repos Hub",
		hotkey: "w",
		send: k("w"),
		views: ["table", "agents"],
		accent: undefined,
		keywords: "repositories",
	},
	{ id: "events", label: "Open event log", hotkey: "L", send: k("L"), views: MAIN, keywords: "history" },
	{ id: "events-close", label: "Close event log", hotkey: "L", send: k("L"), views: ["events"] },
	{ id: "zoom", label: "Toggle zoom (split pane)", hotkey: "z", send: k("z"), views: ["table", "detail", "repos"] },
	{
		id: "repl",
		label: "Switch to the command REPL",
		hotkey: ":",
		send: k(":"),
		views: [...PALETTE_VIEWS],
		keywords: "console shell",
	},
	{
		id: "quit",
		label: "Quit",
		hotkey: "Ctrl+C",
		send: { str: "\x03", key: { ctrl: true, name: "c", sequence: "\x03" } },
		views: [...PALETTE_VIEWS],
		accent: "red",
		keywords: "exit close",
	},

	// --- PR table
	{
		id: "inspect",
		label: "Inspect selected PR",
		hotkey: "Enter",
		send: named("return", "\r"),
		views: ["table"],
		needs: "pr",
		accent: "green",
		keywords: "open details",
	},
	{ id: "filter-all", label: "Filter: all PRs", hotkey: "1", send: k("1"), views: ["table"] },
	{ id: "filter-attention", label: "Filter: needs attention", hotkey: "2", send: k("2"), views: ["table"] },
	{ id: "filter-active", label: "Filter: active", hotkey: "3", send: k("3"), views: ["table"] },
	{ id: "filter-ci", label: "Filter: CI failing", hotkey: "4", send: k("4"), views: ["table"] },
	{ id: "filter-ready", label: "Filter: ready", hotkey: "5", send: k("5"), views: ["table"] },
	{ id: "filter-human", label: "Filter: human authors", hotkey: "6", send: k("6"), views: ["table"] },
	{ id: "filter-bots", label: "Filter: bot authors", hotkey: "7", send: k("7"), views: ["table"] },
	{ id: "filter-cycle", label: "Cycle PR filter", hotkey: "Tab", send: named("tab", "\t"), views: ["table"] },
	{ id: "status-cycle", label: "Cycle status filter", hotkey: "t", send: k("t"), views: ["table"] },
	{ id: "repo-cycle", label: "Cycle repository filter", hotkey: "R", send: k("R"), views: ["table"] },
	{ id: "sort-cycle", label: "Cycle sort order", hotkey: "S", send: k("S"), views: ["table"] },
	{ id: "search", label: "Search PRs", hotkey: "/", send: k("/"), views: ["table"], keywords: "find filter" },
	{
		id: "select",
		label: "Select or unselect PR (multi-select)",
		hotkey: "Space",
		send: named("space", " "),
		views: ["table"],
		needs: "pr",
	},
	{ id: "select-all", label: "Select all visible PRs", hotkey: "A", send: k("A"), views: ["table"] },
	{
		id: "clear",
		label: "Clear selection, search, or filters",
		hotkey: "Esc",
		send: named("escape", "\x1b"),
		views: ["table"],
	},

	// --- Batch (table with multi-selected PRs)
	{
		id: "batch-review",
		label: "Review selected PRs",
		hotkey: "r",
		send: k("r"),
		views: ["table"],
		needs: "multi",
		keywords: "batch",
	},
	{
		id: "batch-approve",
		label: "Approve selected PRs",
		hotkey: "a",
		send: k("a"),
		views: ["table"],
		needs: "multi",
		accent: "green",
		keywords: "batch",
	},
	{
		id: "batch-steer",
		label: "Steer agents on selected PRs",
		hotkey: "s",
		send: k("s"),
		views: ["table"],
		needs: "multi",
		keywords: "batch",
	},
	{
		id: "batch-rebase",
		label: "Rebase selected PRs",
		hotkey: "U",
		send: k("U"),
		views: ["table"],
		needs: "multi",
		keywords: "batch",
	},
	{
		id: "batch-abort",
		label: "Abort runs on selected PRs",
		hotkey: "K",
		send: k("K"),
		views: ["table"],
		needs: "multi",
		accent: "red",
		keywords: "batch stop",
	},
	{
		id: "batch-open",
		label: "Open selected PRs in browser",
		hotkey: "o",
		send: k("o"),
		views: ["table"],
		needs: "multi",
		keywords: "batch",
	},
	{
		id: "batch-copy",
		label: "Copy selected PR URLs",
		hotkey: "y",
		send: k("y"),
		views: ["table"],
		needs: "multi",
		keywords: "batch clipboard",
	},

	// --- PR actions (table, inspector, agents)
	{ id: "pr-review", label: "Review PR (queue or re-run)", hotkey: "r", send: k("r"), views: PR_VIEWS, needs: "pr" },
	{
		id: "pr-approve",
		label: "Approve (pending approval, or the PR)",
		hotkey: "a",
		send: k("a"),
		views: PR_VIEWS,
		needs: "pr",
		accent: "green",
	},
	{
		id: "pr-reject",
		label: "Reject pending approval",
		hotkey: "x",
		send: k("x"),
		views: PR_VIEWS,
		needs: "approval",
		accent: "red",
	},
	{
		id: "pr-steer",
		label: "Steer the agent",
		hotkey: "s",
		send: k("s"),
		views: PR_VIEWS,
		needs: "pr",
		keywords: "instruct message",
	},
	{
		id: "pr-fork",
		label: "Fork an isolated question",
		hotkey: "f",
		send: k("f"),
		views: ["table", "detail"],
		needs: "pr",
		keywords: "ask",
	},
	{
		id: "pr-draft",
		label: "Draft an approval-gated GitHub review",
		hotkey: "P",
		send: k("P"),
		views: ["table", "detail"],
		needs: "pr",
		keywords: "comment post",
	},
	{
		id: "pr-open",
		label: "Open PR in browser",
		hotkey: "o",
		send: k("o"),
		views: PR_VIEWS,
		needs: "pr",
		keywords: "github web url",
	},
	{
		id: "pr-editor",
		label: "Open in editor",
		hotkey: "O",
		send: k("O"),
		views: ["table", "detail"],
		needs: "pr",
		keywords: "$EDITOR",
	},
	{
		id: "pr-shell",
		label: "Open worktree shell",
		hotkey: "!",
		send: k("!"),
		views: ["table", "detail"],
		needs: "pr",
		keywords: "terminal bash",
	},
	{
		id: "pr-copy",
		label: "Copy PR URL or item",
		hotkey: "y",
		send: k("y"),
		views: ["table", "detail"],
		needs: "pr",
		keywords: "clipboard",
	},
	{
		id: "pr-copy-md",
		label: "Copy full Markdown",
		hotkey: "Y",
		send: k("Y"),
		views: ["table", "detail"],
		needs: "pr",
		keywords: "clipboard export",
	},
	{
		id: "pr-diff",
		label: "Jump to file diff",
		hotkey: "D",
		send: k("D"),
		views: ["table", "detail"],
		needs: "pr",
		keywords: "changes",
	},
	{
		id: "pr-ci",
		label: "Fetch CI checks and logs",
		hotkey: "i",
		send: k("i"),
		views: ["table", "detail"],
		needs: "pr",
		keywords: "actions build",
	},
	{
		id: "pr-rebase",
		label: "Rebase PR onto its base branch",
		hotkey: "U",
		send: k("U"),
		views: ["table", "detail"],
		needs: "pr",
	},
	{
		id: "pr-merge",
		label: "Merge PR",
		hotkey: "G",
		send: k("G"),
		views: ["table", "detail"],
		needs: "pr",
		accent: "yellow",
	},
	{
		id: "pr-close",
		label: "Close PR",
		hotkey: "c",
		send: k("c"),
		views: ["table", "detail"],
		needs: "pr",
		accent: "yellow",
	},
	{
		id: "pr-abort",
		label: "Abort active run",
		hotkey: "K",
		send: k("K"),
		views: PR_VIEWS,
		needs: "pr",
		accent: "red",
		keywords: "stop cancel",
	},
	{
		id: "pr-reset",
		label: "Reset local worktree edits",
		hotkey: "X",
		send: k("X"),
		views: ["table", "detail"],
		needs: "pr",
		accent: "red",
		keywords: "discard clean",
	},

	// --- PR inspector
	{ id: "detail-back", label: "Back to PR table", hotkey: "Esc", send: named("escape", "\x1b"), views: ["detail"] },
	{ id: "tab-findings", label: "Tab: Findings", hotkey: "1", send: k("1"), views: ["detail"] },
	{ id: "tab-draft", label: "Tab: Approval and draft", hotkey: "2", send: k("2"), views: ["detail"] },
	{ id: "tab-transcript", label: "Tab: Live transcript", hotkey: "3", send: k("3"), views: ["detail"] },
	{ id: "tab-changes", label: "Tab: Changes (diff)", hotkey: "4", send: k("4"), views: ["detail"] },
	{ id: "tab-ci", label: "Tab: CI checks", hotkey: "5", send: k("5"), views: ["detail"] },
	{ id: "tab-comments", label: "Tab: Comments", hotkey: "6", send: k("6"), views: ["detail"] },
	{ id: "tab-next", label: "Next tab", hotkey: "Tab", send: named("tab", "\t"), views: ["detail"] },
	{ id: "pr-prev", label: "Previous PR", hotkey: "[", send: k("["), views: ["detail"] },
	{ id: "pr-next", label: "Next PR", hotkey: "]", send: k("]"), views: ["detail"] },
	{ id: "detail-search", label: "Search in this tab", hotkey: "/", send: k("/"), views: ["detail"], keywords: "find" },
	{ id: "detail-match-next", label: "Next search match", hotkey: "n", send: k("n"), views: ["detail"] },
	{ id: "detail-match-prev", label: "Previous search match", hotkey: "N", send: k("N"), views: ["detail"] },
	{
		id: "detail-jump-prev",
		label: "Jump to previous file, check, or entry",
		hotkey: "{",
		send: k("{"),
		views: ["detail"],
	},
	{ id: "detail-jump-next", label: "Jump to next file, check, or entry", hotkey: "}", send: k("}"), views: ["detail"] },
	{
		id: "finding-reply",
		label: "Answer the selected finding",
		hotkey: "Enter",
		send: named("return", "\r"),
		views: ["detail"],
		detailTabs: ["findings"],
		needs: "pr",
		accent: "green",
		keywords: "reply respond",
	},
	{
		id: "finding-status",
		label: "Change finding status",
		hotkey: "d",
		send: k("d"),
		views: ["detail"],
		detailTabs: ["findings"],
		needs: "pr",
		keywords: "resolve dismiss",
	},
	{
		id: "draft-edit",
		label: "Edit the draft in $EDITOR",
		hotkey: "e",
		send: k("e"),
		views: ["detail"],
		detailTabs: ["draft"],
		needs: "approval",
	},
	{
		id: "diff-mode",
		label: "Toggle PR diff / agent edits",
		hotkey: "v",
		send: k("v"),
		views: ["detail"],
		detailTabs: ["changes"],
	},
	{
		id: "diff-layout",
		label: "Toggle split / unified diff",
		hotkey: "w",
		send: k("w"),
		views: ["detail"],
		detailTabs: ["changes"],
	},
	{
		id: "ci-fix",
		label: "Ask the agent to fix CI",
		hotkey: "w",
		send: k("w"),
		views: ["detail"],
		detailTabs: ["ci"],
		needs: "pr",
	},
	{
		id: "ci-rerun",
		label: "Re-run failed CI jobs",
		hotkey: "R",
		send: k("R"),
		views: ["detail"],
		detailTabs: ["ci"],
		needs: "pr",
	},
	{
		id: "comment-address",
		label: "Address the selected comment with the agent",
		hotkey: "w",
		send: k("w"),
		views: ["detail"],
		detailTabs: ["comments"],
		needs: "pr",
	},
	{
		id: "comment-reply",
		label: "Reply to the selected comment on GitHub",
		hotkey: "R",
		send: k("R"),
		views: ["detail"],
		detailTabs: ["comments"],
		needs: "pr",
	},
	{
		id: "comment-resolve",
		label: "Resolve or unresolve the selected thread",
		hotkey: "d",
		send: k("d"),
		views: ["detail"],
		detailTabs: ["comments"],
		needs: "pr",
	},
	{
		id: "comments-refresh",
		label: "Refresh comments",
		hotkey: "6",
		send: k("6"),
		views: ["detail"],
		detailTabs: ["comments"],
	},

	// --- Agents
	{
		id: "agents-back",
		label: "Back from Agents view",
		hotkey: "Esc",
		send: named("escape", "\x1b"),
		views: ["agents"],
	},
	{ id: "agents-filter", label: "Cycle agents filter", hotkey: "Tab", send: named("tab", "\t"), views: ["agents"] },
	{
		id: "agents-open",
		label: "Inspect selected agent",
		hotkey: "Enter",
		send: named("return", "\r"),
		views: ["agents"],
		accent: "green",
	},

	// --- Repos Hub
	{
		id: "repos-open",
		label: "Open Repo Inspector",
		hotkey: "Enter",
		send: named("return", "\r"),
		views: ["repos"],
		accent: "green",
		keywords: "details",
	},
	{
		id: "repos-run",
		label: "Launch a repo agent run (pick skills)",
		hotkey: "n",
		send: k("n"),
		views: ["repos"],
		accent: "green",
		keywords: "new skill",
	},
	{ id: "repos-back", label: "Back to PR table", hotkey: "Esc", send: named("escape", "\x1b"), views: ["repos"] },

	// --- Repo Inspector
	{
		id: "repo-back",
		label: "Back from Repo Inspector",
		hotkey: "Esc",
		send: named("escape", "\x1b"),
		views: ["repo-detail"],
	},
	{ id: "repo-tab-prs", label: "Tab: PRs", hotkey: "1", send: k("1"), views: ["repo-detail"] },
	{ id: "repo-tab-runs", label: "Tab: Runs and report", hotkey: "2", send: k("2"), views: ["repo-detail"] },
	{ id: "repo-tab-approval", label: "Tab: Approval", hotkey: "3", send: k("3"), views: ["repo-detail"] },
	{ id: "repo-tab-live", label: "Tab: Live", hotkey: "4", send: k("4"), views: ["repo-detail"] },
	{ id: "repo-tab-changes", label: "Tab: Changes", hotkey: "5", send: k("5"), views: ["repo-detail"] },
	{ id: "repo-tab-skills", label: "Tab: Skills", hotkey: "6", send: k("6"), views: ["repo-detail"] },
	{ id: "repo-tab-next", label: "Next tab", hotkey: "Tab", send: named("tab", "\t"), views: ["repo-detail"] },
	{
		id: "repo-new-run",
		label: "Launch a new repo agent run",
		hotkey: "n",
		send: k("n"),
		views: ["repo-detail"],
		needs: "repo",
		accent: "green",
	},
	{
		id: "repo-run-prev",
		label: "Previous run",
		hotkey: "[",
		send: k("["),
		views: ["repo-detail"],
		repoTabs: ["runs", "approval", "live", "changes"],
	},
	{
		id: "repo-run-next",
		label: "Next run",
		hotkey: "]",
		send: k("]"),
		views: ["repo-detail"],
		repoTabs: ["runs", "approval", "live", "changes"],
	},
	{
		id: "repo-search",
		label: "Search in this tab",
		hotkey: "/",
		send: k("/"),
		views: ["repo-detail"],
		repoTabs: ["runs", "approval", "live", "changes"],
	},
	{
		id: "repo-reload-skills",
		label: "Reload skills",
		hotkey: "r",
		send: k("r"),
		views: ["repo-detail"],
		repoTabs: ["skills"],
		needs: "repo",
	},
	{
		id: "repo-reply",
		label: "Reply to the selected finding",
		hotkey: "Enter",
		send: named("return", "\r"),
		views: ["repo-detail"],
		repoTabs: ["runs"],
		needs: "run",
		accent: "green",
	},
	{
		id: "repo-finding-status",
		label: "Change finding status",
		hotkey: "d",
		send: k("d"),
		views: ["repo-detail"],
		repoTabs: ["runs"],
		needs: "run",
	},
	{
		id: "repo-finding-diff",
		label: "Jump to finding's file diff",
		hotkey: "D",
		send: k("D"),
		views: ["repo-detail"],
		repoTabs: ["runs"],
		needs: "run",
	},
	{
		id: "repo-approve",
		label: "Approve PR creation",
		hotkey: "a",
		send: k("a"),
		views: ["repo-detail"],
		needs: "run",
		accent: "green",
	},
	{
		id: "repo-edit",
		label: "Edit the PR draft in $EDITOR",
		hotkey: "e",
		send: k("e"),
		views: ["repo-detail"],
		needs: "run",
	},
	{
		id: "repo-reject",
		label: "Reject PR creation",
		hotkey: "x",
		send: k("x"),
		views: ["repo-detail"],
		needs: "run",
		accent: "red",
	},
	{ id: "repo-steer", label: "Steer the run", hotkey: "s", send: k("s"), views: ["repo-detail"], needs: "run" },
	{
		id: "repo-abort",
		label: "Abort the run",
		hotkey: "K",
		send: k("K"),
		views: ["repo-detail"],
		needs: "run",
		accent: "red",
		keywords: "stop cancel",
	},
	{
		id: "repo-delete",
		label: "Delete the run and its worktree",
		hotkey: "X",
		send: k("X"),
		views: ["repo-detail"],
		needs: "run",
		accent: "red",
	},
	{
		id: "repo-layout",
		label: "Toggle split / unified diff",
		hotkey: "w",
		send: k("w"),
		views: ["repo-detail"],
		repoTabs: ["changes"],
	},
	{
		id: "repo-shell",
		label: "Open run worktree shell",
		hotkey: "!",
		send: k("!"),
		views: ["repo-detail"],
		needs: "run",
		keywords: "terminal bash",
	},
	{ id: "repo-editor", label: "Open in editor", hotkey: "O", send: k("O"), views: ["repo-detail"], needs: "repo" },
	{
		id: "repo-browser",
		label: "Open repo or created PR in browser",
		hotkey: "o",
		send: k("o"),
		views: ["repo-detail"],
		needs: "repo",
		keywords: "github web",
	},
	{
		id: "repo-copy",
		label: "Copy run Markdown",
		hotkey: "Y",
		send: k("Y"),
		views: ["repo-detail"],
		needs: "run",
		keywords: "clipboard export",
	},

	// --- Event log
	{ id: "events-back", label: "Back from event log", hotkey: "Esc", send: named("escape", "\x1b"), views: ["events"] },
	{ id: "events-top", label: "Scroll to top", hotkey: "Home", send: named("home"), views: ["events"] },
	{ id: "events-bottom", label: "Scroll to bottom", hotkey: "End", send: named("end"), views: ["events"] },
];

/** Actions that apply to the current view and state, in registry order. */
export function availablePaletteActions(env: PaletteEnv): PaletteAction[] {
	return PALETTE_ACTIONS.filter((a) => {
		if (!a.views.includes(env.mode)) return false;
		if (a.detailTabs && !(env.mode === "detail" && a.detailTabs.includes(env.detailTab))) return false;
		if (a.repoTabs && !(env.mode === "repo-detail" && a.repoTabs.includes(env.repoDetailTab))) return false;
		const multi = env.mode === "table" && env.multiSelected > 0;
		if (a.needs === "multi") return multi;
		// While PRs are multi-selected the table's one-PR actions would act on a different target.
		if (multi && env.mode === "table" && a.id !== "clear" && a.id !== "select-all" && a.id !== "select") {
			if (a.needs === "pr" || a.needs === "approval") return false;
		}
		if (a.needs === "pr") return env.hasPr;
		if (a.needs === "approval") return env.hasPr && env.hasApproval;
		if (a.needs === "run") return env.hasRun;
		if (a.needs === "repo") return env.hasRepo;
		return true;
	});
}

export interface RankedPaletteAction {
	readonly action: PaletteAction;
	readonly score: number;
}

function scoreToken(haystack: string, token: string): number | undefined {
	const at = haystack.indexOf(token);
	if (at >= 0) {
		const wordStart = at === 0 || /[^a-z0-9]/.test(haystack[at - 1] ?? "");
		return 1000 - at + (wordStart ? 200 : 0) + (at === 0 ? 100 : 0);
	}
	// In-order subsequence match, rewarding tight clusters.
	let pos = -1;
	let first = -1;
	let gaps = 0;
	for (const ch of token) {
		const next = haystack.indexOf(ch, pos + 1);
		if (next < 0) return undefined;
		if (first < 0) first = next;
		else gaps += next - pos - 1;
		pos = next;
	}
	return Math.max(1, 400 - gaps * 8 - first);
}

/**
 * Fuzzy-filters and ranks actions. Every whitespace-separated token must match the action's label,
 * hotkey, or keywords (substring first, then in-order letters). An empty query keeps registry order.
 */
export function rankPaletteActions(actions: readonly PaletteAction[], query: string): RankedPaletteAction[] {
	const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return actions.map((action) => ({ action, score: 0 }));
	const ranked: Array<RankedPaletteAction & { order: number }> = [];
	actions.forEach((action, order) => {
		const label = action.label.toLowerCase();
		const extra = `${action.hotkey.toLowerCase()} ${(action.keywords ?? "").toLowerCase()}`;
		let total = 0;
		for (const token of tokens) {
			const inLabel = scoreToken(label, token);
			const inExtra = scoreToken(extra, token);
			const best =
				inLabel !== undefined
					? Math.max(inLabel, (inExtra ?? 0) - 300)
					: inExtra !== undefined
						? inExtra - 300
						: undefined;
			if (best === undefined) return;
			total += best;
		}
		ranked.push({ action, score: total, order });
	});
	return ranked.sort((a, b) => b.score - a.score || a.order - b.order).map(({ action, score }) => ({ action, score }));
}

export interface PaletteModalOptions {
	readonly query: string;
	readonly items: readonly PaletteAction[];
	readonly selectedIndex: number;
	readonly totalCount: number;
	readonly viewLabel: string;
	readonly cols: number;
	readonly rows: number;
}

const accentColor = (accent: PaletteAction["accent"]): string =>
	accent === "green" ? GREEN : accent === "red" ? RED : accent === "yellow" ? YELLOW : CYAN;

function paintLine(content: string, innerWidth: number): string {
	const padded = padAnsiRight(content, innerWidth).replace(/\x1b\[0m/g, `${RESET}${BG_MODAL}`);
	return `${BG_MODAL}${FG_BORDER_ACTIVE}│${RESET}${BG_MODAL} ${padded} ${FG_BORDER_ACTIVE}│${RESET}`;
}

/** Renders the palette as a floating box: title, query line, a scrolling action list, and a key hint. */
export function renderPaletteModal(options: PaletteModalOptions): FloatingBox {
	const { query, items, totalCount, viewLabel } = options;
	const boxWidth = Math.min(84, options.cols >= 64 ? options.cols - 6 : Math.max(40, options.cols - 2));
	const innerWidth = Math.max(32, boxWidth - 4);
	const listRows = Math.max(3, Math.min(14, options.rows - 8));
	const selected = items.length === 0 ? 0 : Math.max(0, Math.min(options.selectedIndex, items.length - 1));
	const start = Math.max(0, Math.min(selected - Math.floor(listRows / 2), Math.max(0, items.length - listRows)));

	const title = ` ${FG_TEXT}${BOLD}Command palette${RESET} ${FG_MUTED}· ${viewLabel}${RESET} `;
	const topFill = Math.max(0, boxWidth - 3 - visibleLength(title));
	const top = `${BG_MODAL}${FG_BORDER_ACTIVE}╭─${RESET}${BG_MODAL}${title.replace(/\x1b\[0m/g, `${RESET}${BG_MODAL}`)}${FG_BORDER_ACTIVE}${"─".repeat(topFill)}╮${RESET}`;

	const lines: string[] = [top];
	lines.push(paintLine(`${CYAN}${BOLD}›${RESET} ${FG_TEXT}${query}${RESET}${FG_MUTED}▏${RESET}`, innerWidth));
	lines.push(paintLine(`${FG_BORDER}${"─".repeat(innerWidth)}${RESET}`, innerWidth));

	if (items.length === 0) {
		lines.push(paintLine(`${DIM}No matching action. Esc closes the palette.${RESET}`, innerWidth));
	} else {
		const keySlot = Math.min(10, Math.max(6, Math.floor(innerWidth * 0.16)));
		for (let i = start; i < Math.min(items.length, start + listRows); i++) {
			const item = items[i]!;
			const isSel = i === selected;
			const keycap = `${BG_KEYCAP}${accentColor(item.accent)}${BOLD} ${item.hotkey} ${RESET}`;
			const pad = " ".repeat(Math.max(1, keySlot - visibleLength(keycap) + 1));
			const labelBudget = Math.max(8, innerWidth - keySlot - 3);
			const label = `${FG_TEXT}${isSel ? BOLD : ""}${truncateAnsi(item.label, labelBudget)}${RESET}`;
			const row = `${isSel ? `${CYAN}${BOLD}▸${RESET}` : " "} ${keycap}${pad}${label}`;
			lines.push(
				isSel
					? paintLine(`${BG_SELECTED}${row.replace(/\x1b\[0m/g, `${RESET}${BG_SELECTED}`)}${RESET}`, innerWidth)
					: paintLine(row, innerWidth),
			);
		}
	}
	while (lines.length < 3 + listRows) lines.push(paintLine("", innerWidth));

	const count = query.trim() ? `${items.length}/${totalCount}` : `${totalCount}`;
	const hint = ` ${CYAN}↑/↓${RESET} ${FG_MUTED}select${RESET} ${FG_BORDER}·${RESET} ${GREEN}Enter${RESET} ${FG_MUTED}run${RESET} ${FG_BORDER}·${RESET} ${FG_MUTED}Esc close${RESET} ${FG_BORDER}·${RESET} ${FG_MUTED}${count} actions${RESET} `;
	const bottomHint = visibleLength(hint) > boxWidth - 3 ? truncateAnsi(hint, boxWidth - 3) : hint;
	const bottomFill = Math.max(0, boxWidth - 3 - visibleLength(bottomHint));
	const bottom = `${BG_MODAL}${FG_BORDER_ACTIVE}╰─${RESET}${BG_MODAL}${bottomHint.replace(/\x1b\[0m/g, `${RESET}${BG_MODAL}`)}${FG_BORDER_ACTIVE}${"─".repeat(bottomFill)}╯${RESET}`;
	lines.push(bottom);
	return { lines, width: boxWidth, height: lines.length };
}
