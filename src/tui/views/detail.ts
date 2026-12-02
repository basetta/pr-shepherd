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
	INVERSE,
	MAGENTA,
	padRight,
	RED,
	RESET,
	truncateAnsi,
	truncatePlain,
	wrapText,
	YELLOW,
} from "../ansi.ts";
import type { ChangesSubMode, DetailSnapshot, DetailTab } from "../types.ts";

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

	const openCount = detail.findings.filter((f) => f.status === "open").length;
	const tab1 =
		tab === "findings"
			? `${INVERSE}${BOLD} 1:Findings (${openCount}/${detail.findings.length}) ${RESET}`
			: ` ${DIM}1:Findings (${openCount}/${detail.findings.length})${RESET} `;
	const tab2Label = detail.pendingApproval
		? detail.pendingApproval.kind === "push"
			? `2:Push Approval [!]`
			: `2:Approval Draft [!]`
		: `2:Approval`;
	const tab2 =
		tab === "draft"
			? `${INVERSE}${BOLD} ${tab2Label} ${RESET}`
			: detail.pendingApproval
				? ` ${YELLOW}${tab2Label}${RESET} `
				: ` ${DIM}${tab2Label}${RESET} `;
	const tab3Label = isWorkingNow ? `3:Transcript & Live [${spin}]` : `3:Transcript & Live`;
	const tab3 =
		tab === "transcript"
			? `${INVERSE}${BOLD} ${tab3Label} ${RESET}`
			: isWorkingNow
				? ` ${CYAN}${BOLD}${tab3Label}${RESET} `
				: ` ${DIM}${tab3Label}${RESET} `;
	const hasUnpushedChanges = Boolean(detail.agentChanges?.hasChanges && detail.agentChanges.source === "worktree");
	const tab4Label = hasUnpushedChanges ? `4:Changes [!]` : `4:Changes`;
	const tab4 =
		tab === "changes"
			? `${INVERSE}${BOLD} ${tab4Label} ${RESET}`
			: hasUnpushedChanges
				? ` ${BRIGHT_GREEN}${BOLD}${tab4Label}${RESET} `
				: ` ${DIM}${tab4Label}${RESET} `;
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
			? `${INVERSE}${BOLD} ${tab5Label} ${RESET}`
			: ciOverall === "fail"
				? ` ${RED}${BOLD}${tab5Label}${RESET} `
				: ciOverall === "pending"
					? ` ${YELLOW}${tab5Label}${RESET} `
					: ciOverall === "pass"
						? ` ${GREEN}${tab5Label}${RESET} `
						: ` ${DIM}${tab5Label}${RESET} `;
	const commentTotal = detail.commentsSnapshot?.comments.length ?? row.ref.commentCount;
	const hasUnread = Boolean(row.ref.hasUnreadComments || row.state?.hasUnreadComments);
	const tab6Label = hasUnread
		? `6:Comments [new]`
		: typeof commentTotal === "number" && commentTotal > 0
			? `6:Comments (${commentTotal})`
			: `6:Comments`;
	const tab6 =
		tab === "comments"
			? `${INVERSE}${BOLD} ${tab6Label} ${RESET}`
			: hasUnread
				? ` ${MAGENTA}${BOLD}${tab6Label}${RESET} `
				: ` ${DIM}${tab6Label}${RESET} `;

	lines.push(truncateAnsi(` ${tab1} ${tab2} ${tab3} ${tab4} ${tab5} ${tab6}`, cols));
	lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);

	if (isWorkingNow) {
		const since = row.startedAt ?? workingSince.get(row.ref.conversationId);
		const elapsed = since !== undefined ? ` (${formatElapsed(now - since)})` : "";
		const toolsSummary =
			detail.live?.tools && detail.live.tools.length > 0
				? `  ${DIM}[${detail.live.tools.map((t) => `${t.name}:${t.status}`).join(", ")}]${RESET}`
				: "";
		lines.push(
			truncateAnsi(
				` ${BRIGHT_GREEN}${BOLD}${spin} AGENT WORKING${elapsed}${RESET}  ${CYAN}${liveActivity ?? "working"}${RESET}${toolsSummary}`,
				cols,
			),
		);
		if (liveDetail) {
			lines.push(truncateAnsi(`   ${DIM}↳ ${liveDetail}${RESET}`, cols));
		}
		lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);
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
			const rawLine = `${isSel ? "▸ " : "  "}${padRight(f.status.toUpperCase(), 9)} ${padRight(f.severity.toUpperCase(), 8)} ${padRight(f.id, 6)} ${padRight(truncatePlain(loc, 26), 26)} ${f.title}`;
			if (isSel) {
				lines.push(`${INVERSE}${BOLD}${truncatePlain(rawLine, cols)}${RESET}`);
			} else {
				const stColor = f.status === "open" ? "" : DIM;
				lines.push(
					truncateAnsi(
						`  ${stColor}${padRight(f.status.toUpperCase(), 9)} ${formatSeverity(f.severity)} ${padRight(f.id, 6)} ${DIM}${padRight(truncatePlain(loc, 26), 26)}${RESET} ${stColor}${f.title}${RESET}`,
						cols,
					),
				);
			}
		}
		while (lines.length < height - detailBoxHeight - 1) lines.push("");

		lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);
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
				for (const rawLine of active.agentResponse.split("\n")) {
					if (rawLine.trim().length === 0) {
						bodyLines.push("");
						continue;
					}
					for (const w of wrapText(rawLine, cols - 5)) {
						bodyLines.push(`    ${w}`);
					}
				}
			} else if (active.userResponse && isWorkingNow) {
				bodyLines.push(`  ${CYAN}${BOLD}Agent reply:${RESET} ${CYAN}${spin} Thinking...${RESET}`);
			}
			if (hasReplyThread) {
				bodyLines.push("");
				bodyLines.push(`  ${DIM}${BOLD}Finding details:${RESET}`);
			}
			for (const rawLine of active.details.split("\n")) {
				for (const w of wrapText(rawLine, cols - 3)) {
					bodyLines.push(hasReplyThread ? `  ${DIM}${w}${RESET}` : `  ${w}`);
				}
			}

			const availableBodyRows = Math.max(1, detailBoxHeight - 1);
			const needsScroll = bodyLines.length > availableBodyRows;
			const visibleBodyRows = needsScroll ? Math.max(1, availableBodyRows - 1) : availableBodyRows;
			const maxOffset = Math.max(0, bodyLines.length - visibleBodyRows);
			const offset = Math.min(textScrollOffset, maxOffset);
			setTextScroll?.(offset);
			for (const line of bodyLines.slice(offset, offset + visibleBodyRows)) {
				lines.push(truncateAnsi(line, cols));
			}
			if (needsScroll) {
				const end = Math.min(bodyLines.length, offset + visibleBodyRows);
				const moreBelow = bodyLines.length - end;
				const scrollHint =
					moreBelow > 0
						? `  ${DIM}↓ ${moreBelow} more line(s) (${offset + 1}-${end}/${bodyLines.length}) · Space/PgDn or [ / ] to scroll · 3:transcript${RESET}`
						: `  ${DIM}↑ end (${offset + 1}-${end}/${bodyLines.length}) · u/PgUp or [ / ] to scroll up · 3:transcript${RESET}`;
				lines.push(truncateAnsi(scrollHint, cols));
			}
		}
	} else if (tab === "draft") {
		if (!detail.pendingApproval) {
			setTextScroll?.(0);
			lines.push(` ${DIM}No review or git push is currently awaiting approval for this PR.${RESET}`);
		} else {
			const a = detail.pendingApproval;
			const isPush = a.kind === "push";
			lines.push(
				truncateAnsi(
					isPush
						? a.forceWithLease
							? ` ${RED}${BOLD}FORCE PUSH APPROVAL (--force-with-lease)${RESET}  ${DIM}Branch: origin/${a.headRef ?? row.ref.headRef} | Task ${a.taskId}${a.until ? ` | expires ${new Date(a.until).toLocaleTimeString()}` : ""}${RESET}`
							: ` ${YELLOW}${BOLD}PUSH APPROVAL${RESET}  ${DIM}Branch: origin/${a.headRef ?? row.ref.headRef} | Task ${a.taskId}${a.until ? ` | expires ${new Date(a.until).toLocaleTimeString()}` : ""}${RESET}`
						: ` ${YELLOW}${BOLD}Event: ${a.event}${RESET}  ${DIM}Task ${a.taskId}${a.until ? ` | expires ${new Date(a.until).toLocaleTimeString()}` : ""}${RESET}`,
					cols,
				),
			);
			lines.push(
				isPush
					? ` ${GREEN}Press 'a' to approve & git push${RESET}   ${CYAN}'e' to edit commit msg in $EDITOR${RESET}   ${RED}'x' to reject${RESET}   ${CYAN}'4'/'D' diff${RESET}`
					: ` ${GREEN}Press 'a' to approve & post${RESET}   ${CYAN}'e' to edit in $EDITOR${RESET}   ${RED}'x' to reject with feedback${RESET}`,
			);
			lines.push(`${DIM}${"─".repeat(cols)}${RESET}`);
			const inlineCommentLines =
				!isPush && a.inlineComments && a.inlineComments.length > 0
					? [
							"",
							`Inline comments (${a.inlineComments.length}):`,
							...a.inlineComments.map((c) => `  • ${c.path}:${c.line} — ${c.body.replace(/\s+/g, " ")}`),
						]
					: [];
			const extraStatLines =
				isPush && detail.agentChanges?.diffStat
					? ["", "Changed files in worktree:", ...detail.agentChanges.diffStat.split("\n")]
					: [];
			const bodyLines = [...a.body.split("\n"), ...inlineCommentLines, ...extraStatLines].flatMap((line) =>
				wrapText(line, cols - 3),
			);
			const maxOffset = Math.max(0, bodyLines.length - Math.max(1, contentHeight - 3));
			const offset = Math.min(textScrollOffset, maxOffset);
			setTextScroll?.(offset);
			for (const b of bodyLines.slice(offset, offset + Math.max(1, contentHeight - 3))) {
				lines.push(`  ${b}`);
			}
		}
	} else if (tab === "changes") {
		const changes = detail.agentChanges;
		const prDiff = detail.prDiff;
		const prPill =
			changesSubMode === "pr-diff" ? `${INVERSE}${BOLD} PR Diff ${RESET}` : `${DIM}PR Diff${RESET}`;
		const agentCountBadge = changes?.hasChanges ? ` ${BRIGHT_GREEN}●${RESET}` : "";
		const agentPill =
			changesSubMode === "agent-edits"
				? `${INVERSE}${BOLD} Agent Edits ${RESET}${agentCountBadge}`
				: `${DIM}Agent Edits${RESET}${agentCountBadge}`;
		const diffLines: string[] = [
			`${prPill}  ${agentPill}   ${DIM}(press 'v' to switch · PgUp/PgDn to scroll)${RESET}`,
		];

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
					for (const rawLine of prDiff.diff.split("\n")) {
						diffLines.push(colorizeDiffLine(rawLine));
					}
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
				for (const rawLine of changes.diff.split("\n")) {
					diffLines.push(colorizeDiffLine(rawLine));
				}
			} else if (!changes.note) {
				diffLines.push(`${DIM}Working tree matches PR HEAD (${row.ref.headSha.slice(0, 8)}).${RESET}`);
			}
		}
		const maxOffset = Math.max(0, diffLines.length - contentHeight);
		const offset = Math.min(textScrollOffset, maxOffset);
		setTextScroll?.(offset);
		for (const dl of diffLines.slice(offset, offset + contentHeight)) {
			lines.push(` ${truncateAnsi(dl, cols - 1)}`);
		}
	} else if (tab === "ci") {
		const ci = detail.ciStatus;
		const ciLines: string[] = [];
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
					? `${DIM}Press ${BOLD}i${RESET}${DIM} to refresh logs   ${CYAN}${BOLD}w${RESET}${DIM}: ask agent to diagnose & fix CI failure   PgUp/PgDn: scroll${RESET}`
					: `${DIM}Press ${BOLD}i${RESET}${DIM} to refresh checks${RESET}`,
			);
			if (ci.error) ciLines.push(`${YELLOW}${ci.error}${RESET}`);
			ciLines.push(`${DIM}${"─".repeat(Math.min(60, cols - 2))}${RESET}`);

			if (ci.checks.length === 0) {
				ciLines.push(`${DIM}No CI checks reported on this PR.${RESET}`);
			} else {
				for (const check of ci.checks) {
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
		const maxOffset = Math.max(0, ciLines.length - contentHeight);
		const offset = Math.min(textScrollOffset, maxOffset);
		setTextScroll?.(offset);
		for (const cl of ciLines.slice(offset, offset + contentHeight)) {
			lines.push(` ${truncateAnsi(cl, cols - 1)}`);
		}
	} else if (tab === "transcript") {
		const streamLines: string[] = [];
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
			streamLines.push(...wrapText(partialText, cols - 3));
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
				streamLines.push(`${BLUE}${BOLD}you:${RESET}${ts}`);
				for (const w of wrapText(msg.text, cols - 4)) streamLines.push(`  ${w}`);
			} else {
				streamLines.push(`${GREEN}${BOLD}agent:${RESET}${ts}`);
				for (const rawLine of msg.text.split("\n")) {
					if (rawLine.startsWith("→ ")) streamLines.push(`  ${CYAN}${rawLine}${RESET}`);
					else for (const w of wrapText(rawLine, cols - 4)) streamLines.push(`  ${w}`);
				}
			}
			streamLines.push("");
		}
		const maxOffset = Math.max(0, streamLines.length - contentHeight);
		const offset = Math.min(textScrollOffset, maxOffset);
		setTextScroll?.(offset);
		for (const l of streamLines.slice(offset, offset + contentHeight)) {
			lines.push(` ${truncateAnsi(l, cols - 1)}`);
		}
	} else if (tab === "comments") {
		const snap = detail.commentsSnapshot;
		const commentLines: string[] = [];
		if (!snap) {
			commentLines.push(`${DIM}Loading GitHub PR comments & review threads... (press '6' to refresh)${RESET}`);
		} else {
			const fetchedTs = new Date(snap.fetchedAt).toLocaleTimeString();
			commentLines.push(
				`${BOLD}GitHub PR Comments & Reviews${RESET}  ${DIM}(${snap.comments.length} item(s) · fetched ${fetchedTs} · press '6' to refresh, 'o' to open on GitHub)${RESET}`,
			);
			if (snap.error) {
				commentLines.push(`${RED}${snap.error}${RESET}`);
			}
			commentLines.push(`${DIM}${"─".repeat(Math.min(72, cols - 2))}${RESET}`);
			if (snap.comments.length === 0) {
				commentLines.push(`${DIM}No comments or reviews on this PR yet.${RESET}`);
			} else {
				for (const entry of snap.comments) {
					const ts = entry.createdAt ? ` ${DIM}${new Date(entry.createdAt).toLocaleString()}${RESET}` : "";
					if (entry.kind === "review") {
						const stateColor =
							entry.state === "APPROVED"
								? GREEN
								: entry.state === "CHANGES_REQUESTED"
									? RED
									: YELLOW;
						commentLines.push(
							`${stateColor}${BOLD}[${entry.state ?? "REVIEW"}]${RESET} ${CYAN}@${entry.author}${RESET}${ts}`,
						);
					} else if (entry.kind === "review_comment") {
						const loc = entry.path ? `${entry.path}${entry.line ? `:${entry.line}` : ""}` : "inline";
						const replyTag = entry.inReplyToId ? ` ${DIM}(reply)${RESET}` : "";
						commentLines.push(
							`${MAGENTA}${BOLD}[INLINE]${RESET} ${CYAN}@${entry.author}${RESET} ${YELLOW}${loc}${RESET}${replyTag}${ts}`,
						);
					} else {
						commentLines.push(`${BLUE}${BOLD}[COMMENT]${RESET} ${CYAN}@${entry.author}${RESET}${ts}`);
					}
					for (const wrapped of wrapText(entry.body, cols - 4)) {
						commentLines.push(`  ${wrapped}`);
					}
					commentLines.push("");
				}
			}
		}
		const maxOffset = Math.max(0, commentLines.length - contentHeight);
		const offset = Math.min(textScrollOffset, maxOffset);
		setTextScroll?.(offset);
		for (const cl of commentLines.slice(offset, offset + contentHeight)) {
			lines.push(` ${truncateAnsi(cl, cols - 1)}`);
		}
	}

	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}
