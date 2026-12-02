import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type NotificationRunner = (file: string, args: readonly string[]) => Promise<void> | void;

export type ClipboardRunner = (
	file: string,
	args: readonly string[],
	input: string,
) => { readonly ok: boolean; readonly notFound?: boolean; readonly error?: string };

export interface ClipboardCopyOptions {
	readonly platform?: NodeJS.Platform;
	readonly runner?: ClipboardRunner;
}

export interface ClipboardCopyResult {
	readonly ok: boolean;
	readonly tool?: string;
	readonly error?: string;
}

function defaultClipboardRunner(
	file: string,
	args: readonly string[],
	input: string,
): { readonly ok: boolean; readonly notFound?: boolean; readonly error?: string } {
	try {
		const res = spawnSync(file, [...args], {
			input,
			encoding: "utf8",
			timeout: 5_000,
			stdio: ["pipe", "ignore", "pipe"],
		});
		if (res.error) {
			const code = (res.error as NodeJS.ErrnoException).code;
			return { ok: false, notFound: code === "ENOENT", error: res.error.message };
		}
		if (res.status !== 0) {
			const stderr = typeof res.stderr === "string" ? res.stderr.trim() : "";
			return { ok: false, error: stderr || `${file} exited with status ${res.status ?? 1}` };
		}
		return { ok: true };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

/**
 * Copies text to the OS clipboard using native CLI utilities (`pbcopy` on macOS,
 * `wl-copy`/`xclip`/`xsel` on Linux, `clip` on Windows). Never invokes a shell.
 */
export function copyToClipboard(text: string, options?: ClipboardCopyOptions): ClipboardCopyResult {
	const platform = options?.platform ?? process.platform;
	const runner = options?.runner ?? defaultClipboardRunner;

	const candidates: ReadonlyArray<{ readonly cmd: string; readonly args: readonly string[] }> =
		platform === "darwin"
			? [{ cmd: "pbcopy", args: [] }]
			: platform === "win32"
				? [{ cmd: "clip", args: [] }]
				: [
						{ cmd: "wl-copy", args: [] },
						{ cmd: "xclip", args: ["-selection", "clipboard"] },
						{ cmd: "xsel", args: ["--clipboard", "--input"] },
					];

	let lastError = "No clipboard utility available.";
	for (const candidate of candidates) {
		const res = runner(candidate.cmd, candidate.args, text);
		if (res.ok) {
			return { ok: true, tool: candidate.cmd };
		}
		if (res.error) lastError = res.error;
		if (!res.notFound && candidates.length === 1) break;
	}

	return {
		ok: false,
		error:
			platform === "linux"
				? `Could not copy to clipboard (tried wl-copy, xclip, xsel): ${lastError}`
				: `Could not copy to clipboard: ${lastError}`,
	};
}

export interface EditorInvocation {
	readonly cmd: string;
	readonly args: readonly string[];
	readonly mode: "gui" | "terminal";
	readonly label: string;
}

const GOTO_FLAG_GUI_EDITORS = new Set(["cursor", "code", "code-insiders", "codium", "windsurf", "antigravity"]);
const COLON_LINE_GUI_EDITORS = new Set(["zed", "subl", "sublime", "sublime_text", "fleet", "mate"]);
const JETBRAINS_GUI_EDITORS = new Set([
	"idea",
	"webstorm",
	"goland",
	"pycharm",
	"rubymine",
	"phpstorm",
	"rider",
	"clion",
	"datagrip",
]);
const COLON_LINE_TERM_EDITORS = new Set(["hx", "helix"]);

function splitCommandArgs(command: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (quote) {
			if (ch === quote) {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current) tokens.push(current);
	return tokens;
}

function defaultHasBinary(cmd: string): boolean {
	try {
		const probe = process.platform === "win32" ? "where" : "which";
		const res = spawnSync(probe, [cmd], { stdio: "ignore", timeout: 2_000 });
		return res.status === 0;
	} catch {
		return false;
	}
}

/**
 * Safely resolves a finding's repository-relative file path inside a PR worktree,
 * rejecting any path traversal outside `worktreePath`.
 */
export function resolveWorktreeFilePath(
	worktreePath: string,
	relativeFile: string,
	existsSync: (p: string) => boolean = fs.existsSync,
): string | undefined {
	const root = worktreePath.trim();
	const rawFile = relativeFile.trim();
	if (!root || !rawFile) return undefined;

	const absRoot = path.resolve(root);
	const tryResolve = (candidate: string): string | undefined => {
		const resolved = path.resolve(absRoot, candidate);
		const rel = path.relative(absRoot, resolved);
		if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
		return resolved;
	};

	const direct = tryResolve(rawFile);
	if (direct && existsSync(direct)) return direct;

	// Handle occasional git diff `a/` or `b/` prefixes if the raw path does not exist.
	if (/^[ab]\//.test(rawFile)) {
		const stripped = tryResolve(rawFile.slice(2));
		if (stripped && existsSync(stripped)) return stripped;
	}

	return direct;
}

/**
 * Builds the argv and launch mode (GUI detached vs terminal foreground) for opening a file
 * (optionally at a 1-based line number) in the user's preferred editor.
 * Priority: `PR_SHEPHERD_EDITOR` > `VISUAL` > `EDITOR` > `cursor` > `code` > `vi`.
 */
export function buildEditorInvocation(
	targetPath: string,
	line?: number,
	options?: {
		readonly env?: NodeJS.ProcessEnv;
		readonly hasBinary?: (cmd: string) => boolean;
	},
): EditorInvocation {
	const env = options?.env ?? process.env;
	const hasBinary = options?.hasBinary ?? defaultHasBinary;

	const configured =
		env.PR_SHEPHERD_EDITOR?.trim() ||
		env.VISUAL?.trim() ||
		env.EDITOR?.trim() ||
		(hasBinary("cursor") ? "cursor" : hasBinary("code") ? "code" : "vi");

	const parts = splitCommandArgs(configured);
	const cmd = parts[0] || "vi";
	const extra = parts.slice(1);
	const baseName = path.basename(cmd).toLowerCase().replace(/\.(exe|cmd|bat)$/i, "");
	const validLine = typeof line === "number" && Number.isFinite(line) && line > 0 ? Math.floor(line) : undefined;
	const wantsWait = extra.includes("--wait") || extra.includes("-w");

	if (GOTO_FLAG_GUI_EDITORS.has(baseName)) {
		const loc = validLine ? `${targetPath}:${validLine}` : targetPath;
		const args = validLine ? [...extra, "-g", loc] : [...extra, targetPath];
		return { cmd, args, mode: wantsWait ? "terminal" : "gui", label: baseName };
	}
	if (COLON_LINE_GUI_EDITORS.has(baseName)) {
		const loc = validLine ? `${targetPath}:${validLine}` : targetPath;
		return { cmd, args: [...extra, loc], mode: wantsWait ? "terminal" : "gui", label: baseName };
	}
	if (JETBRAINS_GUI_EDITORS.has(baseName)) {
		const args = validLine ? [...extra, "--line", String(validLine), targetPath] : [...extra, targetPath];
		return { cmd, args, mode: "gui", label: baseName };
	}
	if (COLON_LINE_TERM_EDITORS.has(baseName)) {
		const loc = validLine ? `${targetPath}:${validLine}` : targetPath;
		return { cmd, args: [...extra, loc], mode: "terminal", label: baseName };
	}
	const args = validLine ? [...extra, `+${validLine}`, targetPath] : [...extra, targetPath];
	return { cmd, args, mode: "terminal", label: baseName };
}

/** Spawns a GUI editor detached so the TUI stays open and responsive. */
export function spawnDetachedEditor(invocation: EditorInvocation): Promise<void> {
	return new Promise((resolve, reject) => {
		try {
			const child = spawn(invocation.cmd, [...invocation.args], {
				detached: true,
				stdio: "ignore",
			});
			let settled = false;
			child.once("error", (err) => {
				if (settled) return;
				settled = true;
				reject(err);
			});
			child.once("spawn", () => {
				if (settled) return;
				settled = true;
				child.unref();
				resolve();
			});
		} catch (err) {
			reject(err);
		}
	});
}

export interface DesktopNotificationOptions {
	readonly title: string;
	readonly message: string;
	readonly bell?: boolean;
	readonly platform?: NodeJS.Platform;
	readonly runner?: NotificationRunner;
	readonly writeBell?: () => void;
	readonly now?: () => number;
	readonly dedupeWindowMs?: number;
}

const DEFAULT_DEDUPE_WINDOW_MS = 5_000;
const MAX_TITLE_LEN = 120;
const MAX_MESSAGE_LEN = 240;

const recentNotifications = new Map<string, number>();

export function resetNotificationDedupeCache(): void {
	recentNotifications.clear();
}

function sanitizeText(raw: string, maxLen: number): string {
	// Strip control characters and collapse whitespace/newlines so notifications render cleanly.
	const clean = raw
		.replace(/[\x00-\x1f\x7f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (clean.length <= maxLen) return clean;
	return `${clean.slice(0, Math.max(0, maxLen - 1))}…`;
}

function defaultRunner(file: string, args: readonly string[]): void {
	try {
		const child = execFile(file, [...args], { timeout: 5_000 }, () => {
			// Best-effort fire-and-forget: swallow OS notification errors (missing binary, headless session, etc.).
		});
		child.unref?.();
	} catch {
		// Never throw or block the event loop.
	}
}

/**
 * Sends a best-effort native OS desktop notification (macOS via `osascript`, Linux via `notify-send`)
 * and optionally rings the terminal bell. Never interpolates untrusted text into a shell or AppleScript
 * string literal, never throws, and deduplicates identical rapid notifications.
 */
export function sendDesktopNotification(options: DesktopNotificationOptions): boolean {
	const title = sanitizeText(options.title || "PR Shepherd", MAX_TITLE_LEN);
	const message = sanitizeText(options.message || "", MAX_MESSAGE_LEN);
	if (!message) return false;

	const nowMs = (options.now ?? Date.now)();
	const dedupeWindowMs = options.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
	const dedupeKey = `${title}\0${message}`;
	if (dedupeWindowMs > 0) {
		const lastAt = recentNotifications.get(dedupeKey);
		if (lastAt !== undefined && nowMs - lastAt < dedupeWindowMs) {
			return false;
		}
		recentNotifications.set(dedupeKey, nowMs);
		if (recentNotifications.size > 100) {
			for (const [k, ts] of recentNotifications) {
				if (nowMs - ts >= dedupeWindowMs) recentNotifications.delete(k);
			}
		}
	}

	if (options.bell !== false) {
		try {
			if (options.writeBell) {
				options.writeBell();
			} else if (process.stdout.isTTY) {
				process.stdout.write("\x07");
			}
		} catch {
			// Ignore stdout write errors.
		}
	}

	const platform = options.platform ?? process.platform;
	const runner = options.runner ?? defaultRunner;

	try {
		if (platform === "darwin") {
			// Pass message & title via argv to AppleScript `on run argv` — zero string-interpolation / injection risk.
			const res = runner("osascript", [
				"-e",
				"on run argv",
				"-e",
				"display notification (item 1 of argv) with title (item 2 of argv)",
				"-e",
				"end run",
				"--",
				message,
				title,
			]);
			if (res && typeof (res as Promise<void>).catch === "function") {
				(res as Promise<void>).catch(() => {});
			}
		} else if (platform === "linux") {
			const res = runner("notify-send", ["--", title, message]);
			if (res && typeof (res as Promise<void>).catch === "function") {
				(res as Promise<void>).catch(() => {});
			}
		}
	} catch {
		// Best-effort: never throw.
	}

	return true;
}
