This plugin gives each sandboxed workspace its own Docker Sandboxes microVM with a Paseo daemon inside it, a **sandbox host**. It shows up in the app as a connected host of your daemon: its agents, terminals, scripts, git and history all live in the VM, and your daemon talks to it over Paseo's protocol without reading or running what its agents write. Workspaces stop colliding, and what leaves a VM (network destinations, secrets, MCP servers, published ports) is set by you, on this host.

**Not a security boundary against a hostile agent, yet.** An agent in a sandbox host controls that VM, the Paseo daemon in it included (the VM's user has `sudo` and Docker). The Paseo app (0.18) trusts every connected host, so a hostile agent can reach your own daemon, and through it your host, through the app. Sandbox hosts guard against an agent's mistakes and keep projects apart; they do not stop an agent that sets out to escape. Run them with agents and code you would run on the host itself. The fix needs Paseo to treat a host as untrusted; tracked in [#2](https://github.com/drungrin/paseo-sbx/issues/2).

## How it works

**New sandbox workspace**, in the sidebar, takes a repository of this host (or the path of another repository or worktree), a branch, an optional new branch, and memory and CPUs. It then:

1. clones the branch into a staging clone on this host: tracked files and history only, so untracked files such as `.env` and uncommitted changes stay here;
2. creates a VM from that clone with sbx's Claude kit, in an sbx instance of the plugin's own;
3. lets the VM reach your Claude gateway, when your host Claude settings name one, and the repository's network destinations;
4. starts Paseo in the VM from a read-only copy of this daemon's install, registers it here as a connected host, `sbx · <repository>/<branch>`, and opens its workspace.

Leaving the screen loses nothing; **Cancel** undoes a creation.

**Sandbox hosts**, also in the sidebar, lists every sandbox host with **Open**, **Stop**, **Start** (**Restore** for an archived one), **Details** and **Remove**. **Details** shows its resources and disk, and four sections: **Ports** (publish a web app running in the VM on this host's `127.0.0.1`), **Network** (the destinations it may reach, **Test access**, and what was blocked, with **Allow**), **MCP** (the servers its repository loads) and **Secrets** (service secrets for that sandbox only).

Once the app has loaded the sidebar since the plugin started, a host whose workspaces are all archived is archived after two minutes, and **Restore** brings it back with its agents' history. A host with no agent left stops after the keep-alive (plugin settings, 30 minutes by default), and **Start** brings it back. **Remove** deletes the VM, with its clone, agents and history, and the staging clone.

Commits made in a VM come back through git: sbx adds a remote `sandbox-<sandbox>` to the staging clone (shown in **Details**). Run `git fetch sandbox-<sandbox>` there, then fetch from the staging clone in your repository.

## What crosses the VM's boundary

- The port of the VM's Paseo, published on this host's `127.0.0.1` only, protected by a password generated in the VM (it stays there, in a file B reads) and kept on this host only in your daemon's registration.
- The Paseo copy and the staging clone, both read-only. No other folder of this host is mounted.
- Network destinations: everything is denied except the agent kit's own destinations, your Claude gateway and the repository's rules.
- Secrets, as placeholders: sbx's proxy on this host adds the real value to requests for the service's hosts. Your gateway's token is stored this way for each sandbox.
- MCP servers, through sbx's MCP gateway on this host, which keeps their tokens and keys. Each sandbox has a fixed set: its agents cannot add servers.
- Ports you publish, on `127.0.0.1` only.

The plugin's sbx instance is its own: its sandboxes, settings, network policy, secrets and Docker sign-in are apart from your own `sbx`, and it does not use your OS keyring, so your global sbx secrets do not reach sandbox hosts. Before any VM runs, the plugin turns off the instance's SSH agent forwarding and its opening of URLs in your browser.

## Setup

Requires a Linux host with `sbx` (developed with 0.54) and Paseo 0.18 or later, with the daemon running from an npm install of `@getpaseo/cli`: each VM runs a copy of that install. The first time, open **New sandbox workspace** and press **Sign in to Docker**: open Docker's page here or on another device, check the code and confirm. That sign-in is the plugin instance's own; your own `sbx login` does not count. The first creation downloads sbx's Claude kit image (about 1.6 GB with sbx 0.54).

With a gateway in your Claude settings (`env.ANTHROPIC_BASE_URL`, and `env.ANTHROPIC_AUTH_TOKEN` for its token), Claude in each VM uses it with nothing more. A key in `env.ANTHROPIC_API_KEY` or an `apiKeyHelper` does not reach the VM: give the gateway's token in `env.ANTHROPIC_AUTH_TOKEN`. Otherwise store an `anthropic` secret for the sandbox in its **Secrets**.

## Upgrading from the old model

Versions before sandbox hosts ran agents through **Claude (sandbox)** and **Codex (sandbox)** providers on your daemon. After the upgrade, the plugin archives those agents, turns the providers off, removes the **Sandbox terminal** profile and stops the old VMs. **Sandboxes of the old model**, in **Sandbox hosts**, lists each old sandbox: **Migrate** creates a sandbox host for its workspace and imports its Claude conversations there; **Remove** deletes the old sandbox and its conversations, and with the last one, the old model's leftovers. Old sandboxes stay until you remove them. The old settings go, except the Kubernetes and additional-CLI settings; **Keep idle agents' VMs running** (hours) is not converted, and the sandbox hosts' keep-alive starts at 30 minutes.

## Limits

- Sandbox hosts run Claude Code, from sbx's Claude kit; no templates yet. Codex threads of old sandboxes are not imported.
- Kubernetes contexts and additional agent CLIs are not available in sandbox hosts yet.
- Network rules are keyed by the path a host was created from: two worktrees of one repository have separate lists.
- A port published on a host that then stopped is not reserved: another host can take it.
- Removed and stopped hosts stay in the app as offline hosts until you remove them there, and a host keeps its first label ([getpaseo/paseo#8862](https://github.com/getpaseo/paseo/issues/8862)).
- Linux only. Not a security boundary against a hostile agent: see above.

## Data and downloads

Agents send their prompts to their provider or to your Claude gateway, through sbx's proxy on this host. The plugin sends nothing anywhere else. It downloads nothing itself; sbx downloads its kit image on the first creation. The instance's Docker sign-in, secrets and MCP tokens stay in its files under `~/.local/state/paseo-sbx/hosts/sbx/config`, private to your user.
