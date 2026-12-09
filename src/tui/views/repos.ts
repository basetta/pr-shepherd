import type { ModelRef } from "@earendil-works/pi-durable";
import type { PrSummaryRow, RepoRunSummaryRow, RepoUsageSummary } from "../../shepherd.ts";
import type { DiscoveredSkill } from "../../skills.ts";
import type { WatchedRepo } from "../../state.ts";
import {
	BOLD,
	BRIGHT_GREEN,
	CYAN,
	DIM,
	formatAge,
	formatCost,
	GREEN,
	MAGENTA,
	padRight,
	RED,
	RESET,
	truncateAnsi,
	truncatePlain,
	WHITE,
	YELLOW,
} from "../ansi.ts";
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
import { renderSearchableWindow } from "../widgets/search-jump.ts";
import {
	buildRepoApprovalLines,
	buildRepoChangesLines,
	buildRepoLiveLines,
	buildRunsReportLines,
} from "./repo-run-tabs.ts";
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
			previewBody.push(
				truncateAnsi(`    ${FG_MUTED}${truncatePlain(summaryText, previewCols - 8)}${RESET}`, previewCols - 4),
			);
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

		bodyLines = renderSearchableWindow({
			lines: contentLines,
			sectionLines,
			viewportRows: bodyHeight,
			scrollOffset,
			cols,
			searchQuery,
			activeMatchLine,
			prefix: " ",
			bareWithoutQuery: true,
			onLinesMeta,
			setScrollOffset,
		}).rows;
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
			truncateAnsi(
				`  ${FG_TEXT}Press ${BOLD}${GREEN}n${RESET}${FG_TEXT} to run an ad-hoc task without skills.${RESET}`,
				cols,
			),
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
