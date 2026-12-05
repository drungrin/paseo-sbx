This plugin gives each sandboxed workspace its own Docker Sandboxes microVM with a Paseo daemon inside it, a **sandbox host**. It shows up in the app as a connected host of your daemon: its agents, terminals, scripts, git and history all live in the VM, and your daemon talks to it over Paseo's protocol without reading or running what its agents write. Workspaces stop colliding, and what leaves a VM (network destinations, secrets, MCP servers, published ports) is set by you, on this host.

**Not a security boundary against a hostile agent, yet.** An agent in a sandbox host controls that VM, the Paseo daemon in it included (the VM's user has `sudo` and Docker). Paseo has no way to mark a connected host as untrusted, so a hostile agent can still try to reach your own daemon, and through it your host, through the app. In Paseo 0.19 two paths stay open: the app runs a host's plugin once you allow it (a sandbox host has plugins off, so block any prompt to allow one of its plugins and never allow it: an allowed plugin can run commands on this machine through your daemon, and a later change to its code runs without a new prompt; keep that prompt on), and agent tools, on by default, let your daemon's agents start and prompt agents in a sandbox and read their replies (turn the Orchestration group off in Settings → Host → Tools & prompts unless you want that). Sandbox hosts guard against an agent's mistakes and keep projects apart; they do not stop an agent that sets out to escape. Run them with agents and code you would run on the host itself. The fix needs Paseo to treat a host as untrusted; tracked in [#2](https://github.com/drungrin/paseo-sbx/issues/2).

## How it works

**New sandbox workspace**, in the sidebar, takes a repository of this host (or the path of another repository or worktree), a branch, an optional new branch, the agents (any of Claude Code, Codex, Pi and Google Antigravity), memory and CPUs, and an optional Kubernetes context for that sandbox. It then:

1. clones the branch into a staging clone on this host: tracked files and history only, so untracked files such as `.env` and uncommitted changes stay here;
2. creates a VM from that clone with sbx's `shell` workload and the chosen agents' kits, pinned in this release, in an sbx instance of the plugin's own;
3. gives it a host front (a server of that sandbox on this host's loopback) for your Claude gateway, when the host has Claude and your host Claude settings name one, and for the chosen Kubernetes context, and opens the repository's network destinations;
4. starts Paseo in the VM from a read-only copy of this daemon's install, registers it here as a connected host, `sbx · <repository>/<branch>`, and opens its workspace.

Leaving the screen loses nothing; **Cancel** undoes a creation.

**Sandbox hosts**, also in the sidebar, lists every sandbox host with **Open**, **Stop**, **Start** (**Restore** for an archived one), **Details** and **Remove**. **Details** shows its resources and disk, and six sections: **Ports** (publish a web app running in the VM on this host's `127.0.0.1`), **Agents** (change the host's agents with **Recreate**, below), **Network** (the destinations it may reach, **Test access**, and what was blocked, with **Allow**), **Kubernetes** (this sandbox's selected context, below), **MCP** (the servers its repository loads) and **Secrets** (service secrets for that sandbox only).

Once the app has loaded the sidebar since the plugin started, a host whose workspaces are all archived is archived after two minutes, and **Restore** brings it back with its agents' history. A host with no agent left stops after the keep-alive (plugin settings, 30 minutes by default), and **Start** brings it back. **Remove** deletes the VM, with its clone, agents and history, and the staging clone.

**Recreate** makes a host's VM again with other agents, or this release's newer versions, keeping its name, port, branch and staging clone; it also moves a host created before the catalog to the agents you choose. The VM's commits come into the staging clone first (refs only, nothing checked out; if a branch moved apart, nothing changes). The VM's uncommitted work, B's agents and history, and the host's own secrets are lost: the screen lists those secrets, and a key typed on an agent's card goes to the new VM.

Commits made in a VM come back through git: sbx adds a remote `sandbox-<sandbox>` to the staging clone (shown in **Details**). Run `git fetch sandbox-<sandbox>` there, then fetch from the staging clone in your repository.

## What crosses the VM's boundary

- The port of the VM's Paseo, published on this host's `127.0.0.1` only, protected by a password generated in the VM (it stays there, in a file B reads) and kept on this host only in your daemon's registration.
- The Paseo copy and the staging clone, both read-only. No other folder of this host is mounted.
- Network destinations: everything is denied except the agents' kits' own destinations, the sandbox's host front (with the Claude gateway or Kubernetes) and the repository's rules.
- Secrets, as placeholders: sbx's proxy on this host adds the real value to HTTPS requests for the service's hosts (sbx 0.55 adds nothing to plain HTTP).
- A front key, on a host with the Claude gateway or Kubernetes: random, of that sandbox only, and useless outside its host front on this host's loopback, which no other sandbox may reach. The front takes it off and adds your gateway's token or this host's Kubernetes credential on this host, so neither enters the VM. **Recreate** makes a new key, **Remove** deletes it.
- MCP servers, through sbx's MCP gateway on this host, which keeps their tokens and keys. Each sandbox has a fixed set: its agents cannot add servers.
- Ports you publish, on `127.0.0.1` only.
- Kubernetes is off for each new sandbox until explicitly selected. The plugin settings have a master switch and kubeconfig path; **New sandbox workspace** picks at most one context. Use **Details → Kubernetes → Configure Recreate** to add, change, or remove it. The VM gets the selected identity's API permissions, but only its front key, not the credentials. Turning the master switch off revokes access. If the front detects a change to the selected context's definition or static credential, select it again in Recreate; credentials renewed by an unchanged exec configuration still work. Previous global or repository selections are not inherited. Older sandboxes keep running and need Recreate to opt in.

The plugin's sbx instance is its own: its sandboxes, settings, network policy, secrets and Docker sign-in are apart from your own `sbx`, and it does not use your OS keyring, so your global sbx secrets do not reach sandbox hosts. Before any VM runs, the plugin turns off the instance's SSH agent forwarding and its opening of URLs in your browser.

## Setup

Requires a Linux host with `sbx` 0.55 or later (validated with 0.55.0; the plugin refuses an older one and calls out a version it was not validated with) and Paseo 0.18 or later (validated with 0.19.0; 0.19 needs Node 22.16 or later), with the daemon running from an npm install of `@getpaseo/cli`: each VM runs a copy of that install. The first time, open **New sandbox workspace** and press **Sign in to Docker**: open Docker's page here or on another device, check the code and confirm. That sign-in is the plugin instance's own; your own `sbx login` does not count. Each new set of agents downloads its kits and has sbx assemble an image for it, reused afterwards.

With a gateway in your Claude settings (`env.ANTHROPIC_BASE_URL`, and `env.ANTHROPIC_AUTH_TOKEN` for its token), Claude in each VM uses it with nothing more, through the sandbox's host front: plain HTTP or HTTPS, on this host's loopback too. A host made before the host front with a plain-HTTP gateway needs **Recreate** on sbx 0.55, and its **Details** says so; one with an HTTPS gateway keeps working. A key in `env.ANTHROPIC_API_KEY` or an `apiKeyHelper` does not reach the VM: give the gateway's token in `env.ANTHROPIC_AUTH_TOKEN`. Otherwise, store each agent's key (`anthropic` for Claude Code and Pi, `openai` for Codex, `google` for Google Antigravity) globally in the plugin's instance or type it on the agent's card for that sandbox: an agent without a key when its VM is created stays off there. Codex can use a ChatGPT sign-in instead: **Sign in with ChatGPT** on its card shows OpenAI's page, and you paste back the `http://localhost:1455` address the browser ends on. The sign-in covers every sandbox host and takes precedence over OpenAI API keys. Claude Code and Pi cannot be selected in the same sandbox because both kits declare `anthropic`. Choosing an agent approves the catalog's domains for that key (provisional, until approvals get their own screen).

## Upgrading from the old model

Versions before sandbox hosts (0.3.x) ran agents through **Claude (sandbox)** and **Codex (sandbox)** providers on your daemon. The upgrade neither migrates nor cleans up anything of that model: before upgrading, archive the old agents and remove the old sandboxes from the old **Docker Sandboxes** screen. What is left otherwise (the old providers and the Sandbox terminal in Paseo's config, the old VMs, the old model's folders) is cleaned by hand, as the README's [Upgrading from the old model](README.md#upgrading-from-the-old-model) describes. The old settings go, except the Kubernetes master switch and kubeconfig path, and Codex among the additional CLIs; **Keep idle agents' VMs running** (hours) is not converted, and the sandbox hosts' keep-alive starts at 30 minutes.

## Limits

- Sandbox hosts run Claude Code, Codex, Pi and Google Antigravity, each through an API key (Claude Code can use a Claude gateway instead, and Codex a ChatGPT sign-in, shared by every sandbox host); no agent signs in inside its VM; a host keeps the agents it was created with until it is recreated. No templates yet. Codex threads of old sandboxes are not imported.
- Kubernetes: legacy `auth-provider` entries, including `oidc`, are not supported; use a non-interactive exec credential plugin instead. Exec plugins run with standard input closed (sign in on this host first); clients that ignore kubectl's `as:` cannot sign in, `port-forward` needs kubectl and the cluster at 1.31 or newer, and `kubectl get -w` and `logs -f` stall behind sbx's proxy.
- Removed and stopped hosts stay in the app as offline hosts until you remove them there, and a host keeps its first label ([getpaseo/paseo#8862](https://github.com/getpaseo/paseo/issues/8862)).
- Linux only. Not a security boundary against a hostile agent: see above.

## Data and downloads

Agents send their prompts to their provider or to your Claude gateway, through sbx's proxy on this host (and the host front for the gateway). The plugin sends nothing anywhere else. It downloads nothing itself; sbx downloads the kits of each new set of agents. Agent logos are their owners' trademarks. The instance's Docker sign-in, secrets, ChatGPT sign-in and MCP tokens stay in its files under `~/.local/state/paseo-sbx/hosts/sbx/config`, private to your user.
