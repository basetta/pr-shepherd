#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export interface ChangelogCommit {
	readonly sha: string;
	readonly subject: string;
	readonly body?: string;
}

export interface ParsedChangelogEntry {
	readonly sha: string;
	readonly type: string;
	readonly scope?: string;
	readonly breaking: boolean;
	readonly breakingNote?: string;
	readonly description: string;
}

export interface ChangelogReleaseSpec {
	readonly version: string;
	readonly tag: string;
	readonly date: string;
	readonly commits: readonly ChangelogCommit[];
}

export const DEFAULT_REPO_URL = "https://github.com/basetta/pr-shepherd";

const CHANGELOG_HEADER = `# Changelog

All notable changes to **PR Shepherd** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
driven by [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/).`;

const SECTION_ORDER = [
	"Breaking Changes",
	"Added",
	"Fixed",
	"Performance",
	"Changed",
	"Documentation",
	"Maintenance",
] as const;

type ChangelogSectionName = (typeof SECTION_ORDER)[number];

export function parseGitChangelogCommits(raw: string): ChangelogCommit[] {
	if (!raw.trim()) return [];
	const commits: ChangelogCommit[] = [];
	for (const record of raw.split("\x1e")) {
		const trimmed = record.trim();
		if (!trimmed) continue;
		const parts = trimmed.split("\x1f");
		const sha = (parts[0] ?? "").trim();
		const subject = (parts[1] ?? "").trim();
		const body = (parts[2] ?? "").trim();
		if (!sha || !subject) continue;
		commits.push({
			sha,
			subject,
			...(body ? { body } : {}),
		});
	}
	return commits;
}

function capitalizeSentence(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) return trimmed;
	return trimmed[0]!.toUpperCase() + trimmed.slice(1);
}

export function parseConventionalCommit(commit: ChangelogCommit): ParsedChangelogEntry | undefined {
	const subject = commit.subject.trim();
	if (!subject) return undefined;
	const lower = subject.toLowerCase();
	if (
		lower.startsWith("chore(release):") ||
		lower.startsWith("merge ") ||
		lower.includes("[skip changelog]") ||
		lower.includes("[skip ci]")
	) {
		return undefined;
	}

	const body = commit.body ?? "";
	const breakingFooterMatch = body.match(/^BREAKING[ -]CHANGE:\s*(.+)$/m);
	const breakingNote = breakingFooterMatch?.[1]?.trim();

	const match = subject.match(/^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i);
	if (!match) {
		return {
			sha: commit.sha,
			type: "other",
			breaking: Boolean(breakingNote),
			...(breakingNote ? { breakingNote } : {}),
			description: capitalizeSentence(subject),
		};
	}

	const type = match[1]!.toLowerCase();
	const scope = match[2]?.trim() || undefined;
	const breaking = match[3] === "!" || Boolean(breakingNote);
	const description = capitalizeSentence(match[4]!);

	return {
		sha: commit.sha,
		type,
		...(scope ? { scope } : {}),
		breaking,
		...(breakingNote ? { breakingNote } : {}),
		description,
	};
}

function sectionForEntry(entry: ParsedChangelogEntry): ChangelogSectionName {
	if (entry.breaking) return "Breaking Changes";
	switch (entry.type) {
		case "feat":
			return "Added";
		case "fix":
		case "revert":
			return "Fixed";
		case "perf":
			return "Performance";
		case "refactor":
		case "style":
			return "Changed";
		case "docs":
			return "Documentation";
		default:
			return "Maintenance";
	}
}

function formatCommitBullet(entry: ParsedChangelogEntry, repoUrl: string): string {
	const shortSha = entry.sha.slice(0, 7);
	const cleanRepo = repoUrl.replace(/\/+$/, "");
	const shaLink = shortSha ? ` ([\`${shortSha}\`](${cleanRepo}/commit/${entry.sha}))` : "";
	const scopePrefix = entry.scope ? `**${entry.scope}:** ` : "";
	const bodyText = entry.breaking && entry.breakingNote ? `${entry.description} — ${entry.breakingNote}` : entry.description;
	return `- ${scopePrefix}${bodyText}${shaLink}`;
}

export function renderVersionBody(
	commits: readonly ChangelogCommit[],
	options?: { readonly repoUrl?: string; readonly includeMaintenance?: boolean },
): string {
	const repoUrl = options?.repoUrl ?? DEFAULT_REPO_URL;
	const includeMaintenance = options?.includeMaintenance ?? true;
	const grouped = new Map<ChangelogSectionName, string[]>();
	for (const sec of SECTION_ORDER) grouped.set(sec, []);

	for (const commit of commits) {
		const parsed = parseConventionalCommit(commit);
		if (!parsed) continue;
		const section = sectionForEntry(parsed);
		if (!includeMaintenance && section === "Maintenance") continue;
		grouped.get(section)!.push(formatCommitBullet(parsed, repoUrl));
	}

	const blocks: string[] = [];
	for (const sec of SECTION_ORDER) {
		const items = grouped.get(sec)!;
		if (items.length === 0) continue;
		blocks.push(`### ${sec}\n\n${items.join("\n")}`);
	}

	return blocks.join("\n\n");
}

export function renderVersionSection(options: {
	readonly version: string;
	readonly date?: string;
	readonly commits: readonly ChangelogCommit[];
	readonly repoUrl?: string;
	readonly includeMaintenance?: boolean;
}): string {
	const cleanVer = options.version.trim().replace(/^v/i, "");
	const isUnreleased = cleanVer.toLowerCase() === "unreleased";
	const heading = isUnreleased
		? "## [Unreleased]"
		: `## [${cleanVer}] - ${options.date ?? new Date().toISOString().slice(0, 10)}`;
	const body = renderVersionBody(options.commits, {
		repoUrl: options.repoUrl,
		includeMaintenance: options.includeMaintenance,
	});
	if (!body) {
		return isUnreleased ? `${heading}\n` : `${heading}\n\n- Maintenance release.\n`;
	}
	return `${heading}\n\n${body}\n`;
}

function buildCompareLinks(versionsNewestFirst: readonly string[], repoUrl: string): string {
	const cleanRepo = repoUrl.replace(/\/+$/, "");
	const links: string[] = [];
	if (versionsNewestFirst.length > 0) {
		links.push(`[Unreleased]: ${cleanRepo}/compare/v${versionsNewestFirst[0]}...HEAD`);
	}
	for (let i = 0; i < versionsNewestFirst.length; i++) {
		const ver = versionsNewestFirst[i]!;
		const prev = versionsNewestFirst[i + 1];
		if (prev) {
			links.push(`[${ver}]: ${cleanRepo}/compare/v${prev}...v${ver}`);
		} else {
			links.push(`[${ver}]: ${cleanRepo}/releases/tag/v${ver}`);
		}
	}
	return links.join("\n");
}

function extractExistingVersions(content: string): string[] {
	const versions: string[] = [];
	for (const match of content.matchAll(/^## \[([0-9]+\.[0-9]+\.[0-9]+(?:-[^\]]+)?)\]/gm)) {
		const v = match[1]!;
		if (!versions.includes(v)) versions.push(v);
	}
	return versions;
}

function stripReferenceLinksFooter(content: string): string {
	return content.replace(/\n+(?:\[(?:Unreleased|[0-9]+\.[0-9]+\.[0-9]+(?:-[^\]]+)?)\]:\s+https?:\/\/[^\n]+\n?)+\s*$/, "").trimEnd();
}

export function upsertChangelog(
	existingContent: string,
	options: {
		readonly version: string;
		readonly date?: string;
		readonly commits: readonly ChangelogCommit[];
		readonly repoUrl?: string;
		readonly clearUnreleased?: boolean;
	},
): { readonly content: string; readonly sectionBody: string } {
	const repoUrl = options.repoUrl ?? DEFAULT_REPO_URL;
	const cleanVer = options.version.trim().replace(/^v/i, "");
	const sectionBody = renderVersionBody(options.commits, { repoUrl });
	const newSection = renderVersionSection({
		version: cleanVer,
		date: options.date,
		commits: options.commits,
		repoUrl,
	}).trimEnd();

	let body = stripReferenceLinksFooter(existingContent || `${CHANGELOG_HEADER}\n\n## [Unreleased]\n`);

	// Ensure header + Unreleased section exist
	if (!/^## \[Unreleased\]/m.test(body)) {
		body = `${CHANGELOG_HEADER}\n\n## [Unreleased]\n\n${body.replace(/^# Changelog[\s\S]*?(?=^## \[|$)/m, "").trim()}`.trimEnd();
	}

	// Split into sections starting with `## [`
	const firstSectionIdx = body.search(/^## \[/m);
	const preamble = firstSectionIdx >= 0 ? body.slice(0, firstSectionIdx).trimEnd() : CHANGELOG_HEADER;
	const sectionsText = firstSectionIdx >= 0 ? body.slice(firstSectionIdx) : "";

	// Parse sections manually using heading boundaries for reliable matching
	const headingMatches = [...sectionsText.matchAll(/^## \[([^\]]+)\][^\n]*/gm)];
	const parsedSections: { readonly key: string; readonly text: string }[] = [];
	for (let i = 0; i < headingMatches.length; i++) {
		const cur = headingMatches[i]!;
		const start = cur.index ?? 0;
		const end = i + 1 < headingMatches.length ? (headingMatches[i + 1]!.index ?? sectionsText.length) : sectionsText.length;
		parsedSections.push({
			key: cur[1]!,
			text: sectionsText.slice(start, end).trimEnd(),
		});
	}

	const outSections: string[] = [];
	let inserted = false;
	const isUnreleasedTarget = cleanVer.toLowerCase() === "unreleased";

	for (const sec of parsedSections) {
		if (sec.key.toLowerCase() === "unreleased") {
			if (isUnreleasedTarget) {
				outSections.push(newSection);
				inserted = true;
			} else {
				outSections.push(options.clearUnreleased ? "## [Unreleased]" : sec.text);
				if (!parsedSections.some((s) => s.key === cleanVer)) {
					outSections.push(newSection);
					inserted = true;
				}
			}
			continue;
		}
		if (!isUnreleasedTarget && sec.key === cleanVer) {
			outSections.push(newSection);
			inserted = true;
			continue;
		}
		outSections.push(sec.text);
	}

	if (!inserted) {
		if (isUnreleasedTarget) {
			outSections.unshift(newSection);
		} else {
			outSections.push(newSection);
		}
	}

	const assembled = `${preamble}\n\n${outSections.join("\n\n")}`.trimEnd();
	const versions = extractExistingVersions(assembled);
	const links = buildCompareLinks(versions, repoUrl);
	const finalContent = links ? `${assembled}\n\n${links}\n` : `${assembled}\n`;
	return { content: finalContent, sectionBody: sectionBody || "- Maintenance release." };
}

export function generateFullChangelog(options: {
	readonly releasesNewestFirst: readonly ChangelogReleaseSpec[];
	readonly unreleasedCommits?: readonly ChangelogCommit[];
	readonly repoUrl?: string;
}): string {
	const repoUrl = options.repoUrl ?? DEFAULT_REPO_URL;
	const sections: string[] = [];
	sections.push(
		renderVersionSection({
			version: "Unreleased",
			commits: options.unreleasedCommits ?? [],
			repoUrl,
		}).trimEnd(),
	);

	for (const rel of options.releasesNewestFirst) {
		sections.push(
			renderVersionSection({
				version: rel.version,
				date: rel.date,
				commits: rel.commits,
				repoUrl,
			}).trimEnd(),
		);
	}

	const versions = options.releasesNewestFirst.map((r) => r.version.replace(/^v/i, ""));
	const links = buildCompareLinks(versions, repoUrl);
	const assembled = `${CHANGELOG_HEADER}\n\n${sections.join("\n\n")}`.trimEnd();
	return links ? `${assembled}\n\n${links}\n` : `${assembled}\n`;
}

function readGitRangeCommits(range: string): ChangelogCommit[] {
	const raw = execFileSync("git", ["log", range, "--format=%H%x1f%s%x1f%b%x1e"], {
		encoding: "utf8",
	});
	return parseGitChangelogCommits(raw);
}

function readGitTagsOldestFirst(): { readonly tag: string; readonly version: string; readonly date: string }[] {
	const raw = execFileSync(
		"git",
		["for-each-ref", "--sort=v:refname", "--format=%(refname:short)\t%(creatordate:short)", "refs/tags/v*"],
		{ encoding: "utf8" },
	);
	const tags: { tag: string; version: string; date: string }[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const [tag, date] = trimmed.split("\t");
		if (!tag) continue;
		const version = tag.replace(/^v/i, "");
		if (!/^\d+\.\d+\.\d+/.test(version)) continue;
		tags.push({ tag, version, date: date || new Date().toISOString().slice(0, 10) });
	}
	return tags;
}

function runCli(argv: readonly string[]): void {
	const getFlag = (name: string): string | undefined => {
		const idx = argv.indexOf(name);
		return idx >= 0 ? argv[idx + 1] : undefined;
	};
	const hasFlag = (name: string): boolean => argv.includes(name);

	const filePath = path.resolve(getFlag("--file") ?? "CHANGELOG.md");
	const repoUrl = getFlag("--repo-url") ?? DEFAULT_REPO_URL;
	const printSectionPath = getFlag("--print-section");

	if (hasFlag("--regenerate")) {
		const tags = readGitTagsOldestFirst();
		const releasesOldestFirst: ChangelogReleaseSpec[] = [];
		for (let i = 0; i < tags.length; i++) {
			const cur = tags[i]!;
			const prev = tags[i - 1];
			const range = prev ? `${prev.tag}..${cur.tag}` : cur.tag;
			releasesOldestFirst.push({
				version: cur.version,
				tag: cur.tag,
				date: cur.date,
				commits: readGitRangeCommits(range),
			});
		}
		const latestTag = tags[tags.length - 1]?.tag;
		const unreleasedCommits = latestTag ? readGitRangeCommits(`${latestTag}..HEAD`) : readGitRangeCommits("HEAD");
		const full = generateFullChangelog({
			releasesNewestFirst: [...releasesOldestFirst].reverse(),
			unreleasedCommits,
			repoUrl,
		});
		fs.writeFileSync(filePath, full, "utf8");
		process.stdout.write(`Generated ${filePath} (${tags.length} release(s), ${unreleasedCommits.length} unreleased commit(s)).\n`);
		return;
	}

	const version = getFlag("--version")?.trim();
	if (!version) {
		throw new Error(
			"Usage: node tools/update-changelog.ts --version <x.y.z|Unreleased> [--from-tag <vX.Y.Z>] [--date YYYY-MM-DD] [--file CHANGELOG.md] [--print-section <path>] | --regenerate",
		);
	}
	const fromTag = getFlag("--from-tag")?.trim() || undefined;
	const date = getFlag("--date")?.trim() || new Date().toISOString().slice(0, 10);
	const range = fromTag ? `${fromTag}..HEAD` : "HEAD";
	const commits = readGitRangeCommits(range);
	const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
	const { content, sectionBody } = upsertChangelog(existing, {
		version,
		date,
		commits,
		repoUrl,
		clearUnreleased: version.toLowerCase() !== "unreleased",
	});
	fs.writeFileSync(filePath, content, "utf8");
	if (printSectionPath) {
		fs.writeFileSync(path.resolve(printSectionPath), `${sectionBody}\n`, "utf8");
	}
	process.stdout.write(`Updated ${filePath} for ${version} (${commits.length} commit(s)).\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	runCli(process.argv.slice(2));
}
