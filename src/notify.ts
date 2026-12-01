import { execFile } from "node:child_process";

export type NotificationRunner = (file: string, args: readonly string[]) => Promise<void> | void;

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
