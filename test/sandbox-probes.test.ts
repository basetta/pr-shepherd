import assert from "node:assert/strict";
import test from "node:test";
import {
	assertCleanEnv,
	assertNoForwardedCredentials,
	globalSecretsHaveEntries,
	hasNonEmptyGitConfigValue,
	isUsableGuestRepo,
	lastLine,
	type ProbeHost,
	parseEnvOutput,
} from "../src/sandbox/probes.ts";
import { SandboxUnavailableError } from "../src/sandbox/types.ts";

const session = { name: "s" } as never;

function hostWith(
	exec: (command: readonly string[]) => { exitCode: number; stdout?: string; stderr?: string },
): ProbeHost {
	return {
		bin: () => "sbx",
		env: () => ({}),
		exec: async (_session, command) => {
			const r = exec(command);
			return { exitCode: r.exitCode, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
		},
	} as ProbeHost;
}

test("globalSecretsHaveEntries fails closed on empty or unparseable output and ignores host-only registry secrets", () => {
	assert.equal(globalSecretsHaveEntries(""), true);
	assert.equal(globalSecretsHaveEntries("not json"), true);
	assert.equal(globalSecretsHaveEntries("null"), false);
	assert.equal(globalSecretsHaveEntries("[]"), false);
	assert.equal(globalSecretsHaveEntries('{"secrets":[]}'), false);
	assert.equal(globalSecretsHaveEntries('{"secrets":null}'), false);
	assert.equal(globalSecretsHaveEntries('[{"type":"registry"}]'), false);
	assert.equal(globalSecretsHaveEntries('[{"type":"registry","allSandboxes":true}]'), true);
	assert.equal(globalSecretsHaveEntries('[{"type":"registry","sandboxes":["a"]}]'), true);
	assert.equal(globalSecretsHaveEntries('[{"name":"GITHUB_TOKEN"}]'), true);
	assert.equal(globalSecretsHaveEntries('{"secrets":[{"name":"x"}]}'), true);
	assert.equal(globalSecretsHaveEntries('{"a":1}'), true);
	assert.equal(globalSecretsHaveEntries("{}"), false);
});

test("sandbox probe parsers: env output, git credential config, guest repo paths, last line", () => {
	assert.deepEqual(parseEnvOutput("A=1\0B=two=2\0"), { ok: true, env: { A: "1", B: "two=2" } });
	assert.deepEqual(parseEnvOutput("A=1\nB=2\n"), { ok: true, env: { A: "1", B: "2" } });
	assert.deepEqual(parseEnvOutput(""), { ok: false, reason: "empty output" });
	assert.deepEqual(parseEnvOutput("A=1\nbroken\n"), { ok: false, reason: "line is not KEY=VALUE" });

	assert.equal(hasNonEmptyGitConfigValue("file:/etc/gitconfig\tcredential.helper store"), true);
	assert.equal(hasNonEmptyGitConfigValue("file:/etc/gitconfig\tcredential.helper"), false);
	assert.equal(hasNonEmptyGitConfigValue("\n  \n"), false);

	assert.equal(isUsableGuestRepo("/work/repo"), true);
	assert.equal(isUsableGuestRepo("/"), false);
	assert.equal(isUsableGuestRepo("relative/path"), false);
	assert.equal(isUsableGuestRepo("/run/sandbox/source"), false);

	assert.equal(lastLine("a\n\n b \n\n"), "b");
	assert.equal(lastLine(""), "");
});

test("assertCleanEnv accepts a clean guest env and refuses SSH sockets, credential variables, and failures", async () => {
	await assertCleanEnv(
		hostWith(() => ({ exitCode: 0, stdout: "PATH=/bin\0HOME=/root\0" })),
		session,
	);

	await assert.rejects(
		() =>
			assertCleanEnv(
				hostWith(() => ({ exitCode: 0, stdout: "SSH_AUTH_SOCK=/tmp/agent\0" })),
				session,
			),
		SandboxUnavailableError,
	);
	await assert.rejects(
		() =>
			assertCleanEnv(
				hostWith(() => ({ exitCode: 0, stdout: "PATH=/bin\0GITHUB_TOKEN=abc\0" })),
				session,
			),
		/credential variables/,
	);
	await assert.rejects(
		() =>
			assertCleanEnv(
				hostWith(() => ({ exitCode: 1, stderr: "boom" })),
				session,
			),
		/Refusing to run/,
	);
	await assert.rejects(
		() =>
			assertCleanEnv(
				hostWith(() => ({ exitCode: 0, stdout: "" })),
				session,
			),
		/not parseable/,
	);

	// `env -0` unsupported: falls back to printenv.
	const calls: string[] = [];
	await assertCleanEnv(
		hostWith((command) => {
			calls.push(command[0] ?? "");
			return command[0] === "env"
				? { exitCode: 1, stderr: "env: invalid option -- '0'" }
				: { exitCode: 0, stdout: "PATH=/bin\n" };
		}),
		session,
	);
	assert.deepEqual(calls, ["env", "printenv"]);
});

test("assertNoForwardedCredentials refuses an SSH agent, reachable sockets, git credential config, and Docker helpers", async () => {
	const clean = (command: readonly string[]) => {
		if (command[0] === "ssh-add") return { exitCode: 1 };
		if (command[0] === "git") return { exitCode: 1 };
		return { exitCode: 0 };
	};
	await assertNoForwardedCredentials(hostWith(clean), session);

	const refuse = async (
		override: (command: readonly string[]) => { exitCode: number; stdout?: string } | undefined,
		pattern: RegExp,
	) =>
		assert.rejects(
			() =>
				assertNoForwardedCredentials(
					hostWith((c) => override(c) ?? clean(c)),
					session,
				),
			pattern,
		);
	await refuse((c) => (c[0] === "ssh-add" ? { exitCode: 0 } : undefined), /ssh-add listed keys/);
	await refuse((c) => (c[0] === "ssh-add" ? { exitCode: 7 } : undefined), /SSH agent state is unknown/);
	await refuse((c) => (c[0] === "sh" && c[2]?.includes("agent.*") ? { exitCode: 4 } : undefined), /SSH agent socket/);
	await refuse(
		(c) => (c[0] === "git" ? { exitCode: 0, stdout: "file:/x\tcredential.helper store" } : undefined),
		/Git credential configuration/,
	);
	await refuse((c) => (c[0] === "git" ? { exitCode: 3 } : undefined), /Could not check git credential configuration/);
	await refuse(
		(c) => (c[0] === "sh" && c[2]?.includes("docker") ? { exitCode: 5 } : undefined),
		/Docker credential helper/,
	);
});
