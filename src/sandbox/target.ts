import type { PrState, RepoRunState } from "../state.ts";
import type { SandboxManager, SandboxTarget } from "./manager.ts";

function splitOwnerRepo(ownerRepo: string): { readonly owner: string; readonly repo: string } {
	const slash = ownerRepo.indexOf("/");
	if (slash <= 0 || slash === ownerRepo.length - 1) return { owner: "repo", repo: "unknown" };
	return { owner: ownerRepo.slice(0, slash), repo: ownerRepo.slice(slash + 1) };
}

export function prSandboxTarget(manager: SandboxManager, state: PrState, conversationId: string): SandboxTarget {
	const { owner, repo } = splitOwnerRepo(state.ownerRepo);
	const net = manager.networkFor(state.ownerRepo);
	const forked = Boolean(state.forkedFromPrKey);
	return {
		id: forked ? `pr:${state.key}:${conversationId}` : `pr:${state.key}`,
		owner,
		repo,
		prNumber: state.number,
		...(forked ? { forkKey: conversationId } : {}),
		trustedWorktree: state.worktreePath,
		network: net.network,
		extraAllow: net.extraAllow,
	};
}

export function repoRunSandboxTarget(manager: SandboxManager, state: RepoRunState): SandboxTarget {
	const { owner, repo } = splitOwnerRepo(state.ownerRepo);
	const net = manager.networkFor(state.ownerRepo);
	return {
		id: `run:${state.id}`,
		owner,
		repo,
		runId: state.id,
		trustedWorktree: state.worktreePath,
		network: net.network,
		extraAllow: net.extraAllow,
	};
}
