import { CYAN, GREEN, RED, YELLOW } from "../ansi.ts";
import { type KeycapItem, renderKeycaps } from "../theme.ts";
import type { DetailTab, RepoDetailTab, ViewMode } from "../types.ts";

export function renderKeyLegend(
	mode: ViewMode,
	tab: DetailTab,
	hasApproval: boolean,
	cols = 120,
	selectedCount = 0,
	repoTab: RepoDetailTab = "prs",
): string {
	let items: KeycapItem[];
	if (mode === "models") {
		items = [
			{ key: "type", label: "filter" },
			{ key: "↑/↓", label: "select" },
			{ key: "Tab", label: "all/PR" },
			{ key: "Enter", label: "apply", accent: GREEN },
			{ key: "Ctrl+U", label: "clear" },
			{ key: "Esc", label: "cancel" },
		];
	} else if (mode === "skills") {
		items = [
			{ key: "type", label: "filter" },
			{ key: "↑/↓", label: "move" },
			{ key: "Space", label: "toggle", accent: CYAN },
			{ key: "c", label: "clear" },
			{ key: "Enter", label: "confirm & prompt", accent: GREEN },
			{ key: "Esc", label: "cancel" },
		];
	} else if (mode === "repos") {
		items = [
			{ key: "Enter", label: "inspect", accent: GREEN },
			{ key: "n", label: "run agent", accent: CYAN },
			{ key: "+/-", label: "add/rm repo" },
			{ key: "p", label: "poll" },
			{ key: "g", label: "agents" },
			{ key: "z", label: "zoom" },
			{ key: "Esc/w", label: "PRs" },
			{ key: "?", label: "help" },
		];
	} else if (mode === "repo-detail") {
		const tabSpecific: KeycapItem[] =
			repoTab === "prs"
				? [
						{ key: "Enter", label: "open PR", accent: GREEN },
						{ key: "n", label: "new run", accent: CYAN },
					]
				: repoTab === "runs"
					? [
							{ key: "n", label: "new run", accent: GREEN },
							{ key: "Enter/w", label: "reply", accent: CYAN },
							{ key: "d", label: "status" },
							{ key: "D", label: "diff" },
							{ key: "O", label: "editor" },
							{ key: "y/Y", label: "copy" },
							{ key: "[/]", label: "run" },
							{ key: "X", label: "delete", accent: RED },
						]
					: repoTab === "approval"
						? [
								{ key: "a", label: "approve PR", accent: GREEN },
								{ key: "e", label: "edit($EDITOR)" },
								{ key: "x", label: "reject", accent: RED },
								{ key: "/", label: "find" },
							]
						: repoTab === "live"
							? [
									{ key: "s", label: "steer", accent: CYAN },
									{ key: "K", label: "abort", accent: RED },
									{ key: "M", label: "model" },
									{ key: "{/}", label: "msg" },
									{ key: "/", label: "find" },
									{ key: "[/]", label: "run" },
								]
							: repoTab === "changes"
								? [
										{ key: "w", label: "split diff", accent: CYAN },
										{ key: "!", label: "shell" },
										{ key: "{/}", label: "file" },
										{ key: "/", label: "find" },
										{ key: "[/]", label: "run" },
									]
								: [
										{ key: "Enter", label: "run skill", accent: GREEN },
										{ key: "n", label: "multi-select", accent: CYAN },
										{ key: "r", label: "reload" },
									];
		items = [{ key: "Esc", label: "back" }, { key: "1-6", label: "tabs" }, ...tabSpecific, { key: "?", label: "help" }];
	} else if (mode === "events") {
		items = [
			{ key: "Esc/L", label: "back" },
			{ key: "↑/↓", label: "scroll" },
			{ key: "PgUp/Dn", label: "page" },
			{ key: "Home/End", label: "jump" },
			{ key: "Ctrl+C", label: "quit" },
		];
	} else if (mode === "agents") {
		items = [
			{ key: "Esc/g", label: "back" },
			{ key: "Tab/v", label: "filter" },
			{ key: "Enter", label: "inspect", accent: GREEN },
			{ key: "r", label: "retry" },
			{ key: "s", label: "steer" },
			{ key: "a", label: "approve", accent: GREEN },
			...(hasApproval ? [{ key: "x", label: "reject", accent: RED }] : []),
			{ key: "K", label: "abort", accent: YELLOW },
			{ key: "M", label: "model" },
			{ key: "B", label: "budget" },
			{ key: "?", label: "help" },
		];
	} else if (mode === "table") {
		items =
			selectedCount > 0
				? [
						{ key: "Space/A", label: `select (${selectedCount})`, accent: CYAN },
						{ key: "r", label: "batch review", accent: CYAN },
						{ key: "a", label: "batch approve", accent: GREEN },
						{ key: "s", label: "batch steer" },
						{ key: "U", label: "batch rebase" },
						{ key: "K", label: "batch abort", accent: RED },
						{ key: "y/o", label: "copy/open" },
						{ key: "Esc", label: "clear sel" },
					]
				: [
						{ key: "Enter", label: "inspect", accent: GREEN },
						{ key: "Space/A", label: "select" },
						{ key: "/", label: "search" },
						{ key: "1-7", label: "filter" },
						{ key: "t/R/S", label: "status/repo/sort" },
						{ key: "a", label: "approve", accent: GREEN },
						...(hasApproval ? [{ key: "x", label: "reject", accent: RED }] : []),
						{ key: "i", label: "CI" },
						{ key: "w", label: "repos", accent: CYAN },
						{ key: "g", label: "agents" },
						{ key: "z", label: "zoom" },
						{ key: "L", label: "log" },
						{ key: "?", label: "help" },
					];
	} else {
		const tabSpecific: KeycapItem[] =
			tab === "findings"
				? [
						{ key: "Enter/w", label: "reply", accent: GREEN },
						{ key: "D", label: "diff" },
						{ key: "O", label: "editor" },
						{ key: "y", label: "copy" },
						{ key: "P", label: "draft GH" },
						{ key: "d", label: "status" },
					]
				: tab === "draft" && hasApproval
					? [
							{ key: "a", label: "approve", accent: GREEN },
							{ key: "e", label: "edit($EDITOR)" },
							{ key: "x", label: "reject", accent: RED },
							{ key: "y", label: "copy" },
						]
					: tab === "changes"
						? [
								{ key: "v", label: "PR/agent" },
								{ key: "w", label: "split diff", accent: CYAN },
								{ key: "!", label: "shell" },
								{ key: "{/}", label: "file" },
								{ key: "/", label: "find" },
							]
						: tab === "ci"
							? [
									{ key: "i", label: "refresh" },
									{ key: "R", label: "re-run", accent: YELLOW },
									{ key: "w", label: "fix CI", accent: GREEN },
									{ key: "{/}", label: "check" },
									{ key: "/", label: "find" },
								]
							: tab === "comments"
								? [
										{ key: "w", label: "address", accent: GREEN },
										{ key: "R", label: "reply", accent: CYAN },
										{ key: "d", label: "resolve" },
										{ key: "D", label: "diff" },
										{ key: "6", label: "refresh" },
									]
								: [
										{ key: "{/}", label: "msg" },
										{ key: "/", label: "find" },
									];
		items = [
			{ key: "Esc", label: "back" },
			{ key: "[/]", label: "PR" },
			{ key: "1-6", label: "tabs" },
			...tabSpecific,
			...(tab !== "draft" ? [{ key: "a", label: "approve", accent: GREEN }] : []),
			...(tab !== "draft" && hasApproval ? [{ key: "x", label: "reject", accent: RED }] : []),
			{ key: "s", label: "steer" },
			{ key: "z", label: "zoom" },
			{ key: "?", label: "help" },
		];
	}
	if (mode !== "models" && mode !== "skills") {
		// First, so it stays visible when the legend is clipped on narrow terminals.
		items.unshift({ key: "^K", label: "palette", accent: CYAN });
	}
	return renderKeycaps(items, cols);
}
