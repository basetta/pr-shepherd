import type { AssistantMessage } from "@earendil-works/pi-ai";
import { extractAssistantText, type PrSummaryRow } from "../../shepherd.ts";
import {
	BLUE,
	BOLD,
	BRIGHT_GREEN,
	CYAN,
	colorizeCiLogLine,
	DIM,
	GREEN,
	MAGENTA,
	RED,
	RESET,
	truncatePlain,
	wrapText,
	YELLOW,
} from "../ansi.ts";
import { renderMarkdownLines } from "../markdown.ts";
import { applySelectedRowBg, FG_BORDER } from "../theme.ts";
import type { DetailNavState, DetailSectionMarker, DetailSnapshot } from "../types.ts";

export function buildCiTabLines(
	row: PrSummaryRow,
	detail: DetailSnapshot,
	cols: number,
): { lines: string[]; sectionLines: DetailSectionMarker[] } {
	const ci = detail.ciStatus;
	const ciLines: string[] = [];
	const sectionLines: DetailSectionMarker[] = [];
	if (!ci) {
		ciLines.push(
			`${DIM}No detailed CI checks loaded yet. Press ${BOLD}i${RESET}${DIM} to fetch checks & failure logs.${RESET}`,
		);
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
	return { lines: ciLines, sectionLines };
}

export function buildTranscriptTabLines(
	detail: DetailSnapshot,
	isWorkingNow: boolean,
	spin: string,
	cols: number,
): { lines: string[]; sectionLines: DetailSectionMarker[] } {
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
				streamLines.push(
					`${GREEN}✓${RESET} ${DIM}${msg.toolName ?? "tool"}${dur}${ts}:${RESET} ${DIM}${firstPreview}${RESET}`,
				);
			}
		} else if (msg.role === "user") {
			sectionLines.push({
				line: streamLines.length,
				label: `you: ${truncatePlain(msg.text.replace(/\s+/g, " "), 36)}`,
			});
			streamLines.push(`${BLUE}${BOLD}you:${RESET}${ts}`);
			for (const w of wrapText(msg.text, cols - 4)) streamLines.push(`  ${w}`);
		} else {
			sectionLines.push({
				line: streamLines.length,
				label: `agent: ${truncatePlain(msg.text.replace(/\s+/g, " "), 36)}`,
			});
			streamLines.push(`${GREEN}${BOLD}agent:${RESET}${ts}`);
			for (const rawLine of msg.text.split("\n")) {
				if (rawLine.startsWith("→ ")) streamLines.push(`  ${CYAN}${rawLine}${RESET}`);
				else streamLines.push(...renderMarkdownLines(rawLine, cols - 3, { indent: "  " }));
			}
		}
		streamLines.push("");
	}
	return { lines: streamLines, sectionLines };
}

export function buildCommentsTabLines(
	detail: DetailSnapshot,
	detailNav: DetailNavState | undefined,
	cols: number,
): { lines: string[]; sectionLines: DetailSectionMarker[] } {
	const snap = detail.commentsSnapshot;
	const commentLines: string[] = [];
	const sectionLines: DetailSectionMarker[] = [];
	if (!snap) {
		commentLines.push(`${DIM}Loading GitHub PR comments & review threads... (press '6' to refresh)${RESET}`);
	} else {
		const fetchedTs = new Date(snap.fetchedAt).toLocaleTimeString();
		const unresolvedThreads = new Set(snap.comments.filter((c) => c.threadId && !c.isResolved).map((c) => c.threadId))
			.size;
		const resolvedThreads = new Set(snap.comments.filter((c) => c.threadId && c.isResolved).map((c) => c.threadId))
			.size;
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
			const selectedIdx = Math.max(0, Math.min(detailNav?.selectedCommentIndex ?? 0, snap.comments.length - 1));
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
					const stateColor = entry.state === "APPROVED" ? GREEN : entry.state === "CHANGES_REQUESTED" ? RED : YELLOW;
					headerLine = `${stateColor}${BOLD}[${entry.state ?? "REVIEW"}]${RESET} ${CYAN}@${entry.author}${RESET}${statusSuffix}${ts}`;
				} else if (entry.kind === "review_comment") {
					const loc = entry.path ? `${entry.path}${entry.line ? `:${entry.line}` : ""}` : "inline";
					const replyTag = entry.inReplyToId ? ` ${DIM}(reply)${RESET}` : "";
					headerLine = `${MAGENTA}${BOLD}[INLINE]${RESET} ${CYAN}@${entry.author}${RESET} ${YELLOW}${loc}${RESET}${replyTag}${statusSuffix}${ts}`;
				} else {
					headerLine = `${BLUE}${BOLD}[COMMENT]${RESET} ${CYAN}@${entry.author}${RESET}${statusSuffix}${ts}`;
				}
				commentLines.push(isSelected ? applySelectedRowBg(headerLine, Math.max(20, cols - 2)) : `  ${headerLine}`);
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
	return { lines: commentLines, sectionLines };
}
