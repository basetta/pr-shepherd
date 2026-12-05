import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { prSandboxTarget, repoRunSandboxTarget, type SandboxManager, type SandboxTarget } from "../sandbox/index.ts";
import { PrStateDoc, RepoRunDoc } from "../state.ts";

export async function resolveConversationSandbox(
	manager: SandboxManager,
	api: Pick<ToolExecutionApi, "snapshot" | "conversationId">,
	context: Context,
): Promise<SandboxTarget | undefined> {
	const repoRun = await api.snapshot(RepoRunDoc, api.conversationId, context);
	if (repoRun?.id && repoRun.worktreePath && repoRun.ownerRepo) {
		return repoRunSandboxTarget(manager, repoRun);
	}
	const state = await api.snapshot(PrStateDoc, api.conversationId, context);
	if (!state?.key || !state.worktreePath || !state.ownerRepo) return undefined;
	return prSandboxTarget(manager, state, String(api.conversationId));
}
