import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";

export function extractAssistantText(message: AssistantMessage): string {
	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("")
		.trim();
}

export function formatToolCallSummary(call: ToolCall): string {
	const args = (call.arguments ?? {}) as Record<string, unknown>;
	const clip = (val: string, max = 90) => {
		const single = val.replace(/\s+/g, " ").trim();
		return single.length > max ? `${single.slice(0, max - 1)}…` : single;
	};
	switch (call.name) {
		case "bash":
			return typeof args.command === "string" ? `bash: ${clip(args.command, 100)}` : "bash";
		case "read": {
			const p = typeof args.path === "string" ? args.path : "";
			const range =
				typeof args.offset === "number"
					? ` (L${args.offset}${typeof args.limit === "number" ? `+${args.limit}` : ""})`
					: "";
			return p ? `read: ${p}${range}` : "read";
		}
		case "edit":
		case "write":
			return typeof args.path === "string" ? `${call.name}: ${args.path}` : call.name;
		case "grep_files": {
			const pat = typeof args.pattern === "string" ? `"${clip(args.pattern, 50)}"` : "";
			const p = typeof args.path === "string" ? ` in ${args.path}` : "";
			return `grep_files: ${pat}${p}`.trim();
		}
		case "list_files":
			return `list_files: ${typeof args.path === "string" && args.path ? args.path : "."}`;
		case "record_findings": {
			const count = Array.isArray(args.findings) ? args.findings.length : 0;
			return `record_findings: ${count} finding${count === 1 ? "" : "s"}`;
		}
		case "post_github_review":
			return `post_github_review: [${typeof args.event === "string" ? args.event : "COMMENT"}]`;
		case "push_pr_changes":
			return typeof args.commitMessage === "string"
				? `push_pr_changes: "${clip(args.commitMessage, 70)}"`
				: "push_pr_changes";
		default: {
			const keys = Object.keys(args);
			if (keys.length === 0) return call.name;
			return `${call.name}(${clip(JSON.stringify(args), 70)})`;
		}
	}
}

export function summarizeToolResult(tr: ToolResultMessage): string {
	const raw = tr.content
		.flatMap((block) => (block.type === "text" ? [block.text] : ["[image]"]))
		.join("\n")
		.trim();
	if (!raw) return tr.isError ? "(error with no output)" : "(ok)";
	const nonEmpty = raw
		.split(/\r?\n/)
		.map((l) => l.trimEnd())
		.filter((l) => l.trim().length > 0);
	if (tr.isError) {
		return nonEmpty.slice(0, 4).join("\n").slice(0, 360);
	}
	// Noisy read/diff tools only need a compact 1-line indicator; bash/edit/write benefit from 2 lines
	const noisy = tr.toolName === "read" || tr.toolName === "get_pr_diff" || tr.toolName === "list_files";
	if (noisy) {
		const first = nonEmpty[0] ?? "(ok)";
		const truncated = first.length > 100 ? `${first.slice(0, 99)}…` : first;
		return nonEmpty.length > 1 ? `${truncated} (${nonEmpty.length} lines)` : truncated;
	}
	return nonEmpty.slice(0, 2).join(" | ").slice(0, 200);
}

export function extractFindingAgentReplies(
	orderedEntries: readonly { readonly model?: readonly unknown[] }[],
): Map<string, string> {
	const replies = new Map<string, string>();
	let activeFindingId: string | undefined;
	let activeParts: string[] = [];

	const flush = () => {
		if (activeFindingId && activeParts.length > 0) {
			replies.set(activeFindingId, activeParts.join("\n\n").trim());
		}
	};

	for (const entry of orderedEntries) {
		for (const rawMsg of entry.model ?? []) {
			if (!rawMsg || typeof rawMsg !== "object" || !("role" in rawMsg)) continue;
			const msg = rawMsg as { role?: string; content?: unknown };
			if (msg.role === "user") {
				flush();
				const rawText =
					typeof msg.content === "string"
						? msg.content
						: Array.isArray(msg.content)
							? msg.content
									.map((c: unknown) =>
										c && typeof c === "object" && (c as { type?: string }).type === "text"
											? String((c as { text?: unknown }).text ?? "")
											: "",
									)
									.join("")
							: "";
				const match = rawText.trim().match(/^Human response (?:submitted under|to) finding (\S+)\b/i);
				if (match?.[1]) {
					activeFindingId = match[1];
					activeParts = [];
					replies.delete(activeFindingId);
				} else {
					activeFindingId = undefined;
					activeParts = [];
				}
			} else if (msg.role === "assistant" && activeFindingId) {
				const text = extractAssistantText(rawMsg as AssistantMessage).trim();
				if (text) {
					activeParts.push(text);
				}
			}
		}
	}
	flush();
	return replies;
}

export function compactUserPrompt(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) return "";
	const firstLine = trimmed.split(/\r?\n/)[0]?.trim() ?? "";
	if (
		firstLine.startsWith("Please review PR #") ||
		firstLine.startsWith("New commits arrived on PR #") ||
		firstLine.startsWith("Review pull request ") ||
		firstLine.startsWith("A new commit was pushed to pull request ")
	) {
		return `[Auto review trigger] ${firstLine}`;
	}
	return trimmed
		.replace(/\n\nOther currently open findings\/questions[\s\S]*$/m, "")
		.replace(/\n\nStart working on this response immediately:[\s\S]*$/m, "")
		.replace(/\n\nCurrently open findings\/questions on this PR[\s\S]*$/m, "")
		.trim();
}
