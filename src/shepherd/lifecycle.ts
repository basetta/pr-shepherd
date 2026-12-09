import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { TaskId, UsageState } from "@earendil-works/pi-durable";
import { pruneOrphanWorktreesOnDisk, type WorktreeGcResult } from "../git.ts";
import { PollNowSignal, pollSignalKey, ShepherdRegistryDoc, type WatchedRepo } from "../state.ts";
import type { ShepherdCore } from "./core.ts";
import type { SandboxStatus } from "./types.ts";

export function sandboxNotice(core: ShepherdCore): string | undefined {
	return core.sandbox?.startupNotice;
}

export function getSandboxStatus(core: ShepherdCore): SandboxStatus {
	const network = core.config.sandboxNetwork ?? "deny";
	if (!core.sandbox) {
		return {
			configuredMode: "legacy",
			executionKind: "off",
			network,
		};
	}
	const notice = core.sandbox.startupNotice;
	return {
		configuredMode: core.config.sandbox ?? "sbx",
		executionKind: core.sandbox.executionKind(),
		network,
		...(notice ? { notice } : {}),
	};
}

export async function start(core: ShepherdCore, context: Context = BACKGROUND_CONTEXT): Promise<void> {
	if (core.started) return;
	core.started = true;
	if (core.sandbox) await core.sandbox.prepare();
	core.harness.resume();
	for (const repoPath of core.config.initialRepos) {
		await core.self.addRepo(repoPath, context);
	}
	await core.self.ensurePollerRunning(context);
	if (core.hadPriorPollCycles) {
		core.self
			.pruneOrphanWorktrees(context)
			.then((gc) => {
				if (gc.removedPaths.length > 0) {
					core.onEvent?.(`Pruned ${gc.removedPaths.length} orphaned worktree(s) from ${core.config.worktreesDir}`);
				}
			})
			.catch(() => {});
	}
}

export async function releasePrSandbox(core: ShepherdCore, prKey: string): Promise<void> {
	await core.sandbox?.releasePr(prKey);
}

export async function releaseRunSandbox(core: ShepherdCore, runId: string): Promise<void> {
	await core.sandbox?.releaseRun(runId);
}

export async function pruneOrphanWorktrees(
	core: ShepherdCore,
	context: Context = BACKGROUND_CONTEXT,
): Promise<WorktreeGcResult> {
	const reg = await core.harness.snapshot(ShepherdRegistryDoc, context);
	const activeWorktreePaths = new Set<string>();
	for (const ref of Object.values(reg?.prs ?? {})) {
		if (ref.worktreePath) activeWorktreePaths.add(ref.worktreePath);
	}
	for (const run of Object.values(reg?.repoRuns ?? {})) {
		if (run.worktreePath) activeWorktreePaths.add(run.worktreePath);
	}
	const watchedRepoPaths = Object.values(reg?.repos ?? {}).map((r) => r.localPath);
	return await pruneOrphanWorktreesOnDisk({
		worktreesDir: core.config.worktreesDir,
		activeWorktreePaths,
		watchedRepoPaths,
	});
}

export async function ensurePollerRunning(core: ShepherdCore, context: Context = BACKGROUND_CONTEXT): Promise<TaskId> {
	const reg = await core.harness.snapshot(ShepherdRegistryDoc, context);
	if (reg?.pollerTaskId) {
		const existing = await core.harness.getTask(reg.pollerTaskId, context);
		if (existing && existing.state.status !== "terminal") {
			return reg.pollerTaskId;
		}
	}

	return await core.root.commit(async (tx) => {
		const taskId = await tx.createTask(
			core.pollerTask,
			{},
			{
				ownership: { kind: "conversation" },
				background: true,
			},
		);
		const doc = await tx.doc(ShepherdRegistryDoc);
		doc.pollerTaskId = taskId;
		return taskId;
	}, context);
}

export async function addRepo(
	core: ShepherdCore,
	localRepoPath: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<WatchedRepo> {
	const expanded = localRepoPath.startsWith("~/")
		? path.join(os.homedir(), localRepoPath.slice(2))
		: localRepoPath === "~"
			? os.homedir()
			: localRepoPath;
	const resolved = path.resolve(expanded);
	const ownerRepo = await core.adapter.resolveOwnerRepo(resolved);
	return await core.root.commit(async (tx) => {
		const doc = await tx.doc(ShepherdRegistryDoc);
		const entry: WatchedRepo = {
			ownerRepo,
			localPath: resolved,
			addedAt: Date.now(),
		};
		doc.repos[ownerRepo] = entry;
		return entry;
	}, context);
}

export async function listRepos(core: ShepherdCore, context: Context = BACKGROUND_CONTEXT): Promise<WatchedRepo[]> {
	const reg = await core.harness.snapshot(ShepherdRegistryDoc, context);
	return Object.values(reg?.repos ?? {});
}

export async function getViewerLogin(
	core: ShepherdCore,
	context: Context = BACKGROUND_CONTEXT,
): Promise<string | undefined> {
	const reg = await core.harness.snapshot(ShepherdRegistryDoc, context);
	if (reg?.viewerLogin) return reg.viewerLogin;
	const firstRepo = Object.values(reg?.repos ?? {})[0];
	if (!firstRepo || !core.adapter.getViewerLogin) return undefined;
	try {
		const detected = await core.adapter.getViewerLogin(firstRepo.localPath);
		if (!detected?.trim()) return undefined;
		const login = detected.trim();
		await core.root.commit(async (tx) => {
			const doc = await tx.doc(ShepherdRegistryDoc);
			doc.viewerLogin = login;
			return undefined;
		}, context);
		return login;
	} catch {
		return undefined;
	}
}

export async function removeRepo(
	core: ShepherdCore,
	identifier: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<WatchedRepo> {
	const trimmed = identifier.trim();
	const resolvedPath = path.resolve(
		trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(2)) : trimmed === "~" ? os.homedir() : trimmed,
	);
	const reg = await core.harness.snapshot(ShepherdRegistryDoc, context);
	const repos = Object.values(reg?.repos ?? {});
	const target = repos.find(
		(r) =>
			r.ownerRepo === trimmed ||
			r.ownerRepo.toLowerCase() === trimmed.toLowerCase() ||
			r.ownerRepo.split("/")[1]?.toLowerCase() === trimmed.toLowerCase() ||
			path.resolve(r.localPath) === resolvedPath,
	);
	if (!target) {
		throw new Error(`No watched repo matching "${identifier}".`);
	}
	await core.root.commit(async (tx) => {
		const doc = await tx.doc(ShepherdRegistryDoc);
		delete doc.repos[target.ownerRepo];
	}, context);
	return target;
}

export async function triggerPoll(
	core: ShepherdCore,
	reason = "manual",
	context: Context = BACKGROUND_CONTEXT,
): Promise<string> {
	const taskId = await core.self.ensurePollerRunning(context);
	const reg = await core.harness.snapshot(ShepherdRegistryDoc, context);
	const key = pollSignalKey(reg?.pollCycle ?? 0);
	const result = await core.harness.signal(taskId, PollNowSignal, key, { reason }, context);
	return result;
}

export async function usage(core: ShepherdCore, context: Context = BACKGROUND_CONTEXT): Promise<UsageState> {
	return core.harness.usage(context);
}

export async function close(core: ShepherdCore, context: Context = BACKGROUND_CONTEXT): Promise<void> {
	await core.sandbox?.shutdown().catch(() => {});
	await core.harness.close(context);
}
