import fs from "node:fs/promises";
import path from "node:path";
import { runCmd } from "./exec.ts";
import { pathExists } from "./worktree.ts";

export const REPO_GUIDELINE_FILES = [".pr-shepherd.md", "AGENTS.md", "CLAUDE.md", ".github/AGENTS.md"] as const;

export type LoadRepoGuidelinesOptions = {
	/** Base branch name (for example `main`). Files are read from `origin/<base>` when that ref exists. */
	readonly baseRef?: string;
	readonly maxChars?: number;
};

export function clipGuidelineSections(
	parts: ReadonlyArray<{ readonly rel: string; readonly text: string }>,
	maxChars: number,
): string | undefined {
	const sections: string[] = [];
	let total = 0;
	for (const part of parts) {
		const text = part.text.trim();
		if (!text) continue;
		const remaining = maxChars - total;
		if (remaining <= 200) break;
		const clipped = text.length > remaining ? `${text.slice(0, remaining - 30)}\n... [truncated]` : text;
		sections.push(`### ${part.rel}\n${clipped}`);
		total += clipped.length;
	}
	return sections.length > 0 ? sections.join("\n\n") : undefined;
}

export function baseRevCandidates(baseRef: string): string[] {
	const trimmed = baseRef
		.trim()
		.replace(/^refs\/(?:remotes\/origin|heads)\//, "")
		.replace(/^origin\//, "");
	if (!trimmed || trimmed.startsWith("-") || trimmed.startsWith("/") || trimmed.includes("..")) return [];
	if (/[\0\s~^:?*[\]\\]/.test(trimmed)) return [];
	return [`origin/${trimmed}`, trimmed];
}

export async function resolveGuidelineRev(repoPath: string, baseRef: string): Promise<string | undefined> {
	for (const rev of baseRevCandidates(baseRef)) {
		try {
			const res = await runCmd("git", ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], repoPath, {
				allowExitCodes: [0, 1, 128],
			});
			if (res.exitCode === 0 && res.stdout.trim()) return rev;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

export async function readGitBlob(repoPath: string, rev: string, relPath: string): Promise<string | undefined> {
	try {
		const res = await runCmd("git", ["show", `${rev}:${relPath}`], repoPath, { allowExitCodes: [0, 128] });
		if (res.exitCode !== 0) return undefined;
		return res.stdout;
	} catch {
		return undefined;
	}
}

/**
 * Load repository guideline files, capped to keep context compact.
 * When `baseRef` is set, files are read from `origin/<baseRef>` (or the local base ref), never from the
 * worktree checkout. PR heads are attacker-controlled; the base branch is not.
 * Without `baseRef`, files are read from the working tree (legacy direct call).
 */
export async function loadRepoGuidelines(
	worktreePath: string,
	maxCharsOrOptions: number | LoadRepoGuidelinesOptions = 10_000,
): Promise<string | undefined> {
	if (!worktreePath) return undefined;
	const options: LoadRepoGuidelinesOptions =
		typeof maxCharsOrOptions === "number" ? { maxChars: maxCharsOrOptions } : maxCharsOrOptions;
	const maxChars = options.maxChars ?? 10_000;
	if (!(await pathExists(worktreePath))) return undefined;

	if (options.baseRef) {
		const rev = await resolveGuidelineRev(worktreePath, options.baseRef);
		if (!rev) return undefined;
		const parts: Array<{ rel: string; text: string }> = [];
		for (const rel of REPO_GUIDELINE_FILES) {
			const text = await readGitBlob(worktreePath, rev, rel);
			if (text) parts.push({ rel, text });
		}
		return clipGuidelineSections(parts, maxChars);
	}

	const parts: Array<{ rel: string; text: string }> = [];
	for (const rel of REPO_GUIDELINE_FILES) {
		try {
			const text = await fs.readFile(path.join(worktreePath, rel), "utf8");
			parts.push({ rel, text });
		} catch {
			// File doesn't exist in this repo — skip
		}
	}
	return clipGuidelineSections(parts, maxChars);
}
