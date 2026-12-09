import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { JsonObject } from "@earendil-works/pi-durable";
import { approvalSignalKey } from "../state.ts";
import { validateAgentDiff } from "./diff.ts";

export interface FrozenPatch {
	readonly digest: string;
	readonly baseSha: string;
	readonly headRef: string;
	readonly remote: string;
	readonly patchPath: string;
	readonly worktreePath: string;
	readonly files: readonly string[];
	readonly approvalKey: string;
}

export function patchDigest(diff: string): string {
	return crypto.createHash("sha256").update(diff).digest("hex");
}

export function publishApprovalKey(
	toolArgs: JsonObject,
	binding: { readonly digest: string; readonly baseSha: string; readonly headRef: string; readonly remote: string },
): string {
	return approvalSignalKey({
		...toolArgs,
		patchDigest: binding.digest,
		baseSha: binding.baseSha,
		headRef: binding.headRef,
		remote: binding.remote,
	});
}

export function formatPatchApproval(snapshot: FrozenPatch, diff: string): string {
	const files = snapshot.files.length > 0 ? snapshot.files.join(", ") : "(no files)";
	const header = [
		`Approved patch digest: ${snapshot.digest}`,
		`Base SHA: ${snapshot.baseSha}`,
		`Target: ${snapshot.remote}/${snapshot.headRef}`,
		`Files: ${files}`,
		`Full patch: ${snapshot.patchPath}`,
	];
	if (diff.length <= 1500) {
		return [...header, "", diff.trimEnd()].join("\n");
	}
	return [
		...header,
		"",
		`(patch is ${diff.length} bytes; the file above is the exact bytes that will be applied)`,
	].join("\n");
}

export async function writeFrozenPatch(options: {
	readonly directory: string;
	readonly diff: string;
	readonly baseSha: string;
	readonly headRef: string;
	readonly remote: string;
	readonly worktreePath: string;
	readonly toolArgs: JsonObject;
}): Promise<FrozenPatch> {
	const diff = options.diff;
	validateAgentDiff(diff);
	const digest = patchDigest(diff);
	await fs.mkdir(options.directory, { recursive: true, mode: 0o700 });
	const patchPath = path.join(options.directory, `${digest}.patch`);
	try {
		await fs.writeFile(patchPath, diff, { encoding: "utf8", flag: "wx", mode: 0o600 });
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== "EEXIST") throw err;
		const existing = await fs.readFile(patchPath, "utf8");
		if (patchDigest(existing) !== digest) {
			throw new Error("Frozen patch file does not match its digest. Refusing to publish.");
		}
	}
	const files = validateAgentDiff(diff);
	const snapshot: FrozenPatch = {
		digest,
		baseSha: options.baseSha,
		headRef: options.headRef,
		remote: options.remote,
		patchPath,
		worktreePath: options.worktreePath,
		files,
		approvalKey: publishApprovalKey(options.toolArgs, {
			digest,
			baseSha: options.baseSha,
			headRef: options.headRef,
			remote: options.remote,
		}),
	};
	return snapshot;
}

export function assertFrozenPatchBytes(diff: string, snapshot: FrozenPatch): void {
	if (patchDigest(diff) !== snapshot.digest) {
		throw new Error("Frozen patch digest mismatch. Refusing to publish.");
	}
	validateAgentDiff(diff);
}
