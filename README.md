# Docker Sandboxes for Paseo

A Paseo plugin that runs each workspace's Claude Code and Codex agents inside its own [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) microVM. Agents work on the same files at the same paths, but every container, network, port and test browser they start lives in that workspace's VM. Workspaces stop colliding: a Postgres on port 5432 in one does not clash with another, and container churn in one no longer breaks browser tests in another.

> [!WARNING]
> **Not a security boundary.** This plugin keeps workspaces from colliding: ports, containers,
> Docker networks and test browsers. It does not keep an agent you don't trust away from your
> host or your other projects. Today an agent in a sandbox can:
>
> - reach Paseo's daemon on the host, which can run commands and read files there;
> - get host folders mounted, and host ports and network rules opened, in later sandboxes, by
>   editing files in its workspace or its sandbox;
> - change the repository's git config and `paseo.json`, which run on the host when you commit,
>   push or create a worktree from Paseo;
> - read and change what every sandbox shares, such as Codex's home and the shared sign-ins of
>   additional CLIs;
> - reach any destination on the network (the default policy allows everything) and read the
>   variables and Claude settings `env` forwarded to it.
>
> Run it only with agents and code you would run on the host itself. Hardening is tracked in
> [#2](https://github.com/drungrin/paseo-sbx/issues/2).

![The workspace Sandbox dashboard: the sandbox's memory, CPUs and template, what needs you, and the agents running in it](docs/screenshots/panel-overview.png)

Screenshots show made-up projects, agents and paths.

## What it shows

### The workspace's Sandbox dashboard

A panel beside each workspace, opened from its **+** menu, in tabs. Each tab's badge counts what it holds, or says what changed.

- **Overview**: the sandbox's status, memory in use against its limit, CPUs and template, with **Stop**, **Recreate** and **Remove**. Below is what needs you, each item opening the tab that fixes it: a template, resources or mounts that changed since the sandbox was created, a GSD Path member without a checkout, a variable without a value, a port that could not be published, a failed operation. Then the agents running in the sandbox, with **Open** and **Archive**.
- **Services**: the ports listening in the VM and the ones published on the host, with the host address of each. Publish a port on `127.0.0.1` or every host address, on a port you pick or a free one, and keep it published for every sandbox of the repository.
- **Template**: which template the repository's sandboxes start from, with **Remove** on old versions nothing uses, and a guided preparation: a shell in a clean sandbox to install your tools, then save it as a template.
- **Resources**: memory and CPUs for the repository's sandboxes.
- **Mounts**: every host folder the sandbox sees, where it comes from and whether it waits for a recreation; the repository's own mounts, added one at a time; and the GSD Path integration: on or off for this repository, whether GSD Path counts the sandbox's sessions, and the members.
- **Variables**: the host variables forwarded to sessions, whether each has a value, and the repository's own.
- **MCP**: which MCP servers the repository's sandboxes load, each on for all sandboxes or set for this repository, and whether it is loaded, loading, waiting for the sandbox to start, or failed.
- **CLIs**: the additional agent CLIs the repository's sandboxes get besides the session's agent (Claude Code, Codex, Muse Code, Antigravity), each on for every repository or set for this one, where they sign in, shared or per sandbox, how to sign in, and **Test** from inside the sandbox.
- **Kubernetes**: which contexts of this host's kubeconfig the repository's sandboxes get, each on for every repository or set for this one, with its namespace, the default context or none, where the sandbox reaches it, and **Test access** from inside the sandbox. Off until you turn it on in the plugin settings or for the repository: the contexts' credentials enter the sandbox.

| Services | Template |
| --- | --- |
| ![Services tab: ports listening in the VM, the ones published on the host, and a form to publish one](docs/screenshots/panel-services.png) | ![Template tab: the repository's template among the saved ones, and the steps to prepare a new one](docs/screenshots/panel-template.png) |
| **Mounts** | **On a phone, dark theme** |
| ![Mounts tab: each mount with its source and access, one waiting for a recreation, the repository's mounts and the GSD Path members](docs/screenshots/panel-mounts.png) | ![The Sandbox dashboard's overview on a phone in the dark theme](docs/screenshots/panel-phone.png) |

### The Docker Sandboxes screen

Opened from the sidebar, for every sandbox at once.

- **Overview**: the memory the VMs hold against the host's, with available RAM, swap and memory pressure, and an alert past the thresholds you set. Then what needs you and the agents that keep each VM running, biggest first, with **Archive**. Last, the host's disk: what the sandboxes, the shared images and templates and everything else take, the free space with an alert below the threshold you set, and each sandbox's Docker disk, filesystem and agent state.
- **Sandboxes**: every VM the plugin created, grouped into workspaces, template preparations and agent catalogs, with the memory and disk each one takes, **Stop** and **Remove**.
- **Agents**: Claude and Codex, each with its CLI version, catalog sandbox, provider and login, the command that stores its login, and **Configure** or **Update**. Below them, the additional CLIs: the version installed and the one this release pins, where each is turned on, the shared sign-in, **Install**, **Check for updates** and **Remove unused versions**.
- **Templates**: the saved templates, their size, the repositories and sandboxes that use them, and **Remove** for the ones nothing uses.
- **MCP servers**: the remote MCP servers agents reach through sbx's gateway, each with its sign-in status, an **On for all sandboxes** switch and how many sandboxes have it loaded. **Add a server** takes its address and an OAuth sign-in or an API key; **Sign in** shows the provider's page and takes back the address the browser ends on, for a browser on another device.

| Overview | Sandboxes |
| --- | --- |
| ![Overview: host memory split between the sandbox VMs, everything else and what is available, and the agents keeping each VM running](docs/screenshots/sandboxes-overview.png) | ![Sandboxes tab: workspace sandboxes, a template preparation and the agent catalogs](docs/screenshots/sandboxes-list.png) |
| **Agents** | **Templates** |
| ![Agents tab: Claude and Codex with their CLI version, catalog sandbox, provider and login](docs/screenshots/sandboxes-agents.png) | ![Templates tab: saved templates with their size and the repositories using them](docs/screenshots/sandboxes-templates.png) |
| **MCP servers** | **Signing in from another device** |
| ![MCP servers tab: three remote servers with their sign-in, the switch that loads each into every sandbox, how many sandboxes have it, and the form to add one](docs/screenshots/sandboxes-mcp.png) | ![A sign-in: the provider's page to open, and a field for the address the browser ends on](docs/screenshots/sandboxes-mcp-sign-in.png) |

Each tab folds the notes on how to read it under **How this works**. The screens follow Paseo's light and dark themes and fit a phone.

## Requirements

- Linux host. Developed on Ubuntu 26.04 with `sbx` 0.49; the sbx internals it reads were checked again in 0.54.
- `sbx` installed and signed in (`sbx login`). The login token lives in the OS keyring: on a headless host, use a keyring without a password, or `sbx` stops answering (HTTP 503) once the keyring locks.
- `python3` in the sandbox image (sbx's agent images have it). The agents' CLIs come from the sandbox's template, so none needs to be installed on the host.
- Paseo 0.13.0 or later.

## Install

```bash
paseo plugin install npm:@drungrin/paseo-sbx
```

Releases are published on npm. To follow `main`, install from GitHub with `paseo plugin install github:drungrin/paseo-sbx`; Paseo supplies the modules the plugin imports, so it needs no build step. To run a checkout you change, install its directory: `paseo plugin install /path/to/paseo-sbx`.

Then:

1. Open **Docker Sandboxes** in the sidebar and, in its **Agents** tab, press **Configure** for each agent. It registers the agent's provider (`claude-sbx`, `codex-sbx`) and creates its catalog sandbox. The first time, it asks you to allow downloading sbx's kit image from Docker Hub. Codex is off until you turn it on under **Agents** in the plugin settings.
2. Store each agent's login once, then press **Update**. Codex signs in with `XDG_STATE_HOME=~/.local/state/paseo-sbx/sbx sbx secret set openai --oauth`. Claude signs in with the `env` of your Claude settings (a key or a gateway); without a login there, store the `anthropic` secret the same way.
3. Pick **Claude (sandbox)** or **Codex (sandbox)** when you create an agent, or turn on **Run new Claude agents in sandboxes** in the plugin settings.

[OVERVIEW.md](OVERVIEW.md) explains every setting and the plugin's limits.

## How it works

| Piece | Where | Role |
| --- | --- | --- |
| Plugin server | Paseo daemon | Settings, the `agent.session_open` hook that builds each session's sandbox spec, the optional `agent.create` hook that routes `claude` to `claude-sbx`, RPCs for the UI |
| Launchers (`paseo-sbx-claude`, `paseo-sbx-codex`) | Host, the registered provider commands | Run the wrapper with the daemon's own Node (in Node mode when the daemon runs inside Electron), naming the agent |
| Wrapper (`paseo-sbx-claude.cjs`) | Host | Creates the sandbox, reconciles its network policy and MCP servers, starts the loopback relay, runs the agent's CLI from the template inside the VM; sends runs without a session to the agent's catalog sandbox |
| Shell launcher (`paseo-sbx-shell`) | Host, the Sandbox terminal profile's command | Runs the wrapper's shell mode: ensures the workspace's sandbox from its recorded spec, then a shell in it with the sessions' Claude config and login |
| `guest-supervisor.py` | Sandbox | Adds sbx's MCP gateway to Claude's MCP config, feeds Claude's stdin and stops its process tree when the session ends |
| `loopback-forward.py` | Sandbox | Relays guest `127.0.0.1:<port>` to the host's loopback |
| `guest-agent.py` | Sandbox | Runs the relays of published ports and reports the guest's listening ports |
| `cli-mounts.sh` | Sandbox | Binds each additional CLI's state folder, kept in the sandbox's config dir, into the guest's home at every launch |
| CLI shims | Sandbox, from `bin/cli/` | One script per additional CLI, first on the session's PATH: it refuses to run while the CLI's state is not mounted, sets the CLI's variables and runs the pinned binary |
| `seed-claude-settings.py` | Sandbox | Starts a sandbox's own Claude settings from the kit's, once |
| `paseo-sbx-shellrc` | Sandbox | The Sandbox terminal's bash startup: a login shell's, the prompt, and `claude` with sbx's MCP gateway |
| `starship`, `starship.toml`, `starship-user.toml` | Sandbox | With **Starship prompt** on: the pinned Starship build, the plugin's config, and the copy of yours the terminal takes at each start |

The server bundle cannot read files from the plugin directory, so the plugin writes the launcher, the wrapper and the guest helpers to `~/.local/state/paseo-sbx/bin` on startup and registers the provider with `config.patch`, keeping any label, env or model fields you customized on that entry.

State lives under `~/.local/state/paseo-sbx` (respects `XDG_STATE_HOME`):

- `sbx/`: the Paseo-only `sbx` instance (`XDG_STATE_HOME` for `sbx`). Inspect it with `XDG_STATE_HOME=~/.local/state/paseo-sbx/sbx sbx ls`.
- `claude/<sandbox>/`: per-sandbox Claude config directories, with each sandbox's own settings and the copies of shared files (recorded in `.paseo-sbx/shared-copies.json`). Paseo reads transcripts here for history and rewind.
- `catalog/<agent>.json` and `catalog/<agent>/`: each agent's catalog sandbox (name, the kit's CLI version, what its runs need) and its workspace.
- `homes/<agent>/`: agents' homes shared by every sandbox and the catalog, at the same path inside them (Codex's `CODEX_HOME`).
- `sandboxes/<sandbox>.json`: how each sandbox was created (repository, template and its image ID, memory, CPUs, Docker disk, mounts), the network rules applied to it, and the MCP servers the plugin loaded into it or still has to unload. Removing a rule from the settings revokes it on the next launch.
- `locks/`: per-sandbox locks, the leases of running sessions, and the marker of a recreation in progress.
- `run/`: per-session env files, private to your user and never mounted.
- `workspaces/<workspace>.json`: the spec last built for each workspace, without its variables, which the Sandbox terminal reads. Every session and every new workspace writes it; workspaces from before it existed are filled once per plugin start, at the first agent turn or Docker Sandboxes view.
- `bin/tools/<cli>/<version>/` and `bin/tools/installed.json`: the additional CLIs and the version of each that sandboxes run; `bin/cli/<sandbox>/<generation>/`: the shims and the manifest of each session, in a folder named by its content that nothing rewrites. Both inside `bin/`, which every sandbox mounts read-only.
- `cli-auth/global/<cli>/`: shared credentials of the additional CLIs, mounted only in the sandboxes of repositories that share them. Each CLI's state, and a credential kept per sandbox, live in the sandbox's config dir, under `.paseo-sbx/cli/`.
- `agents/<agent>.json`: the sandbox each agent first opened in. Resume, refresh and history reuse it, so changing the isolation mode does not move existing agents or their transcripts.

### Design decisions

- **Fail closed, and nothing on the host.** The wrapper refuses to start a session without the spec the plugin injects: with the plugin disabled, sandboxed agents fail with a clear error. Paseo runs some things outside sessions (model catalog, diagnostics, Codex's archive and unarchive, history of archived agents); those go to the agent's catalog sandbox, never to the host. A session is told apart by the `PASEO_AGENT_ID` Paseo adds to it, unless the daemon itself was started with that value (a daemon launched from an agent session).
- **Downloads need your consent.** Catalogs, and sandboxes or template preparations without a template, can download sbx's kit image from Docker Hub. The server and the wrapper refuse them until the `allowImageDownloads` setting is on, and the app asks before it starts one, so declining starts nothing. A template's sandbox is created with `--pull never` and needs no consent.
- **One launcher per agent.** Some of Paseo's version probes run only the provider command with `--version`, dropping any argument, so the agent cannot be an argument: each agent's launcher names it in the environment.
- **CLIs from the template.** Sessions run the CLI found on the template's `PATH`; a template built for one agent's kit lacks the others, so a workspace with both Claude and Codex agents needs a template with both. sbx applies a kit to a template's image only if the kit built it: sandboxes are created with the kit the template's flavor names, or the starting agent's without a template.
- **The catalog answers without a session.** Each agent's catalog sandbox is created from sbx's kit, without your workspace, and records the CLI's version. Paseo asks for the version first and gives Claude's model probe 5 s, so the version comes from the record while the catalog VM starts. Claude's settings reach the catalog without their `env` (a gateway's token): the env goes to each run through its private env file.
- **Login through sbx's secrets.** The sbx proxy swaps a `proxy-managed` marker for the stored secret, in any sandbox and for a secret stored after the sandbox was created. A kit writes its markers when created: the catalog's are copied into the agent's shared home (Codex's `auth.json`), so API keys and OAuth work without the plugin knowing their format. Update after storing a secret. Claude keeps signing in on its own: every session gets the `env` of your Claude settings (a gateway, a key, Bedrock, Vertex) through its private env file, and an `apiKeyHelper` counts only when you share `settings.json`. The `anthropic` secret applies only when nothing else does.
- **Each sandbox owns its Claude settings.** A file mount keeps the inode it started with. Claude saves `settings.json` by renaming a new file over it, so a mounted `settings.json` became unreadable in every sandbox created before the save, until the VM restarted, taking the login with it. Shared files are copied at every session instead, read-only, and your `settings.json` is no longer shared by default: a sandbox's starts as the kit's and is Claude's to change there, and only its `env` (your login) comes from yours, read at every launch. Settings version 3 drops `settings.json` from a list still at the old default.
- **Codex's home is shared.** Codex's threads must be reachable from the catalog, which runs its archive, unarchive and history; one `CODEX_HOME` for every sandbox works like `~/.codex` on a host with several sessions. Sandboxes created before it have no mount for it: Codex there asks for a Recreate. Prompt images Codex gets as host temp files are copied into the sandbox's config dir on their way in.
- **Credentials stay out of sbx processes.** Names that look like credentials in the daemon's environment are dropped from every `sbx` call, so the sandbox daemon never inherits them. Claude's shared folders are mounted one by one, never the config dir with its credentials; shared files are copied.
- **Teardown inside the guest.** The `sbx exec` client can exit while Claude is still inside a tool call, and the daemon tree-kills the wrapper and anything it spawns during shutdown. The guest supervisor stops Claude's process tree once its stdin reaches EOF, which happens however the session ends on the host. It remembers the processes it saw under Claude, which Claude's exit reparents, but forgets those that left the tree while Claude still ran: a job detached on purpose keeps running, as it does on the host.
- **Paseo-only `sbx`.** Paseo's sandboxes live in their own `sbx` instance, started by the daemon on demand. Restarting Paseo stops them; your own sandboxes are unaffected.
- **Secrets stay out of sbx processes.** Forwarded values reach the guest through a 0600 file in `run/`, passed with `sbx exec --env-file` and deleted when the session ends (files of sessions that were killed go at the next launch). No sbx client runs with them in its environment, so the sandbox daemon never inherits them, whichever call starts it. A value with a newline cannot go in that file and falls back to the client environment. Variables the `sbx` client reads itself (`PATH`, `HOME`, `XDG_*`, `SBX_*`, `DOCKER_*`, ...) are never forwarded.
- **Settings per repository.** Templates, memory, CPUs, mounts and variables are keyed by the repository's git common dir, so every worktree of a repo shares them while each gets its own sandbox. A sandbox keeps the repository it was created for. Version 1 per-sandbox overrides that could not move to one repository are listed in the Docker Sandboxes screen to reassign.
- **Templates.** A template is a saved sandbox filesystem in the Paseo instance (`sbx template save`). It does not include the images of the VM's own Docker. sbx saves only a stopped sandbox, so the plugin stops it first and refuses while sessions run in it. Prepare one in a clean sandbox, without your variables or credentials: saving a working sandbox captures `/home/agent`, login tokens included.
- **Recreate needs archived agents.** The plugin API can neither close nor reopen an agent's runtime, and a resident agent can start a turn at any time, so the plugin recreates a sandbox only when every agent bound to it is archived and no session runs. The server holds the sandbox lock for the whole operation and marks it so new launches fail fast.
- **GSD Path counts sandbox sessions through its config.** A sandbox's Claude writes its transcripts under the plugin's state, not `~/.claude/projects`, so with **GSD Path integration** on the plugin lists each sandbox's `projects` folder (and the shared Codex home's `sessions`, with Codex enabled) in `session_dirs` of `~/.gsd-path/daemon.json` (or `$GSD_DAEMON_CONFIG`). It adds GSD Path's default folders when the file has no list, never creates the file, and removes only folders it added, when a repository turns the integration off or the folder is gone. A removed sandbox's folder stays listed while its transcripts are on the host. The GSD Observer and GSD Path daemons that re-read the file pick a new sandbox up at once; older GSD Path daemons need a restart.
- **Local remotes are mounted.** A remote that git reaches by a local path, such as a GSD Path coordinator's bare `origin` beside its checkout, is mounted writable at the same path, so fetch and push work in the sandbox. That covers the workspace's remotes and, with **GSD Path integration** on, the members'. Remotes inside a mounted checkout, network remotes and paths missing on the host are left out. A sandbox created before a local remote was added needs a recreation to see it.
- **Home mounts are bind mounts.** A mount under your home is bind-mounted at the same place under the guest's home at every launch, with the sandbox user's sudo, since binds do not survive a VM restart. A symlink would need no root, but GSD Path refuses symlinked runtime storage.
- **Docker disk per sandbox.** sbx sizes `/var/lib/docker` from `sandbox.disk.dockerVolume`, a setting shared by every sbx instance of your user. The plugin passes `DOCKER_SANDBOXES_DOCKER_SIZE` to `sbx create` instead, so your own sandboxes keep sbx's size. The volume is sparse on the host.
- **Memory without entering the VM.** Each VM's resident memory is read from its process (`containerd-shim-nerdbox-v1` up to sbx 0.49, `docker-docklet` in 0.54), matched to the sandbox through the `config.json` in the process's working directory. Any `sbx exec` would postpone the auto-stop, and polling through it would keep VMs running.
- **Every publication goes through a relay.** sbx publishes only what listens on the VM's external interface, and dev servers often listen on loopback. The guest agent listens on a port of its own (41000-41999) and forwards to the service's port on the guest loopback, which also reaches services listening on `0.0.0.0`. Its own port keeps it from blocking the service if the service later binds every address. The agent writes the listening ports to the sandbox's Claude config dir, the one mount both sides can write, so the panel lists them without `sbx exec`; the host reads that file as untrusted input. Publications are kept per sandbox and reconciled at every launch; a repository's auto-published ports are added there. Each gets an explicit host port, picked when you leave it empty: sbx 0.49 restores publications at every start and keeps an ephemeral one in a form `--unpublish` cannot remove, so it would come back after each restart. An explicit port is removed for good and keeps the URL stable.
- **MCP servers through sbx's gateway.** Every sandbox has an MCP gateway on the host side of the VM; sbx keeps the servers' tokens and API keys and adds them to the gateway's requests. Only remote servers: a local one would run on the host, outside every sandbox. sbx registers the gateway in its kit's own Claude config, which plugin sessions do not use, so the guest supervisor merges the same entry into the MCP config Paseo passes. sbx has no command that lists what a local sandbox loaded; the plugin reads sbx's record of it and says when that record changes shape instead of guessing. Unloading needs a running VM, so a server turned off while a sandbox is stopped is unloaded at its next launch. Off means the plugin does not load it: agents can still add any registered server with the gateway's `mcp-add` tool.
- **Sign-ins on any device.** Without a display, `sbx mcp auth` prints the provider's page and waits on a loopback listener for the redirect. A browser on another device lands on an address only this host can open; you paste it back and the plugin delivers it to sbx. It accepts only an address with that sign-in's loopback port, path and `state`, so a paste never makes it request anything else, and a stale one cannot end the sign-in (sbx aborts on a wrong `state`).
- **A terminal profile for the shell.** A plugin cannot add actions to the workspace's **+** menu, only panels, and a panel opens a plugin tab. **Sandbox terminal** is a terminal profile instead, added once to Paseo's config the first time a Docker Sandboxes view opens (a stored list replaces Paseo's defaults, so they are stored with it); one you remove stays removed. Its launcher cannot ask the plugin which sandbox a workspace has, so the server records each workspace's spec, without the variables, whenever it builds one: the dashboard, an agent session, or **Open sandbox terminal** in the command center, which records it before opening the terminal. The shell sets the tab's title, since Paseo shows a terminal's command line otherwise.
- **No stop on archive.** Archiving an agent closes its runtime, and the VM stops 30 seconds after its last session. What keeps VMs running is agents that are not archived; the plugin API cannot close their runtimes, so the Docker Sandboxes screen lists them with an Archive action.
- **Idle agents hold their VM.** sbx stops a VM 30 seconds after its last `sbx exec`, and Paseo closes an idle agent's runtime after an hour (its idle runtime cleanup), which ends the session's exec. On the host, work the agent left running, such as a `setsid nohup` test run, outlives that close; in a VM it went down with the VM. The plugin holds each VM with one more exec, which waits on its stdin, from the first turn of its agents that finds it running until the last of them is archived, or until **Keep idle agents' VMs running** hours after their last turn. A hold never starts a stopped VM: it is taken under the sandbox lock, so **Stop**, template saves and recreations still stop the VM. A restart of the plugin drops the holds until the next turn. The plugin cannot veto Paseo's close itself: the sandboxed providers extend Paseo's own, which offer no hook for it.
- **Additional CLIs share a credential, not a state.** A CLI's state (settings, plugins, skills, hooks, history) is always the sandbox's own, bound from its config dir into the paths the CLI expects (`~/.codex`, `~/.config/muse`, `~/.gemini`, `~/.claude`). Sharing all of it would let an agent in one sandbox plant configuration that runs in another. In the shared scope only the credential file is a link to `cli-auth/global/`: Codex and Antigravity rewrite it in place when they renew it, Muse Code never renews. Claude renews by renaming a new file over the old one, which a link cannot follow, so it signs in with a long-lived token from `claude setup-token`, which its shim passes it. When a CLI replaces the link with a file anyway, the next launch moves the newer copy to the shared folder and links it again. Sharing is a mount: a repository that keeps credentials per sandbox does not have the shared folder at all, and changing that needs a recreation.
- **The plugin's agents never double as additional CLIs.** The kit a sandbox was created with decides: a Claude template has no additional `claude`, a Codex template no additional `codex`. The `openai` secret stays the Codex agent's; the additional `codex` signs in on its own, with `CODEX_HOME` pointed at its own state even in the Sandbox terminal, where it is set for the agent. A session never gets a shim for its own agent, and `guest-supervisor.py` finds the agent's binary before it puts the shims first on the PATH.
- **Pinned, checked, never run on the host.** Each release pins a version of every additional CLI with its vendor's digest; Update reads the vendor's manifest for the current one. Downloads go to the vendor's hosts only, over HTTPS, redirects included, and are checked before anything is extracted; a tarball with a link or a path outside it is refused. Codex comes as its native build, without Node. The vendors' installers are not used: Antigravity's copies itself to `~/.local/bin`, Muse Code's launcher updates the binary. Auto-updates are turned off in the shims, and the binaries are read-only in the VMs anyway.
- **Shims refuse to run without their state.** Binds do not survive a VM restart. A shim whose CLI state is not mounted exits 78 with a `paseo-sbx-cli:` message instead of letting the CLI write its state, and its sign-in, into the VM's home, where a template saved from the sandbox would capture it.
- **A manifest for tools that confine the CLIs.** Each session's `PASEO_SBX_CLI_MANIFEST` names, for every additional CLI, its shim, binary, state folders and credential files, plus the folders holding credentials, so a tool that runs a CLI in a confined mount namespace (GSD Path's CLI review panel) can bind only that CLI's credential and hide the rest. Version 1; a consumer refuses another major version.
- **Invalid settings fail instead of defaulting.** Falling back to defaults could silently turn routing off or reopen the network policy. The plugin keeps the last valid settings it read; without any, `claude-sbx` sessions and routed agent creation fail with a message pointing to the settings screen.

### What reaches the guest environment

Automatically: variables starting with `ANTHROPIC_`, `CLAUDE_`, `PASEO_`, `MCP_` or `DISABLE_`, plus `API_TIMEOUT_MS`, `MAX_THINKING_TOKENS`, `LANG`, `TZ` and `NO_BROWSER`, from the daemon environment. Paseo's MCP server is relayed from the daemon's port in its config, since Codex gets the MCP URL inside its protocol. Anything else your tools need (license keys, cloud credentials) goes under **Forwarded variables**, with values in the variables file. The plugin adds `GIT_CONFIG_*` entries for **GitHub over HTTPS** after any you forward, and, in a repository using GSD Path, `GSD_PATH_WORKTREE_ROOT` at the host's `~/.gsd-path/projects`: GSD Path would otherwise register worktrees created in the guest under the guest's home, a path the host's git cannot reach. Importing a host Claude session into `claude-sbx` copies that project's transcripts into the sandbox's config directory first.

## Working inside a sandbox

- **Sandbox terminal** in the workspace's **+** menu, or **Open sandbox terminal** in the command center, opens a shell in the VM, in the workspace, with the sessions' Claude config and login.
- The terminal's Starship starts from its bash startup file only, never from `/etc/sandbox-persistent.sh`: sbx runs that file for every non-interactive shell too (`BASH_ENV`), so agents' commands would pay for a prompt they never show. A Starship already started by `/etc/profile.d` or a template is left as it is.
- `PASEO_SBX_SANDBOX` is set to the sandbox name, so scripts can detect they run in a sandbox.
- With additional CLIs, `PASEO_SBX_CLI_PATH` is the folder of their shims, first on the PATH, and `PASEO_SBX_CLI_MANIFEST` the manifest that describes them.
- `PASEO_SBX_OUT` is `<workspace>/.sandbox-out`, where agents leave files you open from the chat. Claude's user memory (`CLAUDE.md` in the sandbox's config dir, after yours) and Codex's `AGENTS.md` (a marked block in its shared home) say so; `/.sandbox-out/` goes into the repository's `.git/info/exclude` once.
- k3d needs two flags inside the VM, which has no `/dev/kmsg`:
  `--volume "/dev/null:/dev/kmsg@server:*" --k3s-arg "--kube-proxy-arg=conntrack-max-per-core=0@server:*"`.
- Build outputs record absolute cache paths. When the same checkout is built on the host and in a sandbox (or in two sandboxes), restore before testing: for .NET, `dotnet test --no-build` can otherwise pass while running no tests.
- A .NET SDK mounted read-only needs `DOTNET_SKIP_WORKLOAD_INTEGRITY_CHECK=1` in a fresh sandbox.

## Troubleshooting

- **`claude-sbx` agents fail with "missing PASEO_SBX_SPEC"**: the plugin is disabled or failed to load (`paseo plugin ls`).
- **The Docker Sandboxes screen shows the sbx daemon as not running**: run `XDG_STATE_HOME=~/.local/state/paseo-sbx/sbx sbx daemon status`. A locked keyring is the usual cause.
- **Agents cannot reach a host service**: add its port under **Extra host ports**. Inside the sandbox, `127.0.0.1:<port>` is relayed to the host.
- **A build dies with exit code 137**: the VM ran out of memory. Give the repository more memory or fewer CPUs in the **Resources** tab of its **Sandbox dashboard**, then recreate the sandbox.
- **Tests fail with "No space left on device"** from a database in the VM's Docker: raise **Docker disk per sandbox**, then recreate the sandbox.
- **A published port shows "not published"**: its host port was taken when the sandbox started. Pick another fixed port, or leave it empty.
- **An MCP server's tools do not show in an agent**: check its status in **MCP servers** (until you sign in, a server offers only its sign-in tool) and its switch in the workspace's **MCP** tab. Sessions started before this version reach no gateway: start them again.
- **Wrapper logs** appear in the daemon log as Claude Agent SDK stderr lines prefixed with `[paseo-sbx]`.

## Development

```bash
npm install
npm run typecheck
npm test
```

The wrapper tests run the real wrapper against a fake `sbx` that keeps sandboxes in a JSON file and runs `exec` commands locally, with a VM-like environment and its own stdin pipe.
