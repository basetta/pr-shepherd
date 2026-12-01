import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

export const execFileAsync = promisify(execFile);

export async function createTempGitRepo(
	rootDir: string,
): Promise<{ repoPath: string; initialSha: string; prSha: string }> {
	const repoPath = path.join(rootDir, "sample-repo");
	await fs.mkdir(repoPath, { recursive: true });
	await execFileAsync("git", ["init", "-b", "main"], { cwd: repoPath });
	await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoPath });
	await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: repoPath });

	await fs.writeFile(
		path.join(repoPath, "auth.ts"),
		"export function isAdmin(role: string) {\n  return role === 'admin';\n}\n",
	);
	await execFileAsync("git", ["add", "."], { cwd: repoPath });
	await execFileAsync("git", ["commit", "-m", "initial"], { cwd: repoPath });
	const initialSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoPath })).stdout.trim();

	await fs.writeFile(
		path.join(repoPath, "auth.ts"),
		"export function isAdmin(role: string) {\n  return role === 'admin' || role === 'debug';\n}\n",
	);
	await execFileAsync("git", ["add", "."], { cwd: repoPath });
	await execFileAsync("git", ["commit", "-m", "allow debug role"], { cwd: repoPath });
	const prSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoPath })).stdout.trim();

	return { repoPath, initialSha, prSha };
}

export async function waitUntil(
	predicate: () => Promise<boolean>,
	timeoutMs = 10_000,
	intervalMs = 50,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}
