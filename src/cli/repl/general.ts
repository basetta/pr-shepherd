import { stdout as output } from "node:process";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { defaultUserConfigPath, writeStarterConfig } from "../../config.ts";
import { VALID_THINKING_LEVELS } from "../../pi-models.ts";
import { formatPreflightReport, runStartupPreflight } from "../../preflight.ts";
import { BOLD, CYAN, DIM, GREEN, RED, RESET, YELLOW } from "../colors.ts";
import { formatCostUsd, formatDurationMs, formatSandboxTag } from "../format.ts";
import type { ReplContext } from "./context.ts";
import { printHelp } from "./helpers.ts";

export async function handleGeneralCommand(ctx: ReplContext, cmd: string, rest: string[]): Promise<boolean> {
	const { shepherd, models, piConfig, options } = ctx;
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
						...(shepherd.config.skillSources?.length ? [`sources=${shepherd.config.skillSources.join(",")}`] : []),
						...(shepherd.config.skillDirs?.length ? [`dirs=${shepherd.config.skillDirs.join(",")}`] : []),
						...(shepherd.config.enabledSkills?.length ? [`enabled=${shepherd.config.enabledSkills.join(",")}`] : []),
						...(shepherd.config.disabledSkills?.length ? [`disabled=${shepherd.config.disabledSkills.join(",")}`] : []),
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
				console.log(`Current thinking level: ${BOLD}${cur ?? "(default)"}${RESET} ${DIM}[source: ${src}]${RESET}`);
				break;
			}
			if (val === "default" || val === "reset" || val === "none" || val === "clear") {
				await shepherd.setThinkingLevel(undefined, BACKGROUND_CONTEXT);
				console.log(`${YELLOW}Thinking level reset to provider default.${RESET}`);
				break;
			}
			if (!VALID_THINKING_LEVELS.has(val)) {
				console.log(`Invalid thinking level "${val}". Allowed: ${[...VALID_THINKING_LEVELS].join(", ")}, or default.`);
				break;
			}
			await shepherd.setThinkingLevel(val as ModelThinkingLevel, BACKGROUND_CONTEXT);
			console.log(`${GREEN}Thinking level set to ${BOLD}${val}${RESET}${GREEN} (persisted in SQLite).${RESET}`);
			break;
		}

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
		default:
			return false;
	}
	return true;
}
