import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { extractAssistantText, type RepoRunSummaryRow } from "../../shepherd.ts";
import type { PrFinding } from "../../state.ts";
import {
	BOLD,
	BRIGHT_GREEN,
	CYAN,
	DIM,
	formatAge,
	formatCost,
	formatTokens,
	GREEN,
	MAGENTA,
	RED,
	RESET,
	truncateAnsi,
	truncatePlain,
	wrapText,
	YELLOW,
} from "../ansi.ts";
import { renderMarkdownLines } from "../markdown.ts";
import { applySelectedRowBg, BG_PILL_ACTIVE, FG_BORDER, FG_MUTED, FG_TEXT } from "../theme.ts";
import type { DetailSectionMarker, DiffLayoutMode, RepoRunDetailSnapshot } from "../types.ts";
import { appendDiffBlock } from "../widgets/diff-view.ts";
import { findingLocation } from "../widgets/findings-list.ts";

export function buildRunsReportLines(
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
				return i === selectedRunIndex
					? `${BG_PILL_ACTIVE}${CYAN}${BOLD}${label}${RESET}`
					: `${FG_MUTED}${label}${RESET}`;
			})
			.join(" ");
		lines.push(
			truncateAnsi(
				`  ${DIM}Runs ([/]):${RESET} ${pills}${runs.length > 6 ? ` ${DIM}+${runs.length - 6}${RESET}` : ""}`,
				cols,
			),
		);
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
		lines.push(
			`    ${DIM}${selectedRun.busy ? "Agent is still investigating…" : "No structured findings recorded."}${RESET}`,
		);
	} else {
		const clampedF = Math.max(0, Math.min(selectedFindingIndex, findings.length - 1));
		for (let i = 0; i < findings.length; i++) {
			const f = findings[i]!;
			const isSel = i === clampedF;
			const sevColor =
				f.severity === "critical" ? RED : f.severity === "major" ? YELLOW : f.severity === "question" ? MAGENTA : CYAN;
			const statusMark =
				f.status === "resolved"
					? `${GREEN}✓${RESET}`
					: f.status === "dismissed"
						? `${DIM}–${RESET}`
						: `${YELLOW}●${RESET}`;
			const loc = f.file ? ` ${DIM}(${findingLocation(f, "")})${RESET}` : "";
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

export function buildRepoApprovalLines(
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
			const colored =
				rawLine.startsWith("+") && !rawLine.startsWith("+++")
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

export function buildRepoLiveLines(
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
			truncateAnsi(`  ${BRIGHT_GREEN}${BOLD}${spin} Working${RESET} ${DIM}(turn ${live.run.turns})${RESET}`, cols),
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

export function buildRepoChangesLines(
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
		appendDiffBlock(lines, sectionLines, changes.diff, {
			sideBySide: diffLayout === "side-by-side" && cols >= 80 ? { cols: cols - 2, indent: " " } : undefined,
			splitPattern: /\r?\n/,
			formatUnifiedLine: (rawLine) => {
				const colored =
					rawLine.startsWith("+") && !rawLine.startsWith("+++")
						? `${GREEN}${rawLine}${RESET}`
						: rawLine.startsWith("-") && !rawLine.startsWith("---")
							? `${RED}${rawLine}${RESET}`
							: rawLine.startsWith("@@") || rawLine.startsWith("diff --git")
								? `${CYAN}${BOLD}${rawLine}${RESET}`
								: `${FG_MUTED}${rawLine}${RESET}`;
				return truncateAnsi(`  ${colored}`, cols);
			},
		});
	}

	return lines;
}
