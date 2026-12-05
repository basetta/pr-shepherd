import fs from "node:fs";
import path from "node:path";

const OUTSIDE_WORKTREE =
	"Reading or writing outside the review worktree is blocked. The agent cannot open credential files or the real home through read, edit, or write.";

const INSIDE_HOME = "Reading or writing the real home directory is blocked.";

export function pathIsInside(parent: string, child: string): boolean {
	const rel = path.relative(path.resolve(parent), path.resolve(child));
	if (rel === "") return true;
	return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function expandTilde(requested: string, realHome: string): string | undefined {
	if (requested === "~") return realHome;
	if (requested.startsWith("~/") || requested.startsWith("~\\")) {
		return path.join(realHome, requested.slice(2));
	}
	if (requested.startsWith("~")) return requested;
	return undefined;
}

/**
 * Resolve `requested` against `base`, following the nearest existing ancestor so a
 * not-yet-created file is judged by where it would land. Symlinks are resolved.
 */
export function resolveConfinedPath(base: string, requested: string): string | undefined {
	const abs = path.resolve(base, requested);
	let current = abs;
	const suffix: string[] = [];
	while (!exists(current)) {
		const parent = path.dirname(current);
		if (parent === current) return undefined;
		suffix.unshift(path.basename(current));
		current = parent;
	}
	let real: string;
	try {
		real = fs.realpathSync(current);
	} catch {
		return undefined;
	}
	return suffix.length === 0 ? real : path.resolve(real, ...suffix);
}

function exists(target: string): boolean {
	try {
		fs.lstatSync(target);
		return true;
	} catch {
		return false;
	}
}

/**
 * Block agent file tools from leaving the worktree (or, when no worktree is bound, from the real home).
 * `read` / `edit` / `write` run in the shepherd process, so the OS sandbox does not cover them.
 */
export function blockedAgentFilePath(options: {
	readonly requested: string;
	readonly base: string;
	readonly worktree?: string;
	readonly realHome: string;
}): string | undefined {
	const requested = options.requested.split("\0").join("").trim();
	if (!requested) return "A file path is required.";
	const stripped = requested.startsWith("@") ? requested.slice(1) : requested;
	const tilde = expandTilde(stripped, options.realHome);
	if (tilde?.startsWith("~")) {
		return options.worktree ? OUTSIDE_WORKTREE : INSIDE_HOME;
	}
	const base = options.worktree && exists(options.worktree) ? options.worktree : options.base;
	const resolved = resolveConfinedPath(base, tilde ?? stripped);
	if (!resolved) return options.worktree ? OUTSIDE_WORKTREE : INSIDE_HOME;

	if (options.worktree) {
		let root: string;
		try {
			root = fs.realpathSync(options.worktree);
		} catch {
			return OUTSIDE_WORKTREE;
		}
		return pathIsInside(root, resolved) ? undefined : OUTSIDE_WORKTREE;
	}

	let home: string;
	try {
		home = fs.realpathSync(options.realHome);
	} catch {
		home = path.resolve(options.realHome);
	}
	return pathIsInside(home, resolved) ? INSIDE_HOME : undefined;
}
