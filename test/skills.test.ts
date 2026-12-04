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

test("discoverSkills finds skills from installed Pi packages/extensions and enabled Claude Code plugins", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-shepherd-plugin-skills-"));
	try {
		const homeDir = path.join(tmpDir, "home");
		const repoA = path.join(tmpDir, "repo-a");
		const repoB = path.join(tmpDir, "repo-b");
		const piDir = path.join(homeDir, ".pi", "agent");
		await fs.mkdir(repoA, { recursive: true });
		await fs.mkdir(repoB, { recursive: true });

		const writeSkill = async (dir: string, name: string, desc: string, body = "BODY") => {
			await fs.mkdir(dir, { recursive: true });
			await fs.writeFile(
				path.join(dir, "SKILL.md"),
				`---\nname: ${name}\ndescription: ${desc}\n---\n${body}\n`,
				"utf8",
			);
		};

		// Repo-local .pi/skills
		await writeSkill(path.join(repoA, ".pi", "skills", "repo-pi-skill"), "repo-pi-skill", "Repo Pi skill");

		// Pi direct skill (should beat package skill of same name)
		await writeSkill(path.join(piDir, "skills", "shared-pi"), "shared-pi", "Direct Pi wins");

		// Pi git package declaring package.json pi.skills (pointing to symlinked skill dir)
		const gitPkg = path.join(piDir, "git", "github.com", "acme", "team-plugins");
		await writeSkill(path.join(gitPkg, "real-skills", "supply-chain"), "supply-chain", "From git package");
		await writeSkill(path.join(gitPkg, "real-skills", "shared-pi"), "shared-pi", "From git package (shadowed)");
		await fs.mkdir(path.join(gitPkg, "pi-skills"), { recursive: true });
		await fs.symlink(
			path.join(gitPkg, "real-skills", "supply-chain"),
			path.join(gitPkg, "pi-skills", "supply-chain"),
		);
		await fs.symlink(
			path.join(gitPkg, "real-skills", "shared-pi"),
			path.join(gitPkg, "pi-skills", "shared-pi"),
		);
		await fs.writeFile(
			path.join(gitPkg, "package.json"),
			JSON.stringify({ name: "team-plugins", pi: { skills: ["./pi-skills"] } }),
			"utf8",
		);

		// Pi npm package with default skills/ dir (no pi.skills field) + version suffix in settings
		const npmPkg = path.join(piDir, "npm", "node_modules", "@acme", "pi-ext");
		await writeSkill(path.join(npmPkg, "skills", "diagram"), "diagram", "From npm package");
		await fs.writeFile(path.join(npmPkg, "package.json"), JSON.stringify({ name: "@acme/pi-ext" }), "utf8");

		// Pi npm package explicitly opted out with skills: []
		const mutedPkg = path.join(piDir, "npm", "node_modules", "muted-pkg");
		await writeSkill(path.join(mutedPkg, "skills", "muted-skill"), "muted-skill", "Should be skipped");

		// Pi extension under <piDir>/extensions/<ext>/skills
		await writeSkill(path.join(piDir, "extensions", "my-ext", "skills", "ext-skill"), "ext-skill", "From Pi extension");

		// Pi settings.json top-level extra skill file
		await writeSkill(path.join(piDir, "extra", "single"), "extra-single", "From settings.skills");

		await fs.writeFile(
			path.join(piDir, "settings.json"),
			JSON.stringify({
				skills: ["./extra/single/SKILL.md"],
				packages: [
					"git:github.com/acme/team-plugins@main",
					"npm:@acme/pi-ext@1.2.3",
					{ source: "npm:muted-pkg", skills: [] },
				],
			}),
			"utf8",
		);

		// Claude Code plugins: active version vs stale cached version, disabled plugin, project-scoped plugin, custom plugin.json skills
		const claudeDir = path.join(homeDir, ".claude");
		const activePlugin = path.join(claudeDir, "plugins", "cache", "mkt", "dev-essentials", "new-sha");
		const stalePlugin = path.join(claudeDir, "plugins", "cache", "mkt", "dev-essentials", "old-sha");
		const disabledPlugin = path.join(claudeDir, "plugins", "cache", "mkt", "disabled-one", "1.0.0");
		const projectPlugin = path.join(claudeDir, "plugins", "cache", "mkt", "project-only", "1.0.0");
		const customManifestPlugin = path.join(claudeDir, "plugins", "cache", "mkt", "custom-manifest", "1.0.0");

		await writeSkill(path.join(activePlugin, "skills", "claude-plugin-skill"), "claude-plugin-skill", "Active SHA");
		await writeSkill(path.join(stalePlugin, "skills", "stale-only"), "stale-only", "Stale SHA should not load");
		await writeSkill(path.join(disabledPlugin, "skills", "disabled-skill"), "disabled-skill", "Disabled plugin");
		await writeSkill(path.join(projectPlugin, "skills", "proj-skill"), "proj-skill", "Project-scoped skill");
		await writeSkill(path.join(customManifestPlugin, "custom-skills", "manifest-skill"), "manifest-skill", "Custom plugin.json path");
		await fs.mkdir(path.join(customManifestPlugin, ".claude-plugin"), { recursive: true });
		await fs.writeFile(
			path.join(customManifestPlugin, ".claude-plugin", "plugin.json"),
			JSON.stringify({ name: "custom-manifest", skills: ["./custom-skills"] }),
			"utf8",
		);

		await fs.mkdir(path.join(claudeDir, "plugins"), { recursive: true });
		await fs.writeFile(
			path.join(claudeDir, "settings.json"),
			JSON.stringify({
				enabledPlugins: {
					"dev-essentials@mkt": true,
					"disabled-one@mkt": false,
					"custom-manifest@mkt": true,
				},
			}),
			"utf8",
		);
		await fs.writeFile(
			path.join(claudeDir, "plugins", "installed_plugins.json"),
			JSON.stringify({
				version: 2,
				plugins: {
					"dev-essentials@mkt": [{ scope: "user", installPath: activePlugin }],
					"disabled-one@mkt": [{ scope: "user", installPath: disabledPlugin }],
					"project-only@mkt": [{ scope: "project", projectPath: repoA, installPath: projectPlugin }],
					"custom-manifest@mkt": [{ scope: "user", installPath: customManifestPlugin }],
				},
			}),
			"utf8",
		);

		// Repo A sees repo-pi-skill, all Pi package/extension skills, enabled Claude user plugins, AND project-only plugin for repoA
		const skillsA = discoverSkills({ repoPath: repoA, piAgentDir: piDir, homeDir, env: {} });
		const namesA = skillsA.map((s) => `${s.name}:${s.source}`);
		assert.ok(namesA.includes("repo-pi-skill:repo"));
		assert.ok(namesA.includes("shared-pi:pi"));
		assert.equal(skillsA.find((s) => s.name === "shared-pi")?.description, "Direct Pi wins");
		assert.ok(namesA.includes("supply-chain:pi"));
		assert.ok(namesA.includes("diagram:pi"));
		assert.ok(namesA.includes("ext-skill:pi"));
		assert.ok(namesA.includes("extra-single:pi"));
		assert.ok(namesA.includes("claude-plugin-skill:claude"));
		assert.ok(namesA.includes("manifest-skill:claude"));
		assert.ok(namesA.includes("proj-skill:claude"));
		assert.ok(!namesA.some((n) => n.startsWith("muted-skill:")));
		assert.ok(!namesA.some((n) => n.startsWith("stale-only:")));
		assert.ok(!namesA.some((n) => n.startsWith("disabled-skill:")));

		// Repo B does NOT get repoA's project-scoped plugin, and can locally disable dev-essentials via .claude/settings.local.json
		await fs.mkdir(path.join(repoB, ".claude"), { recursive: true });
		await fs.writeFile(
			path.join(repoB, ".claude", "settings.local.json"),
			JSON.stringify({ enabledPlugins: { "dev-essentials@mkt": false } }),
			"utf8",
		);
		const skillsB = discoverSkills({ repoPath: repoB, piAgentDir: piDir, homeDir, env: {} });
		const namesB = skillsB.map((s) => s.name);
		assert.ok(!namesB.includes("proj-skill"));
		assert.ok(!namesB.includes("claude-plugin-skill"));
		assert.ok(namesB.includes("manifest-skill"));
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
