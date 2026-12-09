import type { PrFinding } from "../../state.ts";

/** `file:line` for a finding, or `fallback` when the finding has no file. */
export function findingLocation(finding: Pick<PrFinding, "file" | "line">, fallback: string): string {
	return finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ""}` : fallback;
}
