import fs from "node:fs/promises";
import path from "node:path";
import type { ConversationId, LiveState, Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { RepoRunStatus } from "../state.ts";
import { isApprovalParkedTask } from "./activity.ts";
import type { LiveTaskLike } from "./types.ts";

export async function openSqliteAtPath(dbPath: string): Promise<Storage> {
	await fs.mkdir(path.dirname(dbPath), { recursive: true });
	return openNodeSqliteStorage(dbPath);
}

export function computeStartedAtByConv(tasks: readonly LiveTaskLike[]): Map<ConversationId, number> {
	const map = new Map<ConversationId, number>();
	for (const task of tasks) {
		if (task.kind === "pr-shepherd.poller" || isApprovalParkedTask(task)) continue;
		if (task.startedAt === undefined) continue;
		const existing = map.get(task.conversationId);
		if (existing === undefined || task.startedAt < existing) {
			map.set(task.conversationId, task.startedAt);
		}
	}
	return map;
}

export function deriveEffectiveRepoRunStatus(options: {
	readonly storedStatus: RepoRunStatus;
	readonly busy: boolean;
	readonly awaitingApproval: boolean;
	readonly live?: LiveState;
	readonly hasTurnActivity?: boolean;
}): RepoRunStatus {
	if (options.storedStatus === "aborted") return "aborted";
	if (options.busy || options.awaitingApproval) return "running";
	if (options.live?.runFailure) return "failed";
	if (options.storedStatus === "running" && options.hasTurnActivity) return "completed";
	return options.storedStatus;
}
