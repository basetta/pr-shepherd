import type { ConversationId, ModelRef } from "@earendil-works/pi-durable";
import { extractLiveDetail, formatLiveActivity, type PrSummaryRow } from "../../shepherd.ts";
import {
	BOLD,
	BRIGHT_GREEN,
	CYAN,
	colorizeDiffLine,
	DIM,
	formatAge,
	formatCost,
	formatElapsed,
	formatMergeBadge,
	formatSeverity,
	formatTokens,
	GREEN,
	MAGENTA,
	padRight,
	RED,
	RESET,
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
import { appendDiffBlock } from "../widgets/diff-view.ts";
import { findingLocation } from "../widgets/findings-list.ts";
import { renderSearchableWindow } from "../widgets/search-jump.ts";
import { buildCiTabLines, buildCommentsTabLines, buildTranscriptTabLines } from "./detail-tabs.ts";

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

	const windowFor = (
		bodyLines: readonly string[],
		sectionLines: readonly DetailSectionMarker[],
		viewportRows: number,
		prefix: string,
	) =>
		renderSearchableWindow({
			lines: bodyLines,
			sectionLines,
			viewportRows,
			scrollOffset: textScrollOffset,
			cols,
			searchQuery: detailNav?.searchQuery,
			activeMatchLine: detailNav?.activeMatchLine,
			prefix,
			onLinesMeta: detailNav?.onLinesMeta,
			setScrollOffset: setTextScroll,
		});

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
			const loc = findingLocation(f, "-");
			const stColor = f.status === "open" ? FG_TEXT : FG_MUTED;
			const locWidth = cols >= 96 ? 26 : 18;
			const rowBody = `${stColor}${padRight(f.status.toUpperCase(), 9)}${RESET} ${formatSeverity(f.severity)} ${BOLD}${padRight(f.id, 5)}${RESET} ${FG_MUTED}${padRight(truncatePlain(loc, locWidth), locWidth)}${RESET} ${stColor}${isSel ? BOLD : ""}${f.title}${RESET}`;
			lines.push(isSel ? applySelectedRowBg(rowBody, cols) : truncateAnsi(`  ${rowBody}`, cols));
		}
		while (lines.length < height - detailBoxHeight - 1) lines.push("");

		lines.push(`${FG_BORDER}${"─".repeat(cols)}${RESET}`);
		const active = detail.findings[selectedFindingIdx];
		if (active) {
			const loc = findingLocation(active, "(general)");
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

			const availableBodyRows = Math.max(1, detailBoxHeight - 1);
			const needsScroll = bodyLines.length > availableBodyRows;
			const visibleBodyRows = needsScroll ? Math.max(1, availableBodyRows - 1) : availableBodyRows;
			const { rows: visibleBody, offset } = windowFor(bodyLines, [], visibleBodyRows, "");
			lines.push(...visibleBody);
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
						appendDiffBlock(extraStatLines, pushSectionLines, shownDiffLines.join("\n"), {
							formatUnifiedLine: (rawDiffLine) => `  ${colorizeDiffLine(rawDiffLine)}`,
							splitPattern: "\n",
						});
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
			const viewportRows = Math.max(1, contentHeight - 3);
			lines.push(...windowFor(bodyLines, adjustedSections, viewportRows, "").rows);
		}
	} else if (tab === "changes") {
		const changes = detail.agentChanges;
		const prDiff = detail.prDiff;
		const sectionLines: DetailSectionMarker[] = [];
		const diffLayout = detailNav?.diffLayout ?? "unified";
		const prPill =
			changesSubMode === "pr-diff"
				? `${BG_PILL_ACTIVE}${FG_TEXT}${BOLD} PR Diff ${RESET}`
				: `${FG_MUTED}PR Diff${RESET}`;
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

		const appendFormattedDiff = (rawDiff: string) =>
			appendDiffBlock(diffLines, sectionLines, rawDiff, {
				sideBySide: diffLayout === "side-by-side" ? { cols: Math.max(20, cols - 2), indent: "" } : undefined,
				formatUnifiedLine: colorizeDiffLine,
				splitPattern: "\n",
			});

		if (changesSubMode === "pr-diff") {
			if (!prDiff) {
				diffLines.push(`${DIM}Loading PR diff (${row.ref.baseRef}...${row.ref.headSha.slice(0, 8)})...${RESET}`);
			} else {
				const truncBadge = prDiff.truncated ? `  ${YELLOW}[truncated]${RESET}` : "";
				diffLines.push(`${CYAN}${BOLD}PR DIFF${RESET}  ${DIM}${prDiff.range}${RESET}${truncBadge}`);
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
					diffLines.push(
						`${DIM}No local worktree yet (queued PR). Press 'r' to start review and checkout worktree.${RESET}`,
					);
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
		lines.push(...windowFor(diffLines, sectionLines, contentHeight, " ").rows);
	} else if (tab === "ci") {
		const built = buildCiTabLines(row, detail, cols);
		lines.push(...windowFor(built.lines, built.sectionLines, contentHeight, " ").rows);
	} else if (tab === "transcript") {
		const built = buildTranscriptTabLines(detail, isWorkingNow, spin, cols);
		lines.push(...windowFor(built.lines, built.sectionLines, contentHeight, " ").rows);
	} else if (tab === "comments") {
		const built = buildCommentsTabLines(detail, detailNav, cols);
		lines.push(...windowFor(built.lines, built.sectionLines, contentHeight, " ").rows);
	}

	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}
