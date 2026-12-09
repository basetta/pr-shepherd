import crypto from "node:crypto";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { type ConversationWatch, LiveDoc, type ModelRef } from "@earendil-works/pi-durable";
import { resolveRepoOverride } from "../config.ts";
import { formatRepoRunMarkdown } from "../export.ts";
import { BudgetExceededError, buildRepoRunInitialPrompt, checkBudgetExceeded } from "../extension.ts";
import { inspectWorktreeChanges, type WorktreeChangesResult } from "../git.ts";
import { type DiscoveredSkill, discoverSkills, loadSelectedSkills } from "../skills.ts";
import {
	type FindingStatus,
	RepoRunDoc,
	type RepoRunState,
	ShepherdRegistryDoc,
	type StoredLoadedSkill,
	type TrackedRepoRunRef,
	type WatchedRepo,
} from "../state.ts";
import { dismissParkedApprovalForConv } from "./approvals.ts";
import type { ShepherdCore } from "./core.ts";
import { getBudgetUsageSnapshot } from "./settings.ts";

export async function resolveRepo(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<WatchedRepo> {
	const repos = await core.self.listRepos(context);
	if (repos.length === 0) {
		throw new Error("No watched repositories configured.");
	}
	const trimmed = identifier.trim();
	const lower = trimmed.toLowerCase();
	const resolvedPath = path.resolve(trimmed);

	const exact =
		repos.find((r) => r.ownerRepo.toLowerCase() === lower) ??
		repos.find((r) => r.localPath === trimmed || path.resolve(r.localPath) === resolvedPath);
	if (exact) return exact;

	const shortMatches = repos.filter((r) => {
		const shortName = r.ownerRepo.includes("/") ? r.ownerRepo.split("/")[1]! : r.ownerRepo;
		return shortName.toLowerCase() === lower;
	});
	if (shortMatches.length === 1) return shortMatches[0]!;
	if (shortMatches.length > 1) {
		throw new Error(
			`Ambiguous repository "${identifier}" (matches ${shortMatches.map((r) => r.ownerRepo).join(", ")}). Use owner/repo.`,
		);
	}

	const subMatches = repos.filter((r) => r.ownerRepo.toLowerCase().includes(lower));
	if (subMatches.length === 1) return subMatches[0]!;

	throw new Error(`Watched repository "${identifier}" not found.`);
}

export async function listRepoSkills(
	core: ShepherdCore,
	repoIdentifier?: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly repo?: WatchedRepo; readonly skills: readonly DiscoveredSkill[] }> {
	const repo = repoIdentifier ? await core.self.resolveRepo(repoIdentifier, context) : undefined;
	const ov = repo ? resolveRepoOverride(core.config.repoOverrides, repo.ownerRepo) : undefined;
	const skills = await discoverSkills({
		...(repo ? { repoPath: repo.localPath } : {}),
		...(core.config.skillDirs ? { skillDirs: core.config.skillDirs } : {}),
		...(core.config.skillSources ? { skillSources: core.config.skillSources } : {}),
		...(core.config.enabledSkills ? { enabledSkills: core.config.enabledSkills } : {}),
		...(core.config.disabledSkills ? { disabledSkills: core.config.disabledSkills } : {}),
		...(ov?.enabledSkills ? { repoEnabledSkills: ov.enabledSkills } : {}),
		...(ov?.defaultSkills ? { defaultSkills: ov.defaultSkills } : {}),
	});
	return { ...(repo ? { repo } : {}), skills };
}

export async function startRepoRun(
	core: ShepherdCore,
	repoIdentifier: string,
	options: {
		readonly prompt?: string;
		readonly skills?: readonly string[];
		readonly baseBranch?: string;
		readonly ignoreBudget?: boolean;
	},
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ref: TrackedRepoRunRef; readonly state: RepoRunState }> {
	if (!core.adapter.ensureRepoWorktree) {
		throw new Error("Configured GitHub adapter does not support isolated repository worktrees.");
	}
	const repo = await core.self.resolveRepo(repoIdentifier, context);
	const ov = resolveRepoOverride(core.config.repoOverrides, repo.ownerRepo);

	const activeBudget = core.budgetRef.current;
	if (!options.ignoreBudget && activeBudget) {
		const usage = await getBudgetUsageSnapshot(core, undefined, context);
		const budgetCheck = checkBudgetExceeded(activeBudget, usage);
		if (budgetCheck.exceeded) {
			throw new BudgetExceededError(budgetCheck);
		}
	}

	const requestedSkillNames = options.skills !== undefined ? [...options.skills] : [...(ov?.defaultSkills ?? [])];
	let loadedSkills: StoredLoadedSkill[] = [];
	if (requestedSkillNames.length > 0) {
		const { skills: discovered } = await core.self.listRepoSkills(repo.ownerRepo, context);
		const loaded = await loadSelectedSkills(discovered, requestedSkillNames);
		loadedSkills = loaded.map((s) => ({
			name: s.name,
			description: s.description,
			baseDir: s.baseDir,
			filePath: s.filePath,
			body: s.body,
		}));
	}

	const trimmedPrompt = options.prompt?.trim() ?? "";
	const effectivePrompt =
		trimmedPrompt ||
		(loadedSkills.length > 0 ? `Execute the selected skill(s): ${loadedSkills.map((s) => s.name).join(", ")}.` : "");
	if (!effectivePrompt) {
		throw new Error("Provide a task prompt or select at least one skill to start a repo run.");
	}

	const baseBranch =
		options.baseBranch?.trim() ||
		ov?.defaultBranch?.trim() ||
		(core.adapter.resolveDefaultBranch ? await core.adapter.resolveDefaultBranch(repo.localPath) : "main");

	const reg = await core.harness.snapshot(ShepherdRegistryDoc, context);
	let runId = `run-${crypto.randomBytes(3).toString("hex")}`;
	while (reg?.repoRuns?.[runId]) {
		runId = `run-${crypto.randomBytes(3).toString("hex")}`;
	}

	const wt = await core.adapter.ensureRepoWorktree({
		localRepoPath: repo.localPath,
		ownerRepo: repo.ownerRepo,
		runId,
		baseBranch,
		worktreesDir: core.config.worktreesDir,
	});

	const nowMs = core.now();
	const skillNames = loadedSkills.map((s) => s.name);
	const model = core.self.getDefaultModel(repo.ownerRepo);
	const thinkingLevel = core.self.getThinkingLevel(repo.ownerRepo);

	const conv = await core.harness.createConversation(
		{
			ownership: { kind: "ownerless" },
			init: async (tx, id) => {
				const doc = await tx.doc(RepoRunDoc, id);
				doc.id = runId;
				doc.ownerRepo = repo.ownerRepo;
				doc.localRepoPath = repo.localPath;
				doc.worktreePath = wt.worktreePath;
				doc.baseBranch = baseBranch;
				doc.baseSha = wt.baseSha;
				doc.taskPrompt = effectivePrompt;
				doc.skills = [...skillNames];
				doc.loadedSkills = loadedSkills.map((s) => ({ ...s }));
				doc.status = "running";
				doc.createdAt = nowMs;
				doc.updatedAt = nowMs;
				doc.findings = [];
			},
		},
		context,
	);
	await conv.configure(
		{
			model,
			...(thinkingLevel ? { thinkingLevel } : {}),
			cwd: wt.worktreePath,
		},
		context,
	);

	const ref: TrackedRepoRunRef = {
		id: runId,
		ownerRepo: repo.ownerRepo,
		localRepoPath: repo.localPath,
		worktreePath: wt.worktreePath,
		baseBranch,
		baseSha: wt.baseSha,
		prompt: effectivePrompt,
		skills: [...skillNames],
		conversationId: conv.id,
		status: "running",
		createdAt: nowMs,
		updatedAt: nowMs,
	};

	await core.root.commit(async (tx) => {
		const doc = await tx.doc(ShepherdRegistryDoc);
		if (!doc.repoRuns) doc.repoRuns = {};
		doc.repoRuns[runId] = ref;
	}, context);

	if (options.ignoreBudget) {
		core.budgetOverrideConversations.add(conv.id);
	}

	const initialPrompt = buildRepoRunInitialPrompt({
		ownerRepo: repo.ownerRepo,
		baseBranch,
		baseSha: wt.baseSha,
		skills: skillNames,
		taskPrompt: effectivePrompt,
	});

	await conv.submit(
		{
			type: "input",
			content: initialPrompt,
			whenBusy: "followUp",
		},
		context,
	);

	const state: RepoRunState = (await core.harness.snapshot(RepoRunDoc, conv.id, context)) ?? {
		id: runId,
		ownerRepo: repo.ownerRepo,
		localRepoPath: repo.localPath,
		worktreePath: wt.worktreePath,
		baseBranch,
		baseSha: wt.baseSha,
		taskPrompt: effectivePrompt,
		skills: [...skillNames],
		loadedSkills,
		status: "running",
		createdAt: nowMs,
		updatedAt: nowMs,
		findings: [],
	};

	core.onEvent?.(
		`Started repo run ${runId} on ${repo.ownerRepo} (${skillNames.length > 0 ? skillNames.join(", ") : "no skills"})`,
	);
	return { ref, state };
}

export async function resolveRepoRun(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<TrackedRepoRunRef> {
	const reg = await core.harness.snapshot(ShepherdRegistryDoc, context);
	const runs = Object.values(reg?.repoRuns ?? {});
	const trimmed = identifier.trim();
	const exact =
		runs.find((r) => r.id === trimmed) ??
		runs.find((r) => String(r.conversationId) === trimmed) ??
		runs.find((r) => `${r.ownerRepo}#${r.id}` === trimmed);
	if (exact) return exact;

	const prefixMatches = runs.filter((r) => r.id.startsWith(trimmed));
	if (prefixMatches.length === 1) return prefixMatches[0]!;
	if (prefixMatches.length > 1) {
		throw new Error(`Ambiguous repo run "${identifier}" (matches ${prefixMatches.map((r) => r.id).join(", ")}).`);
	}
	throw new Error(`Repo run "${identifier}" not found.`);
}

export async function watchRepoRun(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ref: TrackedRepoRunRef; readonly watch: ConversationWatch }> {
	const ref = await core.self.resolveRepoRun(identifier, context);
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for repo run ${ref.id}`);
	const watch = await conv.watch(context);
	return { ref, watch };
}

export async function updateRepoFindingStatus(
	core: ShepherdCore,
	runIdentifier: string,
	findingId: string,
	status: FindingStatus,
	context: Context = BACKGROUND_CONTEXT,
): Promise<RepoRunState> {
	const ref = await core.self.resolveRepoRun(runIdentifier, context);
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for repo run ${ref.id}`);

	const nowMs = core.now();
	await conv.commit(async (tx) => {
		const doc = await tx.doc(RepoRunDoc, ref.conversationId);
		const target = doc.findings.find((f) => f.id === findingId);
		if (!target) throw new Error(`Finding "${findingId}" not found on repo run ${ref.id}`);
		target.status = status;
		doc.updatedAt = nowMs;
	}, context);

	const updated = await core.harness.snapshot(RepoRunDoc, ref.conversationId, context);
	if (!updated) throw new Error(`Repo run state missing for ${ref.id}`);
	return updated;
}

export async function getRepoRunChanges(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ref: TrackedRepoRunRef; readonly changes: WorktreeChangesResult }> {
	const ref = await core.self.resolveRepoRun(identifier, context);
	const state = await core.harness.snapshot(RepoRunDoc, ref.conversationId, context);
	const changes = await inspectWorktreeChanges({
		worktreePath: ref.worktreePath,
		baseHeadSha: state?.baseSha || ref.baseSha,
	});
	return { ref, changes };
}

export async function steerRepoRun(
	core: ShepherdCore,
	identifier: string,
	prompt: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ref: TrackedRepoRunRef; readonly mode: "woke_approval" | "steer" | "followUp" }> {
	const ref = await core.self.resolveRepoRun(identifier, context);
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for repo run ${ref.id}`);

	const nowMs = core.now();
	await core.root.commit(async (tx) => {
		const doc = await tx.doc(RepoRunDoc, ref.conversationId);
		doc.status = "running";
		doc.updatedAt = nowMs;
		const reg = await tx.doc(ShepherdRegistryDoc);
		const tracked = reg.repoRuns?.[ref.id];
		if (tracked) {
			tracked.status = "running";
			tracked.updatedAt = nowMs;
		}
	}, context);

	const woke = await dismissParkedApprovalForConv(
		core,
		ref.conversationId,
		`Human sent a new instruction:\n\n${prompt}`,
		context,
	);
	if (woke) {
		return { ref, mode: "woke_approval" };
	}

	const live = await core.harness.snapshot(LiveDoc, ref.conversationId, context);
	const mode = live?.run ? "steer" : "followUp";
	await conv.submit(
		{
			type: "input",
			content: prompt,
			whenBusy: "steer",
		},
		context,
	);
	return { ref, mode };
}

export async function answerRepoFinding(
	core: ShepherdCore,
	runIdentifier: string,
	findingId: string,
	answer: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{
	readonly ref: TrackedRepoRunRef;
	readonly findingId: string;
	readonly delivery: "woke_approval" | "steer" | "followUp";
}> {
	const ref = await core.self.resolveRepoRun(runIdentifier, context);
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for repo run ${ref.id}`);

	const nowMs = core.now();
	const { findingInfo, otherOpen } = await conv.commit(async (tx) => {
		const doc = await tx.doc(RepoRunDoc, ref.conversationId);
		const target = doc.findings.find((f) => f.id === findingId);
		if (!target) throw new Error(`Finding "${findingId}" not found on repo run ${ref.id}`);
		target.userResponse = answer;
		delete target.agentResponse;
		doc.status = "running";
		doc.updatedAt = nowMs;
		const others = doc.findings
			.filter((f) => f.id !== target.id && f.status === "open")
			.map((f) => ({ id: f.id, severity: f.severity, title: f.title, file: f.file, line: f.line }));
		return {
			findingInfo: {
				id: target.id,
				severity: target.severity,
				title: target.title,
				file: target.file,
				line: target.line,
			},
			otherOpen: others,
		};
	}, context);

	const loc = findingInfo.file ? ` (${findingInfo.file}${findingInfo.line ? `:${findingInfo.line}` : ""})` : "";
	const otherOpenBlock =
		otherOpen.length > 0
			? [
					"",
					"Other currently open findings on this repo run:",
					...otherOpen.map((f) => {
						const fLoc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
						return `- ${f.id} [${f.severity}] "${f.title}"${fLoc}`;
					}),
				]
			: [];
	const prompt = [
		`Human response submitted under finding ${findingInfo.id} [${findingInfo.severity}] "${findingInfo.title}"${loc}:`,
		answer,
		...otherOpenBlock,
		"",
		"Start working on this response immediately:",
		"- Update all affected findings via `record_repo_report` (including a concise, self-contained `agentResponse` on each addressed finding).",
		"- If the human asks to implement or fix something in the repository, make the edits directly in the isolated worktree, verify with tests/checks, update `record_repo_report`, and call `create_github_pr` (approval-gated) when ready to open a PR.",
	].join("\n");

	const woke = await dismissParkedApprovalForConv(core, ref.conversationId, prompt, context);
	if (woke) {
		return { ref, findingId: findingInfo.id, delivery: "woke_approval" };
	}

	const live = await core.harness.snapshot(LiveDoc, ref.conversationId, context);
	const delivery = live?.run ? "steer" : "followUp";
	await conv.submit(
		{
			type: "input",
			content: prompt,
			whenBusy: "steer",
		},
		context,
	);
	return { ref, findingId: findingInfo.id, delivery };
}

export async function abortRepoRun(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<TrackedRepoRunRef> {
	const ref = await core.self.resolveRepoRun(identifier, context);
	await dismissParkedApprovalForConv(core, ref.conversationId, "Human aborted this repo run.", context).catch(() => {});
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (conv) {
		await conv.abort(context).catch(() => {});
	}
	const nowMs = core.now();
	await core.root.commit(async (tx) => {
		const doc = await tx.doc(RepoRunDoc, ref.conversationId);
		doc.status = "aborted";
		doc.updatedAt = nowMs;
		const reg = await tx.doc(ShepherdRegistryDoc);
		const tracked = reg.repoRuns?.[ref.id];
		if (tracked) {
			tracked.status = "aborted";
			tracked.updatedAt = nowMs;
		}
	}, context);
	return ref;
}

export async function deleteRepoRun(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<TrackedRepoRunRef> {
	const ref = await core.self.resolveRepoRun(identifier, context);
	await core.self.abortRepoRun(ref.id, context).catch(() => {});
	await core.root.commit(async (tx) => {
		const reg = await tx.doc(ShepherdRegistryDoc);
		if (reg.repoRuns) {
			delete reg.repoRuns[ref.id];
		}
	}, context);
	if (core.adapter.removeWorktree && ref.worktreePath) {
		await core.adapter
			.removeWorktree({ localRepoPath: ref.localRepoPath, worktreePath: ref.worktreePath })
			.catch(() => {});
	}
	await core.self.releaseRunSandbox(ref.id);
	return ref;
}

export async function exportRepoRunMarkdown(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ref: TrackedRepoRunRef; readonly markdown: string }> {
	const details = await core.self.getRepoRunDetails(identifier, context, { includeWorktreeChanges: false });
	const markdown = formatRepoRunMarkdown({
		ref: details.ref,
		state: details.state,
		pendingApproval: details.pendingApproval,
	});
	return { ref: details.ref, markdown };
}

export async function setRepoRunModel(
	core: ShepherdCore,
	identifier: string,
	model: ModelRef,
	context: Context = BACKGROUND_CONTEXT,
): Promise<TrackedRepoRunRef> {
	const ref = await core.self.resolveRepoRun(identifier, context);
	const conv = await core.harness.conversation(ref.conversationId, context);
	if (!conv) throw new Error(`Conversation ${ref.conversationId} not found for repo run ${ref.id}`);
	await conv.configure({ model }, context);
	return ref;
}
