import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { extractAssistantText, type PrSummaryRow, type RepoRunSummaryRow, type RepoUsageSummary } from "../../shepherd.ts";
import type { DiscoveredSkill } from "../../skills.ts";
import type { PrFinding, WatchedRepo } from "../../state.ts";
import {
	BOLD,
	BRIGHT_GREEN,
	CYAN,
	DIM,
	formatAge,
	formatCost,
	formatTokens,
	GREEN,
	highlightSearchMatches,
	MAGENTA,
	padRight,
	RED,
	RESET,
	stripAnsi,
	truncateAnsi,
	truncatePlain,
	WHITE,
	wrapText,
	YELLOW,
} from "../ansi.ts";
import { renderMarkdownLines } from "../markdown.ts";
import {
	applySelectedRowBg,
	BG_PILL_ACTIVE,
	BG_PILL_SUBTLE,
	FG_BORDER,
	FG_MUTED,
	FG_TEXT,
	joinColumns,
	renderPanel,
} from "../theme.ts";
import type {
	DetailLinesMeta,
	DetailSectionMarker,
	DiffLayoutMode,
	RepoDetailTab,
	RepoRunDetailSnapshot,
} from "../types.ts";
import { renderSideBySideDiffLines } from "./detail.ts";
import { formatSkillSourceBadge } from "./skills.ts";

export interface RepoHubStats {
	readonly repo: WatchedRepo;
	readonly openPrCount: number;
	readonly workingPrCount: number;
	readonly approvalCount: number;
	readonly ciFailCount: number;
	readonly ciPassCount: number;
	readonly runCount: number;
	readonly activeRunCount: number;
	readonly totalCost: number;
	readonly totalTokens: number;
}

export function buildRepoHubStats(
	repos: readonly WatchedRepo[],
	prRows: readonly PrSummaryRow[],
	repoRuns: readonly RepoRunSummaryRow[],
	usageByRepo: readonly RepoUsageSummary[] | undefined,
): RepoHubStats[] {
	const usageMap = new Map<string, RepoUsageSummary>();
	for (const u of usageByRepo ?? []) usageMap.set(u.ownerRepo, u);

	return repos.map((repo) => {
		const repoPrs = prRows.filter((r) => r.ref.ownerRepo === repo.ownerRepo);
		const runs = repoRuns.filter((r) => r.ref.ownerRepo === repo.ownerRepo);
		const u = usageMap.get(repo.ownerRepo);
		let workingPrCount = 0;
		let approvalCount = 0;
		let ciFailCount = 0;
		let ciPassCount = 0;
		for (const row of repoPrs) {
			if (row.busy) workingPrCount += 1;
			if (row.awaitingApproval) approvalCount += 1;
			if (row.ref.ciOverall === "fail") ciFailCount += 1;
			else if (row.ref.ciOverall === "pass") ciPassCount += 1;
		}
		let activeRunCount = 0;
		for (const run of runs) {
			if (run.busy) activeRunCount += 1;
			if (run.awaitingApproval) approvalCount += 1;
		}
		return {
			repo,
			openPrCount: repoPrs.length,
			workingPrCount,
			approvalCount,
			ciFailCount,
			ciPassCount,
			runCount: runs.length,
			activeRunCount,
			totalCost: u?.totalCost ?? 0,
			totalTokens: u?.totalTokens ?? 0,
		};
	});
}

export interface RenderReposHubOptions {
	readonly repos: readonly WatchedRepo[];
	readonly prRows: readonly PrSummaryRow[];
	readonly repoRuns: readonly RepoRunSummaryRow[];
	readonly usageByRepo?: readonly RepoUsageSummary[];
	readonly selectedIndex: number;
	readonly scrollOffset: number;
	readonly focusedSkills?: readonly DiscoveredSkill[];
	readonly spin: string;
	readonly now: number;
	readonly cols: number;
	readonly height: number;
	readonly zoomed?: boolean;
	readonly setScrollOffset: (next: number) => void;
}

export function renderReposHub(options: RenderReposHubOptions): string[] {
	const {
		repos,
		prRows,
		repoRuns,
		usageByRepo,
		selectedIndex,
		scrollOffset,
		focusedSkills,
		spin,
		now,
		cols,
		height,
		zoomed,
		setScrollOffset,
	} = options;

	const stats = buildRepoHubStats(repos, prRows, repoRuns, usageByRepo);
	const useSplit = !zoomed && cols >= 116 && stats.length > 0;
	const tableCols = useSplit ? Math.max(58, Math.floor(cols * 0.56)) : cols;
	const previewCols = useSplit ? cols - tableCols - 1 : 0;

	const leftLines = renderReposTable(stats, selectedIndex, scrollOffset, spin, tableCols, height, setScrollOffset);
	if (!useSplit || previewCols < 28) {
		return leftLines;
	}

	const focused = stats[Math.max(0, Math.min(selectedIndex, stats.length - 1))]!;
	const repoPrs = prRows.filter((r) => r.ref.ownerRepo === focused.repo.ownerRepo);
	const runs = repoRuns.filter((r) => r.ref.ownerRepo === focused.repo.ownerRepo);
	const previewBody: string[] = [];

	previewBody.push(`${CYAN}${BOLD}${focused.repo.ownerRepo}${RESET}`);
	previewBody.push(`${FG_MUTED}${truncatePlain(focused.repo.localPath, previewCols - 4)}${RESET}`);
	previewBody.push(
		`${FG_TEXT}PRs: ${BOLD}${focused.openPrCount}${RESET}  ${FG_MUTED}·${RESET}  ${FG_TEXT}Runs: ${BOLD}${focused.runCount}${RESET}  ${FG_MUTED}·${RESET}  ${GREEN}Spend: ${formatCost(focused.totalCost)}${RESET}`,
	);
	previewBody.push("");

	previewBody.push(`${BOLD}Recent Repo Runs${RESET} ${DIM}(press n to launch)${RESET}`);
	if (runs.length === 0) {
		previewBody.push(`  ${DIM}No repo runs yet.${RESET}`);
	} else {
		for (const run of runs.slice(0, 4)) {
			const statusCol = run.busy
				? `${BRIGHT_GREEN}${spin} run${RESET}`
				: run.awaitingApproval
					? `${YELLOW}PR appr${RESET}`
					: run.state?.createdPr
						? `${GREEN}PR #${run.state.createdPr.number ?? "✓"}${RESET}`
						: run.state?.status === "aborted"
							? `${RED}aborted${RESET}`
							: `${CYAN}done${RESET}`;
			const skillPart = run.ref.skills.length > 0 ? ` ${MAGENTA}[${run.ref.skills.join(",")}]${RESET}` : "";
			previewBody.push(
				truncateAnsi(
					`  ${BOLD}${run.ref.id}${RESET} ${statusCol}${skillPart} ${DIM}${formatAge(run.ref.createdAt, now)}${RESET}`,
					previewCols - 4,
				),
			);
			const summaryText = run.state?.summary || run.ref.prompt;
			previewBody.push(truncateAnsi(`    ${FG_MUTED}${truncatePlain(summaryText, previewCols - 8)}${RESET}`, previewCols - 4));
		}
	}

	previewBody.push("");
	previewBody.push(`${BOLD}Open Pull Requests${RESET} ${DIM}(${repoPrs.length})${RESET}`);
	if (repoPrs.length === 0) {
		previewBody.push(`  ${DIM}No tracked open PRs.${RESET}`);
	} else {
		for (const pr of repoPrs.slice(0, 4)) {
			const badge = pr.busy
				? `${BRIGHT_GREEN}${spin}${RESET}`
				: pr.awaitingApproval
					? `${YELLOW}!${RESET}`
					: pr.ref.ciOverall === "fail"
						? `${RED}✗${RESET}`
						: `${GREEN}•${RESET}`;
			previewBody.push(
				truncateAnsi(
					`  ${badge} ${CYAN}#${pr.ref.number}${RESET} ${FG_TEXT}${truncatePlain(pr.ref.title, Math.max(10, previewCols - 18))}${RESET}`,
					previewCols - 4,
				),
			);
		}
	}

	previewBody.push("");
	const skillsList = focusedSkills ?? [];
	previewBody.push(`${BOLD}Discovered Skills${RESET} ${DIM}(${skillsList.length})${RESET}`);
	if (skillsList.length === 0) {
		previewBody.push(`  ${DIM}None discovered yet (Enter → 6:Skills).${RESET}`);
	} else {
		for (const sk of skillsList.slice(0, 4)) {
			previewBody.push(
				truncateAnsi(
					`  ${formatSkillSourceBadge(sk.source)} ${FG_TEXT}${sk.name}${RESET}${sk.isDefault ? ` ${YELLOW}★${RESET}` : ""}`,
					previewCols - 4,
				),
			);
		}
		if (skillsList.length > 4) {
			previewBody.push(`  ${DIM}+${skillsList.length - 4} more…${RESET}`);
		}
	}

	const rightPanel = renderPanel({
		title: "Repo Preview",
		rightTitle: "Enter inspect · n run",
		lines: previewBody,
		width: previewCols,
		height,
	});
	return joinColumns(leftLines, rightPanel, tableCols, previewCols, 1);
}

function renderReposTable(
	stats: readonly RepoHubStats[],
	selectedIndex: number,
	scrollOffset: number,
	spin: string,
	cols: number,
	height: number,
	setScrollOffset: (next: number) => void,
): string[] {
	const lines: string[] = [];
	const totalPrs = stats.reduce((s, r) => s + r.openPrCount, 0);
	const totalRuns = stats.reduce((s, r) => s + r.runCount, 0);
	const totalSpend = stats.reduce((s, r) => s + r.totalCost, 0);

	lines.push(
		truncateAnsi(
			` ${BOLD}Repos Hub${RESET}   ${BG_PILL_ACTIVE}${CYAN}${BOLD} ${stats.length} repo(s) ${RESET}   ${FG_TEXT}${totalPrs} PRs${RESET} ${DIM}·${RESET} ${FG_TEXT}${totalRuns} runs${RESET} ${DIM}·${RESET} ${GREEN}${formatCost(totalSpend)}${RESET}`,
			cols,
		),
	);
	lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);

	const showPath = cols >= 84;
	const colRepo = Math.min(30, Math.max(16, Math.floor(cols * 0.3)));
	const colPrs = 9;
	const colCi = 9;
	const colRuns = 10;
	const colSpend = 9;
	const fixedWidth = 2 + colRepo + 1 + colPrs + 1 + colCi + 1 + colRuns + 1 + colSpend + 1;
	const colPath = showPath ? Math.max(10, cols - fixedWidth) : 0;

	const headerParts = [
		padRight("REPO", colRepo),
		padRight("OPEN PRs", colPrs),
		padRight("CI", colCi),
		padRight("RUNS", colRuns),
		padRight("SPEND", colSpend),
		...(showPath ? [padRight("LOCAL PATH", colPath)] : []),
	];
	lines.push(`${BOLD}${DIM}${truncatePlain(`  ${headerParts.join(" ")}`, cols)}${RESET}`);
	lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);

	const viewport = Math.max(1, height - lines.length);
	if (stats.length === 0) {
		lines.push("");
		lines.push(
			truncateAnsi(
				`  ${DIM}No watched repositories yet. Press ${BOLD}+${RESET}${DIM} to add a local git repository.${RESET}`,
				cols,
			),
		);
	} else {
		const clampedSel = Math.max(0, Math.min(selectedIndex, stats.length - 1));
		let nextOffset = scrollOffset;
		if (clampedSel < nextOffset) nextOffset = clampedSel;
		if (clampedSel >= nextOffset + viewport) nextOffset = clampedSel - viewport + 1;
		nextOffset = Math.max(0, Math.min(nextOffset, Math.max(0, stats.length - viewport)));
		setScrollOffset(nextOffset);

		const slice = stats.slice(nextOffset, nextOffset + viewport);
		for (let i = 0; i < slice.length; i++) {
			const item = slice[i]!;
			const isSelected = nextOffset + i === clampedSel;

			const repoCol = `${CYAN}${isSelected ? BOLD : ""}${padRight(truncatePlain(item.repo.ownerRepo, colRepo), colRepo)}${RESET}`;
			const prsRaw =
				item.workingPrCount > 0 ? `${item.openPrCount} (${spin}${item.workingPrCount})` : String(item.openPrCount);
			const prsCol =
				item.workingPrCount > 0
					? `${BRIGHT_GREEN}${padRight(truncatePlain(prsRaw, colPrs), colPrs)}${RESET}`
					: item.openPrCount > 0
						? `${FG_TEXT}${padRight(prsRaw, colPrs)}${RESET}`
						: `${FG_MUTED}${padRight("0", colPrs)}${RESET}`;

			const ciCol =
				item.ciFailCount > 0
					? `${RED}${BOLD}${padRight(`${item.ciFailCount} fail`, colCi)}${RESET}`
					: item.ciPassCount > 0
						? `${GREEN}${padRight(`${item.ciPassCount} ok`, colCi)}${RESET}`
						: `${FG_MUTED}${padRight("-", colCi)}${RESET}`;

			const runsRaw =
				item.activeRunCount > 0
					? `${item.runCount} (${spin}${item.activeRunCount})`
					: item.approvalCount > 0 && item.runCount > 0
						? `${item.runCount} (!)`
						: String(item.runCount);
			const runsCol =
				item.activeRunCount > 0
					? `${BRIGHT_GREEN}${BOLD}${padRight(truncatePlain(runsRaw, colRuns), colRuns)}${RESET}`
					: item.runCount > 0
						? `${MAGENTA}${padRight(truncatePlain(runsRaw, colRuns), colRuns)}${RESET}`
						: `${FG_MUTED}${padRight("0", colRuns)}${RESET}`;

			const spendRaw = item.totalCost > 0 ? formatCost(item.totalCost) : "-";
			const spendCol =
				item.totalCost > 0
					? `${GREEN}${padRight(spendRaw, colSpend)}${RESET}`
					: `${FG_MUTED}${padRight("-", colSpend)}${RESET}`;

			const pathCol = showPath
				? `${FG_MUTED}${padRight(truncatePlain(item.repo.localPath, colPath), colPath)}${RESET}`
				: "";

			const rowText = [repoCol, prsCol, ciCol, runsCol, spendCol, ...(showPath ? [pathCol] : [])].join(" ");
			lines.push(isSelected ? applySelectedRowBg(rowText, cols) : truncateAnsi(`  ${rowText}`, cols));
		}
	}

	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}

export interface RenderRepoDetailOptions {
	readonly repo: WatchedRepo;
	readonly tab: RepoDetailTab;
	readonly prRows: readonly PrSummaryRow[];
	readonly runs: readonly RepoRunSummaryRow[];
	readonly skills: readonly DiscoveredSkill[];
	readonly selectedPrIndex: number;
	readonly selectedRunIndex: number;
	readonly selectedFindingIndex: number;
	readonly selectedSkillIndex: number;
	readonly runDetail?: RepoRunDetailSnapshot;
	readonly defaultModel: ModelRef;
	readonly diffLayout: DiffLayoutMode;
	readonly scrollOffset: number;
	readonly spin: string;
	readonly now: number;
	readonly cols: number;
	readonly height: number;
	readonly setScrollOffset: (next: number) => void;
	readonly searchQuery?: string;
	readonly activeMatchLine?: number;
	readonly onLinesMeta?: (meta: DetailLinesMeta) => void;
}

const REPO_TABS: readonly { readonly id: RepoDetailTab; readonly num: string; readonly label: string }[] = [
	{ id: "prs", num: "1", label: "PRs" },
	{ id: "runs", num: "2", label: "Runs & Report" },
	{ id: "approval", num: "3", label: "Approval" },
	{ id: "live", num: "4", label: "Live" },
	{ id: "changes", num: "5", label: "Changes" },
	{ id: "skills", num: "6", label: "Skills" },
];

export function renderRepoDetailPane(options: RenderRepoDetailOptions): string[] {
	const {
		repo,
		tab,
		prRows,
		runs,
		skills,
		selectedPrIndex,
		selectedRunIndex,
		selectedFindingIndex,
		selectedSkillIndex,
		runDetail,
		defaultModel,
		diffLayout,
		scrollOffset,
		spin,
		now,
		cols,
		height,
		setScrollOffset,
		searchQuery,
		activeMatchLine,
		onLinesMeta,
	} = options;

	const selectedRun = runs[Math.max(0, Math.min(selectedRunIndex, runs.length - 1))];
	const pendingApproval = runDetail?.pendingApproval;
	const hasApproval = Boolean(pendingApproval) || runs.some((r) => r.awaitingApproval);

	const headerLines: string[] = [];
	const runPill = selectedRun
		? `  ${BG_PILL_SUBTLE}${MAGENTA} Run: ${selectedRun.ref.id} (${selectedRun.busy ? `${spin} working` : (selectedRun.state?.status ?? selectedRun.ref.status)}) ${RESET}`
		: `  ${DIM}No runs yet — press n to launch${RESET}`;
	headerLines.push(
		truncateAnsi(
			` ${CYAN}${BOLD}${repo.ownerRepo}${RESET}  ${FG_MUTED}${truncatePlain(repo.localPath, Math.max(12, Math.floor(cols * 0.35)))}${RESET}${runPill}`,
			cols,
		),
	);

	const tabPills = REPO_TABS.map((t) => {
		let countSuffix = "";
		if (t.id === "prs") countSuffix = `(${prRows.length})`;
		else if (t.id === "runs") countSuffix = `(${runs.length})`;
		else if (t.id === "approval" && hasApproval) countSuffix = "(!)";
		else if (t.id === "skills") countSuffix = `(${skills.length})`;
		const text = ` ${t.num}:${t.label}${countSuffix} `;
		if (t.id === tab) {
			return `${BG_PILL_ACTIVE}${WHITE}${BOLD}${text}${RESET}`;
		}
		if (t.id === "approval" && hasApproval) {
			return `${YELLOW}${BOLD}${text}${RESET}`;
		}
		return `${FG_MUTED}${text}${RESET}`;
	}).join(" ");
	headerLines.push(truncateAnsi(` ${tabPills}`, cols));
	headerLines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);

	const bodyHeight = Math.max(1, height - headerLines.length);
	let bodyLines: string[];

	if (tab === "prs") {
		bodyLines = renderRepoPrsTab(prRows, selectedPrIndex, spin, cols, bodyHeight);
		setScrollOffset(0);
		onLinesMeta?.({ matchLines: [], sectionLines: [] });
	} else if (tab === "skills") {
		bodyLines = renderRepoSkillsTab(skills, selectedSkillIndex, cols, bodyHeight);
		setScrollOffset(0);
		onLinesMeta?.({ matchLines: [], sectionLines: [] });
	} else {
		const sectionLines: DetailSectionMarker[] = [];
		const contentLines =
			tab === "runs"
				? buildRunsReportLines(runs, selectedRun, selectedRunIndex, runDetail, selectedFindingIndex, spin, now, cols)
				: tab === "approval"
					? buildRepoApprovalLines(selectedRun, runDetail, cols)
					: tab === "live"
						? buildRepoLiveLines(selectedRun, runDetail, defaultModel, spin, cols, sectionLines)
						: buildRepoChangesLines(selectedRun, runDetail, diffLayout, cols, sectionLines);

		const needle = searchQuery?.trim().toLowerCase() ?? "";
		const matchLines: number[] = [];
		if (needle) {
			for (let i = 0; i < contentLines.length; i++) {
				if (stripAnsi(contentLines[i]!).toLowerCase().includes(needle)) {
					matchLines.push(i);
				}
			}
		}
		onLinesMeta?.({ matchLines, sectionLines });

		const maxOffset = Math.max(0, contentLines.length - bodyHeight);
		const clampedOffset = Math.max(0, Math.min(scrollOffset, maxOffset));
		setScrollOffset(clampedOffset);
		bodyLines = contentLines.slice(clampedOffset, clampedOffset + bodyHeight).map((line, i) => {
			const lineIdx = clampedOffset + i;
			if (!needle) return line;
			const highlighted = highlightSearchMatches(line, searchQuery!);
			const marker = activeMatchLine === lineIdx ? `${YELLOW}${BOLD}▶${RESET}` : " ";
			return truncateAnsi(`${marker}${highlighted}`, cols);
		});
	}

	const result = [...headerLines, ...bodyLines];
	while (result.length < height) result.push("");
	return result.slice(0, height);
}

function renderRepoPrsTab(
	prRows: readonly PrSummaryRow[],
	selectedIndex: number,
	spin: string,
	cols: number,
	height: number,
): string[] {
	const lines: string[] = [];
	if (prRows.length === 0) {
		lines.push("");
		lines.push(
			truncateAnsi(
				`  ${DIM}No open PRs tracked for this repository. Press 'p' to poll GitHub or 'n' to launch a repo agent run.${RESET}`,
				cols,
			),
		);
		return lines;
	}
	const clampedSel = Math.max(0, Math.min(selectedIndex, prRows.length - 1));
	const start = Math.max(0, Math.min(clampedSel - Math.floor(height / 2), Math.max(0, prRows.length - height)));
	for (let i = start; i < Math.min(prRows.length, start + height); i++) {
		const row = prRows[i]!;
		const isSel = i === clampedSel;
		const statusStr = row.busy
			? `${BRIGHT_GREEN}${spin} WORKING${RESET}`
			: row.awaitingApproval
				? `${YELLOW}APPROVAL${RESET}`
				: row.state?.status === "reviewed"
					? `${GREEN}REVIEWED${RESET}`
					: `${FG_MUTED}${(row.state?.status ?? "queued").toUpperCase()}${RESET}`;
		const ciStr =
			row.ref.ciOverall === "fail"
				? `${RED}CI✗${RESET}`
				: row.ref.ciOverall === "pass"
					? `${GREEN}CI✓${RESET}`
					: `${FG_MUTED}CI·${RESET}`;
		const openFindings = row.state?.findings.filter((f) => f.status === "open").length ?? 0;
		const findStr = openFindings > 0 ? `${YELLOW}${openFindings}f${RESET}` : `${DIM}0f${RESET}`;
		const titleBudget = Math.max(12, cols - 44);
		const body = `${CYAN}${BOLD}#${padRight(String(row.ref.number), 5)}${RESET} ${padRight(statusStr, 18)} ${ciStr} ${findStr}  ${FG_TEXT}${truncatePlain(row.ref.title, titleBudget)}${RESET}`;
		lines.push(isSel ? applySelectedRowBg(body, cols) : truncateAnsi(`  ${body}`, cols));
	}
	return lines;
}

function renderRepoSkillsTab(
	skills: readonly DiscoveredSkill[],
	selectedIndex: number,
	cols: number,
	height: number,
): string[] {
	const lines: string[] = [];
	if (skills.length === 0) {
		lines.push("");
		lines.push(truncateAnsi(`  ${DIM}No SKILL.md files discovered for this repository.${RESET}`, cols));
		lines.push(
			truncateAnsi(
				`  ${FG_MUTED}Add repo skills under .agents/skills/<name>/SKILL.md or configure [skills].skill_dirs in config.toml.${RESET}`,
				cols,
			),
		);
		lines.push(
			truncateAnsi(`  ${FG_TEXT}Press ${BOLD}${GREEN}n${RESET}${FG_TEXT} to run an ad-hoc task without skills.${RESET}`, cols),
		);
		return lines;
	}
	lines.push(
		truncateAnsi(
			`  ${DIM}Press ${BOLD}Enter${RESET}${DIM} to run the selected skill · ${BOLD}n${RESET}${DIM} to multi-select skills · zero skill bodies are auto-loaded until chosen.${RESET}`,
			cols,
		),
	);
	lines.push("");
	const viewport = Math.max(1, height - lines.length);
	const clampedSel = Math.max(0, Math.min(selectedIndex, skills.length - 1));
	const start = Math.max(0, Math.min(clampedSel - Math.floor(viewport / 2), Math.max(0, skills.length - viewport)));
	const nameWidth = Math.min(28, Math.max(16, Math.floor(cols * 0.25)));
	for (let i = start; i < Math.min(skills.length, start + viewport); i++) {
		const sk = skills[i]!;
		const isSel = i === clampedSel;
		const defTag = sk.isDefault ? ` ${YELLOW}★default${RESET}` : "";
		const badge = formatSkillSourceBadge(sk.source);
		const descBudget = Math.max(10, cols - nameWidth - 26);
		const body = `${FG_TEXT}${isSel ? BOLD : ""}${padRight(truncatePlain(sk.name, nameWidth), nameWidth)}${RESET} ${badge}${defTag}  ${FG_MUTED}${truncatePlain(sk.description || sk.filePath, descBudget)}${RESET}`;
		lines.push(isSel ? applySelectedRowBg(body, cols) : truncateAnsi(`  ${body}`, cols));
	}
	return lines;
}

function buildRunsReportLines(
	runs: readonly RepoRunSummaryRow[],
	selectedRun: RepoRunSummaryRow | undefined,
	selectedRunIndex: number,
	detail: RepoRunDetailSnapshot | undefined,
	selectedFindingIndex: number,
	spin: string,
	now: number,
	cols: number,
): string[] {
	const lines: string[] = [];
	if (runs.length === 0 || !selectedRun) {
		lines.push("");
		lines.push(
			truncateAnsi(
				`  ${DIM}No repository runs yet for this repo. Press ${BOLD}${GREEN}n${RESET}${DIM} to pick skills and start a run.${RESET}`,
				cols,
			),
		);
		return lines;
	}

	// Compact run selector strip when there are multiple runs.
	if (runs.length > 1) {
		const pills = runs
			.slice(0, 6)
			.map((r, i) => {
				const mark = r.busy ? spin : r.awaitingApproval ? "!" : r.state?.createdPr ? "PR" : "•";
				const label = ` ${mark} ${r.ref.id} `;
				return i === selectedRunIndex ? `${BG_PILL_ACTIVE}${CYAN}${BOLD}${label}${RESET}` : `${FG_MUTED}${label}${RESET}`;
			})
			.join(" ");
		lines.push(truncateAnsi(`  ${DIM}Runs ([/]):${RESET} ${pills}${runs.length > 6 ? ` ${DIM}+${runs.length - 6}${RESET}` : ""}`, cols));
		lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);
	}

	const st = detail?.state ?? selectedRun.state;
	const statusBadge = selectedRun.busy
		? `${BRIGHT_GREEN}${BOLD}${spin} RUNNING${RESET}`
		: selectedRun.awaitingApproval
			? `${YELLOW}${BOLD}AWAITING PR APPROVAL${RESET}`
			: st?.status === "aborted"
				? `${RED}${BOLD}ABORTED${RESET}`
				: st?.status === "failed"
					? `${RED}${BOLD}FAILED${RESET}`
					: `${GREEN}${BOLD}COMPLETED${RESET}`;
	const costStr = detail?.usage
		? `${GREEN}${formatCost(detail.usage.totalCost)}${RESET} ${DIM}(${formatTokens(detail.usage.totalTokens)} tok)${RESET}`
		: selectedRun.usage
			? `${GREEN}${formatCost(selectedRun.usage.totalCost)}${RESET}`
			: "";
	const skillTags =
		selectedRun.ref.skills.length > 0
			? selectedRun.ref.skills.map((s) => `${MAGENTA}[${s}]${RESET}`).join(" ")
			: `${DIM}(ad-hoc, no skills)${RESET}`;

	lines.push(
		truncateAnsi(
			`  ${BOLD}${selectedRun.ref.id}${RESET}  ${statusBadge}  ${DIM}base:${RESET} ${CYAN}${selectedRun.ref.baseBranch}@${selectedRun.ref.baseSha.slice(0, 8)}${RESET}  ${DIM}${formatAge(selectedRun.ref.createdAt, now)}${RESET}  ${costStr}`,
			cols,
		),
	);
	lines.push(truncateAnsi(`  ${DIM}Skills:${RESET} ${skillTags}`, cols));
	lines.push(truncateAnsi(`  ${DIM}Task:${RESET}   ${FG_TEXT}${selectedRun.ref.prompt}${RESET}`, cols));

	if (st?.createdPr) {
		lines.push(
			truncateAnsi(
				`  ${GREEN}${BOLD}Created PR:${RESET} ${CYAN}${st.createdPr.url || st.createdPr.branch}${RESET} ${FG_TEXT}${st.createdPr.title}${RESET}${st.createdPr.draft ? ` ${YELLOW}[DRAFT]${RESET}` : ""}`,
				cols,
			),
		);
	}
	lines.push("");

	if (st?.summary) {
		lines.push(`  ${BOLD}Executive Summary${RESET}`);
		for (const wrapped of wrapText(st.summary, Math.max(20, cols - 6))) {
			lines.push(`    ${FG_TEXT}${wrapped}${RESET}`);
		}
		lines.push("");
	}

	const findings: readonly PrFinding[] = st?.findings ?? [];
	const openCount = findings.filter((f) => f.status === "open").length;
	lines.push(
		truncateAnsi(
			`  ${BOLD}Findings${RESET} ${DIM}(${openCount} open / ${findings.length} total — ↑/↓ select, Enter/w reply, y copy Markdown)${RESET}`,
			cols,
		),
	);
	if (findings.length === 0) {
		lines.push(`    ${DIM}${selectedRun.busy ? "Agent is still investigating…" : "No structured findings recorded."}${RESET}`);
	} else {
		const clampedF = Math.max(0, Math.min(selectedFindingIndex, findings.length - 1));
		for (let i = 0; i < findings.length; i++) {
			const f = findings[i]!;
			const isSel = i === clampedF;
			const sevColor =
				f.severity === "critical"
					? RED
					: f.severity === "major"
						? YELLOW
						: f.severity === "question"
							? MAGENTA
							: CYAN;
			const statusMark =
				f.status === "resolved" ? `${GREEN}✓${RESET}` : f.status === "dismissed" ? `${DIM}–${RESET}` : `${YELLOW}●${RESET}`;
			const loc = f.file ? ` ${DIM}(${f.file}${f.line ? `:${f.line}` : ""})${RESET}` : "";
			const head = `${statusMark} ${sevColor}${BOLD}[${f.severity.toUpperCase()}]${RESET} ${DIM}${f.id}${RESET} ${FG_TEXT}${isSel ? BOLD : ""}${f.title}${RESET}${loc}`;
			lines.push(isSel ? applySelectedRowBg(head, cols) : truncateAnsi(`    ${head}`, cols));
			for (const wrapped of wrapText(f.details, Math.max(20, cols - 10))) {
				lines.push(`      ${FG_MUTED}${wrapped}${RESET}`);
			}
			if (f.userResponse) {
				for (const wrapped of wrapText(`You: ${f.userResponse}`, Math.max(20, cols - 10))) {
					lines.push(`      ${CYAN}${wrapped}${RESET}`);
				}
			}
			if (f.agentResponse) {
				for (const wrapped of wrapText(`Agent: ${f.agentResponse}`, Math.max(20, cols - 10))) {
					lines.push(`      ${GREEN}${wrapped}${RESET}`);
				}
			}
		}
	}

	if (st?.reportMarkdown) {
		lines.push("");
		lines.push(`  ${BOLD}Report${RESET}`);
		lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);
		for (const mdLine of renderMarkdownLines(st.reportMarkdown, Math.max(20, cols - 4))) {
			lines.push(`  ${mdLine}`);
		}
	}

	return lines;
}

function buildRepoApprovalLines(
	selectedRun: RepoRunSummaryRow | undefined,
	detail: RepoRunDetailSnapshot | undefined,
	cols: number,
): string[] {
	const lines: string[] = [];
	const approval = detail?.pendingApproval;
	if (!selectedRun) {
		lines.push("");
		lines.push(`  ${DIM}No repo runs yet. Press 'n' to launch a repo agent.${RESET}`);
		return lines;
	}
	if (!approval) {
		lines.push("");
		lines.push(`  ${DIM}No pending approval for repo run ${selectedRun.ref.id}.${RESET}`);
		if (detail?.state?.createdPr) {
			lines.push(
				truncateAnsi(
					`  ${GREEN}PR already created:${RESET} ${CYAN}${detail.state.createdPr.url || detail.state.createdPr.branch}${RESET}`,
					cols,
				),
			);
		}
		return lines;
	}

	lines.push(
		truncateAnsi(
			`  ${YELLOW}${BOLD}Approval Required: Create GitHub Pull Request${RESET}   ${DIM}(a approve · e edit in $EDITOR · x reject)${RESET}`,
			cols,
		),
	);
	lines.push("");
	lines.push(
		truncateAnsi(
			`  ${DIM}Branch:${RESET} ${CYAN}${BOLD}${approval.branchName ?? "(unknown)"}${RESET} ${DIM}→${RESET} ${GREEN}${approval.baseBranch ?? selectedRun.ref.baseBranch}${RESET}${approval.prDraft ? `  ${YELLOW}[DRAFT]${RESET}` : ""}`,
			cols,
		),
	);
	lines.push(truncateAnsi(`  ${DIM}Title:${RESET}  ${FG_TEXT}${BOLD}${approval.prTitle}${RESET}`, cols));
	if (approval.commitMessage) {
		lines.push(truncateAnsi(`  ${DIM}Commit:${RESET} ${FG_TEXT}${approval.commitMessage}${RESET}`, cols));
	}
	lines.push("");
	lines.push(`  ${BOLD}PR Description${RESET}`);
	lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);
	for (const mdLine of renderMarkdownLines(approval.body, Math.max(20, cols - 4))) {
		lines.push(`  ${mdLine}`);
	}

	const changes = detail?.agentChanges;
	if (changes?.hasChanges && changes.diff) {
		const statusLines = changes.statusShort
			.split(/\r?\n/)
			.map((l) => l.trimEnd())
			.filter(Boolean);
		lines.push("");
		lines.push(`  ${BOLD}Worktree Changes to Commit & Push${RESET} ${DIM}(${statusLines.length} file(s))${RESET}`);
		lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);
		for (const rawLine of changes.diff.split(/\r?\n/).slice(0, 120)) {
			const colored = rawLine.startsWith("+") && !rawLine.startsWith("+++")
				? `${GREEN}${rawLine}${RESET}`
				: rawLine.startsWith("-") && !rawLine.startsWith("---")
					? `${RED}${rawLine}${RESET}`
					: rawLine.startsWith("@@")
						? `${CYAN}${rawLine}${RESET}`
						: `${FG_MUTED}${rawLine}${RESET}`;
			lines.push(truncateAnsi(`  ${colored}`, cols));
		}
	}

	return lines;
}

function buildRepoLiveLines(
	selectedRun: RepoRunSummaryRow | undefined,
	detail: RepoRunDetailSnapshot | undefined,
	defaultModel: ModelRef,
	spin: string,
	cols: number,
	sectionLines?: DetailSectionMarker[],
): string[] {
	const lines: string[] = [];
	if (!selectedRun) {
		lines.push("");
		lines.push(`  ${DIM}No repo runs yet. Press 'n' to start a repo agent.${RESET}`);
		return lines;
	}

	const model = detail?.model ?? selectedRun.model ?? defaultModel;
	const usage = detail?.usage ?? selectedRun.usage;
	lines.push(
		truncateAnsi(
			`  ${BOLD}Live Transcript${RESET}  ${DIM}run:${RESET} ${CYAN}${selectedRun.ref.id}${RESET}  ${DIM}model:${RESET} ${MAGENTA}${model.provider}/${model.modelId}${RESET}${usage ? `  ${GREEN}${formatCost(usage.totalCost)}${RESET} ${DIM}(${formatTokens(usage.totalTokens)} tok)${RESET}` : ""}`,
			cols,
		),
	);
	lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);

	const live = detail?.live;
	if (live?.run) {
		lines.push(
			truncateAnsi(
				`  ${BRIGHT_GREEN}${BOLD}${spin} Working${RESET} ${DIM}(turn ${live.run.turns})${RESET}`,
				cols,
			),
		);
		if (live.tools && live.tools.length > 0) {
			for (const t of live.tools) {
				lines.push(truncateAnsi(`    ${CYAN}⚙ ${t.name} [${t.status}]${RESET}`, cols));
			}
		}
		const partial = live.generation?.message as AssistantMessage | undefined;
		if (partial && Array.isArray(partial.content)) {
			const thinkingParts: string[] = [];
			for (const block of partial.content) {
				if (block && typeof block === "object" && block.type === "thinking" && "thinking" in block) {
					const t = String((block as { thinking: string }).thinking).trim();
					if (t) thinkingParts.push(t);
				}
			}
			if (thinkingParts.length > 0) {
				for (const ln of thinkingParts.join("\n").split(/\r?\n/).slice(-4)) {
					lines.push(truncateAnsi(`    ${DIM}💭 ${ln}${RESET}`, cols));
				}
			}
		}
		const partialText = partial ? extractAssistantText(partial).trim() : "";
		if (partialText) {
			for (const wrapped of wrapText(partialText, Math.max(20, cols - 6)).slice(-6)) {
				lines.push(`    ${FG_TEXT}${wrapped}${RESET}`);
			}
		}
		lines.push("");
	}

	const messages = detail?.recentMessages ?? [];
	if (messages.length === 0) {
		lines.push(`  ${DIM}Waiting for agent output…${RESET}`);
	} else {
		for (const msg of messages) {
			if (msg.role === "user") {
				sectionLines?.push({ line: lines.length, label: "You" });
				lines.push(`  ${CYAN}${BOLD}You:${RESET}`);
				for (const wrapped of wrapText(msg.text, Math.max(20, cols - 6))) {
					lines.push(`    ${FG_TEXT}${wrapped}${RESET}`);
				}
			} else if (msg.role === "assistant") {
				sectionLines?.push({ line: lines.length, label: "Agent" });
				lines.push(`  ${GREEN}${BOLD}Agent:${RESET}`);
				for (const wrapped of wrapText(msg.text, Math.max(20, cols - 6))) {
					lines.push(`    ${FG_TEXT}${wrapped}${RESET}`);
				}
			} else {
				const errMark = msg.isError ? `${RED}✗` : `${DIM}⚙`;
				lines.push(
					truncateAnsi(
						`  ${errMark} ${msg.toolName ?? "tool"}${RESET} ${FG_MUTED}${truncatePlain(msg.text, Math.max(12, cols - 24))}${RESET}`,
						cols,
					),
				);
			}
			lines.push("");
		}
	}

	return lines;
}

function buildRepoChangesLines(
	selectedRun: RepoRunSummaryRow | undefined,
	detail: RepoRunDetailSnapshot | undefined,
	diffLayout: DiffLayoutMode,
	cols: number,
	sectionLines?: DetailSectionMarker[],
): string[] {
	const lines: string[] = [];
	if (!selectedRun) {
		lines.push("");
		lines.push(`  ${DIM}No repo runs yet. Press 'n' to launch a repo agent.${RESET}`);
		return lines;
	}
	const changes = detail?.agentChanges;
	lines.push(
		truncateAnsi(
			`  ${BOLD}Isolated Worktree Changes${RESET}  ${DIM}vs ${selectedRun.ref.baseBranch}@${selectedRun.ref.baseSha.slice(0, 8)} · layout: ${diffLayout} (press w to toggle, ! for shell)${RESET}`,
			cols,
		),
	);
	lines.push(truncateAnsi(`  ${FG_MUTED}Worktree: ${selectedRun.ref.worktreePath}${RESET}`, cols));
	lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);

	if (!changes?.hasChanges) {
		lines.push("");
		lines.push(`  ${DIM}Worktree is clean — no uncommitted edits or local commits vs base.${RESET}`);
		return lines;
	}

	const statusLines = changes.statusShort
		.split(/\r?\n/)
		.map((l) => l.trimEnd())
		.filter(Boolean);
	if (statusLines.length > 0) {
		lines.push(`  ${BOLD}Modified Files (${statusLines.length})${RESET}`);
		for (const st of statusLines) {
			lines.push(truncateAnsi(`    ${CYAN}${st}${RESET}`, cols));
		}
		lines.push("");
	}

	if (changes.diff) {
		if (diffLayout === "side-by-side" && cols >= 80) {
			const rendered = renderSideBySideDiffLines(changes.diff, cols - 2, lines.length);
			sectionLines?.push(...rendered.sectionLines);
			for (const l of rendered.lines) {
				lines.push(` ${l}`);
			}
		} else {
			for (const rawLine of changes.diff.split(/\r?\n/)) {
				if (rawLine.startsWith("diff --git ")) {
					const match = rawLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
					sectionLines?.push({
						line: lines.length,
						label: match?.[2] ?? rawLine.slice("diff --git ".length).trim(),
					});
				}
				const colored = rawLine.startsWith("+") && !rawLine.startsWith("+++")
					? `${GREEN}${rawLine}${RESET}`
					: rawLine.startsWith("-") && !rawLine.startsWith("---")
						? `${RED}${rawLine}${RESET}`
						: rawLine.startsWith("@@") || rawLine.startsWith("diff --git")
							? `${CYAN}${BOLD}${rawLine}${RESET}`
							: `${FG_MUTED}${rawLine}${RESET}`;
				lines.push(truncateAnsi(`  ${colored}`, cols));
			}
		}
	}

	return lines;
}
