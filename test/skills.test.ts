import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfigFile, parseCliConfig, resolveRepoOverride, writeStarterConfig } from "../src/config.ts";
import { discoverSkills, loadSelectedSkills, loadSkillContent, parseSkillFrontmatter } from "../src/skills.ts";

test("parseSkillFrontmatter handles single-line, quoted, folded, literal, and fallback descriptions without retaining body", () => {
	const single = parseSkillFrontmatter(
		[
			"---",
			"name: security-audit",
			'description: "Audit repo for auth & injection flaws"',
			"---",
			"# Security Audit",
			"Full instructions body here.",
		].join("\n"),
		"/tmp/skills/sec/SKILL.md",
		"user",
	);
	assert.equal(single.name, "security-audit");
	assert.equal(single.description, "Audit repo for auth & injection flaws");
	assert.equal(single.source, "user");
	assert.equal("body" in single, false);

	const folded = parseSkillFrontmatter(
		[
			"---",
			"name: dep-check",
			"description: >",
			"  Inspect dependencies for",
			"  outdated or risky packages.",
			"---",
			"Body text.",
		].join("\n"),
		"/tmp/skills/dep/SKILL.md",
		"pi",
	);
	assert.equal(folded.name, "dep-check");
	assert.equal(folded.description, "Inspect dependencies for outdated or risky packages.");

	const literal = parseSkillFrontmatter(
		[
			"---",
			"description: |",
			"  First line.",
			"  Second line.",
			"---",
			"Body content.",
		].join("\n"),
		"/tmp/skills/fallback-name/SKILL.md",
		"repo",
	);
	assert.equal(literal.name, "fallback-name");
	assert.equal(literal.description, "First line. Second line.");

	const plain = parseSkillFrontmatter("# My Skill\n\nCheck code quality thoroughly.\n", "/tmp/skills/plain/SKILL.md", "claude");
	assert.equal(plain.name, "plain");
	assert.equal(plain.description, "Check code quality thoroughly.");
});

test("discoverSkills enforces precedence, source/allow/deny filters, default_skills, and lazy loadSelectedSkills", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-skills-"));
	try {
		const homeDir = path.join(tmpDir, "home");
		const repoPath = path.join(tmpDir, "repo");
		const configSkillsDir = path.join(tmpDir, "custom-skills");
		const piDir = path.join(homeDir, ".pi", "agent");

		const writeSkill = async (dir: string, name: string, desc: string, body: string) => {
			await fs.mkdir(dir, { recursive: true });
			await fs.writeFile(
				path.join(dir, "SKILL.md"),
				`---\nname: ${name}\ndescription: ${desc}\n---\n${body}\n`,
				"utf8",
			);
		};

		// Same skill name "audit" in repo, config, user, pi, claude -> repo wins
		await writeSkill(path.join(repoPath, ".agents", "skills", "audit"), "audit", "Repo audit", "REPO BODY");
		await writeSkill(path.join(configSkillsDir, "audit"), "audit", "Config audit", "CONFIG BODY");
		await writeSkill(path.join(configSkillsDir, "perf"), "perf", "Config perf check", "PERF BODY");
		await writeSkill(path.join(homeDir, ".config", "pr-shepherd", "skills", "docs"), "docs", "User docs check", "DOCS BODY");
		await writeSkill(path.join(piDir, "skills", "tdd"), "tdd", "Pi TDD workflow", "TDD BODY");
		await writeSkill(path.join(homeDir, ".claude", "skills", "claude-only"), "claude-only", "Claude skill", "CLAUDE BODY");

		// 1. Full discovery with precedence + default_skills sorting
		const all = discoverSkills({
			repoPath,
			skillDirs: [configSkillsDir],
			piAgentDir: piDir,
			homeDir,
			env: {},
			defaultSkills: ["tdd"],
		});
		assert.deepEqual(
			all.map((s) => `${s.name}:${s.source}${s.isDefault ? "*" : ""}`),
			["tdd:pi*", "audit:repo", "perf:config", "docs:user", "claude-only:claude"],
		);
		// Bodies are NOT present on DiscoveredSkill metadata
		for (const s of all) {
			assert.equal("body" in s, false);
		}

		// 2. skillSources restricts which sources are scanned
		const noClaude = discoverSkills({
			repoPath,
			skillDirs: [configSkillsDir],
			skillSources: ["repo", "config"],
			piAgentDir: piDir,
			homeDir,
			env: {},
		});
		assert.deepEqual(
			noClaude.map((s) => s.name),
			["audit", "perf"],
		);

		// 3. enabledSkills / repoEnabledSkills / disabledSkills filter catalog cleanly
		const filtered = discoverSkills({
			repoPath,
			skillDirs: [configSkillsDir],
			piAgentDir: piDir,
			homeDir,
			env: {},
			enabledSkills: ["audit", "perf", "docs"],
			disabledSkills: ["docs"],
		});
		assert.deepEqual(
			filtered.map((s) => s.name),
			["audit", "perf"],
		);

		// 4. loadSelectedSkills loads body lazily only for chosen skills and errors on unknown names
		const loaded = loadSelectedSkills(all, ["audit", "TDD"]);
		assert.equal(loaded.length, 2);
		assert.equal(loaded[0]!.name, "audit");
		assert.equal(loaded[0]!.body, "REPO BODY");
		assert.equal(loaded[1]!.name, "tdd");
		assert.equal(loaded[1]!.body, "TDD BODY");

		const singleLoaded = loadSkillContent(all.find((s) => s.name === "perf")!);
		assert.equal(singleLoaded.body, "PERF BODY");

		assert.throws(() => loadSelectedSkills(all, ["does-not-exist"]), /Unknown skill\(s\): does-not-exist/);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("config.toml parses [skills], per-repo default_branch/enabled_skills/default_skills, and max_cost_per_run", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-skills-cfg-"));
	try {
		const cfgPath = path.join(tmpDir, "config.toml");
		await fs.writeFile(
			cfgPath,
			[
				"[budget]",
				"max_cost_per_pr = 0.50",
				"max_cost_per_run = 1.25",
				"max_daily_cost = 4.00",
				"",
				"[skills]",
				'dirs = ["./team-skills"]',
				'sources = ["repo", "config", "pi"]',
				'enabled = ["audit", "tdd"]',
				'disabled = ["noisy"]',
				"",
				'[repo."acme/api"]',
				'default_branch = "develop"',
				'enabled_skills = ["audit"]',
				'default_skills = ["audit"]',
			].join("\n"),
			"utf8",
		);

		const { data: loaded } = loadConfigFile({ configPath: cfgPath });
		assert.equal(loaded.budget?.maxCostPerRun, 1.25);
		assert.deepEqual(loaded.skillDirs, ["./team-skills"]);
		assert.deepEqual(loaded.skillSources, ["repo", "config", "pi"]);
		assert.deepEqual(loaded.enabledSkills, ["audit", "tdd"]);
		assert.deepEqual(loaded.disabledSkills, ["noisy"]);

		const ov = resolveRepoOverride(loaded.repoOverrides, "acme/api");
		assert.equal(ov?.defaultBranch, "develop");
		assert.deepEqual(ov?.enabledSkills, ["audit"]);
		assert.deepEqual(ov?.defaultSkills, ["audit"]);

		const parsed = parseCliConfig(
			["--config", cfgPath, "--max-cost-per-run", "2.00", "--skill-dir", "./cli-skills"],
			{ PR_SHEPHERD_SKILL_DIRS: "./env-skills,./cli-skills" },
		);
		assert.equal(parsed.config.budget?.maxCostPerRun, 2.0);
		assert.deepEqual(parsed.config.skillDirs, [
			path.resolve(process.cwd(), "cli-skills"),
			path.resolve(process.cwd(), "env-skills"),
			path.resolve(tmpDir, "team-skills"),
		]);
		assert.deepEqual(parsed.config.skillSources, ["repo", "config", "pi"]);
		assert.deepEqual(parsed.config.enabledSkills, ["audit", "tdd"]);
		assert.deepEqual(parsed.config.disabledSkills, ["noisy"]);

		const starterPath = path.join(tmpDir, "starter.toml");
		writeStarterConfig(starterPath, parsed.config, { force: true });
		const starterText = await fs.readFile(starterPath, "utf8");
		assert.match(starterText, /max_cost_per_run = 2/);
		assert.match(starterText, /\[skills\]/);
		assert.match(starterText, /sources = \["repo", "config", "pi"\]/);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
