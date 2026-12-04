import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId, ModelRef } from "@earendil-works/pi-durable";
import {
	extractAssistantText,
	extractLiveDetail,
	formatLiveActivity,
	type PrSummaryRow,
} from "../../shepherd.ts";
import {
	BLUE,
	BOLD,
	BRIGHT_GREEN,
	colorizeCiLogLine,
	colorizeDiffLine,
	CYAN,
	DIM,
	formatAge,
	formatCost,
	formatElapsed,
	formatMergeBadge,
	formatSeverity,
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
	wrapText,
	YELLOW,
} from "../ansi.ts";
import { formatInlineMarkdown, renderMarkdownLines } from "../markdown.ts";
import {
	applySelectedRowBg,
	BG_BANNER,
	BG_ERR_TINT,
	BG_PILL_ACTIVE,
	BG_WARN_TINT,
	FG_BORDER,
	FG_MUTED,
	FG_TEXT,
	padAnsiRight,
} from "../theme.ts";
import type { ChangesSubMode, DetailNavState, DetailSectionMarker, DetailSnapshot, DetailTab } from "../types.ts";

function collectMatchLines(lines: readonly string[], query: string | undefined): number[] {
	const needle = query?.trim().toLowerCase();
	if (!needle) return [];
	const matches: number[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (stripAnsi(lines[i]!).toLowerCase().includes(needle)) {
			matches.push(i);
		}
	}
	return matches;
}

function applySearchHighlight(
	line: string,
	lineIdx: number,
	query: string | undefined,
	activeMatchLine: number | undefined,
	cols: number,
	prefix = " ",
): string {
	const styled = query?.trim() ? highlightSearchMatches(line, query) : line;
	const marker = activeMatchLine === lineIdx ? `${YELLOW}${BOLD}▶${RESET}` : prefix;
	return truncateAnsi(`${marker}${styled}`, cols);
}

function extractDiffFilePath(rawLine: string): string {
	const match = rawLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
	return match?.[2] ?? rawLine.slice("diff --git ".length).trim();
}

export function renderSideBySideDiffLines(
	diffText: string,
	cols: number,
	baseLineOffset = 0,
): { readonly lines: string[]; readonly sectionLines: DetailSectionMarker[] } {
	const lines: string[] = [];
	const sectionLines: DetailSectionMarker[] = [];
	const rawLines = diffText.split("\n");

	// Minimum 80 cols for readable two-column split; fall back gracefully on narrow terminals
	if (cols < 80) {
		lines.push(`${YELLOW}${DIM}(Side-by-side diff requires ≥ 80 cols — showing unified diff)${RESET}`);
		for (const raw of rawLines) {
			if (raw.startsWith("diff --git ")) {
				sectionLines.push({ line: baseLineOffset + lines.length, label: extractDiffFilePath(raw) });
			}
			lines.push(colorizeDiffLine(raw));
		}
		return { lines, sectionLines };
	}

	// Layout: [4-char oldNum] [1sp] [leftCode] │ [4-char newNum] [1sp] [rightCode]
	const divider = ` ${FG_BORDER}│${RESET} `;
	const halfW = Math.max(20, Math.floor((cols - 4) / 2));
	const gutterW = 4;
	const codeW = Math.max(10, halfW - gutterW - 2);

	const formatHalf = (
		lineNum: number | undefined,
		marker: string,
		text: string | undefined,
		color: string,
	): string => {
		const numStr = lineNum !== undefined ? String(lineNum).padStart(gutterW, " ") : " ".repeat(gutterW);
		if (text === undefined) {
			return `${FG_MUTED}${numStr}${RESET} ${" ".repeat(codeW + 1)}`;
		}
		const clean = text.replace(/\t/g, "  ");
		const clipped = truncatePlain(clean, codeW);
		const padded = padRight(clipped, codeW);
		return `${FG_MUTED}${numStr}${RESET} ${color}${marker}${padded}${RESET}`;
	};

	let oldLine = 0;
	let newLine = 0;
	let inHunk = false;
	let pendingDel: Array<{ num: number; text: string }> = [];
	let pendingAdd: Array<{ num: number; text: string }> = [];

	const flushPair = () => {
		const count = Math.max(pendingDel.length, pendingAdd.length);
		for (let i = 0; i < count; i++) {
			const d = pendingDel[i];
			const a = pendingAdd[i];
			const left = d ? formatHalf(d.num, "-", d.text, RED) : formatHalf(undefined, " ", undefined, "");
			const right = a ? formatHalf(a.num, "+", a.text, GREEN) : formatHalf(undefined, " ", undefined, "");
			lines.push(`${left}${divider}${right}`);
		}
		pendingDel = [];
		pendingAdd = [];
	};

	for (const raw of rawLines) {
		if (raw.startsWith("diff --git ")) {
			flushPair();
			inHunk = false;
			sectionLines.push({ line: baseLineOffset + lines.length, label: extractDiffFilePath(raw) });
			lines.push(colorizeDiffLine(raw));
			continue;
		}
		if (
			raw.startsWith("index ") ||
			raw.startsWith("new file ") ||
			raw.startsWith("deleted file ") ||
			raw.startsWith("similarity ") ||
			raw.startsWith("rename ") ||
			raw.startsWith("Binary files ") ||
			raw.startsWith("--- ") ||
			raw.startsWith("+++ ")
		) {
			flushPair();
			lines.push(colorizeDiffLine(raw));
			continue;
		}
		if (raw.startsWith("@@ ")) {
			flushPair();
			inHunk = true;
			const hunkMatch = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
			if (hunkMatch) {
				oldLine = Number(hunkMatch[1]);
				newLine = Number(hunkMatch[2]);
			}
			lines.push(colorizeDiffLine(raw));
			continue;
		}
		if (!inHunk) {
			lines.push(colorizeDiffLine(raw));
			continue;
		}
		if (raw.startsWith("-")) {
			pendingDel.push({ num: oldLine++, text: raw.slice(1) });
			continue;
		}
		if (raw.startsWith("+")) {
			pendingAdd.push({ num: newLine++, text: raw.slice(1) });
			continue;
		}
		if (raw.startsWith("\\")) {
			flushPair();
			lines.push(`${DIM}${raw}${RESET}`);
			continue;
		}
		flushPair();
		const body = raw.startsWith(" ") ? raw.slice(1) : raw;
		const left = formatHalf(oldLine++, " ", body, FG_TEXT);
		const right = formatHalf(newLine++, " ", body, FG_TEXT);
		lines.push(`${left}${divider}${right}`);
	}
	flushPair();
	return { lines, sectionLines };
}

export function renderDetailPane(
	row: PrSummaryRow | undefined,
	detail: DetailSnapshot | undefined,
	defaultModel: ModelRef,
	workingSince: ReadonlyMap<ConversationId, number>,
	spin: string,
	now: number,
	tab: DetailTab,
	selectedFindingIdx: number,
	findingScrollOffset: number,
	textScrollOffset: number,
	cols: number,
	height: number,
	setFindingScroll: (next: number) => void,
	setTextScroll?: (next: number) => void,
	changesSubMode: ChangesSubMode = "pr-diff",
	detailNav?: DetailNavState,
): string[] {
	const lines: string[] = [];
	if (!row || !detail) {
		lines.push(` ${DIM}No PR selected.${RESET}`);
		while (lines.length < height) lines.push("");
		return lines;
	}

	const liveActivity = formatLiveActivity(detail.live) ?? row.activity;
	const liveDetail = extractLiveDetail(detail.live) ?? row.activityDetail;
	const isWorkingNow = row.busy || (Boolean(detail.live?.run) && !detail.pendingApproval);
	const prModel = detail.model ?? row.model;
	const isCustomModel =
		prModel && (prModel.provider !== defaultModel.provider || prModel.modelId !== defaultModel.modelId);
	const modelBadge = prModel
		? isCustomModel
			? `  ${MAGENTA}[model: ${prModel.provider}/${prModel.modelId}]${RESET}`
			: `  ${DIM}model:${prModel.modelId}${RESET}`
		: "";
	const prUsage = detail.usage ?? row.usage;
	const costBadge =
		prUsage && prUsage.totalTokens > 0
			? `  ${GREEN}${formatCost(prUsage.totalCost)}${RESET} ${DIM}(${formatTokens(prUsage.totalTokens)} tok)${RESET}`
			: "";

	const ghMergeBadge = formatMergeBadge(
		row.ref.mergeable ?? row.state?.mergeable,
		row.ref.mergeStateStatus ?? row.state?.mergeStateStatus,
		row.ref.reviewDecision ?? row.state?.reviewDecision,
		row.ref.approvedBy ?? row.state?.approvedBy,
	);
	const reviewedMark = (detail.lastReviewedSha ?? row.state?.lastReviewedSha) === row.ref.headSha ? "✓" : "·";
	const draftBadge = row.ref.isDraft ? ` ${YELLOW}[DRAFT]${RESET}` : "";
	const ageBits: string[] = [];
	if (row.ref.createdAt) ageBits.push(`age ${formatAge(row.ref.createdAt, now)}`);
	if (row.ref.updatedAt) ageBits.push(`upd ${formatAge(row.ref.updatedAt, now)}`);
	const ageSuffix = ageBits.length > 0 ? ` | ${ageBits.join(" · ")}` : "";
	lines.push(
		truncateAnsi(
			` ${BOLD}${row.ref.key}${RESET}${draftBadge}: ${row.ref.title}  ${DIM}(@${row.ref.author} | ${row.ref.headRef} -> ${row.ref.baseRef} | sha ${row.ref.headSha.slice(0, 8)}${reviewedMark}${ageSuffix})${RESET}${ghMergeBadge}${modelBadge}${costBadge}`,
			cols,
		),
	);

	const compactTabs = cols < 104;
	const openCount = detail.findings.filter((f) => f.status === "open").length;
	const tab1 =
		tab === "findings"
			? `${BG_PILL_ACTIVE}${FG_TEXT}${BOLD} 1:Findings (${openCount}/${detail.findings.length}) ${RESET}`
			: ` ${FG_MUTED}1:Findings (${openCount}/${detail.findings.length})${RESET} `;
	const tab2Label = detail.pendingApproval
		? detail.pendingApproval.kind === "push"
			? compactTabs
				? "2:Push [!]"
				: "2:Push Approval [!]"
			: compactTabs
				? "2:Approval [!]"
				: "2:Approval Draft [!]"
		: "2:Approval";
	const tab2 =
		tab === "draft"
			? `${BG_PILL_ACTIVE}${FG_TEXT}${BOLD} ${tab2Label} ${RESET}`
			: detail.pendingApproval
				? ` ${YELLOW}${BOLD}${tab2Label}${RESET} `
				: ` ${FG_MUTED}${tab2Label}${RESET} `;
	const tab3Base = compactTabs ? "3:Live" : "3:Transcript & Live";
	const tab3Label = isWorkingNow ? `${tab3Base} [${spin}]` : tab3Base;
	const tab3 =
		tab === "transcript"
			? `${BG_PILL_ACTIVE}${FG_TEXT}${BOLD} ${tab3Label} ${RESET}`
			: isWorkingNow
				? ` ${CYAN}${BOLD}${tab3Label}${RESET} `
				: ` ${FG_MUTED}${tab3Label}${RESET} `;
	const hasUnpushedChanges = Boolean(detail.agentChanges?.hasChanges && detail.agentChanges.source === "worktree");
	const tab4Label = hasUnpushedChanges ? `4:Changes [!]` : `4:Changes`;
	const tab4 =
		tab === "changes"
			? `${BG_PILL_ACTIVE}${FG_TEXT}${BOLD} ${tab4Label} ${RESET}`
			: hasUnpushedChanges
				? ` ${BRIGHT_GREEN}${BOLD}${tab4Label}${RESET} `
				: ` ${FG_MUTED}${tab4Label}${RESET} `;
	const ciOverall = detail.ciStatus?.overall ?? row.ref.ciOverall;
	const tab5Label =
		ciOverall === "fail"
			? `5:CI [FAIL]`
			: ciOverall === "pending"
				? `5:CI [PEND]`
				: ciOverall === "pass"
					? `5:CI [✓]`
					: `5:CI`;
	const tab5 =
		tab === "ci"
			? `${BG_PILL_ACTIVE}${FG_TEXT}${BOLD} ${tab5Label} ${RESET}`
			: ciOverall === "fail"
				? ` ${RED}${BOLD}${tab5Label}${RESET} `
				: ciOverall === "pending"
					? ` ${YELLOW}${tab5Label}${RESET} `
					: ciOverall === "pass"
						? ` ${GREEN}${tab5Label}${RESET} `
						: ` ${FG_MUTED}${tab5Label}${RESET} `;
	const commentTotal = detail.commentsSnapshot?.comments.length ?? row.ref.commentCount;
	const hasUnread = Boolean(row.ref.hasUnreadComments || row.state?.hasUnreadComments);
	const tab6Label = hasUnread
		? `6:Comments [new]`
		: typeof commentTotal === "number" && commentTotal > 0
			? `6:Comments (${commentTotal})`
			: `6:Comments`;
	const tab6 =
		tab === "comments"
			? `${BG_PILL_ACTIVE}${FG_TEXT}${BOLD} ${tab6Label} ${RESET}`
			: hasUnread
				? ` ${MAGENTA}${BOLD}${tab6Label}${RESET} `
				: ` ${FG_MUTED}${tab6Label}${RESET} `;

	const searchChip = detailNav?.searchQuery?.trim()
		? `  ${BG_WARN_TINT}${YELLOW}${BOLD} /${detailNav.searchQuery.trim()} ${RESET}`
		: "";
	lines.push(truncateAnsi(` ${tab1} ${tab2} ${tab3} ${tab4} ${tab5} ${tab6}${searchChip}`, cols));
	lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);

	if (isWorkingNow) {
		const since = row.startedAt ?? workingSince.get(row.ref.conversationId);
		const elapsed = since !== undefined ? ` (${formatElapsed(now - since)})` : "";
		const toolsSummary =
			detail.live?.tools && detail.live.tools.length > 0
				? `  ${FG_MUTED}[${detail.live.tools.map((t) => `${t.name}:${t.status}`).join(", ")}]${RESET}`
				: "";
		const workBanner = padAnsiRight(
			` ${BRIGHT_GREEN}${BOLD}${spin} AGENT WORKING${elapsed}${RESET}  ${CYAN}${liveActivity ?? "working"}${RESET}${toolsSummary}`,
			cols,
		);
		lines.push(`${BG_BANNER}${workBanner.replace(/\x1b\[0m/g, `${RESET}${BG_BANNER}`)}${RESET}`);
		if (liveDetail) {
			lines.push(truncateAnsi(`   ${FG_MUTED}↳ ${liveDetail}${RESET}`, cols));
		}
		lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);
	}

	const contentHeight = Math.max(4, height - lines.length);

	if (tab === "findings") {
		if (detail.summary) {
			const wrappedSummary = wrapText(`Summary: ${detail.summary}`, cols - 2).slice(0, 2);
			for (const s of wrappedSummary) lines.push(` ${DIM}${s}${RESET}`);
			lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);
		}

		const remainingHeight = Math.max(4, height - lines.length);
		if (detail.findings.length === 0) {
			setTextScroll?.(0);
			lines.push(` ${DIM}No structured findings recorded for this PR yet.${RESET}`);
			while (lines.length < height) lines.push("");
			return lines;
		}

		const activeForSizing = detail.findings[selectedFindingIdx];
		const hasConversationOnFinding = Boolean(activeForSizing?.agentResponse || activeForSizing?.userResponse);
		const desiredDetailHeight = hasConversationOnFinding
			? Math.max(8, Math.floor(remainingHeight * 0.62))
			: Math.max(5, Math.floor(remainingHeight * 0.45));
		const minListRows = Math.min(detail.findings.length, 3);
		const detailBoxHeight = Math.max(5, Math.min(desiredDetailHeight, remainingHeight - minListRows - 1));
		const listHeight = Math.max(1, remainingHeight - detailBoxHeight - 1);

		let nextScroll = findingScrollOffset;
		if (selectedFindingIdx < nextScroll) nextScroll = selectedFindingIdx;
		if (selectedFindingIdx >= nextScroll + listHeight) nextScroll = selectedFindingIdx - listHeight + 1;
		nextScroll = Math.max(0, Math.min(nextScroll, Math.max(0, detail.findings.length - listHeight)));
		setFindingScroll(nextScroll);

		const visibleFindings = detail.findings.slice(nextScroll, nextScroll + listHeight);
		for (let i = 0; i < visibleFindings.length; i++) {
			const f = visibleFindings[i]!;
			const isSel = nextScroll + i === selectedFindingIdx;
			const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "-";
			const stColor = f.status === "open" ? FG_TEXT : FG_MUTED;
			const locWidth = cols >= 96 ? 26 : 18;
			const rowBody = `${stColor}${padRight(f.status.toUpperCase(), 9)}${RESET} ${formatSeverity(f.severity)} ${BOLD}${padRight(f.id, 5)}${RESET} ${FG_MUTED}${padRight(truncatePlain(loc, locWidth), locWidth)}${RESET} ${stColor}${isSel ? BOLD : ""}${f.title}${RESET}`;
			lines.push(isSel ? applySelectedRowBg(rowBody, cols) : truncateAnsi(`  ${rowBody}`, cols));
		}
		while (lines.length < height - detailBoxHeight - 1) lines.push("");

		lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);
		const active = detail.findings[selectedFindingIdx];
		if (active) {
			const loc = active.file ? `${active.file}${active.line ? `:${active.line}` : ""}` : "(general)";
			lines.push(
				truncateAnsi(
					` ${formatSeverity(active.severity)} ${BOLD}${active.id}: ${active.title}${RESET}  ${DIM}[${active.status}] ${loc}${RESET}`,
					cols,
				),
			);
			const bodyLines: string[] = [];
			const hasReplyThread = Boolean(active.userResponse || active.agentResponse);
			if (active.userResponse) {
				for (const [idx, w] of wrapText(active.userResponse, cols - 15).entries()) {
					bodyLines.push(
						idx === 0
							? `  ${GREEN}${BOLD}Your reply:${RESET} ${GREEN}${w}${RESET}`
							: `              ${GREEN}${w}${RESET}`,
					);
				}
			}
			if (active.agentResponse) {
				bodyLines.push(`  ${CYAN}${BOLD}Agent reply:${RESET}`);
				bodyLines.push(...renderMarkdownLines(active.agentResponse, cols - 2, { indent: "    " }));
			} else if (active.userResponse && isWorkingNow) {
				bodyLines.push(`  ${CYAN}${BOLD}Agent reply:${RESET} ${CYAN}${spin} Thinking...${RESET}`);
			}
			if (hasReplyThread) {
				bodyLines.push("");
				bodyLines.push(`  ${DIM}${BOLD}Finding details:${RESET}`);
			}
			bodyLines.push(...renderMarkdownLines(active.details, cols - 2, { indent: "  ", dimBase: hasReplyThread }));

			const matchLines = collectMatchLines(bodyLines, detailNav?.searchQuery);
			detailNav?.onLinesMeta?.({ matchLines, sectionLines: [] });

			const availableBodyRows = Math.max(1, detailBoxHeight - 1);
			const needsScroll = bodyLines.length > availableBodyRows;
			const visibleBodyRows = needsScroll ? Math.max(1, availableBodyRows - 1) : availableBodyRows;
			const maxOffset = Math.max(0, bodyLines.length - visibleBodyRows);
			const offset = Math.min(textScrollOffset, maxOffset);
			setTextScroll?.(offset);
			for (let i = 0; i < visibleBodyRows && offset + i < bodyLines.length; i++) {
				const lineIdx = offset + i;
				lines.push(
					applySearchHighlight(bodyLines[lineIdx]!, lineIdx, detailNav?.searchQuery, detailNav?.activeMatchLine, cols, ""),
				);
			}
			if (needsScroll) {
				const end = Math.min(bodyLines.length, offset + visibleBodyRows);
				const moreBelow = bodyLines.length - end;
				const scrollHint =
					moreBelow > 0
						? `  ${DIM}↓ ${moreBelow} more line(s) (${offset + 1}-${end}/${bodyLines.length}) · Space/PgDn or Ctrl+D/U to scroll · [/]: PR · 3:transcript${RESET}`
						: `  ${DIM}↑ end (${offset + 1}-${end}/${bodyLines.length}) · u/PgUp or Ctrl+U to scroll up · [/]: PR · 3:transcript${RESET}`;
				lines.push(truncateAnsi(scrollHint, cols));
			}
		} else {
			detailNav?.onLinesMeta?.({ matchLines: [], sectionLines: [] });
		}
	} else if (tab === "draft") {
		if (!detail.pendingApproval) {
			setTextScroll?.(0);
			detailNav?.onLinesMeta?.({ matchLines: [], sectionLines: [] });
			lines.push(` ${DIM}No review or git push is currently awaiting approval for this PR.${RESET}`);
		} else {
			const a = detail.pendingApproval;
			const isPush = a.kind === "push";
			const approvalBanner = padAnsiRight(
				isPush
					? a.forceWithLease
						? ` ${RED}${BOLD}⚠ FORCE PUSH APPROVAL (--force-with-lease)${RESET}  ${FG_MUTED}origin/${a.headRef ?? row.ref.headRef} · Task ${a.taskId}${a.until ? ` · expires ${new Date(a.until).toLocaleTimeString()}` : ""}${RESET}`
						: ` ${YELLOW}${BOLD}◆ PUSH APPROVAL${RESET}  ${FG_MUTED}origin/${a.headRef ?? row.ref.headRef} · Task ${a.taskId}${a.until ? ` · expires ${new Date(a.until).toLocaleTimeString()}` : ""}${RESET}`
					: ` ${YELLOW}${BOLD}◆ Event: ${a.event}${RESET}  ${FG_MUTED}Task ${a.taskId}${a.until ? ` · expires ${new Date(a.until).toLocaleTimeString()}` : ""}${RESET}`,
				cols,
			);
			const bannerBg = isPush && a.forceWithLease ? BG_ERR_TINT : BG_WARN_TINT;
			lines.push(`${bannerBg}${approvalBanner.replace(/\x1b\[0m/g, `${RESET}${bannerBg}`)}${RESET}`);
			lines.push(
				isPush
					? ` ${GREEN}${BOLD}a${RESET} ${FG_MUTED}approve & git push${RESET}   ${CYAN}${BOLD}e${RESET} ${FG_MUTED}edit commit msg in $EDITOR${RESET}   ${RED}${BOLD}x${RESET} ${FG_MUTED}reject${RESET}   ${CYAN}${BOLD}4/D${RESET} ${FG_MUTED}diff${RESET}`
					: ` ${GREEN}${BOLD}a${RESET} ${FG_MUTED}approve & post${RESET}   ${CYAN}${BOLD}e${RESET} ${FG_MUTED}edit in $EDITOR${RESET}   ${RED}${BOLD}x${RESET} ${FG_MUTED}reject with feedback${RESET}   ${CYAN}${BOLD}y${RESET} ${FG_MUTED}copy${RESET}`,
			);
			lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);
			const inlineCommentLines =
				!isPush && a.inlineComments && a.inlineComments.length > 0
					? [
							"",
							`${BOLD}Inline comments (${a.inlineComments.length}):${RESET}`,
							...a.inlineComments.flatMap((c) =>
								wrapText(`  • ${c.path}:${c.line} — ${c.body.replace(/\s+/g, " ")}`, cols - 3).map((wl) =>
									formatInlineMarkdown(wl),
								),
							),
						]
					: [];
			const extraStatLines: string[] = [];
			const pushSectionLines: DetailSectionMarker[] = [];
			if (isPush) {
				const ac = detail.agentChanges;
				if (!ac) {
					extraStatLines.push("", `${DIM}Loading worktree diff preview... (press 4/D to inspect full diff)${RESET}`);
				} else {
					if (ac.localCommits.length > 0) {
						extraStatLines.push("", `${YELLOW}${BOLD}Local unpushed commits (${ac.localCommits.length}):${RESET}`);
						for (const c of ac.localCommits) {
							extraStatLines.push(`  ${YELLOW}${c.sha.slice(0, 8)}${RESET} ${c.subject}`);
						}
					}
					if (ac.diffStat) {
						extraStatLines.push("", `${BOLD}Changed files in worktree:${RESET}`);
						for (const l of ac.diffStat.split("\n")) {
							extraStatLines.push(`  ${DIM}${l}${RESET}`);
						}
					}
					if (ac.diff.trim().length > 0) {
						const MAX_PREVIEW_LINES = 200;
						const allDiffLines = ac.diff.split("\n");
						const shownDiffLines = allDiffLines.slice(0, MAX_PREVIEW_LINES);
						extraStatLines.push(
							"",
							`${CYAN}${BOLD}Inline push diff preview${RESET}  ${DIM}({/}: jump file · 4/D: full Changes tab)${RESET}`,
							`${FG_BORDER}${"─".repeat(Math.min(72, cols - 2))}${RESET}`,
						);
						for (const rawDiffLine of shownDiffLines) {
							if (rawDiffLine.startsWith("diff --git ")) {
								pushSectionLines.push({
									line: extraStatLines.length,
									label: extractDiffFilePath(rawDiffLine),
								});
							}
							extraStatLines.push(`  ${colorizeDiffLine(rawDiffLine)}`);
						}
						if (allDiffLines.length > MAX_PREVIEW_LINES) {
							extraStatLines.push(
								`  ${YELLOW}${DIM}... (+${allDiffLines.length - MAX_PREVIEW_LINES} more diff lines — press 4 or D to view full diff)${RESET}`,
							);
						}
					}
				}
			}
			const mdBodyLines = renderMarkdownLines(a.body, cols - 3, { indent: "  " });
			const baseOffset = mdBodyLines.length + inlineCommentLines.length;
			const adjustedSections: DetailSectionMarker[] = pushSectionLines.map((s) => ({
				line: baseOffset + s.line,
				label: s.label,
			}));
			const bodyLines = [...mdBodyLines, ...inlineCommentLines, ...extraStatLines];
			const matchLines = collectMatchLines(bodyLines, detailNav?.searchQuery);
			detailNav?.onLinesMeta?.({ matchLines, sectionLines: adjustedSections });
			const viewportRows = Math.max(1, contentHeight - 3);
			const maxOffset = Math.max(0, bodyLines.length - viewportRows);
			const offset = Math.min(textScrollOffset, maxOffset);
			setTextScroll?.(offset);
			for (let i = 0; i < viewportRows && offset + i < bodyLines.length; i++) {
				const lineIdx = offset + i;
				lines.push(
					applySearchHighlight(bodyLines[lineIdx]!, lineIdx, detailNav?.searchQuery, detailNav?.activeMatchLine, cols, ""),
				);
			}
		}
	} else if (tab === "changes") {
		const changes = detail.agentChanges;
		const prDiff = detail.prDiff;
		const sectionLines: DetailSectionMarker[] = [];
		const diffLayout = detailNav?.diffLayout ?? "unified";
		const prPill =
			changesSubMode === "pr-diff" ? `${BG_PILL_ACTIVE}${FG_TEXT}${BOLD} PR Diff ${RESET}` : `${FG_MUTED}PR Diff${RESET}`;
		const agentCountBadge = changes?.hasChanges ? ` ${BRIGHT_GREEN}●${RESET}` : "";
		const agentPill =
			changesSubMode === "agent-edits"
				? `${BG_PILL_ACTIVE}${FG_TEXT}${BOLD} Agent Edits ${RESET}${agentCountBadge}`
				: `${FG_MUTED}Agent Edits${RESET}${agentCountBadge}`;
		const layoutPill =
			diffLayout === "side-by-side"
				? `${BG_PILL_ACTIVE}${CYAN}${BOLD} Side-by-Side ${RESET}`
				: `${FG_MUTED}Unified${RESET}`;
		const diffLines: string[] = [
			`${prPill}  ${agentPill}  ${FG_BORDER}│${RESET}  ${layoutPill}   ${DIM}('v': PR/agent · 'w': split/unified · {/}: file · '/': search)${RESET}`,
		];

		const appendFormattedDiff = (rawDiff: string) => {
			if (diffLayout === "side-by-side") {
				const rendered = renderSideBySideDiffLines(rawDiff, Math.max(20, cols - 2), diffLines.length);
				diffLines.push(...rendered.lines);
				sectionLines.push(...rendered.sectionLines);
				return;
			}
			for (const rawLine of rawDiff.split("\n")) {
				if (rawLine.startsWith("diff --git ")) {
					sectionLines.push({ line: diffLines.length, label: extractDiffFilePath(rawLine) });
				}
				diffLines.push(colorizeDiffLine(rawLine));
			}
		};

		if (changesSubMode === "pr-diff") {
			if (!prDiff) {
				diffLines.push(`${DIM}Loading PR diff (${row.ref.baseRef}...${row.ref.headSha.slice(0, 8)})...${RESET}`);
			} else {
				const truncBadge = prDiff.truncated ? `  ${YELLOW}[truncated]${RESET}` : "";
				diffLines.push(
					`${CYAN}${BOLD}PR DIFF${RESET}  ${DIM}${prDiff.range}${RESET}${truncBadge}`,
				);
				if (prDiff.commits) {
					const commitLines = prDiff.commits.split("\n").filter(Boolean);
					diffLines.push(`${YELLOW}${BOLD}Commits (${commitLines.length}):${RESET}`);
					for (const cl of commitLines.slice(0, 12)) {
						diffLines.push(`  ${DIM}${cl}${RESET}`);
					}
					if (commitLines.length > 12) {
						diffLines.push(`  ${DIM}... +${commitLines.length - 12} more commit(s)${RESET}`);
					}
				}
				if (prDiff.changedFiles) {
					diffLines.push(`${BOLD}Changed files:${RESET}`);
					for (const stLine of prDiff.changedFiles.split("\n")) {
						diffLines.push(`  ${DIM}${stLine}${RESET}`);
					}
				}
				if (prDiff.excludedFiles && prDiff.excludedFiles.length > 0) {
					diffLines.push(
						`${YELLOW}Omitted lockfiles/generated (${prDiff.excludedFiles.length}):${RESET} ${DIM}${prDiff.excludedFiles.join(", ")}${RESET}`,
					);
				}
				if (prDiff.diff.trim().length > 0) {
					diffLines.push(`${DIM}${"─".repeat(Math.min(60, cols - 2))}${RESET}`);
					appendFormattedDiff(prDiff.diff);
				} else if (!row.ref.worktreePath) {
					diffLines.push(`${DIM}No local worktree yet (queued PR). Press 'r' to start review and checkout worktree.${RESET}`);
				} else {
					diffLines.push(`${DIM}No diff hunks to display.${RESET}`);
				}
			}
		} else if (!changes) {
			diffLines.push(`${DIM}Loading worktree changes...${RESET}`);
		} else {
			const badge =
				changes.source === "worktree"
					? `${BRIGHT_GREEN}${BOLD}UNPUSHED AGENT CHANGES${RESET}`
					: changes.source === "pushed_commit"
						? `${CYAN}${BOLD}LATEST AGENT-PUSHED COMMIT${RESET}`
						: `${DIM}NO AGENT CHANGES${RESET}`;
			diffLines.push(`${badge}  ${DIM}worktree: ${changes.worktreePath}${RESET}`);
			if (changes.note) diffLines.push(`${DIM}${changes.note}${RESET}`);
			if (changes.localCommits.length > 0) {
				diffLines.push(`${YELLOW}${BOLD}Local unpushed commits (${changes.localCommits.length}):${RESET}`);
				for (const c of changes.localCommits) {
					diffLines.push(`  ${YELLOW}${c.sha.slice(0, 8)}${RESET} ${c.subject}`);
				}
			}
			if (changes.diffStat) {
				diffLines.push(`${BOLD}Summary:${RESET}`);
				for (const stLine of changes.diffStat.split("\n")) {
					diffLines.push(`  ${DIM}${stLine}${RESET}`);
				}
			}
			if (changes.hasChanges && changes.diff.trim().length > 0) {
				diffLines.push(`${DIM}${"─".repeat(Math.min(50, cols - 2))}${RESET}`);
				appendFormattedDiff(changes.diff);
			} else if (!changes.note) {
				diffLines.push(`${DIM}Working tree matches PR HEAD (${row.ref.headSha.slice(0, 8)}).${RESET}`);
			}
		}
		const matchLines = collectMatchLines(diffLines, detailNav?.searchQuery);
		detailNav?.onLinesMeta?.({ matchLines, sectionLines });
		const maxOffset = Math.max(0, diffLines.length - contentHeight);
		const offset = Math.min(textScrollOffset, maxOffset);
		setTextScroll?.(offset);
		for (let i = 0; i < contentHeight && offset + i < diffLines.length; i++) {
			const lineIdx = offset + i;
			lines.push(
				applySearchHighlight(diffLines[lineIdx]!, lineIdx, detailNav?.searchQuery, detailNav?.activeMatchLine, cols, " "),
			);
		}
	} else if (tab === "ci") {
		const ci = detail.ciStatus;
		const ciLines: string[] = [];
		const sectionLines: DetailSectionMarker[] = [];
		if (!ci) {
			ciLines.push(`${DIM}No detailed CI checks loaded yet. Press ${BOLD}i${RESET}${DIM} to fetch checks & failure logs.${RESET}`);
			if (row.ref.ciOverall === "fail" && row.ref.ciFailedNames?.length) {
				ciLines.push(`${RED}Failing checks from last poll: ${row.ref.ciFailedNames.join(", ")}${RESET}`);
			}
		} else {
			const fetchedStr = new Date(ci.fetchedAt).toLocaleTimeString();
			const overallBadge =
				ci.overall === "fail"
					? `${RED}${BOLD}✗ CI FAILING (${ci.failed} failed / ${ci.passed} passed / ${ci.pending} pending)${RESET}`
					: ci.overall === "pending"
						? `${YELLOW}${BOLD}⋯ CI PENDING (${ci.pending} running / ${ci.passed} passed)${RESET}`
						: ci.overall === "pass"
							? `${GREEN}${BOLD}✓ CI PASSING (${ci.passed}/${ci.total})${RESET}`
							: `${DIM}CI: ${ci.overall} (${ci.total} checks)${RESET}`;
			ciLines.push(`${overallBadge}  ${DIM}fetched ${fetchedStr}${RESET}`);
			ciLines.push(
				ci.failed > 0
					? `${DIM}'i': refresh   ${YELLOW}${BOLD}'R'${RESET}${DIM}: re-run failed   ${CYAN}${BOLD}'w'${RESET}${DIM}: fix CI   {/}: prev/next check   '/': search   PgUp/PgDn: scroll${RESET}`
					: `${DIM}'i': refresh   {/}: prev/next check   '/': search${RESET}`,
			);
			if (ci.error) ciLines.push(`${YELLOW}${ci.error}${RESET}`);
			ciLines.push(`${DIM}${"─".repeat(Math.min(60, cols - 2))}${RESET}`);

			if (ci.checks.length === 0) {
				ciLines.push(`${DIM}No CI checks reported on this PR.${RESET}`);
			} else {
				for (const check of ci.checks) {
					sectionLines.push({ line: ciLines.length, label: check.name });
					const icon =
						check.bucket === "fail"
							? `${RED}${BOLD}✗ FAIL${RESET}`
							: check.bucket === "pass"
								? `${GREEN}✓ PASS${RESET}`
								: check.bucket === "pending"
									? `${YELLOW}⋯ PEND${RESET}`
									: check.bucket === "cancel"
										? `${YELLOW}⊘ CANC${RESET}`
										: `${DIM}· ${check.bucket.toUpperCase()}${RESET}`;
					const wf = check.workflow ? ` ${DIM}(${check.workflow})${RESET}` : "";
					ciLines.push(`${icon}  ${BOLD}${check.name}${RESET}${wf}`);
					if (check.bucket === "fail") {
						if (check.description) ciLines.push(`  ${YELLOW}${check.description}${RESET}`);
						if (check.link) ciLines.push(`  ${DIM}${check.link}${RESET}`);
						if (check.failureLog) {
							ciLines.push(`  ${RED}${BOLD}Failure log:${RESET}`);
							for (const logLine of check.failureLog.split("\n")) {
								for (const w of wrapText(logLine, cols - 6)) {
									ciLines.push(`    ${colorizeCiLogLine(w)}`);
								}
							}
						} else {
							ciLines.push(`  ${DIM}(No log lines returned — press 'o' to open PR/check in browser)${RESET}`);
						}
						ciLines.push("");
					} else if (check.description) {
						ciLines.push(`  ${DIM}${check.description}${RESET}`);
					}
				}
			}
		}
		const matchLines = collectMatchLines(ciLines, detailNav?.searchQuery);
		detailNav?.onLinesMeta?.({ matchLines, sectionLines });
		const maxOffset = Math.max(0, ciLines.length - contentHeight);
		const offset = Math.min(textScrollOffset, maxOffset);
		setTextScroll?.(offset);
		for (let i = 0; i < contentHeight && offset + i < ciLines.length; i++) {
			const lineIdx = offset + i;
			lines.push(
				applySearchHighlight(ciLines[lineIdx]!, lineIdx, detailNav?.searchQuery, detailNav?.activeMatchLine, cols, " "),
			);
		}
	} else if (tab === "transcript") {
		const streamLines: string[] = [];
		const sectionLines: DetailSectionMarker[] = [];
		const live = detail.live;
		if (!isWorkingNow) {
			if (detail.pendingApproval) {
				streamLines.push(`${YELLOW}${BOLD}Paused awaiting human approval (${detail.pendingApproval.kind}).${RESET}`);
			} else {
				streamLines.push(`${DIM}Conversation idle.${RESET}`);
			}
		}
		if (live?.generation?.retry) {
			streamLines.push(
				`${YELLOW}Retrying (attempt ${live.generation.attempt}): ${live.generation.retry.error.replace(/\s+/g, " ")}${RESET}`,
			);
		}
		if (live?.tools && live.tools.length > 0) {
			streamLines.push(`${BOLD}Active Tools:${RESET}`);
			for (const tool of live.tools) {
				const stColor =
					tool.status === "running"
						? CYAN
						: tool.status === "sleeping" || tool.status === "waiting"
							? YELLOW
							: tool.status === "done"
								? GREEN
								: DIM;
				const prefix = tool.status === "running" ? `${spin} ` : "  ";
				streamLines.push(`  ${stColor}${prefix}${BOLD}${tool.name}${RESET} ${stColor}[${tool.status}]${RESET}`);
				if (tool.output) {
					const outLines = tool.output
						.split("\n")
						.map((l) => l.trimEnd())
						.filter((l) => l.trim().length > 0)
						.slice(-6);
					for (const ol of outLines) {
						for (const w of wrapText(ol, cols - 8)) {
							streamLines.push(`    ${DIM}│ ${w}${RESET}`);
						}
					}
				}
			}
		}
		const partial = live?.generation?.message as AssistantMessage | undefined;
		if (partial && Array.isArray(partial.content)) {
			const thinkingParts: string[] = [];
			for (const block of partial.content) {
				if (block && typeof block === "object" && block.type === "thinking" && "thinking" in block) {
					const t = String((block as { thinking: string }).thinking).trim();
					if (t) thinkingParts.push(t);
				}
			}
			if (thinkingParts.length > 0) {
				const thinkingWrapped = wrapText(thinkingParts.join("\n"), cols - 4).slice(-8);
				streamLines.push(`${MAGENTA}${DIM}Thinking:${RESET}`);
				for (const w of thinkingWrapped) streamLines.push(`  ${DIM}${w}${RESET}`);
			}
		}
		const partialText = partial ? extractAssistantText(partial) : "";
		if (partialText) {
			streamLines.push(`${CYAN}${BOLD}Streaming:${RESET}`);
			streamLines.push(...renderMarkdownLines(partialText, cols - 3, { indent: "  " }));
		}
		if (live?.runFailure) {
			streamLines.push(`${RED}Last run failure: ${live.runFailure.reason} ${live.runFailure.detail ?? ""}${RESET}`);
		}

		streamLines.push(
			`${DIM}── Recent activity (newest first · ${detail.recentMessages.length} items) ${"─".repeat(Math.max(4, cols - 50))}${RESET}`,
		);
		const newestFirst = [...detail.recentMessages].reverse();
		if (newestFirst.length === 0) streamLines.push(`${DIM}No transcript entries yet.${RESET}`);
		for (const msg of newestFirst) {
			const ts = msg.timestamp ? ` ${DIM}${new Date(msg.timestamp).toLocaleTimeString()}${RESET}` : "";
			if (msg.role === "tool") {
				const dur = msg.durationMs !== undefined ? ` ${DIM}(${msg.durationMs}ms)${RESET}` : "";
				if (msg.isError) {
					streamLines.push(`${RED}${BOLD}✗ ${msg.toolName ?? "tool"}${RESET}${dur}${ts}`);
					for (const w of wrapText(msg.text, cols - 5)) streamLines.push(`   ${RED}${w}${RESET}`);
				} else {
					const firstPreview = msg.text.replace(/\s+/g, " ");
					streamLines.push(`${GREEN}✓${RESET} ${DIM}${msg.toolName ?? "tool"}${dur}${ts}:${RESET} ${DIM}${firstPreview}${RESET}`);
				}
			} else if (msg.role === "user") {
				sectionLines.push({ line: streamLines.length, label: `you: ${truncatePlain(msg.text.replace(/\s+/g, " "), 36)}` });
				streamLines.push(`${BLUE}${BOLD}you:${RESET}${ts}`);
				for (const w of wrapText(msg.text, cols - 4)) streamLines.push(`  ${w}`);
			} else {
				sectionLines.push({ line: streamLines.length, label: `agent: ${truncatePlain(msg.text.replace(/\s+/g, " "), 36)}` });
				streamLines.push(`${GREEN}${BOLD}agent:${RESET}${ts}`);
				for (const rawLine of msg.text.split("\n")) {
					if (rawLine.startsWith("→ ")) streamLines.push(`  ${CYAN}${rawLine}${RESET}`);
					else streamLines.push(...renderMarkdownLines(rawLine, cols - 3, { indent: "  " }));
				}
			}
			streamLines.push("");
		}
		const matchLines = collectMatchLines(streamLines, detailNav?.searchQuery);
		detailNav?.onLinesMeta?.({ matchLines, sectionLines });
		const maxOffset = Math.max(0, streamLines.length - contentHeight);
		const offset = Math.min(textScrollOffset, maxOffset);
		setTextScroll?.(offset);
		for (let i = 0; i < contentHeight && offset + i < streamLines.length; i++) {
			const lineIdx = offset + i;
			lines.push(
				applySearchHighlight(streamLines[lineIdx]!, lineIdx, detailNav?.searchQuery, detailNav?.activeMatchLine, cols, " "),
			);
		}
	} else if (tab === "comments") {
		const snap = detail.commentsSnapshot;
		const commentLines: string[] = [];
		const sectionLines: DetailSectionMarker[] = [];
		if (!snap) {
			commentLines.push(`${DIM}Loading GitHub PR comments & review threads... (press '6' to refresh)${RESET}`);
		} else {
			const fetchedTs = new Date(snap.fetchedAt).toLocaleTimeString();
			const unresolvedThreads = new Set(
				snap.comments.filter((c) => c.threadId && !c.isResolved).map((c) => c.threadId),
			).size;
			const resolvedThreads = new Set(
				snap.comments.filter((c) => c.threadId && c.isResolved).map((c) => c.threadId),
			).size;
			const threadSummary =
				unresolvedThreads > 0 || resolvedThreads > 0
					? ` · ${unresolvedThreads} open / ${resolvedThreads} resolved thread(s)`
					: "";
			commentLines.push(
				`${BOLD}GitHub PR Comments & Reviews${RESET}  ${DIM}(${snap.comments.length} item(s)${threadSummary} · fetched ${fetchedTs})${RESET}`,
			);
			commentLines.push(
				`${DIM}  ↑/↓:select  w:address w/ agent  R:reply on GH  d:resolve/unresolve  D:diff  O:editor  6:refresh${RESET}`,
			);
			if (snap.error) {
				commentLines.push(`${RED}${snap.error}${RESET}`);
			}
			commentLines.push(`${FG_BORDER}${"─".repeat(Math.min(80, cols - 2))}${RESET}`);
			if (snap.comments.length === 0) {
				commentLines.push(`${DIM}No comments or reviews on this PR yet.${RESET}`);
			} else {
				const selectedIdx = Math.max(
					0,
					Math.min(detailNav?.selectedCommentIndex ?? 0, snap.comments.length - 1),
				);
				for (let idx = 0; idx < snap.comments.length; idx++) {
					const entry = snap.comments[idx]!;
					const isSelected = idx === selectedIdx;
					sectionLines.push({
						line: commentLines.length,
						label: `@${entry.author}${entry.path ? ` (${entry.path})` : ""}`,
					});
					const ts = entry.createdAt ? ` ${DIM}${new Date(entry.createdAt).toLocaleString()}${RESET}` : "";
					const statusTags: string[] = [];
					if (entry.isResolved) {
						statusTags.push(`${BRIGHT_GREEN}[✓ RESOLVED]${RESET}`);
					} else if (entry.threadId) {
						statusTags.push(`${YELLOW}[OPEN]${RESET}`);
					}
					if (entry.isOutdated) {
						statusTags.push(`${DIM}[OUTDATED]${RESET}`);
					}
					const statusSuffix = statusTags.length > 0 ? ` ${statusTags.join(" ")}` : "";
					let headerLine: string;
					if (entry.kind === "review") {
						const stateColor =
							entry.state === "APPROVED"
								? GREEN
								: entry.state === "CHANGES_REQUESTED"
									? RED
									: YELLOW;
						headerLine = `${stateColor}${BOLD}[${entry.state ?? "REVIEW"}]${RESET} ${CYAN}@${entry.author}${RESET}${statusSuffix}${ts}`;
					} else if (entry.kind === "review_comment") {
						const loc = entry.path ? `${entry.path}${entry.line ? `:${entry.line}` : ""}` : "inline";
						const replyTag = entry.inReplyToId ? ` ${DIM}(reply)${RESET}` : "";
						headerLine = `${MAGENTA}${BOLD}[INLINE]${RESET} ${CYAN}@${entry.author}${RESET} ${YELLOW}${loc}${RESET}${replyTag}${statusSuffix}${ts}`;
					} else {
						headerLine = `${BLUE}${BOLD}[COMMENT]${RESET} ${CYAN}@${entry.author}${RESET}${statusSuffix}${ts}`;
					}
					commentLines.push(
						isSelected ? applySelectedRowBg(headerLine, Math.max(20, cols - 2)) : `  ${headerLine}`,
					);
					commentLines.push(
						...renderMarkdownLines(entry.body, cols - 4, {
							indent: isSelected ? "  │ " : "    ",
							dimBase: Boolean(entry.isResolved),
						}),
					);
					commentLines.push("");
				}
			}
		}
		const matchLines = collectMatchLines(commentLines, detailNav?.searchQuery);
		detailNav?.onLinesMeta?.({ matchLines, sectionLines });
		const maxOffset = Math.max(0, commentLines.length - contentHeight);
		const offset = Math.min(textScrollOffset, maxOffset);
		setTextScroll?.(offset);
		for (let i = 0; i < contentHeight && offset + i < commentLines.length; i++) {
			const lineIdx = offset + i;
			lines.push(
				applySearchHighlight(commentLines[lineIdx]!, lineIdx, detailNav?.searchQuery, detailNav?.activeMatchLine, cols, " "),
			);
		}
	}

	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}
