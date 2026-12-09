import { spawn } from "node:child_process";
import { isSecretEnvKey } from "../extension/bash-env.ts";
import { redactErrorText } from "./redact.ts";

export interface SbxResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

export function sbxProcessEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(source)) {
		if (typeof value !== "string") continue;
		if (isSecretEnvKey(key)) continue;
		if (key === "SSH_AUTH_SOCK" || key === "SSH_AGENT_PID") continue;
		env[key] = value;
	}
	delete env.SSH_AUTH_SOCK;
	delete env.SSH_AGENT_PID;
	return env;
}

const SECRET_ENV_LINE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

/** Names of credential-like variables. Values are never returned. */
export function secretKeysInEnvOutput(stdout: string): string[] {
	const found: string[] = [];
	const entries = stdout.includes("\0") ? stdout.split("\0") : stdout.split("\n");
	for (const line of entries) {
		const match = SECRET_ENV_LINE.exec(line);
		if (!match) continue;
		const key = match[1]!;
		const value = match[2] ?? "";
		if (!value) continue;
		if (isSecretEnvKey(key) && !found.includes(key)) found.push(key);
	}
	return found;
}

export function secretKeysInEnvMap(env: Readonly<Record<string, string>>): string[] {
	const found: string[] = [];
	for (const [key, value] of Object.entries(env)) {
		if (!value) continue;
		if (isSecretEnvKey(key) && !found.includes(key)) found.push(key);
	}
	return found;
}

const DEFAULT_MAX_STDERR_BYTES = 512 * 1024;

export async function runSbx(
	bin: string,
	args: readonly string[],
	options: {
		readonly env: NodeJS.ProcessEnv;
		readonly stdin?: string | Buffer;
		readonly timeoutMs?: number;
		readonly maxStdoutBytes?: number;
		readonly maxStderrBytes?: number;
	},
): Promise<SbxResult> {
	const timeoutMs = options.timeoutMs ?? 60_000;
	const maxStdoutBytes = options.maxStdoutBytes ?? 1024 * 1024;
	const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
	const env = sbxProcessEnv(options.env);
	return await new Promise((resolve, reject) => {
		const child = spawn(bin, [...args], {
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let stderrTruncated = false;
		let settled = false;
		const finish = (err?: Error, result?: SbxResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (err) reject(err);
			else resolve(result!);
		};
		const timer = setTimeout(() => {
			child.kill("SIGTERM");
			finish(new Error(`sbx timed out after ${Math.round(timeoutMs / 1000)}s`));
		}, timeoutMs);
		child.stdout.on("data", (chunk: Buffer) => {
			stdoutBytes += chunk.length;
			if (stdoutBytes > maxStdoutBytes) {
				child.kill("SIGTERM");
				finish(new Error("sbx output exceeded the size limit"));
				return;
			}
			stdoutChunks.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderrBytes >= maxStderrBytes) {
				stderrTruncated = true;
				return;
			}
			const remaining = maxStderrBytes - stderrBytes;
			if (chunk.length > remaining) {
				stderrChunks.push(chunk.subarray(0, remaining));
				stderrBytes = maxStderrBytes;
				stderrTruncated = true;
			} else {
				stderrChunks.push(chunk);
				stderrBytes += chunk.length;
			}
		});
		child.on("error", (err: NodeJS.ErrnoException) => {
			if (err.code === "ENOENT") {
				finish(Object.assign(new Error("sbx is not installed"), { code: "ENOENT" }));
				return;
			}
			finish(new Error(`sbx failed to start: ${err.message}`));
		});
		child.on("close", (code) => {
			const stdout = Buffer.concat(stdoutChunks).toString("utf8");
			const stderrBody = Buffer.concat(stderrChunks).toString("utf8");
			const stderr = stderrTruncated ? `${stderrBody}\n… (stderr truncated)` : stderrBody;
			finish(undefined, { stdout, stderr, exitCode: typeof code === "number" ? code : 1 });
		});
		if (options.stdin !== undefined) child.stdin.end(options.stdin);
		else child.stdin.end();
	});
}

export function formatSbxFailure(stderr: string, stdout: string): string {
	return redactErrorText(stderr || stdout || "sbx command failed");
}

export function parseSbxLs(stdout: string): string[] {
	const names: string[] = [];
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || /^SANDBOX\b/i.test(trimmed)) continue;
		const name = trimmed.split(/\s+/)[0];
		if (name && /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(name)) names.push(name);
	}
	return names;
}
