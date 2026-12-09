import {
	BOLD,
	BRIGHT_GREEN,
	CYAN,
	DIM,
	ESC,
	formatAge,
	formatCost,
	GREEN,
	RED,
	RESET,
	SPINNER_FRAMES,
	truncateAnsi,
	truncatePlain,
	visibleLength,
	YELLOW,
} from "../ansi.ts";
import type { TuiContext } from "../handlers/context.ts";
import { visiblePaletteActions } from "../handlers/palette.ts";
import { PALETTE_VIEW_LABEL, renderPaletteModal } from "../palette.ts";
import { renderInlinePromptLine } from "../prompt.ts";
import {
	BG_BRAND,
	BG_HEADER,
	FG_BORDER,
	FG_MUTED,
	FG_TEXT,
	formatCompactModel,
	joinColumns,
	renderPanel,
} from "../theme.ts";
import { renderAgentsPane } from "../views/agents.ts";
import { renderDetailPane } from "../views/detail.ts";
import {
	compositeFloatingBox,
	renderEventsPane,
	renderHelpModal,
	renderKeyLegend,
	renderTextModal,
} from "../views/events.ts";
import { renderModelPickerPane } from "../views/models.ts";
import { renderRepoDetailPane, renderReposHub } from "../views/repos.ts";
import { filterSkills, renderSkillPickerPane } from "../views/skills.ts";
import {
	renderPrFilterBar,
	renderPrSidebar,
	renderPrTable,
	renderTablePreviewPane,
	renderWorkingAgentsBanner,
} from "../views/table.ts";

export function render(ctx: TuiContext) {
	const {
		activeModelForPicker,
		activeRepoForDetail,
		availableFilterRepos,
		availableModels,
		detailFor,
		filteredAgents,
		filteredModels,
		filteredRows,
		options,
		output,
		pendingApprovalFor,
		render,
		rt,
		runsForRepo,
		selectedAgent,
		selectedRow,
		selectedWatchedRepo,
		ui,
	} = ctx;

	if (rt.closed) return;
	const cols = Math.max(60, output.columns || 100);
	const termRows = Math.max(18, output.rows || 30);
	const spin = SPINNER_FRAMES[rt.spinnerFrame]!;
	const now = Date.now();

	const lines: string[] = [];

	// 1. Sleek dark-slate header bar
	const model = options.currentModel();
	const maxSlots = ui.agentActivity.maxConcurrentReviews ?? ui.agentsOverview.maxConcurrentReviews ?? 3;
	const brandPill = `${BG_BRAND}${FG_TEXT}${BOLD} PR SHEPHERD ${RESET}${BG_HEADER}`;
	const modelText = ` ${CYAN}${formatCompactModel(model, 24)}${RESET}${BG_HEADER}`;
	const countsText = `  ${FG_MUTED}${ui.repoCount}r · ${ui.rows.length} PRs${RESET}${BG_HEADER}`;
	const headerLeft = `${brandPill}${modelText}${countsText}`;

	const workingBadge =
		ui.agentActivity.workingCount > 0
			? ` ${BRIGHT_GREEN}${BOLD}${spin} ${ui.agentActivity.workingCount}/${maxSlots} working${RESET}${BG_HEADER}`
			: ` ${FG_MUTED}0/${maxSlots} working${RESET}${BG_HEADER}`;
	const pollingBadge = ui.agentActivity.polling
		? ` ${CYAN}${BOLD}${spin} polling${RESET}${BG_HEADER}`
		: ui.agentActivity.lastPollError
			? ` ${RED}${BOLD}poll err${RESET}${BG_HEADER}`
			: ui.agentActivity.lastPollAt
				? ` ${FG_MUTED}polled ${formatAge(ui.agentActivity.lastPollAt, now)}${RESET}${BG_HEADER}`
				: "";
	const approvalBadge =
		ui.pendingApprovals.length > 0
			? ` ${YELLOW}${BOLD}◆ ${ui.pendingApprovals.length} approval${ui.pendingApprovals.length === 1 ? "" : "s"}${RESET}${BG_HEADER}`
			: "";
	const sessionCost = ui.agentsOverview.sessionUsage.totalCost;
	const dailyCost = ui.agentsOverview.dailyCostUsd ?? 0;
	const sessionCap = ui.agentsOverview.budget?.maxSessionCost;
	const dailyCap = ui.agentsOverview.budget?.maxDailyCost;
	const sessOver = Boolean(sessionCap && sessionCost >= sessionCap);
	const dailyOver = Boolean(dailyCap && dailyCost >= dailyCap);
	const sessNear = Boolean(sessionCap && sessionCost >= sessionCap * 0.8);
	const dailyNear = Boolean(dailyCap && dailyCost >= dailyCap * 0.8);
	const costColor = sessOver || dailyOver ? `${RED}${BOLD}` : sessNear || dailyNear ? `${YELLOW}${BOLD}` : GREEN;
	const costText =
		dailyOver && dailyCap
			? `⚠ day ${formatCost(dailyCost)}/${formatCost(dailyCap)}`
			: sessionCap
				? `${sessOver ? "⚠ " : ""}${formatCost(sessionCost)}/${formatCost(sessionCap)}`
				: dailyCap
					? `day ${formatCost(dailyCost)}/${formatCost(dailyCap)}`
					: formatCost(sessionCost);
	const costBadge = ` ${costColor}${costText}${RESET}${BG_HEADER}`;
	const curThinking = options.shepherd.getThinkingLevel();
	const thinkingBadge = curThinking ? ` ${CYAN}thinking:${curThinking}${RESET}${BG_HEADER}` : "";
	const commentsBadge = !options.shepherd.getPostComments() ? ` ${YELLOW}local-only${RESET}${BG_HEADER}` : "";
	const viewerBadge = ui.viewerLogin ? ` ${FG_MUTED}@${ui.viewerLogin}${RESET}${BG_HEADER}` : "";
	const bellBadge = ui.notifyEnabled ? ` ${YELLOW}bell${RESET}${BG_HEADER}` : "";
	const updateBadge = ui.availableUpdate
		? ` ${YELLOW}${BOLD}↑ v${ui.availableUpdate.latestVersion}${RESET}${BG_HEADER}`
		: "";
	const sbStatus = options.shepherd.getSandboxStatus?.();
	const sandboxAlertBadge =
		sbStatus?.executionKind === "unavailable"
			? ` ${RED}${BOLD}sbx:unavail${RESET}${BG_HEADER}`
			: sbStatus?.configuredMode === "off"
				? ` ${YELLOW}unsandboxed${RESET}${BG_HEADER}`
				: "";
	const sandboxOkBadge =
		sbStatus?.executionKind === "sbx" ? ` ${GREEN}sbx:${sbStatus.network}${RESET}${BG_HEADER}` : "";

	const searchChip = ui.searchQuery ? `/${ui.searchQuery} ` : "";
	const statusChip = ui.statusFilter !== "all" ? `status:${ui.statusFilter} ` : "";
	const repoChip = ui.repoFilter
		? `repo:${ui.repoFilter.includes("/") ? ui.repoFilter.split("/")[1]! : ui.repoFilter} `
		: "";
	const sortChip = ui.sortMode !== "default" ? `sort:${ui.sortMode} ` : "";
	const headerRightRaw =
		ui.mode === "agents"
			? `agents:${ui.agentsFilter} `
			: ui.mode === "events"
				? `events:${ui.localEventLog.length} `
				: `${searchChip}${statusChip}${repoChip}${sortChip}filter:${ui.filterMode} `;
	const headerRight =
		visibleLength(headerRightRaw) > Math.floor(cols * 0.35)
			? truncatePlain(headerRightRaw, Math.max(12, Math.floor(cols * 0.35)))
			: headerRightRaw;
	const styledRight = `${FG_MUTED}${headerRight}${RESET}${BG_HEADER}`;

	// Prioritize badges so narrow terminals keep the most important ones without overflowing
	const prioritizedBadges = [
		workingBadge,
		approvalBadge,
		sandboxAlertBadge,
		updateBadge,
		costBadge,
		pollingBadge,
		commentsBadge,
		sandboxOkBadge,
		viewerBadge,
		thinkingBadge,
		bellBadge,
	].filter(Boolean);
	const leftCols = visibleLength(headerLeft);
	const rightCols = visibleLength(headerRight);
	const maxBadgeBudget = Math.max(0, cols - leftCols - rightCols - 2);
	let headerBadges = "";
	let usedBadgeCols = 0;
	for (const badge of prioritizedBadges) {
		const sep = usedBadgeCols > 0 ? ` ${FG_BORDER}·${RESET}${BG_HEADER}` : "";
		const w = visibleLength(sep) + visibleLength(badge);
		if (usedBadgeCols + w <= maxBadgeBudget) {
			headerBadges += `${sep}${badge}`;
			usedBadgeCols += w;
		}
	}
	const maxLeftWidth = Math.max(14, cols - usedBadgeCols - rightCols - 2);
	const clippedLeft = visibleLength(headerLeft) > maxLeftWidth ? truncateAnsi(headerLeft, maxLeftWidth) : headerLeft;
	const padLen = Math.max(1, cols - visibleLength(clippedLeft) - usedBadgeCols - rightCols);
	const headerLine = truncateAnsi(
		`${BG_HEADER}${clippedLeft}${headerBadges}${" ".repeat(padLen)}${styledRight}${RESET}`,
		cols,
	);
	lines.push(headerLine);

	// 2. Live working-agents banner (visible across Table, Detail, and Repo views whenever 1+ agents are running)
	const showActivityBanner =
		ui.mode !== "models" &&
		ui.mode !== "skills" &&
		ui.mode !== "agents" &&
		ui.mode !== "events" &&
		ui.agentActivity.workingCount > 0;
	if (showActivityBanner) {
		lines.push(renderWorkingAgentsBanner(ui.agentActivity, ui.rows, rt.workingSince, spin, now, cols));
	}

	const headerRows = showActivityBanner ? 2 : 1;
	const footerHeight = 3;
	const bodyHeight = Math.max(6, termRows - headerRows - footerHeight);
	const currentRow =
		ui.mode === "agents"
			? (() => {
					const ag = selectedAgent();
					return ag?.prKey ? ui.rows.find((r) => r.ref.key === ag.prKey) : undefined;
				})()
			: selectedRow();
	const currentDetail = detailFor(currentRow);
	const currentApproval =
		ui.mode === "repo-detail"
			? (ui.repoRunDetail?.pendingApproval ??
				ui.pendingApprovals.find((a) => a.kind === "create_pr" && a.ownerRepo === activeRepoForDetail()?.ownerRepo))
			: ui.mode === "agents" && selectedAgent()?.kind === "repo"
				? ui.pendingApprovals.find((a) => a.conversationId === selectedAgent()?.conversationId)
				: pendingApprovalFor(currentRow);

	if (ui.mode === "events") {
		const innerW = Math.max(20, cols - 4);
		const innerH = Math.max(4, bodyHeight - 2);
		const content = renderEventsPane(ui.localEventLog, ui.eventsScrollOffset, innerW, innerH, (nextOffset) => {
			ui.eventsScrollOffset = nextOffset;
		});
		lines.push(
			...renderPanel({
				title: `Event Log (${ui.localEventLog.length})`,
				rightTitle: "Esc:back",
				lines: content,
				width: cols,
				height: bodyHeight,
				focused: true,
			}),
		);
	} else if (ui.mode === "skills") {
		const filtered = filterSkills(ui.skillPickerSkills, ui.skillPickerQuery);
		ui.skillPickerIndex = Math.max(0, Math.min(ui.skillPickerIndex, Math.max(0, filtered.length - 1)));
		const innerW = Math.max(20, cols - 4);
		const innerH = Math.max(4, bodyHeight - 2);
		const content = renderSkillPickerPane({
			ownerRepo: ui.skillPickerRepo ?? "(repo)",
			skills: filtered,
			totalCount: ui.skillPickerSkills.length,
			selectedIndex: ui.skillPickerIndex,
			selectedNames: ui.skillPickerSelected,
			query: ui.skillPickerQuery,
			cols: innerW,
			height: innerH,
		});
		lines.push(
			...renderPanel({
				title: `Skill Picker · ${ui.skillPickerRepo ?? ""}`,
				rightTitle: `${ui.skillPickerSelected.size} selected · Space:toggle · Enter:run`,
				lines: content,
				width: cols,
				height: bodyHeight,
				focused: true,
			}),
		);
	} else if (ui.mode === "repos") {
		const focusedRepo = selectedWatchedRepo();
		const focusedSkills = focusedRepo ? ui.repoSkillsCache.get(focusedRepo.ownerRepo) : undefined;
		const innerW = Math.max(20, cols - 4);
		const innerH = Math.max(4, bodyHeight - 2);
		const content = renderReposHub({
			repos: ui.watchedRepos,
			prRows: ui.rows,
			repoRuns: ui.repoRuns,
			...(ui.agentsOverview.usageByRepo ? { usageByRepo: ui.agentsOverview.usageByRepo } : {}),
			selectedIndex: ui.reposSelectedIndex,
			scrollOffset: ui.reposScrollOffset,
			...(focusedSkills ? { focusedSkills } : {}),
			spin,
			now,
			cols: innerW,
			height: innerH,
			zoomed: ui.zoomPane,
			setScrollOffset: (nextOffset) => {
				ui.reposScrollOffset = nextOffset;
			},
		});
		lines.push(
			...renderPanel({
				title: `Repos Hub (${ui.watchedRepos.length})`,
				rightTitle: "Enter:inspect · n:run agent · w:PRs",
				lines: content,
				width: cols,
				height: bodyHeight,
				focused: true,
			}),
		);
	} else if (ui.mode === "repo-detail") {
		const activeRepo = activeRepoForDetail();
		const innerW = Math.max(20, cols - 4);
		const innerH = Math.max(4, bodyHeight - 2);
		if (!activeRepo) {
			lines.push(
				...renderPanel({
					title: "Repo Inspector",
					rightTitle: "Esc:back",
					lines: ["", `  ${DIM}No watched repository selected. Press Esc to return.${RESET}`],
					width: cols,
					height: bodyHeight,
					focused: true,
				}),
			);
		} else {
			const rPrs = ui.rows.filter((r) => r.ref.ownerRepo === activeRepo.ownerRepo);
			const rRuns = runsForRepo(activeRepo.ownerRepo);
			const rSkills = ui.repoSkillsCache.get(activeRepo.ownerRepo) ?? [];
			const activeRun = rRuns[Math.max(0, Math.min(ui.repoDetailRunIndex, Math.max(0, rRuns.length - 1)))];
			const detailForRun = activeRun && ui.repoRunDetail?.runId === activeRun.ref.id ? ui.repoRunDetail : undefined;
			const activeRepoMatchLine =
				ui.repoDetailSearchQuery.trim() && ui.lastRepoDetailLinesMeta.matchLines.length > 0
					? ui.lastRepoDetailLinesMeta.matchLines[
							Math.max(0, Math.min(ui.repoDetailSearchMatchIdx, ui.lastRepoDetailLinesMeta.matchLines.length - 1))
						]
					: undefined;
			const content = renderRepoDetailPane({
				repo: activeRepo,
				tab: ui.repoDetailTab,
				prRows: rPrs,
				runs: rRuns,
				skills: rSkills,
				selectedPrIndex: ui.repoDetailPrIndex,
				selectedRunIndex: ui.repoDetailRunIndex,
				selectedFindingIndex: ui.repoDetailFindingIndex,
				selectedSkillIndex: ui.repoDetailSkillIndex,
				...(detailForRun ? { runDetail: detailForRun } : {}),
				defaultModel: options.currentModel(),
				diffLayout: ui.diffLayout,
				scrollOffset: ui.repoDetailScrollOffset,
				spin,
				now,
				cols: innerW,
				height: innerH,
				setScrollOffset: (nextOffset) => {
					ui.repoDetailScrollOffset = nextOffset;
				},
				searchQuery: ui.repoDetailSearchQuery,
				activeMatchLine: activeRepoMatchLine,
				onLinesMeta: (meta) => {
					ui.lastRepoDetailLinesMeta = meta;
					if (ui.pendingRepoDiffJumpFile && ui.repoDetailTab === "changes" && meta.sectionLines.length > 0) {
						const needle = ui.pendingRepoDiffJumpFile.replace(/^\.?\//, "").toLowerCase();
						const found = meta.sectionLines.find(
							(s) => s.label.toLowerCase() === needle || s.label.toLowerCase().endsWith(`/${needle}`),
						);
						if (found) {
							ui.repoDetailScrollOffset = Math.max(0, found.line);
							ui.statusMessage = `${CYAN}Jumped to ${found.label} in 5:Changes.${RESET}`;
						}
						ui.pendingRepoDiffJumpFile = undefined;
					}
				},
			});
			lines.push(
				...renderPanel({
					title: `Repo Inspector · ${activeRepo.ownerRepo}`,
					rightTitle: "1-6:tabs · n:new run · Esc:back",
					lines: content,
					width: cols,
					height: bodyHeight,
					focused: true,
				}),
			);
		}
	} else if (ui.mode === "models") {
		const filtered = filteredModels();
		ui.modelPickerIndex = Math.max(0, Math.min(ui.modelPickerIndex, Math.max(0, filtered.length - 1)));
		const innerW = Math.max(20, cols - 4);
		const innerH = Math.max(4, bodyHeight - 2);
		const content = renderModelPickerPane(
			filtered,
			ui.modelPickerIndex,
			activeModelForPicker(),
			ui.modelPickerScope,
			ui.modelPickerTargetRunId ? `run:${ui.modelPickerTargetRunId}` : ui.modelPickerTargetPrKey,
			ui.modelPickerQuery,
			availableModels.length,
			innerW,
			innerH,
		);
		lines.push(
			...renderPanel({
				title: "Model Picker",
				rightTitle: `${filtered.length}/${availableModels.length}`,
				lines: content,
				width: cols,
				height: bodyHeight,
				focused: true,
			}),
		);
	} else if (ui.mode === "agents") {
		const list = filteredAgents();
		ui.selectedAgentIndex = Math.max(0, Math.min(ui.selectedAgentIndex, Math.max(0, list.length - 1)));
		const innerW = Math.max(20, cols - 4);
		const innerH = Math.max(4, bodyHeight - 2);
		const content = renderAgentsPane(
			ui.agentsOverview,
			list,
			ui.selectedAgentIndex,
			ui.agentsScrollOffset,
			ui.agentsFilter,
			options.currentModel(),
			rt.workingSince,
			spin,
			now,
			innerW,
			innerH,
			(nextOffset) => {
				ui.agentsScrollOffset = nextOffset;
			},
		);
		lines.push(
			...renderPanel({
				title: `Agents & Cost (${list.length})`,
				rightTitle: `Total ${formatCost(ui.agentsOverview.sessionUsage.totalCost)}`,
				lines: content,
				width: cols,
				height: bodyHeight,
				focused: true,
			}),
		);
	} else if (ui.mode === "table") {
		const list = filteredRows();
		const filterBarLine = renderPrFilterBar({
			allRows: ui.rows,
			filterMode: ui.filterMode,
			statusFilter: ui.statusFilter,
			...(ui.repoFilter ? { repoFilter: ui.repoFilter } : {}),
			repoCount: Math.max(ui.repoCount, availableFilterRepos().length),
			sortMode: ui.sortMode,
			searchQuery: ui.searchQuery,
			cols,
			...(ui.viewerLogin ? { viewerLogin: ui.viewerLogin } : {}),
		});
		lines.push(filterBarLine);

		const tableAreaHeight = Math.max(5, bodyHeight - 1);
		const activeFilterParts: string[] = [];
		if (ui.filterMode !== "all") activeFilterParts.push(`filter:${ui.filterMode}`);
		if (ui.statusFilter !== "all") activeFilterParts.push(`status:${ui.statusFilter}`);
		if (ui.repoFilter) activeFilterParts.push(`repo:${ui.repoFilter}`);
		if (ui.searchQuery.trim()) activeFilterParts.push(`/${ui.searchQuery.trim()}`);
		const emptyHint =
			activeFilterParts.length > 0
				? `No PRs match (${activeFilterParts.join(" · ")}). Press Esc to clear filters.`
				: undefined;

		const useSplitTable = cols >= 120 && !ui.zoomPane && list.length > 0;
		if (useSplitTable) {
			const gap = 1;
			const leftW = Math.max(58, Math.floor((cols - gap) * 0.56));
			const rightW = cols - gap - leftW;
			const innerH = Math.max(3, tableAreaHeight - 2);

			const leftContent = renderPrTable(
				list,
				ui.selectedPrIndex,
				ui.prScrollOffset,
				spin,
				Math.max(20, leftW - 4),
				innerH,
				(nextOffset) => {
					ui.prScrollOffset = nextOffset;
				},
				now,
				emptyHint,
				ui.viewerLogin,
				ui.selectedPrKeys,
			);
			const rightContent = renderTablePreviewPane(
				currentRow,
				currentDetail,
				currentApproval,
				rt.workingSince,
				spin,
				now,
				Math.max(20, rightW - 4),
				innerH,
				{ omitTopRule: true, ...(ui.viewerLogin ? { viewerLogin: ui.viewerLogin } : {}) },
			);

			const leftPanel = renderPanel({
				title:
					ui.selectedPrKeys.size > 0
						? `Pull Requests (${list.length}) · ${ui.selectedPrKeys.size} selected`
						: `Pull Requests (${list.length})`,
				rightTitle:
					ui.selectedPrKeys.size > 0
						? "r:rev · a:appr · s:steer · K:abort · Esc:clear"
						: ui.sortMode !== "default"
							? `sort:${ui.sortMode}`
							: undefined,
				lines: leftContent,
				width: leftW,
				height: tableAreaHeight,
				focused: true,
			});
			const rightPanel = renderPanel({
				title: currentRow ? `Preview · #${currentRow.ref.number}` : "Preview",
				rightTitle: "Enter:inspect · z:zoom",
				lines: rightContent,
				width: rightW,
				height: tableAreaHeight,
				focused: false,
			});
			lines.push(...joinColumns(leftPanel, rightPanel, leftW, rightW, gap));
		} else {
			const hasPreview = tableAreaHeight >= 14 && list.length > 0;
			const previewHeight = hasPreview ? Math.min(11, Math.floor(tableAreaHeight * 0.44)) : 0;
			const tableHeight = tableAreaHeight - previewHeight;

			const tableContent = renderPrTable(
				list,
				ui.selectedPrIndex,
				ui.prScrollOffset,
				spin,
				Math.max(20, cols - 4),
				Math.max(3, tableHeight - 2),
				(nextOffset) => {
					ui.prScrollOffset = nextOffset;
				},
				now,
				emptyHint,
				ui.viewerLogin,
				ui.selectedPrKeys,
			);
			lines.push(
				...renderPanel({
					title:
						ui.selectedPrKeys.size > 0
							? `Pull Requests (${list.length}) · ${ui.selectedPrKeys.size} selected`
							: `Pull Requests (${list.length})`,
					rightTitle:
						ui.selectedPrKeys.size > 0
							? "r:review · a:approve · s:steer · K:abort · Esc:clear"
							: ui.zoomPane
								? "zoomed · z:split"
								: undefined,
					lines: tableContent,
					width: cols,
					height: tableHeight,
					focused: true,
				}),
			);

			if (hasPreview) {
				const previewContent = renderTablePreviewPane(
					currentRow,
					currentDetail,
					currentApproval,
					rt.workingSince,
					spin,
					now,
					Math.max(20, cols - 4),
					Math.max(3, previewHeight - 2),
					{ omitTopRule: true, ...(ui.viewerLogin ? { viewerLogin: ui.viewerLogin } : {}) },
				);
				lines.push(
					...renderPanel({
						title: currentRow ? `${currentRow.ref.key} · Preview` : "Preview",
						rightTitle: "Enter:inspect",
						lines: previewContent,
						width: cols,
						height: previewHeight,
						focused: false,
					}),
				);
			}
		}
	} else {
		const list = filteredRows();
		const useDetailSidebar = cols >= 128 && !ui.zoomPane && list.length > 1;
		const activeMatchLine =
			ui.detailSearchQuery.trim() && ui.lastDetailLinesMeta.matchLines.length > 0
				? ui.lastDetailLinesMeta.matchLines[
						Math.max(0, Math.min(ui.detailSearchMatchIdx, ui.lastDetailLinesMeta.matchLines.length - 1))
					]
				: undefined;

		const detailPanelW = useDetailSidebar ? cols - 35 : cols;
		const detailInnerW = Math.max(40, detailPanelW - 4);
		const detailInnerH = Math.max(4, bodyHeight - 2);
		const detailContent = renderDetailPane(
			currentRow,
			currentDetail,
			options.currentModel(),
			rt.workingSince,
			spin,
			now,
			ui.detailTab,
			ui.selectedFindingIndex,
			ui.findingScrollOffset,
			ui.textScrollOffset,
			detailInnerW,
			detailInnerH,
			(nextOffset) => {
				ui.findingScrollOffset = nextOffset;
			},
			(nextTextOffset) => {
				ui.textScrollOffset = nextTextOffset;
			},
			ui.changesSubMode,
			{
				searchQuery: ui.detailSearchQuery,
				activeMatchLine,
				selectedCommentIndex: ui.selectedCommentIndex,
				diffLayout: ui.diffLayout,
				onLinesMeta: (meta) => {
					ui.lastDetailLinesMeta = meta;
					if (ui.pendingDiffJumpFile && ui.detailTab === "changes" && meta.sectionLines.length > 0) {
						const target = ui.pendingDiffJumpFile.replace(/^\.?\//, "");
						const matched = meta.sectionLines.find(
							(s) => s.label === target || s.label.endsWith(`/${target}`) || target.endsWith(`/${s.label}`),
						);
						ui.pendingDiffJumpFile = undefined;
						if (matched) {
							ui.textScrollOffset = matched.line;
							ui.statusMessage = `${CYAN}Jumped to diff:${RESET} ${matched.label}`;
							queueMicrotask(() => render());
						}
					}
				},
			},
		);

		const detailPanel = renderPanel({
			title: currentRow ? `Inspector · ${currentRow.ref.key}` : "PR Inspector",
			rightTitle: ui.zoomPane ? "zoomed · z:split" : useDetailSidebar ? "z:zoom" : "[/]:PR",
			lines: detailContent,
			width: detailPanelW,
			height: bodyHeight,
			focused: true,
		});

		if (useDetailSidebar) {
			const sidebarW = 34;
			const activeIdx = currentRow
				? Math.max(
						0,
						list.findIndex((r) => r.ref.key === currentRow.ref.key),
					)
				: ui.selectedPrIndex;
			const sidebarContent = renderPrSidebar(
				list,
				activeIdx,
				ui.prScrollOffset,
				spin,
				sidebarW - 4,
				detailInnerH,
				(nextOffset) => {
					ui.prScrollOffset = nextOffset;
				},
			);
			const sidebarPanel = renderPanel({
				title: `PR Queue (${list.length})`,
				rightTitle: "[/]",
				lines: sidebarContent,
				width: sidebarW,
				height: bodyHeight,
				focused: false,
			});
			lines.push(...joinColumns(sidebarPanel, detailPanel, sidebarW, detailPanelW, 1));
		} else {
			lines.push(...detailPanel);
		}
	}

	// Pad body if short
	while (lines.length < headerRows + bodyHeight) {
		lines.push("");
	}

	// Status bar
	const statusPrefix = ui.busyAction ? `${CYAN}${spin} ${RESET}` : "";
	lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);
	if (ui.promptState) {
		const isConfirm =
			ui.promptState.kind === "confirm-abort" ||
			ui.promptState.kind === "confirm-reset" ||
			ui.promptState.kind === "confirm-budget-override" ||
			ui.promptState.kind === "confirm-batch-abort" ||
			ui.promptState.kind === "confirm-batch-rebase" ||
			ui.promptState.kind === "confirm-abort-repo-run" ||
			ui.promptState.kind === "confirm-delete-repo-run" ||
			ui.promptState.kind === "confirm-repo-budget-override";
		if (isConfirm) {
			lines.push(truncateAnsi(` ${RED}${BOLD}${ui.promptState.label}${RESET} ${YELLOW}[y/N]${RESET}`, cols));
			lines.push(` ${FG_MUTED}y: confirm   n / Enter / Esc: cancel${RESET}`);
		} else {
			lines.push(renderInlinePromptLine(ui.promptState.label, ui.promptState.value, ui.promptState.cursor, cols));
			lines.push(
				truncateAnsi(` ${FG_MUTED}Enter: submit   Esc: cancel   ←/→ Ctrl+A/E: move   Ctrl+W/K/U: delete${RESET}`, cols),
			);
		}
	} else {
		const cleanStatus = ui.statusMessage
			.replace(/[\r\n]+/g, " ")
			.replace(/\s{2,}/g, " ")
			.trim();
		lines.push(truncateAnsi(` ${statusPrefix}${cleanStatus}`, cols));
		lines.push(
			truncateAnsi(
				renderKeyLegend(
					ui.mode,
					ui.detailTab,
					Boolean(currentApproval),
					cols,
					ui.mode === "table" ? ui.selectedPrKeys.size : 0,
					ui.repoDetailTab,
				),
				cols,
			),
		);
	}

	let renderedLines = lines.slice(0, termRows);
	if (ui.textModal) {
		const activeModal = ui.textModal;
		const modalBox = renderTextModal({
			title: activeModal.title,
			subtitle: activeModal.subtitle,
			markdown: activeModal.rawText,
			cols,
			rows: Math.max(8, termRows - 2),
			scrollOffset: activeModal.scrollOffset,
			setScrollOffset: (nextOffset) => {
				activeModal.scrollOffset = nextOffset;
			},
		});
		renderedLines = compositeFloatingBox(renderedLines, modalBox, cols, {
			minTop: 1,
			dimStartRow: 1,
		});
	} else if (ui.palette) {
		const { all, shown } = visiblePaletteActions(ctx);
		ui.palette.index = Math.max(0, Math.min(ui.palette.index, Math.max(0, shown.length - 1)));
		const paletteBox = renderPaletteModal({
			query: ui.palette.query,
			items: shown,
			selectedIndex: ui.palette.index,
			totalCount: all.length,
			viewLabel: PALETTE_VIEW_LABEL[ui.mode],
			cols,
			rows: Math.max(8, termRows - 2),
		});
		renderedLines = compositeFloatingBox(renderedLines, paletteBox, cols, {
			minTop: 1,
			dimStartRow: 1,
		});
	} else if (ui.showHelpOverlay) {
		const helpBox = renderHelpModal({
			cols,
			rows: Math.max(8, termRows - 2),
			activeMode: ui.mode,
			category: ui.helpCategory,
			searchQuery: ui.helpSearchQuery,
			searchFocused: ui.helpSearchFocused,
			scrollOffset: ui.helpScrollOffset,
			setScrollOffset: (nextOffset) => {
				ui.helpScrollOffset = nextOffset;
			},
		});
		renderedLines = compositeFloatingBox(renderedLines, helpBox, cols, {
			minTop: 1,
			dimStartRow: 1,
		});
	}

	// Write full frame in one DEC 2026 synchronized write to prevent flicker
	const frame = `${ESC}[?2026h${ESC}[H${renderedLines
		.map((l) => `${l.replace(/[\r\n]+/g, " ")}${ESC}[K`)
		.join("\n")}${ESC}[J${ESC}[?2026l`;
	output.write(frame);
}
