import { createCiCommentMethods } from "./adapter-ci-comments.ts";
import { createPrMethods } from "./adapter-prs.ts";
import { createWorktreeMethods } from "./adapter-worktrees.ts";
import type { GitHubAdapter } from "./types.ts";

export function createCliGitHubAdapter(): GitHubAdapter {
	const viewerLoginCache = new Map<string, string | null>();
	return {
		...createPrMethods(viewerLoginCache),
		...createWorktreeMethods(),
		...createCiCommentMethods(),
	};
}
