import fs from "node:fs/promises";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { PrShepherd } from "../../shepherd.ts";
import { BOLD, CYAN, DIM, GREEN, RED, RESET, YELLOW } from "../colors.ts";
import { formatCostUsd, formatDurationMs } from "../format.ts";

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
