import type { ConversationId, ModelRef } from "@earendil-works/pi-durable";
import type { AgentRunRow, AgentsOverview } from "../../shepherd.ts";
import {
	BOLD,
	BRIGHT_GREEN,
	CYAN,
	DIM,
	formatAge,
	formatCost,
	formatElapsed,
	formatTokens,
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
import { applySelectedRowBg, BG_PILL_ACTIVE, FG_BORDER, FG_MUTED, FG_TEXT } from "../theme.ts";
import type { AgentsFilterMode } from "../types.ts";

export function filterAgentRows(
	agents: readonly AgentRunRow[],
	filter: AgentsFilterMode,
): AgentRunRow[] {
	if (filter === "running") return agents.filter((a) => a.status === "working");
	if (filter === "attention") {
		return agents.filter((a) => a.status === "working" || a.status === "approval" || Boolean(a.isStalled));
	}
	return [...agents];
}

function formatAgentLabel(agent: AgentRunRow): string {
	if (agent.kind === "repo") {
		const repo = agent.repoShort ?? agent.ownerRepo ?? "repo";
		const skillPart = agent.skills && agent.skills.length > 0 ? ` [${agent.skills[0]}]` : "";
		return `[REPO] ${repo}${skillPart}`;
	}
	if (agent.repoShort && agent.prNumber !== undefined) {
		return `${agent.repoShort}#${agent.prNumber}`;
	}
	return agent.label;
}

export function renderAgentsPane(
	overview: AgentsOverview,
	list: readonly AgentRunRow[],
	selectedIndex: number,
	scrollOffset: number,
	filter: AgentsFilterMode,
	defaultModel: ModelRef,
	workingSince: ReadonlyMap<ConversationId, number>,
	spin: string,
	now: number,
	cols: number,
	height: number,
	setScrollOffset: (next: number) => void,
): string[] {
	const lines: string[] = [];
	const sess = overview.sessionUsage;
	const stalledCount = overview.stalledCount ?? overview.agents.filter((a) => a.isStalled).length;
	const attentionCount = overview.workingCount + overview.awaitingApprovalCount + stalledCount;
	const maxSlots = overview.maxConcurrentReviews ?? 3;

	const filterChip =
		filter === "running"
			? `${BG_PILL_ACTIVE}${BRIGHT_GREEN}${BOLD} Running (${list.length}) ${RESET} ${FG_MUTED}[Tab/v: Attention (${attentionCount}) · All (${overview.agents.length})]${RESET}`
			: filter === "attention"
				? `${BG_PILL_ACTIVE}${YELLOW}${BOLD} Attention (${list.length}) ${RESET} ${FG_MUTED}[Tab/v: All (${overview.agents.length}) · Running (${overview.workingCount})]${RESET}`
				: `${BG_PILL_ACTIVE}${CYAN}${BOLD} All agents (${list.length}) ${RESET} ${FG_MUTED}[Tab/v: Running (${overview.workingCount}) · Attention (${attentionCount})]${RESET}`;

	const slotColor =
		overview.workingCount >= maxSlots && maxSlots > 0
			? YELLOW
			: overview.workingCount > 0
				? BRIGHT_GREEN
				: DIM;
	const slotSummaryParts = [
		`${slotColor}${BOLD}Slots:${overview.workingCount}/${maxSlots}${RESET}`,
		...(overview.awaitingApprovalCount > 0
			? [`${YELLOW}${overview.awaitingApprovalCount} appr${RESET}`]
			: []),
		...(stalledCount > 0 ? [`${MAGENTA}${stalledCount} stalled${RESET}`] : []),
	];
	const budget = overview.budget;
	const sessCap = budget?.maxSessionCost;
	const dailyCap = budget?.maxDailyCost;
	const prCap = budget?.maxCostPerPr;
	const runCap = budget?.maxCostPerRun;
	const dailyCost = overview.dailyCostUsd ?? 0;
	const sessColor =
		sessCap && sess.totalCost >= sessCap
			? RED
			: sessCap && sess.totalCost >= sessCap * 0.8
				? YELLOW
				: GREEN;
	const dailyColor =
		dailyCap && dailyCost >= dailyCap
			? RED
			: dailyCap && dailyCost >= dailyCap * 0.8
				? YELLOW
				: CYAN;
	const sessCapPart = sessCap ? `/${formatCost(sessCap)}` : "";
	const dailyPart = dailyCap
		? ` ${DIM}·${RESET} ${dailyColor}Today:${formatCost(dailyCost)}/${formatCost(dailyCap)}${RESET}`
		: "";
	const prCapPart = prCap ? ` ${DIM}· cap ${formatCost(prCap)}/PR${RESET}` : "";
	const runCapPart = runCap ? ` ${DIM}· ${formatCost(runCap)}/run${RESET}` : "";
	lines.push(
		truncateAnsi(
			` ${BOLD}Agents & Cost${RESET}   ${filterChip}   ${slotSummaryParts.join(` ${DIM}·${RESET} `)}   ${sessColor}${BOLD}Total: ${formatCost(sess.totalCost)}${sessCapPart}${RESET}${dailyPart}${prCapPart}${runCapPart} ${DIM}(${formatTokens(sess.totalTokens)} tok: in ${formatTokens(sess.inputTokens)} / out ${formatTokens(sess.outputTokens)}${sess.cacheReadTokens > 0 ? ` / cache ${formatTokens(sess.cacheReadTokens)}` : ""})${RESET}`,
			cols,
		),
	);
	lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);

	const showModel = cols >= 88;
	const showTokens = cols >= 96;
	const showTurns = cols >= 106;

	const colAgent = Math.min(26, Math.max(14, Math.floor(cols * 0.22)));
	const colState = 11;
	const colModel = showModel ? Math.min(28, Math.max(16, Math.floor(cols * 0.22))) : 0;
	const colTurns = showTurns ? 5 : 0;
	const colTime = 7;
	const colTokens = showTokens ? 8 : 0;
	const colCost = 9;
	const fixedWidth =
		2 +
		colAgent +
		1 +
		colState +
		1 +
		(showModel ? colModel + 1 : 0) +
		(showTurns ? colTurns + 1 : 0) +
		colTime +
		1 +
		(showTokens ? colTokens + 1 : 0) +
		colCost +
		1;
	const colActivity = Math.max(10, cols - fixedWidth);

	const headerParts = [
		padRight("AGENT", colAgent),
		padRight("STATE", colState),
		...(showModel ? [padRight("MODEL", colModel)] : []),
		...(showTurns ? [padRight("TURN", colTurns)] : []),
		padRight("TIME", colTime),
		...(showTokens ? [padRight("TOKENS", colTokens)] : []),
		padRight("COST", colCost),
		padRight("ACTIVITY", colActivity),
	];
	lines.push(`${BOLD}${DIM}${truncatePlain(`  ${headerParts.join(" ")}`, cols)}${RESET}`);
	lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);

	const detailHeight = height >= 16 ? Math.min(11, Math.max(6, Math.floor(height * 0.4))) : 0;
	const tableViewport = Math.max(2, height - lines.length - detailHeight);

	if (list.length === 0) {
		lines.push("");
		lines.push(
			truncateAnsi(
				filter === "running"
					? `  ${DIM}No agents are currently running. Press ${BOLD}Tab${RESET}${DIM} or ${BOLD}v${RESET}${DIM} to view attention/all agents.${RESET}`
					: filter === "attention"
						? `  ${DIM}No working, pending-approval, or stalled agents. Press ${BOLD}Tab${RESET}${DIM} to view all agents.${RESET}`
						: `  ${DIM}No agents tracked yet. Press '+' to add a repo or 'p' to poll PRs.${RESET}`,
				cols,
			),
		);
		while (lines.length < height - detailHeight) lines.push("");
	} else {
		let nextOffset = scrollOffset;
		if (selectedIndex < nextOffset) nextOffset = selectedIndex;
		if (selectedIndex >= nextOffset + tableViewport) nextOffset = selectedIndex - tableViewport + 1;
		nextOffset = Math.max(0, Math.min(nextOffset, Math.max(0, list.length - tableViewport)));
		setScrollOffset(nextOffset);

		const slice = list.slice(nextOffset, nextOffset + tableViewport);
		for (let i = 0; i < slice.length; i++) {
			const agent = slice[i]!;
			const isSelected = nextOffset + i === selectedIndex;

			const agentCol = padRight(truncatePlain(formatAgentLabel(agent), colAgent), colAgent);
			const stateRaw =
				agent.status === "working"
					? agent.retrying
						? `${spin} RETRY`
						: `${spin} WORKING`
					: agent.status === "approval"
						? agent.approvalKind === "push"
							? "PUSH APPR"
							: agent.approvalKind === "create_pr"
								? "CREATE PR"
								: "APPROVAL"
						: agent.isStalled
							? "STALLED"
							: agent.kind === "repo"
								? (agent.repoRunStatus ?? "idle").toUpperCase()
								: agent.prStatus === "reviewed"
									? "REVIEWED"
									: agent.prStatus === "queued"
										? "QUEUED"
										: "IDLE";
			const stateCol =
				agent.status === "working" && agent.retrying
					? `${RED}${BOLD}${padRight(stateRaw, colState)}${RESET}`
					: agent.status === "working"
						? `${BRIGHT_GREEN}${BOLD}${padRight(stateRaw, colState)}${RESET}`
						: agent.status === "approval"
							? `${YELLOW}${BOLD}${padRight(stateRaw, colState)}${RESET}`
							: agent.isStalled
								? `${MAGENTA}${BOLD}${padRight(stateRaw, colState)}${RESET}`
								: agent.prStatus === "reviewed" || agent.repoRunStatus === "completed"
									? `${GREEN}${padRight(stateRaw, colState)}${RESET}`
									: agent.repoRunStatus === "aborted" || agent.repoRunStatus === "failed"
										? `${RED}${padRight(stateRaw, colState)}${RESET}`
										: `${FG_MUTED}${padRight(stateRaw, colState)}${RESET}`;

			const modelRef = agent.model ?? defaultModel;
			const modelLabel = `${modelRef.provider}/${modelRef.modelId}`;
			const isCustomModel =
				agent.model !== undefined &&
				(agent.model.provider !== defaultModel.provider || agent.model.modelId !== defaultModel.modelId);
			const modelPadded = showModel ? padRight(truncatePlain(modelLabel, colModel), colModel) : "";
			const modelCol = !showModel
				? ""
				: isCustomModel
					? `${MAGENTA}${modelPadded}${RESET}`
					: `${CYAN}${modelPadded}${RESET}`;

			const turnRaw = agent.turns !== undefined && agent.turns > 0 ? `t${agent.turns}` : "-";
			const turnCol = !showTurns
				? ""
				: agent.turns !== undefined && agent.turns > 0
					? `${WHITE}${padRight(turnRaw, colTurns)}${RESET}`
					: `${FG_MUTED}${padRight(turnRaw, colTurns)}${RESET}`;

			const since = agent.status === "working" ? (agent.startedAt ?? workingSince.get(agent.conversationId)) : undefined;
			const timeRaw =
				since !== undefined
					? formatElapsed(now - since)
					: agent.lastActivityAt !== undefined
						? formatAge(agent.lastActivityAt, now)
						: "-";
			const timeCol =
				since !== undefined ? `${WHITE}${padRight(timeRaw, colTime)}${RESET}` : `${FG_MUTED}${padRight(timeRaw, colTime)}${RESET}`;

			const tokRaw = agent.usage.totalTokens > 0 ? formatTokens(agent.usage.totalTokens) : "-";
			const tokCol = !showTokens
				? ""
				: agent.usage.totalTokens > 0
					? `${FG_TEXT}${padRight(tokRaw, colTokens)}${RESET}`
					: `${FG_MUTED}${padRight(tokRaw, colTokens)}${RESET}`;

			const costRaw = agent.usage.totalCost > 0 || agent.usage.totalTokens > 0 ? formatCost(agent.usage.totalCost) : "-";
			const overPrCap = Boolean(prCap && agent.usage.totalCost >= prCap);
			const nearPrCap = Boolean(prCap && !overPrCap && agent.usage.totalCost >= prCap * 0.8);
			const costCol =
				overPrCap
					? `${RED}${BOLD}${padRight(costRaw, colCost)}${RESET}`
					: nearPrCap
						? `${YELLOW}${BOLD}${padRight(costRaw, colCost)}${RESET}`
						: agent.usage.totalCost > 0
							? `${GREEN}${BOLD}${padRight(costRaw, colCost)}${RESET}`
							: `${FG_MUTED}${padRight(costRaw, colCost)}${RESET}`;

			const activityText = agent.retrying
				? `retry #${agent.retrying.attempt}: ${agent.retrying.error}`
				: agent.activity;
			const actCol = padRight(truncatePlain(activityText, colActivity), colActivity);
			const actColored = agent.retrying
				? `${RED}${actCol}${RESET}`
				: agent.isStalled
					? `${MAGENTA}${actCol}${RESET}`
					: `${FG_TEXT}${actCol}${RESET}`;

			const rowParts = [
				`${isSelected ? `${FG_TEXT}${BOLD}` : FG_TEXT}${agentCol}${RESET}`,
				stateCol,
				...(showModel ? [modelCol] : []),
				...(showTurns ? [turnCol] : []),
				timeCol,
				...(showTokens ? [tokCol] : []),
				costCol,
				actColored,
			];
			const body = rowParts.join(" ");
			lines.push(isSelected ? applySelectedRowBg(body, cols) : truncateAnsi(`  ${body}`, cols));
		}
		while (lines.length < height - detailHeight) lines.push("");
	}

	if (detailHeight > 0) {
		lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);
		const active = list[selectedIndex];
		const repoBreakdown = (overview.usageByRepo ?? []).filter((r) => r.totalCost > 0 || r.totalTokens > 0 || r.prCount > 0);
		const showRepoLine = repoBreakdown.length > 0 && detailHeight >= 6;
		const reserveSessionLines = (sess.byModel.length > 0 ? 1 : 0) + (showRepoLine ? 1 : 0);
		const detailLimit = height - reserveSessionLines;

		if (active) {
			const m = active.model ?? defaultModel;
			const titlePart = active.title ? ` — ${active.title}` : "";
			lines.push(
				truncateAnsi(
					` ${BOLD}${active.prKey ?? active.label}${RESET}${titlePart}  ${DIM}(conv ${active.conversationId})${RESET}`,
					cols,
				),
			);

			const turnsPart = active.turns !== undefined && active.turns > 0 ? `   ${DIM}Turns:${RESET} ${WHITE}${active.turns}${RESET}` : "";
			const since = active.status === "working" ? (active.startedAt ?? workingSince.get(active.conversationId)) : undefined;
			const timePart =
				since !== undefined
					? `   ${DIM}Elapsed:${RESET} ${WHITE}${formatElapsed(now - since)}${RESET}`
					: active.lastActivityAt !== undefined
						? `   ${DIM}Updated:${RESET} ${formatAge(active.lastActivityAt, now)} ago`
						: "";
			lines.push(
				truncateAnsi(
					` ${DIM}Model:${RESET} ${CYAN}${m.provider}/${m.modelId}${RESET}${turnsPart}${timePart}   ${DIM}Cost:${RESET} ${GREEN}${BOLD}${formatCost(active.usage.totalCost)}${RESET}  ${DIM}(in:${formatTokens(active.usage.inputTokens)} out:${formatTokens(active.usage.outputTokens)} cacheR:${formatTokens(active.usage.cacheReadTokens)} cacheW:${formatTokens(active.usage.cacheWriteTokens)})${RESET}`,
					cols,
				),
			);

			if (active.retrying && lines.length < detailLimit) {
				lines.push(
					truncateAnsi(
						` ${RED}${BOLD}⚠ Retrying (attempt ${active.retrying.attempt}):${RESET} ${RED}${active.retrying.error}${RESET}  ${DIM}(press K to abort, M to switch model)${RESET}`,
						cols,
					),
				);
			} else if (active.status === "working" && lines.length < detailLimit) {
				const liveSnippet = active.detail && (!active.liveSteps || active.liveSteps.length === 0)
					? `  ${DIM}↳ ${active.detail}${RESET}`
					: "";
				lines.push(
					truncateAnsi(
						` ${BRIGHT_GREEN}${BOLD}${spin} Active:${RESET} ${CYAN}${active.activity}${RESET}${liveSnippet}  ${DIM}(Enter: stream · s: steer · K: abort)${RESET}`,
						cols,
					),
				);
			} else if (active.status === "approval" && lines.length < detailLimit) {
				const kindLabel =
					active.approvalKind === "push"
						? "push"
						: active.approvalKind === "create_pr"
							? "create PR"
							: "review";
				lines.push(
					truncateAnsi(
						` ${YELLOW}${BOLD}⏳ Pending ${kindLabel} approval:${RESET} ${active.activity}  ${DIM}(a: approve · x: reject · Enter: inspect)${RESET}`,
						cols,
					),
				);
			} else if (active.isStalled && lines.length < detailLimit) {
				lines.push(
					truncateAnsi(
						` ${MAGENTA}${BOLD}⚠ Stalled in REVIEWING:${RESET} no active run for current HEAD  ${DIM}(press Enter or r to start review)${RESET}`,
						cols,
					),
				);
			}

			const steps = active.liveSteps ?? [];
			for (const step of steps) {
				if (lines.length >= detailLimit) break;
				const stepColor = step.startsWith("retry") || step.startsWith("✗") ? RED : step.startsWith("⚙") ? CYAN : DIM;
				lines.push(truncateAnsi(`   ${DIM}↳${RESET} ${stepColor}${step}${RESET}`, cols));
			}

			if (active.usage.byModel.length > 1 && lines.length < detailLimit) {
				const perModel = active.usage.byModel
					.slice(0, 3)
					.map((entry) => `${entry.model}: ${formatCost(entry.cost)} (${formatTokens(entry.totalTokens)})`)
					.join("  ·  ");
				lines.push(truncateAnsi(` ${DIM}Models used on this PR:${RESET} ${perModel}`, cols));
			}
		}

		if (showRepoLine && lines.length < height) {
			const repoTotalCost = repoBreakdown.reduce((sum, r) => sum + r.totalCost, 0);
			const byRepoStr = repoBreakdown
				.slice(0, 4)
				.map((entry) => {
					const pct = repoTotalCost > 0 ? `${Math.round((entry.totalCost / repoTotalCost) * 100)}% · ` : "";
					return `${CYAN}${entry.repoShort}${RESET} ${GREEN}${formatCost(entry.totalCost)}${RESET} ${DIM}(${pct}${entry.prCount} PR${entry.prCount === 1 ? "" : "s"})${RESET}`;
				})
				.join(`  ${DIM}|${RESET}  `);
			lines.push(truncateAnsi(` ${BOLD}Spend by repo:${RESET} ${byRepoStr}`, cols));
		}

		if (sess.byModel.length > 0 && lines.length < height) {
			const byModelStr = sess.byModel
				.slice(0, 4)
				.map(
					(entry) =>
						`${CYAN}${entry.model}${RESET} ${GREEN}${formatCost(entry.cost)}${RESET} ${DIM}(${formatTokens(entry.totalTokens)})${RESET}`,
				)
				.join(`  ${DIM}|${RESET}  `);
			lines.push(truncateAnsi(` ${BOLD}Session by model:${RESET} ${byModelStr}`, cols));
		}
	}

	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}
