import type { ConversationId, ModelRef } from "@earendil-works/pi-durable";
import type { AgentRunRow, AgentsOverview } from "../../shepherd.ts";
import {
	BOLD,
	BRIGHT_GREEN,
	CYAN,
	DIM,
	formatCost,
	formatElapsed,
	formatTokens,
	GREEN,
	INVERSE,
	MAGENTA,
	padRight,
	RESET,
	stripAnsi,
	truncateAnsi,
	truncatePlain,
	WHITE,
	YELLOW,
} from "../ansi.ts";
import type { AgentsFilterMode } from "../types.ts";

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

	const filterChip =
		filter === "running"
			? `${BRIGHT_GREEN}${BOLD}Running only (${list.length})${RESET} ${DIM}[Tab/v: All (${overview.agents.length})]${RESET}`
			: `${CYAN}${BOLD}All agents (${list.length})${RESET} ${DIM}[Tab/v: Running only (${overview.workingCount})]${RESET}`;
	lines.push(
		truncateAnsi(
			` ${BOLD}Agents & Cost${RESET}   ${filterChip}   ${GREEN}${BOLD}Total: ${formatCost(sess.totalCost)}${RESET} ${DIM}(${formatTokens(sess.totalTokens)} tok: in ${formatTokens(sess.inputTokens)} / out ${formatTokens(sess.outputTokens)}${sess.cacheReadTokens > 0 ? ` / cache ${formatTokens(sess.cacheReadTokens)}` : ""})${RESET}`,
			cols,
		),
	);
	lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);

	const colAgent = 12;
	const colState = 11;
	const colModel = Math.min(34, Math.max(18, Math.floor(cols * 0.28)));
	const colElapsed = 8;
	const colTokens = 9;
	const colCost = 10;
	const fixedWidth = 2 + colAgent + 1 + colState + 1 + colModel + 1 + colElapsed + 1 + colTokens + 1 + colCost + 1;
	const colActivity = Math.max(10, cols - fixedWidth);

	const header =
		"  " +
		padRight("AGENT", colAgent) +
		" " +
		padRight("STATE", colState) +
		" " +
		padRight("MODEL", colModel) +
		" " +
		padRight("ELAPSED", colElapsed) +
		" " +
		padRight("TOKENS", colTokens) +
		" " +
		padRight("COST", colCost) +
		" " +
		padRight("ACTIVITY", colActivity);
	lines.push(`${BOLD}${DIM}${truncatePlain(header, cols)}${RESET}`);
	lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);

	const detailHeight = height >= 16 ? Math.min(8, Math.max(5, Math.floor(height * 0.34))) : 0;
	const tableViewport = Math.max(2, height - lines.length - detailHeight);

	if (list.length === 0) {
		lines.push("");
		lines.push(
			truncateAnsi(
				filter === "running"
					? `  ${DIM}No agents are currently running. Press ${BOLD}Tab${RESET}${DIM} or ${BOLD}v${RESET}${DIM} to view all agents and their model/cost breakdown.${RESET}`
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

			const agentCol = padRight(truncatePlain(agent.label, colAgent), colAgent);
			const stateRaw =
				agent.status === "working"
					? `${spin} WORKING`
					: agent.status === "approval"
						? agent.approvalKind === "push"
							? "PUSH APPR"
							: "APPROVAL"
						: "IDLE";
			const stateCol = isSelected
				? padRight(stateRaw, colState)
				: agent.status === "working"
					? `${BRIGHT_GREEN}${BOLD}${padRight(stateRaw, colState)}${RESET}`
					: agent.status === "approval"
						? `${YELLOW}${BOLD}${padRight(stateRaw, colState)}${RESET}`
						: `${DIM}${padRight(stateRaw, colState)}${RESET}`;

			const modelRef = agent.model ?? defaultModel;
			const modelLabel = `${modelRef.provider}/${modelRef.modelId}`;
			const isCustomModel =
				agent.model !== undefined &&
				(agent.model.provider !== defaultModel.provider || agent.model.modelId !== defaultModel.modelId);
			const modelPadded = padRight(truncatePlain(modelLabel, colModel), colModel);
			const modelCol = isSelected
				? modelPadded
				: isCustomModel
					? `${MAGENTA}${modelPadded}${RESET}`
					: `${CYAN}${modelPadded}${RESET}`;

			const since = agent.status === "working" ? (agent.startedAt ?? workingSince.get(agent.conversationId)) : undefined;
			const elapsedRaw = since !== undefined ? formatElapsed(now - since) : "-";
			const elapsedCol = isSelected
				? padRight(elapsedRaw, colElapsed)
				: since !== undefined
					? `${WHITE}${padRight(elapsedRaw, colElapsed)}${RESET}`
					: `${DIM}${padRight(elapsedRaw, colElapsed)}${RESET}`;

			const tokRaw = agent.usage.totalTokens > 0 ? formatTokens(agent.usage.totalTokens) : "-";
			const tokCol = isSelected
				? padRight(tokRaw, colTokens)
				: agent.usage.totalTokens > 0
					? padRight(tokRaw, colTokens)
					: `${DIM}${padRight(tokRaw, colTokens)}${RESET}`;

			const costRaw = agent.usage.totalCost > 0 || agent.usage.totalTokens > 0 ? formatCost(agent.usage.totalCost) : "-";
			const costCol = isSelected
				? padRight(costRaw, colCost)
				: agent.usage.totalCost > 0
					? `${GREEN}${BOLD}${padRight(costRaw, colCost)}${RESET}`
					: `${DIM}${padRight(costRaw, colCost)}${RESET}`;

			const actCol = padRight(truncatePlain(agent.activity, colActivity), colActivity);
			const pointer = isSelected ? "▸ " : "  ";
			const line = `${pointer}${agentCol} ${stateCol} ${modelCol} ${elapsedCol} ${tokCol} ${costCol} ${actCol}`;
			lines.push(isSelected ? `${INVERSE}${BOLD}${truncatePlain(stripAnsi(line), cols)}${RESET}` : line);
		}
		while (lines.length < height - detailHeight) lines.push("");
	}

	if (detailHeight > 0) {
		lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);
		const active = list[selectedIndex];
		if (active) {
			const m = active.model ?? defaultModel;
			const titlePart = active.title ? ` — ${active.title}` : "";
			lines.push(
				truncateAnsi(
					` ${BOLD}${active.prKey ?? active.label}${RESET}${titlePart}  ${DIM}(conv ${active.conversationId})${RESET}`,
					cols,
				),
			);
			lines.push(
				truncateAnsi(
					` ${DIM}Model:${RESET} ${CYAN}${m.provider}/${m.modelId}${RESET}   ${DIM}Agent Cost:${RESET} ${GREEN}${BOLD}${formatCost(active.usage.totalCost)}${RESET}  ${DIM}(in:${formatTokens(active.usage.inputTokens)} out:${formatTokens(active.usage.outputTokens)} cacheR:${formatTokens(active.usage.cacheReadTokens)} cacheW:${formatTokens(active.usage.cacheWriteTokens)})${RESET}`,
					cols,
				),
			);
			if (active.status === "working") {
				const liveSnippet = active.detail ? `  ${DIM}↳ ${active.detail}${RESET}` : "";
				lines.push(
					truncateAnsi(
						` ${BRIGHT_GREEN}${BOLD}${spin} Active:${RESET} ${CYAN}${active.activity}${RESET}${liveSnippet}`,
						cols,
					),
				);
			}
			if (active.usage.byModel.length > 1) {
				const perModel = active.usage.byModel
					.slice(0, 3)
					.map((entry) => `${entry.model}: ${formatCost(entry.cost)} (${formatTokens(entry.totalTokens)})`)
					.join("  ·  ");
				lines.push(truncateAnsi(` ${DIM}Models used on this PR:${RESET} ${perModel}`, cols));
			}
		}

		if (sess.byModel.length > 0 && lines.length < height) {
			const byModelStr = sess.byModel
				.slice(0, 4)
				.map((entry) => `${CYAN}${entry.model}${RESET} ${GREEN}${formatCost(entry.cost)}${RESET} ${DIM}(${formatTokens(entry.totalTokens)})${RESET}`)
				.join(`  ${DIM}|${RESET}  `);
			lines.push(truncateAnsi(` ${BOLD}Session by model:${RESET} ${byModelStr}`, cols));
		}
	}

	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}
