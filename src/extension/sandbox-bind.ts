import type { Context } from "@earendil-works/chord/context";
import type { JsonObject, ToolExecutionApi } from "@earendil-works/pi-durable";
import { prSandboxTarget, repoRunSandboxTarget, type FrozenPatch, type SandboxManager, type SandboxTarget } from "../sandbox/index.ts";
import { approvalSignalKey, PrStateDoc, RepoRunDoc } from "../state.ts";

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

export async function freezeSandboxApproval(
	manager: SandboxManager | undefined,
	api: Pick<ToolExecutionApi, "snapshot" | "conversationId">,
	context: Context,
	toolArgs: JsonObject,
	binding: { readonly headRef: string; readonly remote: string },
): Promise<{ readonly key: string; readonly snapshot?: FrozenPatch; readonly detail?: string }> {
	const plainKey = approvalSignalKey(toolArgs);
	if (manager?.mode !== "sbx") return { key: plainKey };
	const target = await resolveConversationSandbox(manager, api, context);
	if (!target) return { key: plainKey };
	const snapshot = await manager.freezePublishSnapshot(target, { ...binding, toolArgs });
	if (!snapshot) return { key: plainKey };
	return {
		key: snapshot.approvalKey,
		snapshot,
		detail: manager.snapshotDescription(snapshot.approvalKey),
	};
}
