#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { stdin as input, stdout as output } from "node:process";
import readline from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ModelRef } from "@earendil-works/pi-durable";
import { DIM, GREEN, RESET, YELLOW } from "./cli/colors.ts";
import { ONE_SHOT_COMMANDS, runOneShotCommand } from "./cli/one-shot.ts";
import { runRepl } from "./cli/repl.ts";
import { printCliUsage } from "./cli/usage.ts";
import {
	defaultUserConfigPath,
	extractPositionalArgs,
	loadShepherdRuntimeConfig,
	normalizeCliArgv,
	writeStarterConfig,
} from "./config.ts";
import { formatPreflightReport, runStartupPreflight } from "./preflight.ts";
import { PrShepherd } from "./shepherd.ts";
import { type EventLogEntry, runInteractiveTui } from "./tui.ts";
import { checkForUpdate } from "./update-check.ts";

export { executeRepoReplCommand, parseRunCommandArgs } from "./cli/repl/repo-runs.ts";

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
