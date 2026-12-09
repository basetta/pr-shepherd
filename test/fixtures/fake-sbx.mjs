#!/usr/bin/env node
/**
 * Test double for the sbx CLI. Records argv and a boolean if a credential-like
 * environment variable was visible. It does not print those values.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const logPath = process.env.SBX_LOG;
const stateDir = process.env.SBX_STATE;
const secretKey = /(TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL)/i;
const sawSecret = Object.entries(process.env).some(([key, value]) => secretKey.test(key) && value);
if (logPath) {
	fs.appendFileSync(logPath, `${JSON.stringify({ argv: process.argv.slice(2), sawSecret })}\n`);
}

function commandOf(argv) {
	for (const arg of argv) {
		if (!arg.startsWith("-")) return arg;
	}
	return "";
}

function flagValue(argv, name) {
	const idx = argv.indexOf(name);
	if (idx < 0 || idx + 1 >= argv.length) return undefined;
	return argv[idx + 1];
}

function sandboxNameFromExec(argv) {
	const execAt = argv.indexOf("exec");
	const rest = execAt >= 0 ? argv.slice(execAt + 1) : argv;
	let i = 0;
	while (i < rest.length) {
		const arg = rest[i];
		if (arg === "-w" || arg === "--workdir" || arg === "-e" || arg === "--env" || arg === "-u" || arg === "--user") {
			i += 2;
			continue;
		}
		if (arg.startsWith("-")) {
			i += 1;
			continue;
		}
		return { name: arg, command: rest.slice(i + 1) };
	}
	return { name: "", command: [] };
}

function statePath(name) {
	return path.join(stateDir, name);
}

const argv = process.argv.slice(2);
const cmd = commandOf(argv);

function fail(message, code = 1) {
	process.stderr.write(`${message}\n`);
	process.exit(code);
}

if (!stateDir) fail("SBX_STATE is required");
fs.mkdirSync(stateDir, { recursive: true });

if (cmd === "version" || argv.includes("--version")) {
	process.stdout.write("sbx version 0.0.0-fake\n");
	process.exit(0);
}

if (cmd === "ls") {
	const names = fs
		.readdirSync(stateDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name);
	process.stdout.write("SANDBOX AGENT STATUS\n");
	for (const name of names) process.stdout.write(`${name} shell running\n`);
	process.exit(0);
}

if (cmd === "create") {
	if (process.env.SBX_FAIL_CREATE === "1") fail("virtualization is unavailable on this host");
	const name = flagValue(argv, "--name");
	if (!name) fail("missing --name");
	if (fs.existsSync(statePath(name))) fail(`sandbox ${name} already exists`);
	fs.mkdirSync(statePath(name), { recursive: true });
	const positional = argv.filter((arg) => !arg.startsWith("-") && arg !== "create" && arg !== "shell");
	const mount = positional.find((arg) => arg.includes(":/workspace/repo"));
	const clonePath = argv.includes("--clone")
		? (positional.find((arg) => arg.startsWith("/")) ?? "")
		: (mount?.split(":")[0] ?? "");
	let headSha = "";
	if (clonePath) {
		try {
			headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: clonePath, encoding: "utf8" }).trim();
		} catch {
			headSha = "";
		}
	}
	fs.writeFileSync(
		path.join(statePath(name), "meta.json"),
		JSON.stringify({ clone: argv.includes("--clone"), hostClone: clonePath, headSha }),
	);
	fs.writeFileSync(path.join(statePath(name), "argv.json"), JSON.stringify(argv));
	process.exit(0);
}

if (cmd === "rm") {
	const name = argv.filter((arg) => !arg.startsWith("-")).at(-1);
	if (name && name !== "rm") fs.rmSync(statePath(name), { recursive: true, force: true });
	process.exit(0);
}

if (cmd === "settings") {
	if (process.env.SBX_SETTINGS_FAIL === "1") fail("cannot read settings");
	const key = argv.filter((arg) => !arg.startsWith("-")).at(-1);
	if (key === "ssh.agentForwardingEnabled") {
		process.stdout.write(`${process.env.SBX_SSH_FORWARDING ?? "false"}\n`);
		process.exit(0);
	}
	if (key === "ssh.agentSocketPath") {
		process.stdout.write(`${process.env.SBX_SSH_SOCKET ?? ""}\n`);
		process.exit(0);
	}
	fail(`unknown setting ${key ?? ""}`);
}

if (cmd === "secret") {
	if (process.env.SBX_LIST_FAIL === "1") fail("cannot list secrets");
	if (argv.includes("--json")) {
		if (process.env.SBX_LIST_INVALID_JSON === "1") {
			process.stdout.write("not-json\n");
		} else if (process.env.SBX_LIST_NONEMPTY === "1") {
			process.stdout.write(`${JSON.stringify([{ service: "github", scope: "global" }])}\n`);
		} else if (process.env.SBX_LIST_REGISTRY_HOST_ONLY === "1") {
			process.stdout.write(`${JSON.stringify([{ type: "registry", host: "ghcr.io", allSandboxes: false }])}\n`);
		} else if (process.env.SBX_LIST_NULL === "1") {
			process.stdout.write("null\n");
		} else {
			process.stdout.write("[]\n");
		}
		process.exit(0);
	}
	if (process.env.SBX_LIST_NONEMPTY === "1") {
		process.stdout.write("SERVICE SCOPE\ngithub global\n");
	} else {
		process.stdout.write("SERVICE SCOPE\n");
	}
	process.exit(0);
}

if (cmd === "inspect") {
	const name = argv.find((arg, index) => !arg.startsWith("-") && arg !== "inspect" && argv[index - 1] !== "--format");
	const metaPath = name ? path.join(statePath(name), "meta.json") : "";
	const meta = metaPath && fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : {};
	process.stdout.write(
		`${JSON.stringify({
			name,
			clone: Boolean(meta.clone),
			workspace: meta.hostClone ?? "",
			mounts: meta.clone ? [{ source: meta.hostClone, destination: "/run/sandbox/source", readOnly: true }] : [],
			workingDir: meta.clone ? "/home/agent/workspace" : "/workspace/repo",
		})}\n`,
	);
	process.exit(0);
}

if (cmd === "stop" || cmd === "policy") {
	process.exit(0);
}

function readMeta(name) {
	const metaPath = path.join(statePath(name), "meta.json");
	if (!fs.existsSync(metaPath)) return {};
	return JSON.parse(fs.readFileSync(metaPath, "utf8"));
}

function execWorkdir(execArgv, name) {
	const flag = execArgv.indexOf("-w") >= 0 ? "-w" : execArgv.indexOf("--workdir") >= 0 ? "--workdir" : "";
	if (flag) return execArgv[execArgv.indexOf(flag) + 1];
	const meta = readMeta(name);
	// No --workdir: sbx starts in the primary workspace. Clone mode's primary workspace
	// is the private clone, not `/` and not `/run/sandbox/source`.
	return meta.clone ? "/home/agent/workspace" : "/workspace/repo";
}

if (cmd === "exec") {
	const { name, command } = sandboxNameFromExec(argv);
	if (!name || !fs.existsSync(statePath(name))) fail("sandbox does not exist", 125);
	const workdir = execWorkdir(argv, name);
	const root = path.join(statePath(name), "files");
	fs.mkdirSync(root, { recursive: true });
	const head = command[0];
	const meta = readMeta(name);
	if (head === "printenv" || head === "env") {
		const forcedExit = process.env.SBX_PRINTENV_EXIT;
		if (forcedExit) process.exit(Number(forcedExit));
		if (process.env.SBX_PRINTENV_RAW) {
			process.stdout.write(process.env.SBX_PRINTENV_RAW);
			process.exit(0);
		}
		const file = process.env.SBX_PRINTENV_FILE;
		if (file) process.stdout.write(fs.readFileSync(file, "utf8"));
		else if (process.env.SBX_ENV_MULTILINE === "1" && command.includes("-0")) {
			process.stdout.write("PATH=/usr/bin\0NOTE=line1\nline2\0HOME=/home/agent\0");
		} else {
			let body = "PATH=/usr/bin\nHOME=/home/agent\n";
			if (process.env.SBX_VM_SSH_SOCK === "1") body += "SSH_AUTH_SOCK=/tmp/ssh-agent.sock\n";
			process.stdout.write(body);
		}
		process.exit(0);
	}
	if (head === "pwd") {
		process.stdout.write(`${workdir}\n`);
		process.exit(0);
	}
	if (head === "ssh-add") {
		if (process.env.SBX_SSH_ADD_OK === "1") {
			process.stdout.write("256 SHA256:abc agent-key (ED25519)\n");
			process.exit(0);
		}
		process.stderr.write("Could not open a connection to your authentication agent.\n");
		process.exit(2);
	}
	if (head === "sh") {
		const script = command.join(" ");
		if (command[1] === "-c" && command[2] === 'cat > "$1"' && command[4]) {
			const file = path.join(root, path.basename(command[4]));
			const chunks = [];
			for await (const chunk of process.stdin) chunks.push(chunk);
			fs.writeFileSync(file, Buffer.concat(chunks));
			process.exit(0);
		}
		if (script.includes("agent.*")) {
			if (!script.includes("-type s")) fail("find check must filter by -type s", 4);
			if (process.env.SBX_AGENT_SOCKET === "1") {
				process.stdout.write("/tmp/ssh-agent.sock\n");
				process.exit(4);
			}
		}
		if (script.includes("credsStore") && process.env.SBX_DOCKER_CREDS === "1") process.exit(5);
		process.exit(0);
	}
	if (head === "git" && command.includes("config") && command.includes("credential")) {
		if (process.env.SBX_GIT_HELPER === "empty") {
			process.stdout.write("file:/etc/gitconfig\tcredential.helper \n");
			process.exit(0);
		}
		if (process.env.SBX_GIT_HELPER === "1") {
			process.stdout.write("file:/home/agent/.gitconfig\tcredential.helper osxkeychain\n");
			process.exit(0);
		}
		process.exit(1);
	}
	if (head === "git" && command.includes("--show-toplevel")) {
		if (workdir === "/" || workdir === "/run/sandbox/source") fail("not a git repository");
		process.stdout.write(`${workdir}\n`);
		process.exit(0);
	}
	if (head === "git" && command.includes("HEAD") && command.includes("rev-parse")) {
		if (workdir === "/" || workdir === "/run/sandbox/source") fail("not a git repository");
		if (process.env.SBX_HEAD_MISMATCH === "1") {
			process.stdout.write("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n");
			process.exit(0);
		}
		process.stdout.write(`${meta.headSha ?? ""}\n`);
		process.exit(0);
	}
	if (head === "cat") {
		const rel = command.at(-1) ?? "";
		const file = path.join(root, path.basename(rel));
		if (!fs.existsSync(file)) fail("No such file");
		await new Promise((resolve) => process.stdout.end(fs.readFileSync(file), resolve));
		process.exit(0);
	}
	if (head === "tee") {
		const rel = command.at(-1) ?? "out";
		const file = path.join(root, path.basename(rel));
		const chunks = [];
		for await (const chunk of process.stdin) chunks.push(chunk);
		fs.writeFileSync(file, Buffer.concat(chunks));
		process.exit(0);
	}
	if (head === "mkdir" || head === "bash" || head === "sh") {
		if (head === "bash" && process.env.SBX_BIG_STDERR === "1") {
			await new Promise((resolve) => process.stderr.end("e".repeat(700 * 1024), resolve));
		}
		await new Promise((resolve) => process.stdout.end("ok\n", resolve));
		process.exit(0);
	}
	if (head === "git" && command.includes("diff")) {
		const canned = process.env.SBX_CANNED_DIFF;
		process.stdout.write(canned ? fs.readFileSync(canned, "utf8") : "");
		process.exit(0);
	}
	if (head === "git") {
		process.exit(0);
	}
	process.stdout.write("ok\n");
	process.exit(0);
}

if (cmd === "cp") {
	process.exit(0);
}

fail(`unsupported sbx command: ${cmd || "(none)"}`);
