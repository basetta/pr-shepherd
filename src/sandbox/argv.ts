import { SANDBOX_REPO_MOUNT } from "./names.ts";

/** Package registries enabled by `sandbox_network = "registries"`. Not a full deny-list exception. */
export const REGISTRY_ALLOW_HOSTS: readonly string[] = [
	"registry.npmjs.org",
	"registry.yarnpkg.org",
	"pypi.org",
	"files.pythonhosted.org",
	"index.crates.io",
	"static.crates.io",
	"proxy.golang.org",
	"sum.golang.org",
	"repo.maven.apache.org",
	"rubygems.org",
];

export type SandboxAccess = "ro" | "rw";
export type SandboxNetwork = "deny" | "registries";

const HOST_OK = /^[A-Za-z0-9*.:-]+$/;

export function sanitizeAllowHosts(hosts: readonly string[]): string[] {
	const out: string[] = [];
	for (const host of hosts) {
		const trimmed = host.trim();
		if (!trimmed || trimmed.startsWith("-") || !HOST_OK.test(trimmed)) continue;
		if (!out.includes(trimmed)) out.push(trimmed);
	}
	return out;
}

export function validateAgentName(agent: string | undefined): string {
	const value = agent?.trim() || "shell";
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) return "shell";
	return value;
}

export function validateTemplate(template: string | undefined): string | undefined {
	const value = template?.trim();
	if (!value || value.startsWith("-") || /\s/.test(value)) return undefined;
	return value;
}

export interface CreateArgvInput {
	readonly name: string;
	readonly agent: string;
	readonly template?: string;
	readonly access: SandboxAccess;
	readonly network: SandboxNetwork;
	readonly clonePath: string;
	readonly scratchPath: string;
}

/**
 * `sbx create` argv after the binary.
 * Read-only reviews mount the disposable clone as an extra `:ro` workspace because
 * the primary workspace cannot take a target or `:ro` (docs: Multiple workspaces).
 * Writable sessions use `--clone` so the agent edits a private in-VM clone and the
 * host clone stays read-only. https://docs.docker.com/ai/sandboxes/usage/
 * https://docs.docker.com/reference/cli/sbx/create/
 */
export function sbxCreateArgv(input: CreateArgvInput): string[] {
	if (input.clonePath.includes(":") || input.scratchPath.includes(":")) {
		throw new Error("Sandbox clone path cannot contain ':' because sbx uses colon mount syntax.");
	}
	const args = ["--no-input", "create"];
	if (input.access === "rw") args.push("--clone");
	args.push("--name", input.name, "--skills", "off", "--static-mcp", "none");
	if (input.network === "deny") {
		// Per-sandbox deny. It only narrows egress and does not change the global policy.
		// https://docs.docker.com/reference/cli/sbx/policy/deny/network/
		args.push("--deny-network", "**");
	}
	if (input.template) args.push("--template", input.template);
	args.push(input.agent);
	if (input.access === "ro") {
		args.push(input.scratchPath, `${input.clonePath}:${SANDBOX_REPO_MOUNT}:ro`);
	} else {
		args.push(input.clonePath);
	}
	return args;
}

export function sbxAllowArgv(name: string, hosts: readonly string[]): string[] {
	return ["--no-input", "policy", "allow", "network", "--sandbox", name, "--protocol", "tcp,udp", hosts.join(",")];
}

/**
 * `sbx exec` without `--workdir` starts in the primary workspace.
 * Clone mode's primary workspace is the private in-VM clone, not `/` and not the
 * read-only host mount at `/run/sandbox/source`.
 * https://docs.docker.com/ai/sandboxes/usage/
 * https://docs.docker.com/ai/sandboxes/security/isolation/
 */
export function sbxExecArgv(
	name: string,
	workdir: string | undefined,
	command: readonly string[],
	interactive = false,
): string[] {
	const args = ["--no-input", "exec", "--no-progress"];
	if (interactive) args.push("-i");
	if (workdir) args.push("-w", workdir);
	args.push(name, ...command);
	return args;
}
