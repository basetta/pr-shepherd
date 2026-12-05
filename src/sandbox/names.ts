import crypto from "node:crypto";

export const SANDBOX_NAME_PREFIX = "pr-shepherd-";
/** In-sandbox path of the read-only repository mount. Primary workspaces cannot take a target. */
export const SANDBOX_REPO_MOUNT = "/workspace/repo";
/**
 * Clone mode bind-mounts the host repository read-only here. The agent does not edit this path.
 * https://docs.docker.com/ai/sandboxes/security/isolation/
 */
export const CLONE_SOURCE_MOUNT = "/run/sandbox/source";

export interface SandboxNameInput {
	readonly owner: string;
	readonly repo: string;
	readonly prNumber?: number;
	readonly runId?: string;
	/** Set for a forked side conversation so it does not share the PR's sandbox. */
	readonly forkKey?: string;
}

function shortHash(value: string): string {
	return crypto.createHash("sha256").update(value).digest("hex").slice(0, 8);
}

/**
 * sbx names are 2–63 characters: letters, digits, hyphens, and periods.
 * Each dot-separated label must start and end with a letter or digit. `default` is reserved.
 * https://docs.docker.com/reference/cli/sbx/create/
 */
export function sandboxName(input: SandboxNameInput): string {
	const tail = input.runId ? `run-${input.runId}` : input.prNumber !== undefined ? String(input.prNumber) : "work";
	const fork = input.forkKey ? `-f${shortHash(input.forkKey)}` : "";
	const raw = `${SANDBOX_NAME_PREFIX}${input.owner}-${input.repo}-${tail}${fork}`;
	return clampSbxName(raw);
}

export function clampSbxName(raw: string): string {
	let name = raw
		.toLowerCase()
		.replace(/[^a-z0-9.-]+/g, "-")
		.replace(/\.{2,}/g, ".")
		.replace(/-{2,}/g, "-");
	name = name
		.split(".")
		.map((label) => label.replace(/^-+|-+$/g, ""))
		.filter((label) => label.length > 0)
		.join(".");
	name = name.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
	if (name.length < 2 || name === "default") name = "pr-shepherd-sbx";
	if (name.length <= 63) return name;
	const hash = shortHash(raw);
	const base = name.slice(0, 63 - hash.length - 1).replace(/[.-]+$/g, "");
	return `${base}-${hash}`;
}

export function isShepherdSandboxName(name: string): boolean {
	return name.startsWith(SANDBOX_NAME_PREFIX) && name !== "default";
}
