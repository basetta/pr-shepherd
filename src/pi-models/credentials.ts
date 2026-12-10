import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";

export function resolvePiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
}

/**
 * File-backed CredentialStore compatible with ~/.pi/agent/auth.json.
 * Reads existing OAuth / API-key entries (e.g. github-copilot) and serializes token refreshes.
 */
export class PiAuthJsonCredentialStore implements CredentialStore {
	readonly #authPath: string;
	#chain: Promise<unknown> = Promise.resolve();

	constructor(authPath: string) {
		this.#authPath = authPath;
	}

	async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
		options?.signal?.throwIfAborted();
		const map = await this.#loadMap();
		return map[providerId];
	}

	async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		options?.signal?.throwIfAborted();
		const map = await this.#loadMap();
		return Object.entries(map)
			.filter(([, cred]) => Boolean(cred && typeof cred === "object" && "type" in cred))
			.map(([providerId, cred]) => ({ providerId, type: cred.type }));
	}

	async modify(
		providerId: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
		options?: AuthOperationOptions,
	): Promise<Credential | undefined> {
		return this.#enqueue(async () => {
			options?.signal?.throwIfAborted();
			const map = await this.#loadMap();
			const current = map[providerId];
			const next = await fn(current);
			if (next === undefined) return current;
			map[providerId] = next;
			await this.#saveMap(map);
			return next;
		});
	}

	async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
		await this.#enqueue(async () => {
			options?.signal?.throwIfAborted();
			const map = await this.#loadMap();
			if (!(providerId in map)) return;
			delete map[providerId];
			await this.#saveMap(map);
		});
	}

	#enqueue<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#chain.then(work, work);
		this.#chain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	async #loadMap(): Promise<Record<string, Credential>> {
		try {
			const raw = await fsp.readFile(this.#authPath, "utf8");
			const parsed = JSON.parse(raw) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
			return parsed as Record<string, Credential>;
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {};
			throw error;
		}
	}

	async #saveMap(map: Record<string, Credential>): Promise<void> {
		await fsp.mkdir(path.dirname(this.#authPath), { recursive: true });
		const tmp = `${this.#authPath}.tmp.${process.pid}.${Date.now()}`;
		await fsp.writeFile(tmp, `${JSON.stringify(map, null, 2)}\n`, { mode: 0o600 });
		await fsp.rename(tmp, this.#authPath);
	}
}

export function createPiCredentialStore(agentDir: string): CredentialStore | undefined {
	const authPath = path.join(agentDir, "auth.json");
	return fs.existsSync(authPath) ? new PiAuthJsonCredentialStore(authPath) : undefined;
}
