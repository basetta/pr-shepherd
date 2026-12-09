import type { SandboxAccess, SandboxNetwork } from "./argv.ts";

export class SandboxUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SandboxUnavailableError";
	}
}

export interface SandboxTarget {
	readonly id: string;
	readonly owner: string;
	readonly repo: string;
	readonly prNumber?: number;
	readonly runId?: string;
	readonly forkKey?: string;
	readonly trustedWorktree: string;
	readonly network: SandboxNetwork;
	readonly extraAllow: readonly string[];
}

export interface SandboxExecResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

export interface LiveSession {
	readonly id: string;
	readonly name: string;
	readonly clonePath: string;
	readonly scratchPath: string;
	readonly trustedWorktree: string;
	access: SandboxAccess;
	workdir: string;
	baseSha: string;
	network: SandboxNetwork;
}
