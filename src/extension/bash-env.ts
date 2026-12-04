import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Env vars the per-PR agent bash process must not inherit.
 * Shepherd-owned git/gh (approved push, review post, PR create) use `runCmd` and keep the parent environment.
 */
const ALWAYS_STRIP = new Set([
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"OPENROUTER_API_KEY",
	"DEEPSEEK_API_KEY",
	"GROQ_API_KEY",
	"MISTRAL_API_KEY",
	"COHERE_API_KEY",
	"XAI_API_KEY",
	"HF_TOKEN",
	"HUGGING_FACE_HUB_TOKEN",
	"CURSOR_API_KEY",
	"GH_TOKEN",
	"GITHUB_TOKEN",
	"GH_ENTERPRISE_TOKEN",
	"GITHUB_PAT",
	"GITHUB_ENTERPRISE_TOKEN",
	"GH_HOST",
	"NPM_TOKEN",
	"NODE_AUTH_TOKEN",
	"YARN_NPM_AUTH_TOKEN",
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"AWS_SECURITY_TOKEN",
	"AWS_SHARED_CREDENTIALS_FILE",
	"AWS_CONFIG_FILE",
	"KUBECONFIG",
	"SSH_AUTH_SOCK",
	"SSH_AGENT_PID",
	"DATABASE_URL",
	"REDIS_URL",
	"MONGODB_URI",
]);

const SECRET_KEY =
	/(API[_-]?KEY|API[_-]?TOKEN|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE[_-]?KEY|_TOKEN$|^TOKEN$)/i;

let emptyGhConfigDir: string | undefined;

function agentGhConfigDir(): string {
	if (!emptyGhConfigDir) {
		emptyGhConfigDir = path.join(os.tmpdir(), "pr-shepherd-agent-gh-config");
		fs.mkdirSync(emptyGhConfigDir, { recursive: true, mode: 0o700 });
	}
	return emptyGhConfigDir;
}

export function isSecretEnvKey(key: string): boolean {
	if (ALWAYS_STRIP.has(key)) return true;
	if (key.startsWith("AWS_") || key.startsWith("AZURE_") || key.startsWith("CLOUDSDK_")) return true;
	return SECRET_KEY.test(key);
}

/**
 * Environment for the agent's bash tool.
 * Keeps PATH, HOME, and toolchain variables so tests and local git still run.
 * Drops LLM API keys and GitHub token env vars, points `gh` at an empty config directory,
 * and disables git credential helpers plus ssh-agent identities.
 * On-disk credential files under HOME remain a known limit; see the README security model.
 */
export function buildAgentBashEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(source)) {
		if (typeof value !== "string") continue;
		if (isSecretEnvKey(key)) continue;
		env[key] = value;
	}

	const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
	env.GIT_TERMINAL_PROMPT = "0";
	env.GCM_INTERACTIVE = "never";
	env.GH_PROMPT_DISABLED = "1";
	env.SSH_ASKPASS_REQUIRE = "never";
	env.GH_CONFIG_DIR = agentGhConfigDir();
	env.GIT_CONFIG_COUNT = "2";
	env.GIT_CONFIG_KEY_0 = "credential.helper";
	env.GIT_CONFIG_VALUE_0 = "";
	env.GIT_CONFIG_KEY_1 = "core.sshCommand";
	env.GIT_CONFIG_VALUE_1 = `ssh -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o IdentityFile=${nullDevice}`;
	delete env.SSH_AUTH_SOCK;
	delete env.SSH_AGENT_PID;
	delete env.GH_TOKEN;
	delete env.GITHUB_TOKEN;
	delete env.GH_ENTERPRISE_TOKEN;
	delete env.GITHUB_PAT;
	return env;
}
