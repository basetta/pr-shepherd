import type { CiCheckBucket, CiOverallStatus } from "../state.ts";

export function summarizeStatusCheckRollup(rollup: unknown): {
	readonly ciOverall: CiOverallStatus;
	readonly ciFailedCount: number;
	readonly ciFailedNames: string[];
} {
	if (!Array.isArray(rollup) || rollup.length === 0) {
		return { ciOverall: "none", ciFailedCount: 0, ciFailedNames: [] };
	}

	let passed = 0;
	let pending = 0;
	const failedNames: string[] = [];

	for (const item of rollup) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const name =
			(typeof rec.name === "string" && rec.name) || (typeof rec.context === "string" && rec.context) || "check";
		const status = typeof rec.status === "string" ? rec.status.toUpperCase() : "";
		const conclusion = typeof rec.conclusion === "string" ? rec.conclusion.toUpperCase() : "";
		const state = typeof rec.state === "string" ? rec.state.toUpperCase() : "";

		if (
			conclusion === "FAILURE" ||
			conclusion === "TIMED_OUT" ||
			conclusion === "ACTION_REQUIRED" ||
			conclusion === "STARTUP_FAILURE" ||
			state === "FAILURE" ||
			state === "ERROR"
		) {
			failedNames.push(name);
		} else if ((status && status !== "COMPLETED") || state === "PENDING" || state === "EXPECTED") {
			pending += 1;
		} else if (
			conclusion === "SUCCESS" ||
			conclusion === "NEUTRAL" ||
			conclusion === "SKIPPED" ||
			state === "SUCCESS"
		) {
			passed += 1;
		}
	}

	const ciOverall: CiOverallStatus =
		failedNames.length > 0 ? "fail" : pending > 0 ? "pending" : passed > 0 ? "pass" : "unknown";
	return {
		ciOverall,
		ciFailedCount: failedNames.length,
		ciFailedNames: failedNames,
	};
}

export function parseActionsRunAndJob(link: string | undefined): {
	readonly runId?: string;
	readonly jobId?: string;
} {
	if (!link) return {};
	const withJob = link.match(/\/actions\/runs\/(\d+)\/job\/(\d+)/);
	if (withJob) {
		return { runId: withJob[1], jobId: withJob[2] };
	}
	const runOnly = link.match(/\/actions\/runs\/(\d+)/);
	if (runOnly) {
		return { runId: runOnly[1] };
	}
	return {};
}

export function extractFailureLogSnippet(rawLog: string, maxLines = 70, maxChars = 6000): string {
	// Strip ANSI escapes and normalize gh run view `<job>\t<step>\t<timestamp> ` prefixes
	const cleanedLines = rawLog
		.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
		.split(/\r?\n/)
		.map((line) => {
			// gh run view --log-failed prefixes lines with `job\tstep\t2026-11-30T...Z `
			const tabParts = line.split("\t");
			const body = tabParts.length >= 3 ? tabParts.slice(2).join("\t") : line;
			return body.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, "").trimEnd();
		})
		.filter((l) => l.trim().length > 0);

	if (cleanedLines.length === 0) return "";

	// Prefer the window around error markers if the log is long, else keep the tail
	let selected: string[];
	if (cleanedLines.length <= maxLines) {
		selected = cleanedLines;
	} else {
		const errorRe =
			/(##\[error\]|\b(FAIL|FAILED|ERROR|Error:|AssertionError|panic:|fatal:|exit code [1-9]|Process completed with exit code [1-9]|Cannot find|SyntaxError|TypeError)\b)/;
		const hitIndices: number[] = [];
		for (let i = 0; i < cleanedLines.length; i++) {
			if (errorRe.test(cleanedLines[i]!)) hitIndices.push(i);
		}
		if (hitIndices.length > 0) {
			// Focus on the last cluster of error lines plus surrounding context
			const lastHit = hitIndices[hitIndices.length - 1]!;
			const firstRelevant = hitIndices.find((idx) => lastHit - idx <= maxLines - 10) ?? lastHit;
			const start = Math.max(0, firstRelevant - 6);
			const end = Math.min(cleanedLines.length, start + maxLines);
			selected = cleanedLines.slice(start, end);
		} else {
			selected = cleanedLines.slice(-maxLines);
		}
	}

	const joined = selected.join("\n");
	return joined.length > maxChars ? `${joined.slice(0, maxChars - 20)}\n... [truncated]` : joined;
}

export function normalizeCheckBucket(bucket: string | undefined, state: string | undefined): CiCheckBucket {
	const b = (bucket ?? "").toLowerCase();
	if (b === "pass" || b === "fail" || b === "pending" || b === "skipping" || b === "cancel") {
		return b;
	}
	const s = (state ?? "").toUpperCase();
	if (s === "FAILURE" || s === "ERROR" || s === "TIMED_OUT" || s === "ACTION_REQUIRED") return "fail";
	if (s === "SUCCESS" || s === "NEUTRAL") return "pass";
	if (s === "PENDING" || s === "IN_PROGRESS" || s === "QUEUED" || s === "EXPECTED") return "pending";
	if (s === "SKIPPED") return "skipping";
	if (s === "CANCELLED") return "cancel";
	return "unknown";
}
