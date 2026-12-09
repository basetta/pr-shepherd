import { stdin as input, stdout as output } from "node:process";
import readline from "node:readline/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { BOLD, CYAN, DIM, GREEN, RED, RESET, YELLOW } from "./colors.ts";
import { tokenize } from "./format.ts";
import { handleApprovalCommand } from "./repl/approvals.ts";
import { handleCiBudgetCommand } from "./repl/ci-budget.ts";
import type { ReplContext, ReplOptions } from "./repl/context.ts";
import { handleGeneralCommand } from "./repl/general.ts";
import { handleModelCommand } from "./repl/models.ts";
import { handlePrCommand } from "./repl/prs.ts";
import { handleRepoRunCommand } from "./repl/repo-run-commands.ts";

export async function runRepl(options: ReplOptions): Promise<"quit" | "tui"> {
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
	const replCtx: ReplContext = { shepherd, models, piConfig, options, rl };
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
					case "ui":
					case "tui":
						if (!input.isTTY || !output.isTTY) {
							console.log("Interactive TUI requires a TTY terminal.");
							break;
						}
						result = "tui";
						rl.close();
						return result;
					case "quit":
					case "exit":
						result = "quit";
						rl.close();
						return result;
					default: {
						const handled =
							(await handleGeneralCommand(replCtx, cmd, rest)) ||
							(await handlePrCommand(replCtx, cmd, rest)) ||
							(await handleCiBudgetCommand(replCtx, cmd, rest)) ||
							(await handleApprovalCommand(replCtx, cmd, rest)) ||
							(await handleModelCommand(replCtx, cmd, rest)) ||
							(await handleRepoRunCommand(replCtx, cmd, rest));
						if (!handled) {
							console.log(`Unknown command "${cmd}". Type 'help' to list commands.`);
						}
					}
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
