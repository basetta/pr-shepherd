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

export interface AgentBashEnvOptions {
	/** Temporary home. When set, HOME and XDG/credential paths point here instead of the real home. */
	readonly homeDir?: string;
	readonly cacheDir?: string;
	readonly ghConfigDir?: string;
	readonly gitconfigPath?: string;
	readonly tmpDir?: string;
	readonly userNpmrc?: string;
	readonly globalNpmrc?: string;
}

/**
 * Environment for the agent's bash tool.
 * Drops LLM API keys, GitHub tokens, and other well-known secret variables.
 * Points `gh` at an empty config directory and disables git credential helpers and ssh-agent.
 * Pass `homeDir` to isolate HOME (see `sandbox.ts`). Without it, HOME is preserved for `sandbox = "off"`.
 * Shepherd-owned git/gh keep using `runCmd` and the parent environment.
 */
export function buildAgentBashEnv(
	source: NodeJS.ProcessEnv = process.env,
	options?: AgentBashEnvOptions,
): Record<string, string> {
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
	env.GH_CONFIG_DIR = options?.ghConfigDir ?? agentGhConfigDir();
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
	delete env.GIT_ASKPASS;
	delete env.SSH_ASKPASS;
	delete env.BASH_ENV;
	delete env.ENV;

	if (options?.homeDir) {
		applyIsolatedHome(env, options.homeDir, options, nullDevice);
	}
	return env;
}

function applyIsolatedHome(
	env: Record<string, string>,
	home: string,
	options: AgentBashEnvOptions,
	nullDevice: string,
): void {
	const cache = options.cacheDir ?? path.join(home, ".cache");
	const tmp = options.tmpDir ?? path.join(home, "tmp");
	const npmCache = path.join(cache, "npm");
	const yarnCache = path.join(cache, "yarn");
	const pnpmStore = path.join(cache, "pnpm");
	const userNpmrc = options.userNpmrc ?? path.join(home, ".npmrc");
	env.HOME = home;
	env.USERPROFILE = home;
	env.XDG_CONFIG_HOME = path.join(home, ".config");
	env.XDG_CACHE_HOME = path.join(home, ".cache");
	env.XDG_DATA_HOME = path.join(home, ".local", "share");
	env.XDG_STATE_HOME = path.join(home, ".local", "state");
	env.GNUPGHOME = path.join(home, ".gnupg");
	env.GH_CONFIG_DIR = options.ghConfigDir ?? path.join(home, ".config", "gh");
	env.TMPDIR = tmp;
	env.TMP = tmp;
	env.TEMP = tmp;
	env.NPM_CONFIG_CACHE = npmCache;
	env.npm_config_cache = npmCache;
	env.NPM_CONFIG_USERCONFIG = userNpmrc;
	env.npm_config_userconfig = userNpmrc;
	if (options.globalNpmrc) {
		env.NPM_CONFIG_GLOBALCONFIG = options.globalNpmrc;
		env.npm_config_globalconfig = options.globalNpmrc;
	}
	env.YARN_CACHE_FOLDER = yarnCache;
	env.PNPM_STORE_DIR = pnpmStore;
	env.pnpm_config_store_dir = pnpmStore;
	env.npm_config_store_dir = pnpmStore;
	env.DOCKER_CONFIG = path.join(home, ".docker");
	env.CLOUDSDK_CONFIG = path.join(home, ".config", "gcloud");
	env.AZURE_CONFIG_DIR = path.join(home, ".azure");
	env.CARGO_HOME = path.join(home, ".cargo");
	env.GOPATH = path.join(home, "go");
	env.GOCACHE = path.join(cache, "go-build");
	env.GOMODCACHE = path.join(cache, "go-mod");
	env.PIP_CACHE_DIR = path.join(cache, "pip");
	env.UV_CACHE_DIR = path.join(cache, "uv");
	env.BUN_INSTALL_CACHE_DIR = path.join(cache, "bun");
	env.HISTFILE = nullDevice;
	if (options.gitconfigPath) env.GIT_CONFIG_GLOBAL = options.gitconfigPath;
	delete env.CDPATH;
}
