/**
 * Git invocations that apply or publish agent output on the trusted checkout.
 * `-c` overrides repo and global config for that process, so a hook, alias,
 * fsmonitor, or signer planted in the repo is not honored.
 * Credential helpers and ssh are left alone so the real push can still authenticate.
 */
export const TRUSTED_GIT_ARGS: readonly string[] = [
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.editor=true",
	"-c",
	"sequence.editor=true",
	"-c",
	"commit.gpgsign=false",
	"-c",
	"tag.gpgsign=false",
	"-c",
	"gpg.program=true",
	"-c",
	"alias.commit=",
	"-c",
	"alias.push=",
	"-c",
	"alias.add=",
];

export function trustedGitArgs(args: readonly string[]): string[] {
	return [...TRUSTED_GIT_ARGS, ...args];
}
