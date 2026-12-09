# Security model

[← Back to the README](../README.md) · [All documentation](README.md)

PR Shepherd runs an LLM that can execute commands and read files for each PR. Those operations run inside a [Docker Sandboxes](https://docs.docker.com/ai/sandboxes) microVM (`sbx`), not on the host. The real controls are:

1. **One sandbox per conversation.** The sandbox is created lazily from a disposable clone of the PR head (or the repo-run checkout). That clone is a full git repository with no object alternates and no copied credentials. It is not the trusted worktree and not your working tree. Review mode mounts it read-only. A fix or a test run that needs writes calls `enable_writes`, which recreates the sandbox with [`sbx create --clone`](https://docs.docker.com/reference/cli/sbx/create/) so the agent edits a private clone inside the VM. The host copy stays read-only. Sandboxes are removed when the PR closes or merges, when the conversation ends, and when shepherd shuts down. Startup removes leftover `pr-shepherd-*` sandboxes.
2. **No credentials in the sandbox.** PR Shepherd never runs [`sbx secret set`](https://docs.docker.com/reference/cli/sbx/secret/). Model calls stay in the shepherd process. Shepherd refuses to start unless `sbx settings get ssh.agentForwardingEnabled` is `false`, `ssh.agentSocketPath` is empty, and `sbx secret ls --global --json` shows no stored global secrets (per-sandbox secrets scoped to other sandboxes and host-only registry credentials are allowed). Those settings are global. Before using the default mode, run `sbx settings set ssh.agentForwardingEnabled false` and `sbx daemon restart`. Inside each sandbox, `env -0` (or `printenv`) must succeed and be parseable, `SSH_AUTH_SOCK` must be unset, `ssh-add -l` must not list keys, no SSH agent socket may be reachable, and git or Docker credential helpers must not be configured. A failed or unparsable check refuses execution.
3. **Network off by default.** Create passes `--deny-network '**'`, a per-sandbox deny that only narrows egress ([`sbx policy deny network`](https://docs.docker.com/reference/cli/sbx/policy/deny/network/)). [`sbx policy init`](https://docs.docker.com/reference/cli/sbx/policy/init/) is global and one-time, so shepherd never calls it. A per-sandbox deny of `**` outranks allows in that same scope, so "deny all except these registries" cannot be expressed without either blocking the allows or changing every sandbox on the machine. `sandbox_network = "registries"` (or `--sandbox-network registries`) therefore does **not** install the deny-all rule. It inherits your existing global policy and adds per-sandbox allows for common package registries. If that global policy is balanced or allow-all, the sandbox can reach more than the registry list. Shepherd prints a warning when this opt-in is used. Per-repo overrides live under `[repo."owner/name"]` as `sandbox_network`.
4. **Trusted publishing.** The shepherd checkout is never mounted into the sandbox. Before the approval prompt, shepherd exports the sandbox diff, validates it, and stores those exact bytes in a shepherd-owned file. The approval is bound to that file's sha256, the trusted HEAD, and the target branch. After you approve, only that frozen patch is applied with git apply under core.hooksPath=/dev/null, core.fsmonitor=false, and cleared commit/push/add aliases. If the sandbox changes in between, or the trusted HEAD moves, shepherd refuses and the approval has to be requested again. A hook or config the agent plants is not executed on the host.
5. **Strict by default.** If `sbx` is missing, not signed in, or cannot start, the agent gets no bash and no on-disk reads beyond the diff and check text shepherd already fetched. Shepherd prints install steps once ([get started](https://docs.docker.com/ai/sandboxes/get-started)). There is no silent unsandboxed fallback. `sandbox = "off"` or `--sandbox off` keeps the previous host tools and prints a loud warning.
6. **Human approval gates and untrusted PR text.** Posting a review, pushing, and opening a PR still park until you approve. Titles, bodies, diffs, and CI logs stay untrusted. Repository guidelines are loaded from `origin/<base>`, not from the PR head.
7. **Bash guard inside the VM.** The command denylist still blocks direct `git push`, destructive git, and mutating `gh`. It is defense in depth over a shell tokenizer, not the isolation boundary. The microVM is the boundary.

## Requirements and limitations

- macOS 14 or newer on Apple silicon, or Linux with KVM. Install the `sbx` CLI and sign in to Docker. See the [CLI reference](https://docs.docker.com/reference/cli/sbx/).
- The guest is Linux. macOS-only toolchains (Xcode, `swift` from the host, Homebrew formulas that are not in the image) do not run inside the sandbox.
- The sandbox agent defaults to `shell` (`sandbox_agent`). An optional `sandbox_template` is passed as `sbx create --template`. `--skills off` and `--static-mcp none` keep host skill stores and MCP servers out of the VM.
- Agent edits are not in the trusted worktree until an approved push or PR creation exports them. A crash drops the microVM; startup deletes stale `pr-shepherd-*` sandboxes rather than resuming them.
- Two shepherd processes on one machine share the `pr-shepherd-*` name prefix and will remove each other's sandboxes on startup and shutdown.

```toml
# ~/.config/pr-shepherd/config.toml
sandbox = "sbx"                 # or "off"
sandbox_network = "deny"        # or "registries"
# sandbox_network_allow = []    # extra allowed hosts when sandbox_network = "registries"
# sandbox_agent = "shell"
# sandbox_template = ""
```

Environment overrides: `PR_SHEPHERD_SANDBOX`, `PR_SHEPHERD_SANDBOX_NETWORK`, `PR_SHEPHERD_SBX_AGENT`, `PR_SHEPHERD_SBX_TEMPLATE`.
