import type { ReplContext } from "./context.ts";
import { executeRepoReplCommand } from "./repo-runs.ts";

export async function handleRepoRunCommand(ctx: ReplContext, cmd: string, rest: string[]): Promise<boolean> {
	const { shepherd } = ctx;
	switch (cmd) {
		case "skills":
		case "run":
		case "runs":
		case "show-run":
		case "steer-run":
		case "answer-run":
		case "abort-run":
		case "export-run":
		case "delete-run": {
			await executeRepoReplCommand(cmd, rest, shepherd);
			break;
		}
		default:
			return false;
	}
	return true;
}
