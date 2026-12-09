import fs from "node:fs/promises";
import path from "node:path";
import { stdout as output } from "node:process";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { formatPreflightReport, runStartupPreflight } from "../preflight.ts";
import type { PrShepherd } from "../shepherd.ts";
import { RESET, YELLOW } from "./colors.ts";
import { formatCostUsd, formatSandboxTag } from "./format.ts";

export const ONE_SHOT_COMMANDS = new Set([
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

export async function runOneShotCommand(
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
