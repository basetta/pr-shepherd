#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { stdin as input, stdout as output } from "node:process";
import readline from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ConversationView, LiveState, ModelRef } from "@earendil-works/pi-durable";
import {
	collectAvailableModels,
	defaultUserConfigPath,
	extractPositionalArgs,
	loadShepherdRuntimeConfig,
	normalizeCliArgv,
	writeStarterConfig,
} from "./config.ts";
import { formatBudgetInline, parseBudgetInput } from "./extension.ts";
import { type LoadedPiConfig, VALID_THINKING_LEVELS } from "./pi-models.ts";
import { formatPreflightReport, runStartupPreflight } from "./preflight.ts";
import { extractAssistantText, PrShepherd } from "./shepherd.ts";
import type { MergeMethod } from "./state.ts";
import { type EventLogEntry, runInteractiveTui } from "./tui.ts";
import { checkForUpdate, type UpdateCheckResult } from "./update-check.ts";

const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

function printCliUsage(): void {
	console.log(`pr-shepherd — stateful local AI pull-request review and fix shepherd

Usage:
  pr-shepherd [options]
  pr-shepherd <command> [args] [options]

Commands (one-shot, non-interactive):
  doctor [--json]            Run startup preflight checks (repos, gh CLI auth, SSH git auth, sandbox, model config)
  status [--json]            Show watched repos, tracked PRs, findings, sandbox state, and pending approvals
  config [--json]            Show effective configuration, value sources, and sandbox status
  approvals [--json]         List parked GitHub review, git push, and PR creation approvals
  gc [--json]                Prune orphaned PR and repo-run worktrees on disk
  export <pr> [file.md]      Export PR findings & Q&A as Markdown (stdout or file)
  skills [repo] [--json]     List discovered SKILL.md skills with source and description
  runs [repo] [--json]       List repo-level agent runs, findings, and status
  export-run <runId> [file]  Export repo run report & findings as Markdown (stdout or file)

Options:
  -h, --help                 Show this help message and exit
  -v, --version              Show version number and exit
  -c, --config <path>        Path to TOML config file (default: $XDG_CONFIG_HOME/pr-shepherd/config.toml)
  --init-config [path]       Write a starter config.toml (add --force to overwrite)
  -r, --repo <path>          Local git repository to watch (repeatable)
  --db <path>                SQLite database path (default: .pr-shepherd/shepherd.sqlite)
  --worktrees <dir>          Directory for isolated PR git worktrees
  --comment / --no-comment   Enable or disable GitHub PR review commenting (default: disabled / local-only)
  --auto-review / --no-auto-review
                             Auto-review newly discovered PRs or track them as queued
  --poll-ms <ms>             GitHub PR polling interval in ms (default: 60000)
  --max-concurrency <n>      Max concurrent active PR reviews (default: 3)
  --include-drafts           Also track and review draft PRs
  --notify                   Enable desktop + bell notifications
  --model <provider>/<id>    Override default model
  --thinking <level>         Set reasoning effort (off|minimal|low|medium|high|xhigh|max)
  --max-cost-per-pr <usd>    Cap cumulative USD spend per PR conversation
  --max-cost-per-run <usd>   Cap cumulative USD spend per repo-level agent run
  --max-daily-cost <usd>     Cap cumulative USD spend per UTC day
  --max-session-cost <usd>   Cap cumulative USD spend across the session
  --auto-investigate-ci      Auto-steer PR agent with failure logs when CI fails (opt-in)
  --sandbox <sbx|off>        Agent code execution: Docker Sandboxes (default) or explicit unsandboxed opt-out
  --sandbox-network <mode>   deny (default) or registries (opt into package-registry egress)
  --sandbox-agent <name>     sbx agent image name (default: shell)
  --sandbox-template <ref>   Optional sbx --template image
  --pi-agent-dir <dir>       Directory containing Pi settings.json/models.json/auth.json
  --skill-dir <dir>          Additional directory to scan for SKILL.md skills (repeatable)
  --skip-preflight           Skip interactive startup preflight prompt on auth/repo errors
  --repl                     Launch in line-based command REPL instead of TUI`);
}

const ONE_SHOT_COMMANDS = new Set([
	"doctor",
	"status",
	"config",
	"approvals",
	"gc",
	"export",
	"skills",
	"runs",
	"export-run",
]);

function formatSandboxTag(status: ReturnType<PrShepherd["getSandboxStatus"]>): string {
	if (status.executionKind === "unavailable") return "sbx:unavailable";
	if (status.executionKind === "off") return "unsandboxed";
	return `sbx:${status.network}`;
}

async function runOneShotCommand(
	command: string,
	args: readonly string[],
	asJson: boolean,
	shepherd: PrShepherd,
	meta?: {
		readonly modelConfigured: boolean;
		readonly initialRepos: readonly string[];
		readonly models?: Models;
	},
): Promise<void> {
	if (command === "doctor") {
		const storedRepos = await shepherd.listRepos(BACKGROUND_CONTEXT);
		const seenPaths = new Set(storedRepos.map((r) => path.resolve(r.localPath)));
		const repos = [
			...storedRepos,
			...(meta?.initialRepos ?? [])
				.filter((p) => !seenPaths.has(path.resolve(p)))
				.map((p) => ({
					ownerRepo: path.basename(p),
					localPath: path.resolve(p),
				})),
		];
		const model = shepherd.getDefaultModel();
		const report = await runStartupPreflight({
			repos,
			modelConfigured: meta?.modelConfigured ?? true,
			modelLabel: `${model.provider}/${model.modelId}`,
			...(meta?.models ? { models: meta.models, modelRef: model } : {}),
			...(shepherd.config.sandbox
				? { sandbox: { mode: shepherd.config.sandbox, network: shepherd.config.sandboxNetwork } }
				: {}),
		});
		if (asJson) {
			console.log(JSON.stringify(report, null, 2));
		} else {
			console.log(formatPreflightReport(report, Boolean(output.isTTY)));
		}
		if (!report.ok) {
			process.exitCode = 1;
		}
		return;
	}

	if (command === "config") {
		const sandbox = shepherd.getSandboxStatus();
		const sources = shepherd.getConfigSources();
		const payload = {
			configPath: shepherd.config.configPath ?? null,
			dbPath: shepherd.config.dbPath,
			worktreesDir: shepherd.config.worktreesDir,
			postComments: shepherd.getPostComments(),
			model: shepherd.getDefaultModel(),
			thinkingLevel: shepherd.getThinkingLevel() ?? null,
			pollIntervalMs: shepherd.config.pollIntervalMs,
			maxConcurrentReviews: shepherd.config.maxConcurrentReviews ?? 3,
			includeDrafts: shepherd.config.includeDrafts,
			autoInvestigateCi: Boolean(shepherd.config.autoInvestigateCi),
			notify: Boolean(shepherd.config.notify),
			budget: shepherd.getBudget() ?? null,
			sandbox,
			sources,
		};
		if (asJson) {
			console.log(JSON.stringify(payload, null, 2));
			return;
		}
		console.log(`PR Shepherd Configuration [${formatSandboxTag(sandbox)}]`);
		console.log(`  configPath:           ${payload.configPath ?? "(none — using CLI/env/defaults)"}`);
		console.log(`  dbPath:               ${payload.dbPath}`);
		console.log(`  worktreesDir:         ${payload.worktreesDir}`);
		console.log(`  postComments:         ${payload.postComments}  [source: ${sources.postComments}]`);
		console.log(
			`  sandbox:              ${sandbox.configuredMode} (active: ${sandbox.executionKind}, network: ${sandbox.network})`,
		);
		if (sandbox.notice) {
			console.log(`  sandboxNotice:        ${sandbox.notice}`);
		}
		console.log(
			`  model:                ${payload.model.provider}/${payload.model.modelId}  [source: ${sources.model}]`,
		);
		console.log(`  thinkingLevel:        ${payload.thinkingLevel ?? "(default)"}  [source: ${sources.thinkingLevel}]`);
		console.log(`  pollIntervalMs:       ${payload.pollIntervalMs}`);
		console.log(`  maxConcurrentReviews: ${payload.maxConcurrentReviews}`);
		return;
	}

	if (command === "status") {
		const [repos, prs, approvals, viewerLogin] = await Promise.all([
			shepherd.listRepos(BACKGROUND_CONTEXT),
			shepherd.listPrs(BACKGROUND_CONTEXT),
			shepherd.listPendingApprovals(BACKGROUND_CONTEXT),
			shepherd.getViewerLogin(BACKGROUND_CONTEXT).catch(() => undefined),
		]);
		const sandbox = shepherd.getSandboxStatus();
		const payload = {
			dbPath: shepherd.config.dbPath,
			postComments: shepherd.getPostComments(),
			model: shepherd.getDefaultModel(),
			thinkingLevel: shepherd.getThinkingLevel() ?? null,
			viewerLogin: viewerLogin ?? null,
			sandbox,
			repoCount: repos.length,
			prCount: prs.length,
			approvalCount: approvals.length,
			repos: repos.map((r) => ({ ownerRepo: r.ownerRepo, localPath: r.localPath })),
			prs: prs.map((p) => ({
				key: p.ref.key,
				number: p.ref.number,
				title: p.ref.title,
				author: p.ref.author,
				status: p.state?.status ?? "queued",
				ciOverall: p.ref.ciOverall ?? "none",
				openFindings: p.state?.findings.filter((f) => f.status === "open").length ?? 0,
				totalFindings: p.state?.findings.length ?? 0,
				awaitingApproval: p.awaitingApproval,
				reviewDecision: p.ref.reviewDecision ?? p.state?.reviewDecision ?? null,
				approvedBy: p.ref.approvedBy ?? p.state?.approvedBy ?? [],
				requestedReviewers: p.ref.requestedReviewers ?? p.state?.requestedReviewers ?? [],
				hasUnreadComments: Boolean(p.ref.hasUnreadComments || p.state?.hasUnreadComments),
				url: p.ref.url,
			})),
		};
		if (asJson) {
			console.log(JSON.stringify(payload, null, 2));
			return;
		}
		const viewerNote = payload.viewerLogin ? ` (@${payload.viewerLogin})` : "";
		console.log(
			`PR Shepherd Status${viewerNote} [${formatSandboxTag(sandbox)}] — ${payload.repoCount} repo(s), ${payload.prCount} PR(s), ${payload.approvalCount} pending approval(s)`,
		);
		if (sandbox.notice) {
			console.log(`  ${YELLOW}! ${sandbox.notice}${RESET}`);
		}
		const normViewer = payload.viewerLogin?.toLowerCase();
		for (const p of payload.prs) {
			const approverBadge =
				p.approvedBy.length > 0
					? [`approved:${p.approvedBy.map((u) => `@${u}`).join(",")}`]
					: p.reviewDecision === "APPROVED"
						? ["approved:GH"]
						: [];
			const reqForViewer = Boolean(normViewer && p.requestedReviewers.some((u) => u.toLowerCase() === normViewer));
			const badges = [
				p.status,
				...(reqForViewer ? ["review-requested"] : []),
				...approverBadge,
				`ci:${p.ciOverall}`,
				`findings:${p.openFindings}/${p.totalFindings}`,
				...(p.awaitingApproval ? ["APPROVAL"] : []),
				...(p.hasUnreadComments ? ["new-comments"] : []),
			];
			console.log(`  ${p.key}  [${badges.join(" | ")}]  ${p.title}`);
		}
		return;
	}

	if (command === "approvals") {
		const approvals = await shepherd.listPendingApprovals(BACKGROUND_CONTEXT);
		if (asJson) {
			console.log(JSON.stringify(approvals, null, 2));
			return;
		}
		if (approvals.length === 0) {
			console.log("No pending approvals.");
			return;
		}
		for (const a of approvals) {
			if (a.kind === "create_pr") {
				const target = a.ownerRepo ?? a.prKey;
				const branch = a.branchName ? ` branch:${a.branchName}` : "";
				console.log(`  [CREATE_PR] ${target} (${a.runId ?? `task ${a.taskId}`})${branch} — ${a.prTitle}`);
			} else {
				console.log(`  [${a.kind.toUpperCase()}] ${a.prKey} (task ${a.taskId}) — ${a.event}`);
			}
		}
		return;
	}

	if (command === "gc") {
		const res = await shepherd.pruneOrphanWorktrees(BACKGROUND_CONTEXT);
		if (asJson) {
			console.log(JSON.stringify(res, null, 2));
			return;
		}
		console.log(`Pruned ${res.removedPaths.length} orphaned worktree(s) across ${res.prunedRepos.length} repo(s).`);
		for (const err of res.errors) {
			console.error(`  warning: ${err}`);
		}
		return;
	}

	if (command === "export") {
		const prId = args[0];
		if (!prId) {
			throw new Error("Usage: pr-shepherd export <pr-number|owner/repo#number> [output.md]");
		}
		const { ref, markdown } = await shepherd.exportPrMarkdown(prId, BACKGROUND_CONTEXT);
		const outFile = args[1];
		if (outFile) {
			const resolved = path.resolve(outFile);
			await fs.mkdir(path.dirname(resolved), { recursive: true });
			await fs.writeFile(resolved, markdown, "utf8");
			console.log(`Exported ${ref.key} review to ${resolved}`);
		} else {
			process.stdout.write(markdown);
		}
		return;
	}

	if (command === "skills") {
		const repoArg = args[0];
		const { repo, skills } = await shepherd.listRepoSkills(repoArg, BACKGROUND_CONTEXT);
		if (asJson) {
			console.log(
				JSON.stringify(
					{
						repo: repo?.ownerRepo ?? null,
						skills: skills.map((s) => ({
							name: s.name,
							description: s.description,
							source: s.source,
							isDefault: Boolean(s.isDefault),
							filePath: s.filePath,
							baseDir: s.baseDir,
						})),
					},
					null,
					2,
				),
			);
			return;
		}
		const scopeLabel = repo ? ` for ${repo.ownerRepo}` : "";
		if (skills.length === 0) {
			console.log(`No skills discovered${scopeLabel}.`);
			return;
		}
		console.log(`Discovered ${skills.length} skill(s)${scopeLabel}:`);
		for (const s of skills) {
			const defTag = s.isDefault ? " [default]" : "";
			console.log(`  ${s.name}  [${s.source}]${defTag}  ${s.description || "(no description)"}`);
			console.log(`    ${s.filePath}`);
		}
		return;
	}

	if (command === "runs") {
		const repoArg = args[0];
		const runs = await shepherd.listRepoRuns(repoArg, BACKGROUND_CONTEXT);
		if (asJson) {
			const payload = runs.map((r) => ({
				id: r.ref.id,
				ownerRepo: r.ref.ownerRepo,
				baseBranch: r.ref.baseBranch,
				baseSha: r.ref.baseSha,
				status: r.state?.status ?? r.ref.status,
				busy: r.busy,
				awaitingApproval: r.awaitingApproval,
				skills: r.ref.skills,
				prompt: r.ref.prompt,
				openFindings: r.state?.findings.filter((f) => f.status === "open").length ?? 0,
				totalFindings: r.state?.findings.length ?? 0,
				costUsd: r.usage?.totalCost ?? 0,
				totalTokens: r.usage?.totalTokens ?? 0,
				createdPrUrl: r.state?.createdPr?.url ?? r.ref.createdPrUrl ?? null,
				worktreePath: r.ref.worktreePath,
				createdAt: r.ref.createdAt,
				updatedAt: r.ref.updatedAt,
			}));
			console.log(JSON.stringify(payload, null, 2));
			return;
		}
		if (runs.length === 0) {
			console.log(repoArg ? `No repo runs recorded for ${repoArg}.` : "No repo runs recorded yet.");
			return;
		}
		for (const r of runs) {
			const status = r.busy
				? "WORKING"
				: r.awaitingApproval
					? "APPROVAL"
					: (r.state?.status ?? r.ref.status).toUpperCase();
			const openF = r.state?.findings.filter((f) => f.status === "open").length ?? 0;
			const totalF = r.state?.findings.length ?? 0;
			const skillTag = r.ref.skills.length > 0 ? ` skills:${r.ref.skills.join(",")}` : "";
			const prTag =
				r.state?.createdPr?.url || r.ref.createdPrUrl ? ` pr:${r.state?.createdPr?.url ?? r.ref.createdPrUrl}` : "";
			console.log(
				`  ${r.ref.id}  ${r.ref.ownerRepo}  [${status}]${skillTag}  findings:${openF}/${totalF}  cost:${formatCostUsd(r.usage?.totalCost ?? 0)}${prTag}  ${r.ref.prompt}`,
			);
		}
		return;
	}

	if (command === "export-run") {
		const runId = args[0];
		if (!runId) {
			throw new Error("Usage: pr-shepherd export-run <runId> [output.md]");
		}
		const { ref, markdown } = await shepherd.exportRepoRunMarkdown(runId, BACKGROUND_CONTEXT);
		const outFile = args[1];
		if (outFile) {
			const resolved = path.resolve(outFile);
			await fs.mkdir(path.dirname(resolved), { recursive: true });
			await fs.writeFile(resolved, markdown, "utf8");
			console.log(`Exported ${ref.ownerRepo} (${ref.id}) report to ${resolved}`);
		} else {
			process.stdout.write(markdown);
		}
	}
}

function readPackageVersion(): string {
	try {
		const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
		const parsed = JSON.parse(raw) as { version?: unknown };
		return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : "0.0.0";
	} catch {
		return "0.0.0";
	}
}

async function main(): Promise<void> {
	const rawArgv = process.argv.slice(2);
	if (rawArgv.includes("--help") || rawArgv.includes("-h")) {
		printCliUsage();
		return;
	}
	if (rawArgv.includes("--version") || rawArgv.includes("-v")) {
		console.log(`pr-shepherd ${readPackageVersion()}`);
		return;
	}
	const argv = normalizeCliArgv(rawArgv);
	const forceRepl = argv.includes("--repl");
	const initConfigIdx = argv.indexOf("--init-config");
	const positional = extractPositionalArgs(argv);
	const oneShotCmd = positional[0] && ONE_SHOT_COMMANDS.has(positional[0]) ? positional[0] : undefined;

	const { config, detection, models, piConfig } = loadShepherdRuntimeConfig(argv, process.env);

	if (initConfigIdx >= 0) {
		const maybePath = argv[initConfigIdx + 1];
		const target = maybePath && !maybePath.startsWith("-") ? maybePath : defaultUserConfigPath(process.env);
		const written = writeStarterConfig(target, config, { force: argv.includes("--force") });
		console.log(`${GREEN}Wrote PR Shepherd TOML config to ${written}${RESET}`);
		console.log(`${DIM}Edit db_path, post_comments (true/false), repos, etc., then run 'pr-shepherd'.${RESET}`);
		return;
	}

	if (oneShotCmd) {
		const needsSandboxPrepare = oneShotCmd === "status" || oneShotCmd === "config";
		const shepherd = await PrShepherd.open(
			{
				config: oneShotCmd === "doctor" ? { ...config, initialRepos: [] } : config,
				models,
				startPoller: false,
				resumeTasks: false,
				prepareSandbox: needsSandboxPrepare,
			},
			BACKGROUND_CONTEXT,
		);
		try {
			await runOneShotCommand(oneShotCmd, positional.slice(1), argv.includes("--json"), shepherd, {
				modelConfigured: detection.configured,
				initialRepos: config.initialRepos,
				models,
			});
		} finally {
			await shepherd.close(BACKGROUND_CONTEXT);
		}
		return;
	}

	const eventListeners = new Set<(msg: string) => void>();
	const eventHistory: EventLogEntry[] = [];
	const subscribeEvents = (listener: (msg: string) => void) => {
		eventListeners.add(listener);
		return () => {
			eventListeners.delete(listener);
		};
	};

	const emitEvent = (msg: string) => {
		eventHistory.push({ at: Date.now(), message: msg });
		if (eventHistory.length > 200) {
			eventHistory.splice(0, eventHistory.length - 200);
		}
		for (const listener of eventListeners) {
			listener(msg);
		}
	};

	// Open SQLite and Harness once; defer sandbox/poller/task resumption until after preflight passes.
	const shepherd = await PrShepherd.open(
		{
			config,
			models,
			onEvent: emitEvent,
			startPoller: false,
			resumeTasks: false,
			registerInitialRepos: false,
			prepareSandbox: false,
		},
		BACKGROUND_CONTEXT,
	);

	const skipPreflight = argv.includes("--skip-preflight");
	if (!skipPreflight) {
		const storedRepos = await shepherd.listRepos(BACKGROUND_CONTEXT);
		const probeModel = shepherd.getDefaultModel();
		const seenPaths = new Set(storedRepos.map((r) => path.resolve(r.localPath)));
		const mergedRepos = [
			...storedRepos,
			...config.initialRepos
				.filter((p) => !seenPaths.has(path.resolve(p)))
				.map((p) => ({
					ownerRepo: path.basename(p),
					localPath: path.resolve(p),
				})),
		];
		const preflight = await runStartupPreflight({
			repos: mergedRepos,
			modelConfigured: detection.configured,
			modelLabel: `${probeModel.provider}/${probeModel.modelId}`,
			models,
			modelRef: probeModel,
			...(config.sandbox ? { sandbox: { mode: config.sandbox, network: config.sandboxNetwork } } : {}),
		});
		if (!preflight.ok) {
			console.log(formatPreflightReport(preflight, Boolean(output.isTTY)));
			for (const c of preflight.checks.filter((item) => item.status === "fail")) {
				emitEvent(`Preflight failed (${c.label}): ${c.hint ?? c.detail}`);
			}
			if (input.isTTY && output.isTTY) {
				const rlCheck = readline.createInterface({ input, output });
				let aborted = false;
				const onAbort = () => {
					aborted = true;
					rlCheck.close();
				};
				process.once("SIGINT", onAbort);
				try {
					await rlCheck.question(
						`\n${YELLOW}Press Enter to launch anyway, or Ctrl+C to exit and fix first...${RESET} `,
					);
				} catch {
					aborted = true;
				} finally {
					process.off("SIGINT", onAbort);
					rlCheck.close();
				}
				if (aborted) {
					console.log("");
					await shepherd.close(BACKGROUND_CONTEXT);
					process.exit(1);
				}
			}
		}
	}

	await shepherd.start(BACKGROUND_CONTEXT);
	let startInTui = Boolean(!forceRepl && input.isTTY && output.isTTY);
	const sandboxNotice = shepherd.sandboxNotice();
	if (sandboxNotice && !startInTui) {
		console.log(`${YELLOW}${sandboxNotice}${RESET}`);
	}
	let activeModel: ModelRef = shepherd.getDefaultModel();

	let closing = false;
	const shutdown = async () => {
		if (closing) return;
		closing = true;
		console.log(`\n${DIM}Closing harness (in-flight work and approvals are durably saved in SQLite)...${RESET}`);
		await shepherd.close(BACKGROUND_CONTEXT);
		process.exit(0);
	};

	// Non-blocking, 24h-cached check against GitHub Releases (never delays startup or throws).
	const updateCheck = checkForUpdate({ currentVersion: readPackageVersion() });

	while (true) {
		if (startInTui) {
			const action = await runInteractiveTui({
				shepherd,
				models,
				piConfig,
				currentModel: () => activeModel,
				onModelChanged: (next) => {
					activeModel = next;
				},
				subscribeEvents,
				getEventHistory: () => eventHistory,
				initialNotify: config.notify,
				updateCheck,
			});
			if (action === "quit") {
				await shutdown();
				return;
			}
			startInTui = false;
		} else {
			const action = await runRepl({
				shepherd,
				models,
				piConfig,
				dbPath: config.dbPath,
				pollIntervalMs: config.pollIntervalMs,
				detectionSource: detection.source,
				configured: detection.configured,
				thinkingLevel: config.thinkingLevel,
				currentModel: () => activeModel,
				onModelChanged: (next) => {
					activeModel = next;
				},
				subscribeEvents,
				getEventHistory: () => eventHistory,
				updateCheck,
			});
			if (action === "tui" && input.isTTY && output.isTTY) {
				startInTui = true;
				continue;
			}
			await shutdown();
			return;
		}
	}
}

async function runRepl(options: {
	readonly shepherd: PrShepherd;
	readonly models: Models;
	readonly piConfig: LoadedPiConfig;
	readonly dbPath: string;
	readonly pollIntervalMs: number;
	readonly detectionSource: string;
	readonly configured: boolean;
	readonly thinkingLevel?: string;
	readonly currentModel: () => ModelRef;
	readonly onModelChanged: (model: ModelRef) => void;
	readonly subscribeEvents: (listener: (msg: string) => void) => () => void;
	readonly getEventHistory: () => readonly EventLogEntry[];
	readonly updateCheck?: Promise<UpdateCheckResult | undefined>;
}): Promise<"quit" | "tui"> {
	const { shepherd, models, piConfig } = options;
	let rl: readline.Interface | undefined;

	const unsub = options.subscribeEvents((msg) => {
		const line = `${DIM}[${new Date().toLocaleTimeString()}]${RESET} ${CYAN}${msg}${RESET}`;
		if (rl) {
			output.write(`\r\x1b[K${line}\n`);
			rl.prompt(true);
		} else {
			console.log(line);
		}
	});

	const model = options.currentModel();
	console.log(`${BOLD}PR Shepherd${RESET} ${DIM}(@earendil-works/pi-durable)${RESET}`);
	if (shepherd.config.configPath) {
		console.log(`  Config:  ${shepherd.config.configPath}`);
	}
	console.log(`  DB:      ${options.dbPath}`);
	console.log(
		`  PR cmt:  ${shepherd.getPostComments() ? `${GREEN}enabled${RESET} ${DIM}(approval-gated)${RESET}` : `${YELLOW}disabled${RESET} ${DIM}(local-only reviews)${RESET}`}`,
	);
	console.log(
		`  Model:   ${model.provider}/${model.modelId}${options.thinkingLevel ? ` (thinking:${options.thinkingLevel})` : ""} ${DIM}(from ${options.detectionSource})${RESET}`,
	);
	if (piConfig.loadedProviders.length > 0) {
		const sources = [
			...(piConfig.modelsPath ? [piConfig.modelsPath] : []),
			...(piConfig.configProviders && piConfig.configProviders.length > 0 && shepherd.config.configPath
				? [shepherd.config.configPath]
				: []),
		];
		console.log(
			`  Proxies: ${piConfig.loadedProviders.join(", ")} ${DIM}(from ${sources.join(", ") || "config"})${RESET}`,
		);
	}
	if (piConfig.authProviders.length > 0) {
		console.log(`  Auth:    ${piConfig.authProviders.join(", ")} ${DIM}(from ${piConfig.authPath})${RESET}`);
	}
	if (piConfig.appendSystem) {
		console.log(`  Style:   ${DIM}loaded APPEND_SYSTEM.md from ${piConfig.agentDir}${RESET}`);
	}
	console.log(`  Poll:    every ${Math.round(options.pollIntervalMs / 1000)}s`);
	if (!options.configured) {
		console.log(`${YELLOW}  Warning: No provider API key or ~/.pi/agent/models.json detected.${RESET}`);
	}

	const repos = await shepherd.listRepos(BACKGROUND_CONTEXT);
	if (repos.length === 0) {
		console.log(`${DIM}  No repos watched yet. Run: add-repo /path/to/local/git/repo${RESET}`);
	} else {
		console.log(`  Repos:   ${repos.map((r) => `${r.ownerRepo} (${r.localPath})`).join(", ")}`);
	}
	console.log(`${DIM}Type 'help' for commands, or 'ui' for the interactive PR table.${RESET}\n`);

	let replClosed = false;
	if (options.updateCheck) {
		void options.updateCheck
			.then((u) => {
				if (!u || replClosed || !rl) return;
				const notice = `${YELLOW}Update available:${RESET} v${u.currentVersion} → v${u.latestVersion} ${DIM}(run: ${u.upgradeHint})${RESET}`;
				output.write(`\r\x1b[K${notice}\n`);
				rl.prompt(true);
			})
			.catch(() => {});
	}

	rl = readline.createInterface({ input, output, prompt: `${BOLD}shepherd>${RESET} ` });
	let result: "quit" | "tui" = "quit";

	const onSigint = () => {
		result = "quit";
		rl?.close();
	};
	process.once("SIGINT", onSigint);

	rl.prompt();
	try {
		for await (const rawLine of rl) {
			const line = rawLine.trim();
			if (!line) {
				rl.prompt();
				continue;
			}
			const [cmd, ...rest] = tokenize(line);
			try {
				switch (cmd) {
					case "help":
					case "?":
						printHelp();
						break;
					case "doctor": {
						const repos = await shepherd.listRepos(BACKGROUND_CONTEXT);
						const curModel = options.currentModel();
						const report = await runStartupPreflight({
							repos,
							modelConfigured: options.configured,
							modelLabel: `${curModel.provider}/${curModel.modelId}`,
							models,
							modelRef: curModel,
							...(shepherd.config.sandbox
								? { sandbox: { mode: shepherd.config.sandbox, network: shepherd.config.sandboxNetwork } }
								: {}),
						});
						console.log(formatPreflightReport(report, Boolean(output.isTTY)));
						break;
					}
					case "config": {
						const sub = rest[0]?.toLowerCase();
						if (!sub || sub === "show") {
							const curModel = options.currentModel();
							const curThinking = shepherd.getThinkingLevel();
							const sources = shepherd.getConfigSources();
							console.log(`${BOLD}Active Configuration:${RESET}`);
							console.log(`  configPath:           ${shepherd.config.configPath ?? "(none — using CLI/env/defaults)"}`);
							console.log(`  dbPath:               ${shepherd.config.dbPath}`);
							console.log(`  worktreesDir:         ${shepherd.config.worktreesDir}`);
							console.log(
								`  postComments:         ${shepherd.getPostComments() ? `${GREEN}true${RESET} (approval-gated GitHub reviews)` : `${YELLOW}false${RESET} (local-only reviews)`}  ${DIM}[source: ${sources.postComments}]${RESET}`,
							);
							const sbStatus = shepherd.getSandboxStatus();
							const sbColor =
								sbStatus.executionKind === "sbx" ? GREEN : sbStatus.executionKind === "unavailable" ? RED : YELLOW;
							console.log(
								`  sandbox:              ${sbColor}${formatSandboxTag(sbStatus)}${RESET}  ${DIM}(configured: ${sbStatus.configuredMode})${RESET}`,
							);
							if (sbStatus.notice) {
								console.log(`  sandboxNotice:        ${YELLOW}${sbStatus.notice}${RESET}`);
							}
							console.log(`  pollIntervalMs:       ${shepherd.config.pollIntervalMs}`);
							console.log(`  maxConcurrentReviews: ${shepherd.config.maxConcurrentReviews ?? 3}`);
							if (shepherd.config.autoInvestigateCi) {
								console.log(`  autoInvestigateCi: true`);
							}
							const activeBudget = shepherd.getBudget();
							if (activeBudget) {
								const parts = [
									...(activeBudget.maxCostPerPr !== undefined
										? [`max_cost_per_pr=$${activeBudget.maxCostPerPr.toFixed(2)}`]
										: []),
									...(activeBudget.maxCostPerRun !== undefined
										? [`max_cost_per_run=$${activeBudget.maxCostPerRun.toFixed(2)}`]
										: []),
									...(activeBudget.maxDailyCost !== undefined
										? [`max_daily_cost=$${activeBudget.maxDailyCost.toFixed(2)}`]
										: []),
									...(activeBudget.maxSessionCost !== undefined
										? [`max_session_cost=$${activeBudget.maxSessionCost.toFixed(2)}`]
										: []),
								];
								if (parts.length > 0) console.log(`  budget:               ${parts.join(", ")}`);
							}
							if (
								shepherd.config.skillDirs?.length ||
								shepherd.config.skillSources?.length ||
								shepherd.config.enabledSkills?.length ||
								shepherd.config.disabledSkills?.length
							) {
								const skillBits = [
									...(shepherd.config.skillSources?.length
										? [`sources=${shepherd.config.skillSources.join(",")}`]
										: []),
									...(shepherd.config.skillDirs?.length ? [`dirs=${shepherd.config.skillDirs.join(",")}`] : []),
									...(shepherd.config.enabledSkills?.length
										? [`enabled=${shepherd.config.enabledSkills.join(",")}`]
										: []),
									...(shepherd.config.disabledSkills?.length
										? [`disabled=${shepherd.config.disabledSkills.join(",")}`]
										: []),
								];
								console.log(`  skills:               ${skillBits.join(" | ")}`);
							}
							console.log(`  includeDrafts:        ${shepherd.config.includeDrafts}`);
							console.log(`  notify:               ${Boolean(shepherd.config.notify)}`);
							console.log(
								`  model:                ${curModel.provider}/${curModel.modelId}  ${DIM}[source: ${sources.model}]${RESET}`,
							);
							console.log(
								`  thinkingLevel:        ${curThinking ?? "(default)"}  ${DIM}[source: ${sources.thinkingLevel}]${RESET}`,
							);
							if (shepherd.config.reviewPrompt) {
								console.log(
									`  reviewPrompt:         ${shepherd.config.reviewPromptPath ?? "(inline in config.toml)"} (${shepherd.config.reviewPrompt.length} chars)`,
								);
							}
							const repoOverrides = shepherd.getRepoOverrides();
							const overrideKeys = Object.keys(repoOverrides);
							if (overrideKeys.length > 0) {
								console.log(`  repoOverrides:`);
								for (const repoKey of overrideKeys) {
									const ov = repoOverrides[repoKey]!;
									const bits: string[] = [];
									if (ov.model) bits.push(`model=${ov.model.provider}/${ov.model.modelId}`);
									if (ov.thinkingLevel) bits.push(`thinking=${ov.thinkingLevel}`);
									if (ov.postComments !== undefined) bits.push(`postComments=${ov.postComments}`);
									if (ov.defaultBranch) bits.push(`defaultBranch=${ov.defaultBranch}`);
									if (ov.enabledSkills?.length) bits.push(`enabledSkills=${ov.enabledSkills.join(",")}`);
									if (ov.defaultSkills?.length) bits.push(`defaultSkills=${ov.defaultSkills.join(",")}`);
									if (ov.filters) bits.push(`filters=${JSON.stringify(ov.filters)}`);
									if (ov.reviewPrompt) bits.push(`reviewPrompt=${ov.reviewPrompt.length}c`);
									console.log(`    ${CYAN}${repoKey}${RESET}: ${bits.join(", ")}`);
								}
							}
							if (shepherd.config.enabledModels && shepherd.config.enabledModels.length > 0) {
								console.log(`  enabledModels:        ${shepherd.config.enabledModels.join(", ")}`);
							}
							if (shepherd.config.customProviders && shepherd.config.customProviders.length > 0) {
								console.log(`  configProviders:      ${shepherd.config.customProviders.join(", ")}`);
							}
							console.log(`  piAgentDir:           ${piConfig.agentDir}`);
							break;
						}
						if (sub === "comments" || sub === "comment") {
							const val = rest[1]?.toLowerCase();
							if (val === "on" || val === "true" || val === "1" || val === "enable") {
								await shepherd.setPostComments(true, BACKGROUND_CONTEXT);
								console.log(`${GREEN}GitHub PR commenting enabled (post_github_review requires approval).${RESET}`);
							} else if (val === "off" || val === "false" || val === "0" || val === "disable") {
								await shepherd.setPostComments(false, BACKGROUND_CONTEXT);
								console.log(`${YELLOW}GitHub PR commenting disabled (local-only reviews).${RESET}`);
							} else {
								console.log("Usage: config comments on|off");
							}
							break;
						}
						if (sub === "init") {
							const flags = rest.slice(1);
							const force = flags.includes("--force");
							const target = flags.find((t) => !t.startsWith("-")) ?? defaultUserConfigPath(process.env);
							const watched = await shepherd.listRepos(BACKGROUND_CONTEXT);
							const curModel = options.currentModel();
							const curThinking = shepherd.getThinkingLevel();
							const written = writeStarterConfig(
								target,
								{
									...shepherd.config,
									postComments: shepherd.getPostComments(),
									model: curModel,
									...(curThinking ? { thinkingLevel: curThinking } : {}),
									initialRepos: watched.map((r) => r.localPath),
								},
								{ force },
							);
							console.log(`${GREEN}Saved TOML config to ${written}${RESET}`);
							break;
						}
						console.log("Usage: config [show] | config comments on|off | config init [path] [--force]");
						break;
					}
					case "thinking": {
						const val = rest[0]?.trim().toLowerCase();
						if (!val) {
							const cur = shepherd.getThinkingLevel();
							const src = shepherd.getConfigSources().thinkingLevel;
							console.log(
								`Current thinking level: ${BOLD}${cur ?? "(default)"}${RESET} ${DIM}[source: ${src}]${RESET}`,
							);
							break;
						}
						if (val === "default" || val === "reset" || val === "none" || val === "clear") {
							await shepherd.setThinkingLevel(undefined, BACKGROUND_CONTEXT);
							console.log(`${YELLOW}Thinking level reset to provider default.${RESET}`);
							break;
						}
						if (!VALID_THINKING_LEVELS.has(val)) {
							console.log(
								`Invalid thinking level "${val}". Allowed: ${[...VALID_THINKING_LEVELS].join(", ")}, or default.`,
							);
							break;
						}
						await shepherd.setThinkingLevel(val as ModelThinkingLevel, BACKGROUND_CONTEXT);
						console.log(`${GREEN}Thinking level set to ${BOLD}${val}${RESET}${GREEN} (persisted in SQLite).${RESET}`);
						break;
					}
					case "ui":
					case "tui":
						if (!input.isTTY || !output.isTTY) {
							console.log("Interactive TUI requires a TTY terminal.");
							break;
						}
						result = "tui";
						rl.close();
						return result;
					case "repos": {
						const list = await shepherd.listRepos(BACKGROUND_CONTEXT);
						if (list.length === 0) {
							console.log("No watched repos. Add one with: add-repo /path/to/repo");
						} else {
							for (const r of list) console.log(`  ${BOLD}${r.ownerRepo}${RESET} -> ${r.localPath}`);
						}
						break;
					}
					case "add-repo": {
						const repoPath = rest.join(" ").trim();
						if (!repoPath) {
							console.log("Usage: add-repo <local-git-repo-path>");
							break;
						}
						const added = await shepherd.addRepo(repoPath, BACKGROUND_CONTEXT);
						console.log(`${GREEN}Watching ${added.ownerRepo}${RESET} (${added.localPath})`);
						const wakeResult = await shepherd.triggerPoll("repo-added", BACKGROUND_CONTEXT);
						console.log(`${DIM}Poller wake: ${wakeResult}${RESET}`);
						break;
					}
					case "remove-repo":
					case "rm-repo": {
						const target = rest.join(" ").trim();
						if (!target) {
							console.log("Usage: remove-repo <owner/repo|local-path>");
							break;
						}
						const removed = await shepherd.removeRepo(target, BACKGROUND_CONTEXT);
						console.log(`${YELLOW}Stopped watching ${removed.ownerRepo}${RESET} (${removed.localPath})`);
						break;
					}
					case "events":
					case "log": {
						const limit = Math.max(1, Number.parseInt(rest[0] ?? "30", 10) || 30);
						const hist = options.getEventHistory().slice(-limit);
						if (hist.length === 0) {
							console.log("No events recorded yet.");
						} else {
							for (const ev of hist) {
								console.log(`  ${DIM}[${new Date(ev.at).toLocaleTimeString()}]${RESET} ${CYAN}${ev.message}${RESET}`);
							}
						}
						break;
					}
					case "poll": {
						const pollRes = await shepherd.triggerPoll("manual-cli", BACKGROUND_CONTEXT);
						console.log(`Triggered poll (${pollRes}).`);
						break;
					}
					case "agents":
					case "working":
					case "status": {
						const overview = await shepherd.getAgentsOverview(BACKGROUND_CONTEXT);
						const filterArg = (rest[0] ?? "").toLowerCase();
						const onlyRunning = filterArg === "running" || cmd === "working";
						const shown = onlyRunning ? overview.agents.filter((a) => a.status === "working") : overview.agents;
						const now = Date.now();
						const sess = overview.sessionUsage;
						const defModel = options.currentModel();

						console.log(
							`${BOLD}Working:${RESET} ${overview.workingCount > 0 ? `${CYAN}${BOLD}${overview.workingCount}${RESET}` : "0"}  |  ${BOLD}Approvals:${RESET} ${overview.awaitingApprovalCount}  |  ${BOLD}Poller:${RESET} ${overview.polling ? `${CYAN}polling${RESET}` : "sleeping"}  |  ${BOLD}Session cost:${RESET} ${GREEN}${BOLD}${formatCostUsd(sess.totalCost)}${RESET} ${DIM}(${sess.totalTokens.toLocaleString()} tok)${RESET}`,
						);
						if (shown.length === 0) {
							console.log(
								`  ${DIM}${onlyRunning ? "No agents currently running. Run 'agents' to view all agents & costs." : "No agents tracked yet."}${RESET}`,
							);
						} else {
							for (const agent of shown) {
								const m = agent.model ?? defModel;
								const elapsed = agent.startedAt !== undefined ? ` ${formatDurationMs(now - agent.startedAt)}` : "";
								const stateBadge =
									agent.status === "working"
										? `${CYAN}${BOLD}WORKING${elapsed}${RESET}`
										: agent.status === "approval"
											? `${YELLOW}${agent.approvalKind === "create_pr" ? "CREATE PR" : agent.approvalKind === "push" ? "PUSH APPR" : "APPROVAL"}${RESET}`
											: `${DIM}IDLE${RESET}`;
								const targetLabel =
									agent.kind === "repo"
										? `[REPO] ${agent.ownerRepo ?? agent.label}${agent.skills && agent.skills.length > 0 ? ` [${agent.skills.join(", ")}]` : ""}`
										: (agent.prKey ?? agent.label);
								console.log(
									`  - ${BOLD}${targetLabel}${RESET}  [${stateBadge}]  model:${CYAN}${m.provider}/${m.modelId}${RESET}  cost:${GREEN}${formatCostUsd(agent.usage.totalCost)}${RESET} ${DIM}(${agent.usage.totalTokens.toLocaleString()} tok)${RESET}  ${agent.activity}`,
								);
								if (agent.detail) {
									console.log(`      ${DIM}↳ ${agent.detail}${RESET}`);
								}
							}
						}
						if (sess.byModel.length > 0) {
							const breakdown = sess.byModel
								.map((m) => `${m.model}: ${formatCostUsd(m.cost)} (${m.totalTokens.toLocaleString()} tok)`)
								.join("  |  ");
							console.log(`  ${DIM}By model: ${breakdown}${RESET}`);
						}
						break;
					}
					case "list":
					case "ls":
					case "prs": {
						const [rows, activity] = await Promise.all([
							shepherd.listPrs(BACKGROUND_CONTEXT),
							shepherd.getAgentActivity(BACKGROUND_CONTEXT),
						]);
						const now = Date.now();
						console.log(
							`${DIM}Working agents: ${activity.workingCount} | Awaiting approval: ${activity.awaitingApprovalCount}${activity.polling ? " | Poller: running" : ""}${RESET}`,
						);
						if (rows.length === 0) {
							console.log("No PRs tracked yet. Add a repo and run 'poll'.");
						} else {
							for (const row of rows) {
								const openFindings = row.state?.findings.filter((f) => f.status === "open").length ?? 0;
								const elapsed =
									row.busy && row.startedAt !== undefined ? ` ${formatDurationMs(now - row.startedAt)}` : "";
								const isApproved = Boolean(
									row.state?.postedReviews.some((r) => r.sha === row.ref.headSha && r.event === "APPROVE"),
								);
								const badge = row.busy
									? `${CYAN}WORKING${elapsed}${row.activity ? ` · ${row.activity}` : ""}${RESET}`
									: row.awaitingApproval
										? `${YELLOW}${row.approvalKind === "push" ? "AWAITING PUSH APPROVAL" : "AWAITING APPROVAL"}${RESET}`
										: isApproved
											? `${GREEN}${BOLD}APPROVED${RESET}`
											: `${GREEN}${(row.state?.status ?? "idle").toUpperCase()}${RESET}`;
								const ciOverall = row.ref.ciOverall ?? row.state?.ciStatus?.overall;
								const ciBadge =
									ciOverall === "fail"
										? ` ${RED}[CI:FAIL${row.ref.ciFailedCount ? `:${row.ref.ciFailedCount}` : ""}]${RESET}`
										: ciOverall === "pending"
											? ` ${YELLOW}[CI:PEND]${RESET}`
											: ciOverall === "pass"
												? ` ${GREEN}[CI:OK]${RESET}`
												: "";
								console.log(
									`  ${BOLD}#${row.ref.number}${RESET} ${row.ref.ownerRepo}  [${badge}]${ciBadge}  sha:${row.ref.headSha.slice(0, 7)}  findings:${openFindings}  ${row.ref.title}`,
								);
								if (row.busy && row.activityDetail) {
									console.log(`      ${DIM}↳ ${row.activityDetail}${RESET}`);
								}
							}
						}
						break;
					}
					case "open":
					case "browse": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: open <pr-number|owner/repo#number>");
							break;
						}
						const { ref, url } = await shepherd.openPr(id, BACKGROUND_CONTEXT);
						console.log(`${GREEN}Opened ${ref.key}:${RESET} ${url}`);
						break;
					}
					case "close":
					case "close-pr": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: close <pr-number|owner/repo#number> [--delete-branch] [comment]");
							break;
						}
						const tail = rest.slice(1);
						const deleteBranch = tail.includes("--delete-branch");
						const comment =
							tail
								.filter((t) => t !== "--delete-branch")
								.join(" ")
								.trim() || undefined;
						const { ref, output: resOut } = await shepherd.closePr(
							id,
							{ ...(comment ? { comment } : {}), ...(deleteBranch ? { deleteBranch } : {}) },
							BACKGROUND_CONTEXT,
						);
						console.log(
							`${YELLOW}Closed ${ref.key} on GitHub and removed from tracking.${RESET}${resOut ? ` ${DIM}(${resOut})${RESET}` : ""}`,
						);
						break;
					}
					case "merge":
					case "merge-pr": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: merge <pr> [--squash|--rebase|--merge] [--auto] [--delete-branch]");
							break;
						}
						const flags = rest.slice(1);
						const method: MergeMethod = flags.includes("--rebase")
							? "rebase"
							: flags.includes("--merge")
								? "merge"
								: "squash";
						const auto = flags.includes("--auto");
						const deleteBranch = flags.includes("--delete-branch");
						const res = await shepherd.mergePr(id, { method, auto, deleteBranch }, BACKGROUND_CONTEXT);
						console.log(
							`${GREEN}${res.mergedImmediately ? "Merged" : "Enabled auto-merge on"} ${res.ref.key} (${method}).${RESET}${res.output ? ` ${DIM}(${res.output})${RESET}` : ""}`,
						);
						break;
					}
					case "rebase": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: rebase <pr> [target-branch] [--agent-on-conflict]");
							break;
						}
						const tail = rest.slice(1);
						const askAgentOnConflict = tail.includes("--agent-on-conflict");
						const targetBranch = tail
							.find((t) => !t.startsWith("-"))
							?.replace(/^origin\//, "")
							.trim();
						const res = await shepherd.rebasePr(
							id,
							{ ...(targetBranch ? { targetBranch } : {}), askAgentOnConflict },
							BACKGROUND_CONTEXT,
						);
						if (res.result.status === "rebased") {
							console.log(
								`${GREEN}Rebased ${res.ref.key} onto origin/${res.targetBase} -> ${res.result.headSha.slice(0, 8)} (pushed with lease).${RESET}`,
							);
						} else if (res.result.status === "up_to_date") {
							console.log(`${DIM}${res.result.output}${RESET}`);
						} else {
							console.log(
								`${YELLOW}Rebase conflict on ${res.ref.key} (onto origin/${res.targetBase}):${RESET} ${res.result.conflictFiles?.join(", ") || res.result.output}${res.handedToAgent ? " (handed to agent)" : ""}`,
							);
						}
						break;
					}
					case "abort": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: abort <pr>");
							break;
						}
						const ref = await shepherd.abortPr(id, BACKGROUND_CONTEXT);
						console.log(`${YELLOW}Aborted active run/approval on ${ref.key}.${RESET}`);
						break;
					}
					case "reset": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: reset <pr>");
							break;
						}
						const ref = await shepherd.resetPrWorktree(id, BACKGROUND_CONTEXT);
						console.log(`${YELLOW}Discarded uncommitted worktree edits on ${ref.key}.${RESET}`);
						break;
					}
					case "ci":
					case "checks": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: ci <pr-number|owner/repo#number>");
							break;
						}
						const { ref, ciStatus } = await shepherd.getPrCiStatus(
							id,
							{ refresh: true, includeLogs: true },
							BACKGROUND_CONTEXT,
						);
						const overallStr =
							ciStatus.overall === "fail"
								? `${RED}${BOLD}FAIL (${ciStatus.failed} failed / ${ciStatus.passed} passed / ${ciStatus.pending} pending)${RESET}`
								: ciStatus.overall === "pending"
									? `${YELLOW}${BOLD}PENDING (${ciStatus.pending} running / ${ciStatus.passed} passed)${RESET}`
									: ciStatus.overall === "pass"
										? `${GREEN}${BOLD}PASS (${ciStatus.passed}/${ciStatus.total})${RESET}`
										: `${DIM}${ciStatus.overall}${RESET}`;
						console.log(`\n${BOLD}${ref.key} CI:${RESET} ${overallStr}`);
						if (ciStatus.error) console.log(`${YELLOW}${ciStatus.error}${RESET}`);
						for (const check of ciStatus.checks) {
							const tag =
								check.bucket === "fail"
									? `${RED}${BOLD}✗ FAIL${RESET}`
									: check.bucket === "pass"
										? `${GREEN}✓ PASS${RESET}`
										: check.bucket === "pending"
											? `${YELLOW}⋯ PEND${RESET}`
											: `${DIM}· ${check.bucket.toUpperCase()}${RESET}`;
							const wf = check.workflow ? ` ${DIM}(${check.workflow})${RESET}` : "";
							console.log(`  ${tag}  ${BOLD}${check.name}${RESET}${wf}`);
							if (check.bucket === "fail") {
								if (check.description) console.log(`    ${YELLOW}${check.description}${RESET}`);
								if (check.link) console.log(`    ${DIM}${check.link}${RESET}`);
								if (check.failureLog) {
									console.log(`    ${RED}${BOLD}Failure log:${RESET}`);
									for (const l of check.failureLog.split("\n")) {
										console.log(`      ${l}`);
									}
								}
							}
						}
						console.log("");
						break;
					}
					case "fix-ci": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: fix-ci <pr-number|owner/repo#number>");
							break;
						}
						const res = await shepherd.investigateCiFailure(id, BACKGROUND_CONTEXT);
						console.log(`${GREEN}Sent failing CI logs to agent on ${res.ref.key} (${res.mode}).${RESET}`);
						break;
					}
					case "rerun-ci": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: rerun-ci <pr-number|owner/repo#number>");
							break;
						}
						const res = await shepherd.rerunFailedCi(id, BACKGROUND_CONTEXT);
						if (res.result.rerunIds.length === 0 && res.result.failed.length > 0) {
							console.log(`${RED}Failed to re-run CI on ${res.ref.key}: ${res.result.failed[0]!.error}${RESET}`);
						} else {
							const failedPart = res.result.failed.length > 0 ? ` (${res.result.failed.length} failed to trigger)` : "";
							console.log(
								`${GREEN}Re-ran ${res.result.rerunIds.length} failed GitHub Actions workflow run(s) on ${res.ref.key}${failedPart}.${RESET}`,
							);
						}
						break;
					}
					case "budget": {
						if (rest.length === 0) {
							const cur = shepherd.getBudget();
							const dailyCost = await shepherd.getDailyCostUsd(BACKGROUND_CONTEXT);
							const status = await shepherd.getBudgetStatus(undefined, BACKGROUND_CONTEXT);
							console.log(
								`${BOLD}Budget:${RESET} ${cur ? formatBudgetInline(cur) : "(unlimited)"}   ${DIM}today: $${dailyCost.toFixed(4)}${RESET}`,
							);
							if (status.exceeded) {
								console.log(`  ${RED}${status.reason}${RESET}`);
							}
							break;
						}
						const parsed = parseBudgetInput(rest.join(" "));
						if (!parsed.ok) {
							console.log(`${RED}${parsed.error}${RESET}`);
							break;
						}
						const updated = await shepherd.setBudget(parsed.budget, BACKGROUND_CONTEXT);
						console.log(
							updated
								? `${GREEN}Budget updated: ${formatBudgetInline(updated)} (persisted in SQLite).${RESET}`
								: `${YELLOW}Budget limits cleared (unlimited spend; persisted in SQLite).${RESET}`,
						);
						break;
					}
					case "comments": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: comments <pr-number|owner/repo#number>");
							break;
						}
						const { ref, comments } = await shepherd.getPrComments(id, { refresh: true }, BACKGROUND_CONTEXT);
						console.log(`\n${BOLD}${ref.key} — GitHub Comments & Reviews (${comments.comments.length})${RESET}`);
						if (comments.error) {
							console.log(`  ${RED}${comments.error}${RESET}`);
						}
						if (comments.comments.length === 0) {
							console.log(`  ${DIM}No comments or reviews yet.${RESET}\n`);
							break;
						}
						for (const c of comments.comments) {
							const ts = c.createdAt ? ` ${DIM}${c.createdAt}${RESET}` : "";
							const tag =
								c.kind === "review"
									? `[${c.state ?? "REVIEW"}]`
									: c.kind === "review_comment"
										? `[INLINE ${c.path ?? ""}${c.line ? `:${c.line}` : ""}]`
										: "[COMMENT]";
							const resolvedBadge = c.isResolved
								? ` ${GREEN}[RESOLVED]${RESET}`
								: c.isOutdated
									? ` ${DIM}[OUTDATED]${RESET}`
									: "";
							console.log(`  ${CYAN}${tag}${RESET}${resolvedBadge} @${c.author}${ts}`);
							for (const bodyLine of c.body.split("\n")) {
								console.log(`    ${bodyLine}`);
							}
						}
						console.log("");
						break;
					}
					case "export": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: export <pr-number|owner/repo#number> [file.md]");
							break;
						}
						const { ref, markdown } = await shepherd.exportPrMarkdown(id, BACKGROUND_CONTEXT);
						const outFile = rest[1];
						if (outFile) {
							const resolved = path.resolve(outFile);
							await fs.mkdir(path.dirname(resolved), { recursive: true });
							await fs.writeFile(resolved, markdown, "utf8");
							console.log(`${GREEN}Exported ${ref.key} review to ${resolved}${RESET}`);
						} else {
							console.log(`\n${markdown}`);
						}
						break;
					}
					case "diff":
					case "changes": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: diff <pr-number|owner/repo#number>");
							break;
						}
						const { ref, changes } = await shepherd.getAgentChanges(id, BACKGROUND_CONTEXT);
						const headerTag =
							changes.source === "worktree"
								? `${GREEN}${BOLD}UNPUSHED AGENT CHANGES${RESET}`
								: changes.source === "pushed_commit"
									? `${CYAN}${BOLD}LATEST AGENT-PUSHED COMMIT${RESET}`
									: `${DIM}NO AGENT CHANGES${RESET}`;
						console.log(`\n${BOLD}${ref.key}${RESET}  [${headerTag}]`);
						console.log(`${DIM}Worktree: ${changes.worktreePath}${RESET}`);
						if (changes.note) console.log(`${DIM}${changes.note}${RESET}`);
						if (changes.localCommits.length > 0) {
							console.log(`\n${YELLOW}${BOLD}Local unpushed commits:${RESET}`);
							for (const c of changes.localCommits) {
								console.log(`  ${YELLOW}${c.sha.slice(0, 8)}${RESET} ${c.subject}`);
							}
						}
						if (changes.diffStat) {
							console.log(`\n${BOLD}Summary:${RESET}\n${changes.diffStat}`);
						}
						if (changes.hasChanges && changes.diff.trim().length > 0) {
							console.log("");
							for (const rawLine of changes.diff.split("\n")) {
								if (rawLine.startsWith("diff --git ") || rawLine.startsWith("new file ")) {
									console.log(`${YELLOW}${BOLD}${rawLine}${RESET}`);
								} else if (rawLine.startsWith("+++ ") || rawLine.startsWith("--- ")) {
									console.log(`${BOLD}${rawLine}${RESET}`);
								} else if (rawLine.startsWith("@@ ")) {
									console.log(`${CYAN}${rawLine}${RESET}`);
								} else if (rawLine.startsWith("+")) {
									console.log(`${GREEN}${rawLine}${RESET}`);
								} else if (rawLine.startsWith("-")) {
									console.log(`${RED}${rawLine}${RESET}`);
								} else {
									console.log(rawLine);
								}
							}
						}
						console.log("");
						break;
					}
					case "review": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: review <pr-number|owner/repo#number>");
							break;
						}
						const ref = await shepherd.reviewPrNow(id, BACKGROUND_CONTEXT);
						console.log(`Submitted review run for ${ref.key} @ ${ref.headSha.slice(0, 8)}.`);
						break;
					}
					case "show": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: show <pr-number|owner/repo#number>");
							break;
						}
						const details = await shepherd.getPrDetails(id, BACKGROUND_CONTEXT);
						console.log(`\n${BOLD}${details.ref.key}: ${details.ref.title}${RESET}`);
						console.log(
							`URL: ${details.ref.url} | HEAD: ${details.ref.headSha.slice(0, 8)} | Reviewed: ${details.state?.lastReviewedSha?.slice(0, 8) ?? "none"}`,
						);
						console.log(`Worktree: ${details.ref.worktreePath}`);
						if (details.model) {
							console.log(`Model: ${details.model.provider}/${details.model.modelId}`);
						}
						if (details.state?.summary) {
							console.log(`\n${BOLD}Summary:${RESET}\n${details.state.summary}`);
						}
						if (details.state && details.state.findings.length > 0) {
							console.log(`\n${BOLD}Findings:${RESET}`);
							for (const f of details.state.findings) {
								const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
								console.log(
									`  - [${f.status}][${f.severity}] ${BOLD}${f.id}${RESET}: ${f.title}${loc}\n    ${DIM}${f.details}${RESET}`,
								);
								if (f.userResponse) {
									console.log(`    ${GREEN}Your answer:${RESET} ${f.userResponse}`);
								}
							}
						}
						if (details.state?.pushedCommits && details.state.pushedCommits.length > 0) {
							console.log(`\n${BOLD}Pushed Fix Commits:${RESET}`);
							for (const c of details.state.pushedCommits) {
								console.log(`  - ${GREEN}${c.sha.slice(0, 8)}${RESET} ${c.commitMessage}`);
							}
						}
						if (details.pendingApproval) {
							const header =
								details.pendingApproval.kind === "push"
									? `Pending Git Push Approval (origin/${details.pendingApproval.headRef ?? details.ref.headRef}):`
									: `Pending GitHub Review Approval [${details.pendingApproval.event}]:`;
							console.log(`\n${YELLOW}${BOLD}${header}${RESET}`);
							console.log(details.pendingApproval.body);
							console.log(
								`${DIM}Run 'approve ${details.ref.number}' or 'reject ${details.ref.number} <reason>'${RESET}`,
							);
						}
						if (details.recentMessages.length > 0) {
							console.log(`\n${BOLD}Recent Transcript (last 6):${RESET}`);
							for (const m of details.recentMessages.slice(-6)) {
								const preview = m.text.length > 300 ? `${m.text.slice(0, 300)}...` : m.text;
								console.log(`  ${DIM}${m.role}:${RESET} ${preview}`);
							}
						}
						console.log("");
						break;
					}
					case "answer": {
						const prId = rest[0];
						const findingId = rest[1];
						const reply = rest.slice(2).join(" ").trim();
						if (!prId || !findingId || !reply) {
							console.log("Usage: answer <pr-number> <finding-id> <your answer>");
							break;
						}
						const res = await shepherd.answerFinding(prId, findingId, reply, BACKGROUND_CONTEXT);
						console.log(
							`${GREEN}Answered ${res.findingId} on ${res.ref.key} — agent started working (${res.delivery}).${RESET}`,
						);
						break;
					}
					case "steer": {
						const id = rest[0];
						const msg = rest.slice(1).join(" ").trim();
						if (!id || !msg) {
							console.log("Usage: steer <pr-number> <instruction or follow-up>");
							break;
						}
						const { ref, mode } = await shepherd.steerPr(id, msg, BACKGROUND_CONTEXT);
						console.log(`${GREEN}Sent (${mode}) to ${ref.key}.${RESET}`);
						break;
					}
					case "fork": {
						const id = rest[0];
						const question = rest.slice(1).join(" ").trim();
						if (!id || !question) {
							console.log("Usage: fork <pr-number> <side-investigation question>");
							break;
						}
						console.log(`${DIM}Forking PR conversation and waiting for side-investigation answer...${RESET}`);
						const res = await shepherd.forkPr(id, question, BACKGROUND_CONTEXT);
						console.log(`\n${BOLD}Fork ${res.forkConversationId} (from ${res.ref.key}):${RESET}\n${res.answer}\n`);
						break;
					}
					case "watch": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: watch <pr-number>");
							break;
						}
						await watchConversationInteractive(shepherd, id, rl);
						break;
					}
					case "skills":
					case "run":
					case "runs":
					case "show-run":
					case "steer-run":
					case "answer-run":
					case "abort-run":
					case "export-run":
					case "delete-run": {
						await executeRepoReplCommand(cmd, rest, shepherd);
						break;
					}
					case "approvals": {
						const pending = await shepherd.listPendingApprovals(BACKGROUND_CONTEXT);
						if (pending.length === 0) {
							console.log("No pending review, git push, or PR creation approvals.");
						} else {
							for (const a of pending) {
								if (a.kind === "create_pr") {
									const target = a.ownerRepo ?? a.prKey;
									const idHint = a.runId ?? String(a.taskId);
									const draftTag = a.prDraft ? " [DRAFT]" : "";
									console.log(
										`\n${YELLOW}${BOLD}[${target}] Run ${idHint} (Task ${a.taskId}) — CREATE PR${draftTag}${RESET} (${a.prTitle})`,
									);
									if (a.branchName) {
										console.log(`${DIM}Branch: ${a.branchName} → ${a.baseBranch ?? "default"}${RESET}`);
									}
									console.log(a.body);
									console.log(`${DIM}Approve: approve ${idHint}   |   Reject: reject ${idHint} <feedback>${RESET}`);
								} else {
									const kindLabel =
										a.kind === "push" ? (a.forceWithLease ? "FORCE PUSH (--force-with-lease)" : "PUSH") : a.event;
									console.log(`\n${YELLOW}${BOLD}[${a.prKey}] Task ${a.taskId} — ${kindLabel}${RESET} (${a.prTitle})`);
									console.log(a.body);
									console.log(
										`${DIM}Approve: approve ${a.prNumber}   |   Reject: reject ${a.prNumber} <feedback>${RESET}`,
									);
								}
							}
							console.log("");
						}
						break;
					}
					case "approve": {
						const id = rest[0];
						if (!id) {
							console.log("Usage: approve <pr-number|run-id|task-id>");
							break;
						}
						const { approval, result: sigRes } = await shepherd.decideApproval(id, { allow: true }, BACKGROUND_CONTEXT);
						const what =
							approval.kind === "create_pr"
								? "PR creation"
								: approval.kind === "push"
									? "git push"
									: `${approval.event} review`;
						const target = approval.kind === "create_pr" ? (approval.ownerRepo ?? approval.prKey) : approval.prKey;
						console.log(`${GREEN}Approved ${what} for ${target} (signal: ${sigRes}).${RESET}`);
						break;
					}
					case "approve-pr": {
						const id = rest[0];
						const body = rest.slice(1).join(" ").trim();
						if (!id) {
							console.log("Usage: approve-pr <pr-number|owner/repo#number> [comment]");
							break;
						}
						const { ref, output: resOut } = await shepherd.approvePr(id, body, BACKGROUND_CONTEXT);
						console.log(`${GREEN}Approved ${ref.key} on GitHub.${RESET}${resOut ? ` ${DIM}(${resOut})${RESET}` : ""}`);
						break;
					}
					case "draft-review": {
						const id = rest[0];
						const maybeFinding = rest[1]?.trim();
						const findingId = maybeFinding && /^f-\d+$/i.test(maybeFinding) ? maybeFinding : undefined;
						const instruction = (findingId ? rest.slice(2) : rest.slice(1)).join(" ").trim() || undefined;
						if (!id) {
							console.log("Usage: draft-review <pr-number|owner/repo#number> [finding-id] [instruction]");
							break;
						}
						const res = await shepherd.draftReviewForPr(
							id,
							{ ...(findingId ? { findingId } : {}), ...(instruction ? { instruction } : {}) },
							BACKGROUND_CONTEXT,
						);
						console.log(
							`${CYAN}Requested approval-gated GitHub review draft for ${res.ref.key}${res.findingId ? ` (${res.findingId})` : ""} (${res.mode}).${RESET}`,
						);
						break;
					}
					case "reject": {
						const id = rest[0];
						const note = rest.slice(1).join(" ").trim() || undefined;
						if (!id) {
							console.log("Usage: reject <pr-number|run-id|task-id> [feedback for the agent]");
							break;
						}
						const { approval, result: sigRes } = await shepherd.decideApproval(
							id,
							{ allow: false, note },
							BACKGROUND_CONTEXT,
						);
						const what =
							approval.kind === "create_pr" ? "PR creation" : approval.kind === "push" ? "git push" : "review";
						const target = approval.kind === "create_pr" ? (approval.ownerRepo ?? approval.prKey) : approval.prKey;
						console.log(`${RED}Rejected ${what} for ${target} (signal: ${sigRes}).${RESET}`);
						break;
					}
					case "models": {
						const filter = rest.join(" ").trim().toLowerCase();
						const cur = options.currentModel();
						const available = await collectAvailableModels(models, piConfig, cur);
						const matched = filter
							? available.filter((m) => `${m.provider}/${m.modelId} ${m.tag}`.toLowerCase().includes(filter))
							: available;
						if (matched.length === 0) {
							console.log(`No available models${filter ? ` matching "${filter}"` : ""}.`);
						} else {
							console.log(`  ${BOLD}Available models (${matched.length}):${RESET}`);
							for (const m of matched) {
								const isCur = m.provider === cur.provider && m.modelId === cur.modelId;
								const mark = isCur ? `${GREEN}*${RESET}` : " ";
								const reasoning = m.reasoning ? " · reasoning" : "";
								console.log(`  ${mark} ${m.provider}/${m.modelId} ${DIM}[${m.tag}${reasoning}]${RESET}`);
							}
						}
						break;
					}
					case "model": {
						if (rest.length === 0) {
							const cur = options.currentModel();
							console.log(`  ${BOLD}Default model:${RESET} ${cur.provider}/${cur.modelId}`);
							const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
							const overrides = rows.filter(
								(r) => r.model && (r.model.provider !== cur.provider || r.model.modelId !== cur.modelId),
							);
							if (overrides.length > 0) {
								console.log(`  ${BOLD}Per-PR overrides:${RESET}`);
								for (const r of overrides) {
									console.log(`    - ${r.ref.key}: ${r.model!.provider}/${r.model!.modelId}`);
								}
							}
							console.log(
								`${DIM}Usage: model <provider>/<modelId>  |  model <pr> <provider>/<modelId>  |  models [filter]${RESET}`,
							);
							break;
						}

						const isPerPr = rest.length >= 2 && rest[1]!.includes("/");
						const targetPr = isPerPr ? rest[0] : undefined;
						const spec = isPerPr ? rest[1]! : rest[0]!;
						if (!spec.includes("/")) {
							console.log("Usage: model <provider>/<modelId>  or  model <pr> <provider>/<modelId>");
							break;
						}
						const slash = spec.indexOf("/");
						const nextModel = { provider: spec.slice(0, slash), modelId: spec.slice(slash + 1) };
						if (!models.getModel(nextModel.provider, nextModel.modelId)) {
							console.log(
								`${YELLOW}Warning: ${nextModel.provider}/${nextModel.modelId} was not found in the loaded model catalog. Run 'models' to list available models.${RESET}`,
							);
							break;
						}
						if (targetPr) {
							const ref = await shepherd.setPrModel(targetPr, nextModel, BACKGROUND_CONTEXT);
							console.log(
								`${GREEN}Updated model for ${ref.key} to ${nextModel.provider}/${nextModel.modelId}.${RESET}`,
							);
						} else {
							await shepherd.setModel(nextModel, BACKGROUND_CONTEXT);
							options.onModelChanged(nextModel);
							console.log(
								`${GREEN}Updated default model to ${nextModel.provider}/${nextModel.modelId} (saved & applied to all PRs).${RESET}`,
							);
						}
						break;
					}
					case "tasks": {
						const inspection = await shepherd.harness.inspect(BACKGROUND_CONTEXT);
						if (inspection.tasks.length === 0) {
							console.log("No live tasks.");
						} else {
							for (const t of inspection.tasks) {
								const r = t.record;
								const extra =
									r.state.status === "sleeping"
										? `signals=[${(r.state.signals ?? []).map((s) => `${s.signal}:${s.key}`).join(",")}]` +
											(r.state.until ? ` until=${new Date(r.state.until).toLocaleTimeString()}` : "")
										: r.state.status;
								console.log(`  task=${r.id} kind=${r.kind} conv=${r.conversationId} bg=${r.background} ${extra}`);
							}
						}
						break;
					}
					case "gc":
					case "prune-worktrees": {
						const gc = await shepherd.pruneOrphanWorktrees(BACKGROUND_CONTEXT);
						if (gc.removedPaths.length === 0) {
							console.log(
								`${DIM}No orphaned worktrees found in ${shepherd.config.worktreesDir} (pruned ${gc.prunedRepos.length} repo(s)).${RESET}`,
							);
						} else {
							console.log(
								`${GREEN}Removed ${gc.removedPaths.length} orphaned worktree(s) and pruned ${gc.prunedRepos.length} repo(s):${RESET}`,
							);
							for (const p of gc.removedPaths) console.log(`  - ${p}`);
						}
						for (const err of gc.errors) console.log(`${YELLOW}  warning: ${err}${RESET}`);
						break;
					}
					case "usage": {
						const usage = await shepherd.usage(BACKGROUND_CONTEXT);
						console.log(JSON.stringify(usage, null, 2));
						break;
					}
					case "quit":
					case "exit":
						result = "quit";
						rl.close();
						return result;
					default:
						console.log(`Unknown command "${cmd}". Type 'help' to list commands.`);
				}
			} catch (error) {
				console.log(`${RED}Error: ${error instanceof Error ? error.message : String(error)}${RESET}`);
			}
			rl.prompt();
		}
	} finally {
		replClosed = true;
		process.off("SIGINT", onSigint);
		unsub();
		rl.close();
	}

	return result;
}

async function watchConversationInteractive(
	shepherd: PrShepherd,
	identifier: string,
	rl: readline.Interface,
): Promise<void> {
	const { ref, watch } = await shepherd.watchPr(identifier, BACKGROUND_CONTEXT);
	console.log(`${BOLD}Watching ${ref.key}${RESET} ${DIM}(press Enter to stop watching)${RESET}`);

	let lastSummary = "";
	const renderView = (view: ConversationView) => {
		const live = view.docs["pi.live"] as LiveState | undefined;
		const parts: string[] = [];
		if (live?.run) {
			parts.push(`run(turns=${live.run.turns})`);
		} else {
			parts.push("idle");
		}
		if (live?.tools && live.tools.length > 0) {
			parts.push(`tools=[${live.tools.map((t) => `${t.name}:${t.status}`).join(", ")}]`);
		}
		const partial = live?.generation?.message as AssistantMessage | undefined;
		const partialText = partial ? extractAssistantText(partial) : "";
		if (partialText) {
			parts.push(`streaming=${JSON.stringify(partialText.slice(-120))}`);
		}
		if (live?.runFailure) {
			parts.push(`failure=${live.runFailure.reason}${live.runFailure.detail ? `(${live.runFailure.detail})` : ""}`);
		}
		const line = parts.join(" | ");
		if (line !== lastSummary) {
			lastSummary = line;
			console.log(`  ${DIM}[watch]${RESET} ${line}`);
		}
	};

	renderView(watch.value);
	watch.start(async (call) => {
		if (call.kind === "value") renderView(call.value);
	});

	await rl.question("");
	await watch.stop();
	console.log(`${DIM}Stopped watching ${ref.key}.${RESET}`);
}

function formatCostUsd(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0.0000";
	return cost < 1 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
}

function formatDurationMs(elapsedMs: number): string {
	const sec = Math.max(0, Math.floor(elapsedMs / 1000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	const remSec = sec % 60;
	if (min < 60) return `${min}m${String(remSec).padStart(2, "0")}s`;
	const hr = Math.floor(min / 60);
	const remMin = min % 60;
	return `${hr}h${String(remMin).padStart(2, "0")}m`;
}

export function parseRunCommandArgs(args: readonly string[]): {
	readonly repo?: string;
	readonly skills?: readonly string[];
	readonly baseBranch?: string;
	readonly ignoreBudget: boolean;
	readonly prompt: string;
} {
	const repo = args[0]?.trim();
	if (!repo) {
		return { ignoreBudget: false, prompt: "" };
	}
	const skills: string[] = [];
	let explicitNoSkills = false;
	let baseBranch: string | undefined;
	let ignoreBudget = false;
	const promptParts: string[] = [];
	for (let i = 1; i < args.length; i++) {
		const tok = args[i]!;
		if (tok === "--skill" || tok === "-s") {
			const val = args[i + 1]?.trim();
			if (!val) throw new Error(`Missing skill name after ${tok}.`);
			skills.push(val);
			i++;
			continue;
		}
		if (tok.startsWith("--skill=")) {
			const val = tok.slice("--skill=".length).trim();
			if (!val) throw new Error("Missing skill name after --skill=.");
			skills.push(val);
			continue;
		}
		if (tok === "--no-skills") {
			explicitNoSkills = true;
			continue;
		}
		if (tok === "--base" || tok === "--base-branch") {
			const val = args[i + 1]?.trim();
			if (!val) throw new Error(`Missing branch name after ${tok}.`);
			baseBranch = val;
			i++;
			continue;
		}
		if (tok.startsWith("--base=")) {
			baseBranch = tok.slice("--base=".length).trim() || undefined;
			continue;
		}
		if (tok === "--force-budget" || tok === "--ignore-budget") {
			ignoreBudget = true;
			continue;
		}
		promptParts.push(tok);
	}
	return {
		repo,
		...(skills.length > 0 ? { skills } : explicitNoSkills ? { skills: [] } : {}),
		...(baseBranch ? { baseBranch } : {}),
		ignoreBudget,
		prompt: promptParts.join(" ").trim(),
	};
}

export async function executeRepoReplCommand(
	cmd: "skills" | "run" | "runs" | "show-run" | "steer-run" | "answer-run" | "abort-run" | "export-run" | "delete-run",
	rest: readonly string[],
	shepherd: PrShepherd,
	log: (line: string) => void = (line) => console.log(line),
): Promise<void> {
	switch (cmd) {
		case "skills": {
			const repoArg = rest[0]?.trim() || undefined;
			const { repo, skills } = await shepherd.listRepoSkills(repoArg, BACKGROUND_CONTEXT);
			const scope = repo ? ` for ${repo.ownerRepo}` : "";
			if (skills.length === 0) {
				log(`No skills discovered${scope}.`);
				return;
			}
			log(`${BOLD}Discovered skills${scope} (${skills.length}):${RESET}`);
			for (const s of skills) {
				const defBadge = s.isDefault ? ` ${YELLOW}[default]${RESET}` : "";
				log(
					`  ${BOLD}${s.name}${RESET}  ${CYAN}[${s.source}]${RESET}${defBadge}  ${s.description || `${DIM}(no description)${RESET}`}`,
				);
				log(`    ${DIM}${s.filePath}${RESET}`);
			}
			return;
		}
		case "run": {
			const parsed = parseRunCommandArgs(rest);
			if (!parsed.repo) {
				log("Usage: run <repo> [--skill <name>]... [--no-skills] [--base <branch>] [prompt]");
				return;
			}
			const { ref } = await shepherd.startRepoRun(
				parsed.repo,
				{
					...(parsed.prompt ? { prompt: parsed.prompt } : {}),
					...(parsed.skills !== undefined ? { skills: parsed.skills } : {}),
					...(parsed.baseBranch ? { baseBranch: parsed.baseBranch } : {}),
					...(parsed.ignoreBudget ? { ignoreBudget: true } : {}),
				},
				BACKGROUND_CONTEXT,
			);
			const skillNote = ref.skills.length > 0 ? ref.skills.join(", ") : "none";
			log(
				`${GREEN}Started repo run ${BOLD}${ref.id}${RESET}${GREEN} on ${ref.ownerRepo}${RESET} ${DIM}(base:${ref.baseBranch} @ ${ref.baseSha.slice(0, 7)}, skills:${skillNote})${RESET}`,
			);
			log(`  ${DIM}Worktree: ${ref.worktreePath}${RESET}`);
			return;
		}
		case "runs": {
			const repoArg = rest[0]?.trim() || undefined;
			const runs = await shepherd.listRepoRuns(repoArg, BACKGROUND_CONTEXT);
			if (runs.length === 0) {
				log(
					repoArg
						? `No repo runs found for ${repoArg}.`
						: "No repo runs recorded yet. Start one with: run <repo> [--skill <name>] <prompt>",
				);
				return;
			}
			const now = Date.now();
			for (const r of runs) {
				const openFindings = r.state?.findings.filter((f) => f.status === "open").length ?? 0;
				const totalFindings = r.state?.findings.length ?? 0;
				const elapsed = r.busy && r.startedAt !== undefined ? ` ${formatDurationMs(now - r.startedAt)}` : "";
				const st = r.state?.status ?? r.ref.status;
				const badge = r.busy
					? `${CYAN}WORKING${elapsed}${r.activity ? ` · ${r.activity}` : ""}${RESET}`
					: r.awaitingApproval
						? `${YELLOW}AWAITING CREATE PR APPROVAL${RESET}`
						: st === "failed"
							? `${RED}FAILED${RESET}`
							: st === "aborted"
								? `${YELLOW}ABORTED${RESET}`
								: `${GREEN}${st.toUpperCase()}${RESET}`;
				const skillTag = r.ref.skills.length > 0 ? ` ${CYAN}[${r.ref.skills.join(", ")}]${RESET}` : "";
				const prUrl = r.state?.createdPr?.url ?? r.ref.createdPrUrl;
				log(
					`  ${BOLD}${r.ref.id}${RESET}  ${r.ref.ownerRepo}${skillTag}  [${badge}]  findings:${openFindings}/${totalFindings}  cost:${GREEN}${formatCostUsd(r.usage?.totalCost ?? 0)}${RESET}  ${r.ref.prompt}`,
				);
				if (prUrl) {
					log(`      ${GREEN}PR: ${prUrl}${RESET}`);
				} else if (r.busy && r.activityDetail) {
					log(`      ${DIM}↳ ${r.activityDetail}${RESET}`);
				}
			}
			return;
		}
		case "show-run": {
			const runId = rest[0]?.trim();
			if (!runId) {
				log("Usage: show-run <runId>");
				return;
			}
			const details = await shepherd.getRepoRunDetails(runId, BACKGROUND_CONTEXT);
			const st = details.state?.status ?? details.ref.status;
			log(`\n${BOLD}${details.ref.ownerRepo} — ${details.ref.id}${RESET} [${st.toUpperCase()}]`);
			log(
				`Base: ${details.ref.baseBranch} @ ${details.ref.baseSha.slice(0, 8)} | Cost: ${formatCostUsd(details.usage.totalCost)} (${details.usage.totalTokens.toLocaleString()} tok)`,
			);
			log(`Worktree: ${details.ref.worktreePath}`);
			if (details.model) {
				log(`Model: ${details.model.provider}/${details.model.modelId}`);
			}
			if (details.ref.skills.length > 0) {
				log(`Skills: ${details.ref.skills.join(", ")}`);
			}
			log(`Prompt: ${details.state?.taskPrompt ?? details.ref.prompt}`);
			if (details.state?.createdPr) {
				log(
					`${GREEN}Created PR: ${details.state.createdPr.url}${RESET} ${DIM}(branch: ${details.state.createdPr.branch})${RESET}`,
				);
			}
			if (details.state?.summary) {
				log(`\n${BOLD}Summary:${RESET}\n${details.state.summary}`);
			}
			if (details.state?.reportMarkdown && details.state.reportMarkdown.trim() !== details.state.summary?.trim()) {
				log(`\n${BOLD}Report:${RESET}\n${details.state.reportMarkdown}`);
			}
			if (details.state && details.state.findings.length > 0) {
				log(`\n${BOLD}Findings:${RESET}`);
				for (const f of details.state.findings) {
					const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
					log(
						`  - [${f.status}][${f.severity}] ${BOLD}${f.id}${RESET}: ${f.title}${loc}\n    ${DIM}${f.details}${RESET}`,
					);
					if (f.userResponse) {
						log(`    ${GREEN}Your answer:${RESET} ${f.userResponse}`);
					}
					if (f.agentResponse) {
						log(`    ${CYAN}Agent reply:${RESET} ${f.agentResponse}`);
					}
				}
			}
			if (details.pendingApproval) {
				const a = details.pendingApproval;
				const draftTag = a.prDraft ? " [DRAFT]" : "";
				log(`\n${YELLOW}${BOLD}Pending PR Creation Approval${draftTag}:${RESET} ${a.prTitle}`);
				if (a.branchName) {
					log(`${DIM}Branch: ${a.branchName} → ${a.baseBranch ?? details.ref.baseBranch}${RESET}`);
				}
				log(a.body);
				log(`${DIM}Run 'approve ${details.ref.id}' or 'reject ${details.ref.id} <reason>'${RESET}`);
			}
			if (details.recentMessages.length > 0) {
				log(`\n${BOLD}Recent Transcript (last 6):${RESET}`);
				for (const m of details.recentMessages.slice(-6)) {
					const preview = m.text.length > 300 ? `${m.text.slice(0, 300)}...` : m.text;
					log(`  ${DIM}${m.role}:${RESET} ${preview}`);
				}
			}
			log("");
			return;
		}
		case "steer-run": {
			const runId = rest[0]?.trim();
			const msg = rest.slice(1).join(" ").trim();
			if (!runId || !msg) {
				log("Usage: steer-run <runId> <instruction or follow-up>");
				return;
			}
			const { ref, mode } = await shepherd.steerRepoRun(runId, msg, BACKGROUND_CONTEXT);
			log(`${GREEN}Sent (${mode}) to repo run ${ref.id} (${ref.ownerRepo}).${RESET}`);
			return;
		}
		case "answer-run": {
			const runId = rest[0]?.trim();
			const findingId = rest[1]?.trim();
			const reply = rest.slice(2).join(" ").trim();
			if (!runId || !findingId || !reply) {
				log("Usage: answer-run <runId> <finding-id> <your answer>");
				return;
			}
			const res = await shepherd.answerRepoFinding(runId, findingId, reply, BACKGROUND_CONTEXT);
			log(
				`${GREEN}Answered ${res.findingId} on repo run ${res.ref.id} (${res.ref.ownerRepo}) — agent started working (${res.delivery}).${RESET}`,
			);
			return;
		}
		case "abort-run": {
			const runId = rest[0]?.trim();
			if (!runId) {
				log("Usage: abort-run <runId>");
				return;
			}
			const ref = await shepherd.abortRepoRun(runId, BACKGROUND_CONTEXT);
			log(`${YELLOW}Aborted active run/approval on repo run ${ref.id} (${ref.ownerRepo}).${RESET}`);
			return;
		}
		case "export-run": {
			const runId = rest[0]?.trim();
			if (!runId) {
				log("Usage: export-run <runId> [file.md]");
				return;
			}
			const { ref, markdown } = await shepherd.exportRepoRunMarkdown(runId, BACKGROUND_CONTEXT);
			const outFile = rest[1]?.trim();
			if (outFile) {
				const resolved = path.resolve(outFile);
				await fs.mkdir(path.dirname(resolved), { recursive: true });
				await fs.writeFile(resolved, markdown, "utf8");
				log(`${GREEN}Exported ${ref.ownerRepo} (${ref.id}) report to ${resolved}${RESET}`);
			} else {
				log(`\n${markdown}`);
			}
			return;
		}
		case "delete-run": {
			const runId = rest[0]?.trim();
			if (!runId) {
				log("Usage: delete-run <runId>");
				return;
			}
			const ref = await shepherd.deleteRepoRun(runId, BACKGROUND_CONTEXT);
			log(`${YELLOW}Deleted repo run ${ref.id} (${ref.ownerRepo}) and removed worktree.${RESET}`);
		}
	}
}

function tokenize(line: string): string[] {
	return line.split(/\s+/).filter(Boolean);
}

function printHelp(): void {
	console.log(`
${BOLD}Commands:${RESET}
  ui / tui                       Open the interactive PR table, Repos Hub & inspector
  doctor                         Run preflight checks (repos, gh CLI auth, SSH git auth, model config)
  agents / status                Show how many agents are working right now and what they're doing
  repos                          List watched local git repositories
  add-repo <path>                Watch a local git repository and poll its open PRs
  remove-repo <repo|path>        Stop watching a repository
  skills [repo]                  List discovered SKILL.md skills with source and description
  run <repo> [--skill <n>]... [prompt] Start an isolated repo-level agent run
  runs [repo]                    List repo runs with status, skills, findings count, and cost
  show-run <runId>               Show repo run summary, findings, pending PR approval, and transcript
  steer-run <runId> <message>    Steer a running repo agent or send a follow-up instruction
  answer-run <runId> <id> <msg>  Answer a repo-run finding so the agent acts on it immediately
  abort-run <runId>              Abort an active repo run or parked PR creation approval
  export-run <runId> [file.md]   Export repo run report & findings as Markdown
  delete-run <runId>             Abort and remove a repo run + its isolated worktree
  poll                           Wake the sleeping poller task immediately
  events [count]                 Show recent shepherd event log entries
  list                           Show all tracked PRs, working status, findings, and pending approvals
  open <pr>                      Open a pull request on GitHub in your default browser
  rebase <pr> [branch] [--agent-on-conflict] Rebase PR onto base/main/master & force-push with lease
  merge <pr> [--squash|--rebase|--merge] [--auto] [--delete-branch] Merge PR on GitHub
  close <pr> [comment]           Close a pull request on GitHub (add --delete-branch to delete branch)
  abort <pr>                     Abort an active agent run or parked approval on a PR
  reset <pr>                     Discard uncommitted local edits in a PR worktree
  diff / changes <pr>            Show code changes / git diff made by the agent in the PR worktree
  ci / checks <pr>               Show CI status and failing job log excerpts for a PR
  rerun-ci <pr>                  Re-run failed GitHub Actions workflow jobs for a PR
  fix-ci <pr>                    Send failing CI logs to the PR agent to diagnose and fix
  comments <pr>                  Show GitHub PR conversation comments, reviews, and inline threads
  export <pr> [file.md]          Export PR findings, Q&A, and approval draft as Markdown
  review <pr>                    Manually submit a review run for a PR
  show <pr>                      Show findings, summary, pending approval, pushed commits, and transcript
  answer <pr> <id> <reply>       Answer a finding/question so the agent starts working on it immediately
  watch <pr>                     Attach live view stream to a PR conversation
  steer <pr> <message>           Steer a running agent or ask a follow-up question
  fork <pr> <question>           Fork a PR thread for an isolated deep-dive question
  approvals                      List all parked review, git push, or PR creation approvals
  approve <pr|runId|taskId>      Signal approval to publish review, push commits, or create PR
  approve-pr <pr> [comment]      Directly approve a PR on GitHub (even when no draft is parked)
  draft-review <pr> [f-N] [msg]  Draft an approval-gated GitHub review (even with post_comments=false)
  reject <pr|runId|taskId> [fb]  Reject the parked review/push/PR creation and send feedback
  models [filter]                List available models (proxy, OAuth, and env-keyed providers)
  model [pr] <provider>/<id>     Show or switch model globally (persisted) or for a single PR
  thinking [level|default]       Show or set reasoning effort (off|minimal|low|medium|high|xhigh|max|default)
  budget [session=N daily=N pr=N run=N|clear] Show or live-update USD spend caps (persisted in SQLite)
  config [comments on|off|init]  Show config & sources, toggle PR commenting, or write starter config.toml
  gc / prune-worktrees           Remove orphaned PR & repo-run worktrees and run git worktree prune
  tasks                          Inspect live durable tasks (poller, runs, parked approvals)
  usage                          Show session token & cost totals
  quit                           Gracefully close harness (state persists in SQLite)
`);
}

function isDirectCliExecution(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return pathToFileURL(realpathSync(entry)).href === pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;
	} catch {
		return false;
	}
}

if (isDirectCliExecution()) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
