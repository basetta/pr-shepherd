#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export type SemverBump = "none" | "patch" | "minor" | "major";

export interface CommitEntry {
	readonly subject: string;
	readonly body?: string;
}

export interface NextVersionResult {
	readonly currentVersion: string;
	readonly bump: SemverBump;
	readonly nextVersion?: string;
	readonly commitCount: number;
}

const BUMP_RANK: Record<SemverBump, number> = {
	none: 0,
	patch: 1,
	minor: 2,
	major: 3,
};

/**
 * Classifies a single Conventional Commit message into a semver bump level.
 *
 * - `BREAKING CHANGE:` / `type!:` -> `major`
 * - `feat:`                       -> `minor`
 * - `fix:` / `perf:` / `revert:`  -> `patch`
 * - `docs:` / `chore:` / etc.     -> `none`
 */
export function classifyCommit(commit: CommitEntry): SemverBump {
	const subject = commit.subject.trim();
	const body = commit.body ?? "";
	if (!subject) return "none";

	const lowerSubject = subject.toLowerCase();
	if (
		lowerSubject.startsWith("chore(release):") ||
		lowerSubject.includes("[skip release]") ||
		lowerSubject.includes("[skip ci]")
	) {
		return "none";
	}

	if (/^BREAKING[ -]CHANGE:/m.test(body)) {
		return "major";
	}

	const match = subject.match(/^([a-z]+)(?:\([^)]*\))?(!)?:/i);
	if (!match) return "none";

	const type = match[1].toLowerCase();
	const isBreaking = match[2] === "!";
	if (isBreaking) return "major";

	if (type === "feat") return "minor";
	if (type === "fix" || type === "perf" || type === "revert") return "patch";
	return "none";
}

export function determineBump(commits: readonly CommitEntry[]): SemverBump {
	let best: SemverBump = "none";
	for (const commit of commits) {
		const bump = classifyCommit(commit);
		if (BUMP_RANK[bump] > BUMP_RANK[best]) {
			best = bump;
			if (best === "major") break;
		}
	}
	return best;
}

export function bumpSemver(currentVersion: string, bump: Exclude<SemverBump, "none">): string {
	const cleaned = currentVersion.trim().replace(/^v/i, "");
	const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+.*)?$/);
	if (!match) {
		throw new Error(`Invalid semantic version: ${JSON.stringify(currentVersion)}`);
	}
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = Number(match[3]);

	if (bump === "major") return `${major + 1}.0.0`;
	if (bump === "minor") return `${major}.${minor + 1}.0`;
	return `${major}.${minor}.${patch + 1}`;
}

export function computeNextVersion(
	currentVersion: string,
	commits: readonly CommitEntry[],
	forceBump?: Exclude<SemverBump, "none">,
): NextVersionResult {
	const cleanCurrent = currentVersion.trim().replace(/^v/i, "");
	const bump: SemverBump = forceBump ?? determineBump(commits);
	if (bump === "none") {
		return {
			currentVersion: cleanCurrent,
			bump: "none",
			commitCount: commits.length,
		};
	}
	return {
		currentVersion: cleanCurrent,
		bump,
		nextVersion: bumpSemver(cleanCurrent, bump),
		commitCount: commits.length,
	};
}

export function parseGitLogOutput(raw: string): CommitEntry[] {
	if (!raw.trim()) return [];
	const commits: CommitEntry[] = [];
	for (const record of raw.split("\x1e")) {
		const trimmed = record.trim();
		if (!trimmed) continue;
		const sep = trimmed.indexOf("\x1f");
		if (sep < 0) {
			commits.push({ subject: trimmed });
		} else {
			commits.push({
				subject: trimmed.slice(0, sep).trim(),
				body: trimmed.slice(sep + 1).trim(),
			});
		}
	}
	return commits;
}

function readGitCommits(fromTag?: string): CommitEntry[] {
	const range = fromTag ? `${fromTag}..HEAD` : "HEAD";
	const raw = execFileSync("git", ["log", range, "--format=%s%x1f%b%x1e"], {
		encoding: "utf8",
	});
	return parseGitLogOutput(raw);
}

function runCli(argv: readonly string[]): void {
	const getFlag = (name: string): string | undefined => {
		const idx = argv.indexOf(name);
		return idx >= 0 ? argv[idx + 1] : undefined;
	};

	const current = getFlag("--current")?.trim();
	if (!current) {
		throw new Error(
			"Usage: node tools/compute-next-version.ts --current <x.y.z> [--from-tag <vX.Y.Z>] [--force-bump patch|minor|major]",
		);
	}

	const fromTag = getFlag("--from-tag")?.trim() || undefined;
	const forceBumpRaw = getFlag("--force-bump")?.trim();
	const forceBump =
		forceBumpRaw === "patch" || forceBumpRaw === "minor" || forceBumpRaw === "major"
			? forceBumpRaw
			: undefined;
	if (forceBumpRaw && forceBumpRaw !== "auto" && !forceBump) {
		throw new Error(`Invalid --force-bump value: ${forceBumpRaw} (expected auto, patch, minor, or major)`);
	}

	const commits = readGitCommits(fromTag);
	const result = computeNextVersion(current, commits, forceBump);
	process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	runCli(process.argv.slice(2));
}
