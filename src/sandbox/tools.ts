import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, num, obj, opt, str } from "@earendil-works/pi-schema";
import { assertSafeRepoPath } from "./diff.ts";
import { type SandboxManager, type SandboxTarget, SandboxUnavailableError } from "./manager.ts";

type ToolText = { type: "text"; text: string };
type ToolResult = { output: ToolText[]; isError?: boolean };

function textResult(text: string, isError = false): ToolResult {
	return isError ? { output: [{ type: "text", text }], isError: true } : { output: [{ type: "text", text }] };
}

function failure(err: unknown): ToolResult {
	const message = err instanceof Error ? err.message : "Sandbox command failed.";
	return textResult(message, true);
}

export function resolveSandboxPath(trustedWorktree: string, workdir: string, userPath: string): string {
	const normalized = userPath.replace(/\\/g, "/").trim();
	if (!normalized || normalized.includes("\0")) throw new Error("Invalid path.");
	if (normalized === ".") return workdir;
	const absolute = normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized);
	if (absolute) {
		const trusted = trustedWorktree.replace(/\\/g, "/").replace(/\/+$/, "");
		if (normalized === trusted || normalized.startsWith(`${trusted}/`)) {
			const rel = normalizeRelativeSandboxPath(normalized.slice(trusted.length).replace(/^\/+/, ""));
			if (!rel) return workdir;
			assertSafeRepoPath(rel);
			return joinPosix(workdir, rel);
		}
		const root = workdir.replace(/\/+$/, "");
		if (normalized === root || normalized.startsWith(`${root}/`)) {
			const rel = normalized === root ? "" : normalizeRelativeSandboxPath(normalized.slice(root.length + 1));
			if (rel) assertSafeRepoPath(rel);
			return rel ? joinPosix(root, rel) : root;
		}
		throw new Error("Path is outside the sandbox workspace.");
	}
	const rel = normalizeRelativeSandboxPath(normalized);
	if (!rel) return workdir;
	assertSafeRepoPath(rel);
	return joinPosix(workdir, rel);
}

function normalizeRelativeSandboxPath(raw: string): string {
	// Collapse harmless `./` and repeated `/` segments without allowing `..` to be resolved away.
	const parts: string[] = [];
	for (const part of raw.split("/")) {
		if (part === "" || part === ".") continue;
		parts.push(part);
	}
	return parts.join("/");
}

function joinPosix(root: string, rel: string): string {
	const base = root.replace(/\/+$/, "");
	return `${base}/${rel}`;
}

async function withSession<T>(
	manager: SandboxManager,
	target: SandboxTarget | undefined,
	fn: (target: SandboxTarget, workdir: string) => Promise<T>,
): Promise<T | ToolResult> {
	if (!target?.trustedWorktree) return textResult("This conversation is not bound to a worktree.", true);
	if (manager.executionKind() === "unavailable") {
		return textResult(manager.startupNotice ?? "Code execution is unavailable.", true);
	}
	try {
		await manager.ensure(target, "ro");
		const workdir = manager.workdir(target.id);
		if (!workdir) return textResult("Sandbox workspace is not ready.", true);
		return await fn(target, workdir);
	} catch (err) {
		if (err instanceof SandboxUnavailableError) return textResult(err.message, true);
		return failure(err);
	}
}

const readSchema = obj(
	{
		path: str({ description: "Path to the file to read (relative to the repository or absolute)" }),
		offset: opt(num({ description: "Line number to start reading from (1-indexed)" })),
		limit: opt(num({ description: "Maximum number of lines to read" })),
	},
	{ open: true },
);

const editSchema = obj(
	{
		path: str({ description: "Path to the file to edit (relative or absolute)" }),
		edits: arr(
			obj(
				{
					oldText: str({ description: "Exact text to replace. It must be unique in the file." }),
					newText: str({ description: "Replacement text." }),
				},
				{ open: true },
			),
			{ description: "Replacements applied against the original file." },
		),
	},
	{ open: true },
);

const writeSchema = obj(
	{
		path: str({ description: "Path to write (relative or absolute)" }),
		content: str({ description: "Full file contents" }),
	},
	{ open: true },
);

const bashSchema = obj(
	{
		command: str({ description: "Bash command to execute inside the sandbox" }),
		timeout: opt(num({ description: "Timeout in seconds" })),
	},
	{ open: true },
);

export function createSandboxCodingTools(
	manager: SandboxManager,
	resolveTarget: (api: ToolExecutionApi, context: Context) => Promise<SandboxTarget | undefined>,
) {
	const readTool = defineTool({
		name: "read",
		description:
			"Read a repository file from inside the Docker Sandbox. The review workspace is read-only. Output is truncated. Use offset and limit for large files.",
		parameters: readSchema,
		execute: async (args, api, context) => {
			const target = await resolveTarget(api, context);
			const loaded = await withSession(manager, target, async (bound, workdir) => {
				const sandboxPath = resolveSandboxPath(bound.trustedWorktree, workdir, args.path);
				const content = await manager.readFile(bound, sandboxPath);
				return clipRead(content, args.offset, args.limit);
			});
			if (isToolResult(loaded)) return loaded;
			return textResult(loaded);
		},
	});

	const editTool = defineTool({
		name: "edit",
		description:
			"Replace exact text in a repository file inside the sandbox. This enables the writable private clone. Use it only when a fix was requested. Each oldText must be unique in the original file.",
		parameters: editSchema,
		execute: async (args, api, context) => {
			const target = await resolveTarget(api, context);
			if (!target) return textResult("This conversation is not bound to a worktree.", true);
			try {
				await manager.enableWrites(target);
				const workdir = manager.workdir(target.id);
				if (!workdir) return textResult("Sandbox workspace is not ready.", true);
				const sandboxPath = resolveSandboxPath(target.trustedWorktree, workdir, args.path);
				const original = await manager.readFile(target, sandboxPath);
				const next = applyEdits(original, args.edits, args.path);
				await manager.writeFile(target, sandboxPath, next);
				return textResult(`Updated ${args.path} inside the sandbox (${args.edits.length} edit(s)).`);
			} catch (err) {
				return failure(err);
			}
		},
	});

	const writeTool = defineTool({
		name: "write",
		description:
			"Write a repository file inside the sandbox. This enables the writable private clone. Use it only when a fix was requested.",
		parameters: writeSchema,
		execute: async (args, api, context) => {
			const target = await resolveTarget(api, context);
			if (!target) return textResult("This conversation is not bound to a worktree.", true);
			try {
				await manager.enableWrites(target);
				const workdir = manager.workdir(target.id);
				if (!workdir) return textResult("Sandbox workspace is not ready.", true);
				const sandboxPath = resolveSandboxPath(target.trustedWorktree, workdir, args.path);
				await manager.writeFile(target, sandboxPath, args.content);
				return textResult(`Wrote ${args.path} inside the sandbox.`);
			} catch (err) {
				return failure(err);
			}
		},
	});

	const bashTool = defineTool({
		name: "bash",
		description:
			"Run a bash command inside the Docker Sandbox. Review mode mounts the repository read-only; call enable_writes before a command that must modify it (tests, builds). No GitHub or model credentials are available. Network is denied unless the operator opted in. Do not git push or gh from here.",
		parameters: bashSchema,
		execute: async (args, api, context) => {
			const target = await resolveTarget(api, context);
			if (!target) return textResult("This conversation is not bound to a worktree.", true);
			try {
				const timeoutMs = typeof args.timeout === "number" && args.timeout > 0 ? args.timeout * 1000 : undefined;
				const result = await manager.runBash(target, args.command, timeoutMs);
				const combined = [result.stdout, result.stderr]
					.filter((part) => part.trim().length > 0)
					.join("\n")
					.trim();
				const body = combined || "(no output)";
				if (result.exitCode !== 0) return textResult(`${body}\nexit ${result.exitCode}`, true);
				return textResult(body);
			} catch (err) {
				return failure(err);
			}
		},
	});

	const enableWritesTool = defineTool({
		name: "enable_writes",
		description:
			"Switch this conversation from the read-only review mount to a writable private clone inside the sandbox. Call this before edit, write, or a test/build that writes files. Do not call it during a read-only review.",
		parameters: obj({}, { open: true }),
		execute: async (_args, api, context) => {
			const target = await resolveTarget(api, context);
			if (!target) return textResult("This conversation is not bound to a worktree.", true);
			try {
				await manager.enableWrites(target);
				return textResult(
					"Writable sandbox is ready. Edits stay inside the microVM until push_pr_changes or create_github_pr exports a diff onto the trusted checkout.",
				);
			} catch (err) {
				return failure(err);
			}
		},
	});

	return [readTool, editTool, writeTool, bashTool, enableWritesTool];
}

function isToolResult(value: unknown): value is ToolResult {
	return Boolean(value && typeof value === "object" && "output" in value);
}

function clipRead(content: string, offset: number | undefined, limit: number | undefined): string {
	const lines = content.split("\n");
	const start = offset && offset > 1 ? Math.floor(offset) - 1 : 0;
	const max = limit && limit > 0 ? Math.floor(limit) : 2000;
	const slice = lines.slice(start, start + max);
	const clipped = slice.join("\n");
	if (start + max < lines.length) return `${clipped}\n… (${lines.length - (start + max)} more lines)`;
	return clipped;
}

function applyEdits(
	original: string,
	edits: readonly { oldText: string; newText: string }[],
	filePath: string,
): string {
	if (!edits.length) throw new Error("Edit requires at least one replacement.");
	const usesCrlf = original.includes("\r\n");
	const normalized = usesCrlf ? original.replace(/\r\n/g, "\n") : original;
	const spans: { start: number; end: number; newText: string }[] = [];
	for (const edit of edits) {
		if (!edit.oldText) throw new Error("oldText must not be empty.");
		const oldNorm = usesCrlf ? edit.oldText.replace(/\r\n/g, "\n") : edit.oldText;
		const newNorm = usesCrlf ? edit.newText.replace(/\r\n/g, "\n") : edit.newText;
		const start = normalized.indexOf(oldNorm);
		if (start < 0) throw new Error(`oldText was not found in ${filePath}.`);
		if (normalized.indexOf(oldNorm, start + 1) >= 0) throw new Error(`oldText is not unique in ${filePath}.`);
		spans.push({ start, end: start + oldNorm.length, newText: newNorm });
	}
	spans.sort((a, b) => a.start - b.start);
	for (let i = 1; i < spans.length; i++) {
		if (spans[i]!.start < spans[i - 1]!.end) throw new Error("Edits overlap. Merge them into one replacement.");
	}
	let next = normalized;
	for (const span of [...spans].reverse()) {
		next = next.slice(0, span.start) + span.newText + next.slice(span.end);
	}
	return usesCrlf ? next.replace(/\n/g, "\r\n") : next;
}
