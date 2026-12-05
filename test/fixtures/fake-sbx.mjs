#!/usr/bin/env node
/**
 * Test double for the sbx CLI. Records argv and a boolean if a credential-like
 * environment variable was visible. It does not print those values.
 */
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
	fs.mkdirSync(statePath(name), { recursive: true });
	fs.writeFileSync(path.join(statePath(name), "argv.json"), JSON.stringify(argv));
	process.exit(0);
}

if (cmd === "rm") {
	const name = argv.filter((arg) => !arg.startsWith("-")).at(-1);
	if (name && name !== "rm") fs.rmSync(statePath(name), { recursive: true, force: true });
	process.exit(0);
}

if (cmd === "stop" || cmd === "policy" || cmd === "secret" || cmd === "inspect") {
	process.exit(0);
}

if (cmd === "exec") {
	const { name, command } = sandboxNameFromExec(argv);
	if (!name || !fs.existsSync(statePath(name))) fail("sandbox does not exist", 125);
	const root = path.join(statePath(name), "files");
	fs.mkdirSync(root, { recursive: true });
	const head = command[0];
	if (head === "printenv" || head === "env") {
		const file = process.env.SBX_PRINTENV_FILE;
		if (file) process.stdout.write(fs.readFileSync(file, "utf8"));
		else process.stdout.write("PATH=/usr/bin\nHOME=/home/agent\n");
		process.exit(0);
	}
	if (head === "pwd") {
		process.stdout.write("/home/agent/workspace\n");
		process.exit(0);
	}
	if (head === "cat") {
		const rel = command.at(-1) ?? "";
		const file = path.join(root, path.basename(rel));
		if (!fs.existsSync(file)) fail("No such file");
		process.stdout.write(fs.readFileSync(file));
		process.exit(0);
	}
	if (head === "tee") {
		const rel = command.at(-1) ?? "out";
		const file = path.join(root, path.basename(rel));
		fs.writeFileSync(file, fs.readFileSync(0));
		process.exit(0);
	}
	if (head === "mkdir" || head === "bash" || head === "sh") {
		process.stdout.write("ok\n");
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
