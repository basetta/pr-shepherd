import type { PrShepherd } from "../shepherd.ts";

export function formatSandboxTag(status: ReturnType<PrShepherd["getSandboxStatus"]>): string {
	if (status.executionKind === "unavailable") return "sbx:unavailable";
	if (status.executionKind === "off") return "unsandboxed";
	return `sbx:${status.network}`;
}

export function formatCostUsd(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0.0000";
	return cost < 1 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
}

export function formatDurationMs(elapsedMs: number): string {
	const sec = Math.max(0, Math.floor(elapsedMs / 1000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	const remSec = sec % 60;
	if (min < 60) return `${min}m${String(remSec).padStart(2, "0")}s`;
	const hr = Math.floor(min / 60);
	const remMin = min % 60;
	return `${hr}h${String(remMin).padStart(2, "0")}m`;
}

export function tokenize(line: string): string[] {
	return line.split(/\s+/).filter(Boolean);
}
