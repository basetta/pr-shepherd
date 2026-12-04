import type { PendingApproval } from "./shepherd.ts";
import type { PrCiStatus, PrFinding, PrState, RepoRunState, TrackedPrRef, TrackedRepoRunRef } from "./state.ts";

export interface FormatPrReviewMarkdownInput {
	readonly ref: TrackedPrRef;
	readonly state: PrState | undefined;
	readonly pendingApproval?: PendingApproval;
	readonly ciStatus?: PrCiStatus;
}

export interface FormatRepoRunMarkdownInput {
	readonly ref: TrackedRepoRunRef;
	readonly state: RepoRunState | undefined;
	readonly pendingApproval?: PendingApproval;
}

const SEVERITY_ORDER: Record<PrFinding["severity"], number> = {
	critical: 0,
	major: 1,
	minor: 2,
	question: 3,
};

export function formatPrReviewMarkdown(input: FormatPrReviewMarkdownInput): string {
	const { ref, state, pendingApproval, ciStatus } = input;
	const lines: string[] = [];

	lines.push(`# ${ref.key}: ${ref.title}`);
	lines.push("");
	lines.push(`- **PR:** ${ref.url}`);
	lines.push(`- **Author:** @${ref.author}`);
	lines.push(`- **Branch:** \`${ref.headRef}\` → \`${ref.baseRef}\``);
	lines.push(`- **Head SHA:** \`${ref.headSha.slice(0, 12)}\``);
	if (state?.lastReviewedSha) {
		lines.push(`- **Reviewed SHA:** \`${state.lastReviewedSha.slice(0, 12)}\``);
	}
	lines.push(`- **Lifecycle Status:** ${state?.status ?? "tracked"}`);
	const ciOverall = ciStatus?.overall ?? ref.ciOverall;
	if (ciOverall && ciOverall !== "none") {
		const counts =
			ciStatus && ciStatus.total > 0
				? ` (${ciStatus.passed}/${ciStatus.total} passed, ${ciStatus.failed} failed)`
				: ref.ciFailedCount
					? ` (${ref.ciFailedCount} failed)`
					: "";
		lines.push(`- **CI:** ${ciOverall}${counts}`);
	}

	if (state?.summary?.trim()) {
		lines.push("");
		lines.push("## Summary");
		lines.push("");
		lines.push(state.summary.trim());
	}

	const findings = [...(state?.findings ?? [])].sort((a, b) => {
		const statusOrder = (s: PrFinding["status"]) => (s === "open" ? 0 : s === "resolved" ? 1 : 2);
		const ds = statusOrder(a.status) - statusOrder(b.status);
		if (ds !== 0) return ds;
		return (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9);
	});

	const openCount = findings.filter((f) => f.status === "open").length;
	lines.push("");
	lines.push(`## Findings (${openCount} open / ${findings.length} total)`);
	lines.push("");

	if (findings.length === 0) {
		lines.push("_No findings recorded._");
	} else {
		for (const f of findings) {
			const loc = f.file ? ` — \`${f.file}${f.line ? `:${f.line}` : ""}\`` : "";
			lines.push(`### [${f.severity.toUpperCase()}] ${f.id}: ${f.title} (${f.status})${loc}`);
			lines.push("");
			lines.push(f.details.trim());
			if (f.userResponse?.trim()) {
				lines.push("");
				lines.push(`> **Your reply:** ${f.userResponse.trim().replace(/\n/g, "\n> ")}`);
			}
			if (f.agentResponse?.trim()) {
				lines.push("");
				lines.push(`> **Agent reply:** ${f.agentResponse.trim().replace(/\n/g, "\n> ")}`);
			}
			lines.push("");
		}
	}

	if (pendingApproval) {
		lines.push("## Pending Approval");
		lines.push("");
		if (pendingApproval.kind === "push") {
			lines.push(
				`- **Action:** Git push to \`origin/${pendingApproval.headRef ?? ref.headRef}\`${pendingApproval.forceWithLease ? " (`--force-with-lease`)" : ""}`,
			);
			if (pendingApproval.commitMessage) {
				lines.push(`- **Commit Message:** ${pendingApproval.commitMessage}`);
			}
		} else {
			lines.push(`- **Action:** GitHub review (\`${pendingApproval.event}\`)`);
		}
		if (pendingApproval.body.trim()) {
			lines.push("");
			lines.push(pendingApproval.body.trim());
		}
		if (pendingApproval.inlineComments && pendingApproval.inlineComments.length > 0) {
			lines.push("");
			lines.push("### Inline Comments");
			lines.push("");
			for (const c of pendingApproval.inlineComments) {
				lines.push(`- \`${c.path}:${c.line}\`: ${c.body.trim()}`);
			}
		}
		lines.push("");
	}

	if (state?.postedReviews && state.postedReviews.length > 0) {
		lines.push("## Posted Reviews");
		lines.push("");
		for (const r of state.postedReviews) {
			const ts = new Date(r.postedAt).toISOString();
			lines.push(`- **${r.event}** at \`${r.sha.slice(0, 8)}\` (${ts}): ${r.body.trim().replace(/\s+/g, " ")}`);
		}
		lines.push("");
	}

	return `${lines.join("\n").trimEnd()}\n`;
}

/** Formats a single finding as clean GitHub-comment-ready Markdown for clipboard pasting. */
export function formatFindingMarkdown(
	finding: PrFinding,
	options?: { readonly prKey?: string; readonly prUrl?: string },
): string {
	const lines: string[] = [];
	const loc = finding.file ? ` (\`${finding.file}${finding.line ? `:${finding.line}` : ""}\`)` : "";
	lines.push(`**[${finding.severity.toUpperCase()}] ${finding.title}**${loc}`);
	lines.push("");
	lines.push(finding.details.trim());
	if (finding.agentResponse?.trim()) {
		lines.push("");
		lines.push(finding.agentResponse.trim());
	}
	if (options?.prKey && !finding.file) {
		lines.push("");
		lines.push(`_${options.prKey} · ${finding.id}_`);
	}
	return `${lines.join("\n").trimEnd()}\n`;
}

/** Formats a parked review or push approval draft as Markdown for clipboard pasting. */
export function formatApprovalMarkdown(approval: PendingApproval): string {
	const lines: string[] = [];
	if (approval.kind === "push") {
		if (approval.commitMessage) {
			lines.push(approval.commitMessage);
			lines.push("");
		}
		if (approval.body.trim()) {
			lines.push(approval.body.trim());
		}
		return `${lines.join("\n").trimEnd()}\n`;
	}

	if (approval.body.trim()) {
		lines.push(approval.body.trim());
	}
	if (approval.inlineComments && approval.inlineComments.length > 0) {
		if (lines.length > 0) lines.push("");
		lines.push("### Inline Comments");
		lines.push("");
		for (const c of approval.inlineComments) {
			lines.push(`- \`${c.path}:${c.line}\`: ${c.body.trim()}`);
		}
	}
	return `${lines.join("\n").trimEnd()}\n`;
}

export function formatRepoRunMarkdown(input: FormatRepoRunMarkdownInput): string {
	const { ref, state, pendingApproval } = input;
	const lines: string[] = [];

	lines.push(`# Repo Run ${ref.id} — ${ref.ownerRepo}`);
	lines.push("");
	lines.push(`- **Repository:** ${ref.ownerRepo}`);
	lines.push(`- **Base:** \`${ref.baseBranch}\` @ \`${ref.baseSha.slice(0, 12)}\``);
	lines.push(`- **Status:** ${state?.status ?? ref.status}`);
	lines.push(`- **Skills:** ${ref.skills.length > 0 ? ref.skills.join(", ") : "(none)"}`);
	lines.push(`- **Task:** ${ref.prompt}`);
	if (state?.createdPr) {
		lines.push(
			`- **Created PR:** ${state.createdPr.url || state.createdPr.branch} (${state.createdPr.title}${state.createdPr.draft ? " [DRAFT]" : ""})`,
		);
	}

	if (state?.summary?.trim()) {
		lines.push("");
		lines.push("## Summary");
		lines.push("");
		lines.push(state.summary.trim());
	}

	const findings = [...(state?.findings ?? [])].sort((a, b) => {
		const statusOrder = (s: PrFinding["status"]) => (s === "open" ? 0 : s === "resolved" ? 1 : 2);
		const ds = statusOrder(a.status) - statusOrder(b.status);
		if (ds !== 0) return ds;
		return (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9);
	});

	const openCount = findings.filter((f) => f.status === "open").length;
	lines.push("");
	lines.push(`## Findings (${openCount} open / ${findings.length} total)`);
	lines.push("");

	if (findings.length === 0) {
		lines.push("_No findings recorded._");
	} else {
		for (const f of findings) {
			const loc = f.file ? ` — \`${f.file}${f.line ? `:${f.line}` : ""}\`` : "";
			lines.push(`### [${f.severity.toUpperCase()}] ${f.id}: ${f.title} (${f.status})${loc}`);
			lines.push("");
			lines.push(f.details.trim());
			if (f.userResponse?.trim()) {
				lines.push("");
				lines.push(`> **Your reply:** ${f.userResponse.trim().replace(/\n/g, "\n> ")}`);
			}
			if (f.agentResponse?.trim()) {
				lines.push("");
				lines.push(`> **Agent reply:** ${f.agentResponse.trim().replace(/\n/g, "\n> ")}`);
			}
			lines.push("");
		}
	}

	if (state?.reportMarkdown?.trim()) {
		lines.push("## Detailed Report");
		lines.push("");
		lines.push(state.reportMarkdown.trim());
		lines.push("");
	}

	if (pendingApproval && pendingApproval.kind === "create_pr") {
		lines.push("## Pending PR Creation Approval");
		lines.push("");
		lines.push(`- **Branch:** \`${pendingApproval.branchName ?? "(unset)"}\` → \`${pendingApproval.baseBranch ?? ref.baseBranch}\``);
		if (pendingApproval.prTitle) lines.push(`- **Title:** ${pendingApproval.prTitle}`);
		if (pendingApproval.prDraft) lines.push(`- **Draft:** yes`);
		if (pendingApproval.commitMessage) lines.push(`- **Commit Message:** ${pendingApproval.commitMessage}`);
		if (pendingApproval.body.trim()) {
			lines.push("");
			lines.push(pendingApproval.body.trim());
		}
		lines.push("");
	}

	return `${lines.join("\n").trimEnd()}\n`;
}
