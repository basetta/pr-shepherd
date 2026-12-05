const TOKEN_VALUE = /(ghp_|github_pat_|gho_|sk-|xox[baprs]-|ya29\.|AKIA)[A-Za-z0-9_-]{6,}/g;
const ASSIGNED_SECRET =
	/((?:token|password|passwd|secret|api[_-]?key|authorization)["']?\s*[:=]\s*["']?)([^\s"',}]+)/gi;

/** Drop credential-shaped substrings before any sbx or git failure is shown. */
export function redactSecrets(text: string): string {
	return text.replace(TOKEN_VALUE, "[redacted]").replace(ASSIGNED_SECRET, "$1[redacted]");
}

export function redactErrorText(text: string, limit = 400): string {
	const cleaned = redactSecrets(text).replace(/\s+/g, " ").trim();
	if (cleaned.length <= limit) return cleaned;
	return `${cleaned.slice(0, limit)}…`;
}
