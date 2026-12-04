import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type SkillSource = "repo" | "config" | "user" | "pi" | "claude";

export const ALL_SKILL_SOURCES: readonly SkillSource[] = ["repo", "config", "user", "pi", "claude"];

export const VALID_SKILL_SOURCES: ReadonlySet<string> = new Set(ALL_SKILL_SOURCES);

const SOURCE_PRIORITY: Record<SkillSource, number> = {
	repo: 0,
	config: 1,
	user: 2,
	pi: 3,
	claude: 4,
};

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".turbo", "target"]);
const MAX_SCAN_DEPTH = 4;

/** Metadata-only representation returned by discovery (full body is NOT loaded until selected for a run). */
export interface DiscoveredSkill {
	readonly name: string;
	readonly description: string;
	readonly filePath: string;
	readonly baseDir: string;
	readonly source: SkillSource;
	readonly isDefault?: boolean;
}

/** Full skill content loaded lazily only for skills explicitly selected for a repo run. */
export interface LoadedSkill extends DiscoveredSkill {
	readonly body: string;
}

export interface DiscoverSkillsOptions {
	readonly repoPath?: string;
	readonly skillDirs?: readonly string[];
	readonly skillSources?: readonly SkillSource[];
	readonly enabledSkills?: readonly string[];
	readonly disabledSkills?: readonly string[];
	readonly repoEnabledSkills?: readonly string[];
	readonly defaultSkills?: readonly string[];
	readonly piAgentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly homeDir?: string;
}

function unquoteYamlScalar(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
		return trimmed
			.slice(1, -1)
			.replace(/\\n/g, "\n")
			.replace(/\\"/g, '"')
			.replace(/\\\\/g, "\\");
	}
	if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
		return trimmed.slice(1, -1).replace(/''/g, "'");
	}
	return trimmed;
}

interface ParsedFrontmatter {
	readonly name?: string;
	readonly description?: string;
	readonly body: string;
}

function splitFrontmatterAndBody(rawText: string): ParsedFrontmatter {
	const text = rawText.replace(/^\uFEFF/, "");
	const lines = text.split(/\r?\n/);
	if (lines[0]?.trim() !== "---") {
		return { body: text.trim() };
	}

	let endIdx = -1;
	for (let i = 1; i < lines.length; i++) {
		const trimmed = lines[i]!.trim();
		if (trimmed === "---" || trimmed === "...") {
			endIdx = i;
			break;
		}
	}
	if (endIdx < 0) {
		return { body: text.trim() };
	}

	const fmLines = lines.slice(1, endIdx);
	const body = lines
		.slice(endIdx + 1)
		.join("\n")
		.trim();

	let name: string | undefined;
	let description: string | undefined;

	for (let i = 0; i < fmLines.length; i++) {
		const line = fmLines[i]!;
		const match = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
		if (!match) continue;
		const key = match[1]!.toLowerCase();
		const rest = match[2]!.trim();

		if (key !== "name" && key !== "description") continue;

		// Handle YAML block scalar (|, |-, |+, >, >-, >+) or indented continuation lines
		const isFolded = /^>[+-]?$/.test(rest);
		const isLiteral = /^\|[+-]?$/.test(rest);
		if (isFolded || isLiteral || rest === "") {
			const blockLines: string[] = [];
			let j = i + 1;
			while (j < fmLines.length) {
				const nextLine = fmLines[j]!;
				if (nextLine.trim() === "") {
					blockLines.push("");
					j++;
					continue;
				}
				if (/^[ \t]+/.test(nextLine)) {
					blockLines.push(nextLine);
					j++;
					continue;
				}
				break;
			}
			i = j - 1;
			const nonEmptyIndents = blockLines
				.filter((l) => l.trim().length > 0)
				.map((l) => l.match(/^([ \t]*)/)?.[1]?.length ?? 0);
			const minIndent = nonEmptyIndents.length > 0 ? Math.min(...nonEmptyIndents) : 0;
			const dedented = blockLines.map((l) => (l.length >= minIndent ? l.slice(minIndent) : l.trimStart()));
			const value = isLiteral
				? dedented.join("\n").trim()
				: dedented
						.map((l) => l.trim())
						.filter(Boolean)
						.join(" ")
						.trim();
			if (key === "name" && value) name = value;
			if (key === "description" && value) description = value;
		} else {
			// Check for unquoted multiline continuation (e.g. indented lines directly below a plain scalar)
			const parts = [unquoteYamlScalar(rest)];
			if (!rest.startsWith('"') && !rest.startsWith("'")) {
				let j = i + 1;
				while (j < fmLines.length && /^[ \t]+\S/.test(fmLines[j]!)) {
					parts.push(fmLines[j]!.trim());
					j++;
				}
				i = j - 1;
			}
			const value = parts.join(" ").trim();
			if (key === "name" && value) name = value;
			if (key === "description" && value) description = value;
		}
	}

	return { name, description, body };
}

function fallbackDescriptionFromBody(body: string): string {
	for (const line of body.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("```") || trimmed === "---") continue;
		return trimmed.length > 180 ? `${trimmed.slice(0, 177)}...` : trimmed;
	}
	return "";
}

/** Parse lightweight metadata from SKILL.md without retaining the full body in the discovery catalog. */
export function parseSkillFrontmatter(rawText: string, filePath: string, source: SkillSource): DiscoveredSkill {
	const parsed = splitFrontmatterAndBody(rawText);
	const resolvedFile = path.resolve(filePath);
	const baseDir = path.dirname(resolvedFile);
	const name = parsed.name?.trim() || path.basename(baseDir);
	const description = (parsed.description?.trim() || fallbackDescriptionFromBody(parsed.body)).replace(/\s+/g, " ");
	return {
		name,
		description,
		filePath: resolvedFile,
		baseDir,
		source,
	};
}

/** Lazily load the full markdown body for a discovered skill. */
export function loadSkillContent(skill: DiscoveredSkill): LoadedSkill {
	const raw = fs.readFileSync(skill.filePath, "utf8");
	const parsed = splitFrontmatterAndBody(raw);
	return {
		...skill,
		body: parsed.body,
	};
}

function scanSkillFilesInDir(rootDir: string, maxDepth = MAX_SCAN_DEPTH): string[] {
	const results: string[] = [];
	const visitedRealDirs = new Set<string>();

	const walk = (dir: string, depth: number) => {
		if (depth > maxDepth) return;
		let realDir: string;
		try {
			realDir = fs.realpathSync(dir);
		} catch {
			return;
		}
		if (visitedRealDirs.has(realDir)) return;
		visitedRealDirs.add(realDir);

		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}

		// Sort deterministically so sibling scan order is stable across filesystems
		entries.sort((a, b) => a.name.localeCompare(b.name));

		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			if (entry.isFile() || entry.isSymbolicLink()) {
				if (entry.name.toUpperCase() === "SKILL.MD") {
					try {
						if (fs.statSync(full).isFile()) {
							results.push(full);
						}
					} catch {
						// Broken symlink — skip
					}
					continue;
				}
			}
			if (entry.isDirectory() || entry.isSymbolicLink()) {
				if (IGNORED_DIRS.has(entry.name)) continue;
				if (entry.isSymbolicLink()) {
					try {
						if (!fs.statSync(full).isDirectory()) continue;
					} catch {
						continue;
					}
				}
				walk(full, depth + 1);
			}
		}
	};

	walk(rootDir, 0);
	return results;
}

function defaultUserSkillsDir(env: NodeJS.ProcessEnv, homeDir: string): string {
	const xdg = env.XDG_CONFIG_HOME?.trim();
	const base = xdg
		? xdg.startsWith("~/")
			? path.join(homeDir, xdg.slice(2))
			: path.resolve(xdg)
		: path.join(homeDir, ".config");
	return path.join(base, "pr-shepherd", "skills");
}

function defaultPiSkillsDir(piAgentDir: string | undefined, env: NodeJS.ProcessEnv, homeDir: string): string {
	if (piAgentDir?.trim()) return path.join(piAgentDir.trim(), "skills");
	const envDir = env.PI_CODING_AGENT_DIR?.trim();
	if (envDir) {
		const expanded = envDir.startsWith("~/") ? path.join(homeDir, envDir.slice(2)) : path.resolve(envDir);
		return path.join(expanded, "skills");
	}
	return path.join(homeDir, ".pi", "agent", "skills");
}

/**
 * Discover SKILL.md metadata across enabled sources in strict precedence order:
 *   repo > config > user > pi > claude
 *
 * Returns lightweight `DiscoveredSkill` metadata only; full bodies are NOT loaded
 * until `loadSelectedSkills()` is called for the user's chosen skill(s).
 */
export function discoverSkills(options: DiscoverSkillsOptions = {}): DiscoveredSkill[] {
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? os.homedir();
	const activeSources = new Set<SkillSource>(
		options.skillSources && options.skillSources.length > 0 ? options.skillSources : ALL_SKILL_SOURCES,
	);

	const sourceRoots: Array<{ source: SkillSource; dirs: string[] }> = [];
	if (activeSources.has("repo") && options.repoPath?.trim()) {
		const rp = path.resolve(options.repoPath);
		sourceRoots.push({
			source: "repo",
			dirs: [
				path.join(rp, ".agents", "skills"),
				path.join(rp, ".claude", "skills"),
				path.join(rp, ".pr-shepherd", "skills"),
			],
		});
	}
	if (activeSources.has("config") && options.skillDirs && options.skillDirs.length > 0) {
		sourceRoots.push({
			source: "config",
			dirs: options.skillDirs.map((d) => path.resolve(d)),
		});
	}
	if (activeSources.has("user")) {
		sourceRoots.push({
			source: "user",
			dirs: [defaultUserSkillsDir(env, homeDir)],
		});
	}
	if (activeSources.has("pi")) {
		sourceRoots.push({
			source: "pi",
			dirs: [defaultPiSkillsDir(options.piAgentDir, env, homeDir)],
		});
	}
	if (activeSources.has("claude")) {
		sourceRoots.push({
			source: "claude",
			dirs: [path.join(homeDir, ".claude", "skills")],
		});
	}

	const globalAllow =
		options.enabledSkills && options.enabledSkills.length > 0
			? new Set(options.enabledSkills.map((s) => s.trim().toLowerCase()).filter(Boolean))
			: undefined;
	const repoAllow =
		options.repoEnabledSkills && options.repoEnabledSkills.length > 0
			? new Set(options.repoEnabledSkills.map((s) => s.trim().toLowerCase()).filter(Boolean))
			: undefined;
	const denySet =
		options.disabledSkills && options.disabledSkills.length > 0
			? new Set(options.disabledSkills.map((s) => s.trim().toLowerCase()).filter(Boolean))
			: undefined;
	const defaultSet =
		options.defaultSkills && options.defaultSkills.length > 0
			? new Set(options.defaultSkills.map((s) => s.trim().toLowerCase()).filter(Boolean))
			: undefined;

	const byName = new Map<string, DiscoveredSkill>();
	for (const { source, dirs } of sourceRoots) {
		for (const dir of dirs) {
			if (!fs.existsSync(dir)) continue;
			const files = scanSkillFilesInDir(dir);
			for (const filePath of files) {
				let raw: string;
				try {
					raw = fs.readFileSync(filePath, "utf8");
				} catch {
					continue;
				}
				const meta = parseSkillFrontmatter(raw, filePath, source);
				const norm = meta.name.toLowerCase();
				if (byName.has(norm)) continue; // Higher-precedence source already registered this skill name
				if (globalAllow && !globalAllow.has(norm)) continue;
				if (repoAllow && !repoAllow.has(norm)) continue;
				if (denySet?.has(norm)) continue;
				byName.set(norm, defaultSet?.has(norm) ? { ...meta, isDefault: true } : meta);
			}
		}
	}

	return [...byName.values()].sort((a, b) => {
		const defDiff = (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0);
		if (defDiff !== 0) return defDiff;
		const srcDiff = SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source];
		if (srcDiff !== 0) return srcDiff;
		return a.name.localeCompare(b.name);
	});
}

/**
 * Load full SKILL.md bodies strictly for the requested skill names.
 * Throws a descriptive error if any requested skill is not found in the discovered catalog.
 */
export function loadSelectedSkills(
	catalog: readonly DiscoveredSkill[],
	requestedNames: readonly string[],
): LoadedSkill[] {
	if (requestedNames.length === 0) return [];
	const byNorm = new Map<string, DiscoveredSkill>();
	for (const skill of catalog) {
		byNorm.set(skill.name.toLowerCase(), skill);
	}

	const seen = new Set<string>();
	const loaded: LoadedSkill[] = [];
	const missing: string[] = [];

	for (const rawName of requestedNames) {
		const trimmed = rawName.trim();
		if (!trimmed) continue;
		const norm = trimmed.toLowerCase();
		if (seen.has(norm)) continue;
		seen.add(norm);
		const found = byNorm.get(norm);
		if (!found) {
			missing.push(trimmed);
			continue;
		}
		loaded.push(loadSkillContent(found));
	}

	if (missing.length > 0) {
		const available = catalog.map((s) => s.name).slice(0, 12).join(", ");
		throw new Error(
			`Unknown skill(s): ${missing.join(", ")}.${available ? ` Available skills: ${available}${catalog.length > 12 ? ", ..." : ""}` : " No skills discovered."}`,
		);
	}

	return loaded;
}
