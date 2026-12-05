# Docker Sandboxes for Paseo

A Paseo plugin that gives each sandboxed workspace its own [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) microVM with a Paseo daemon inside it. That daemon is a **sandbox host**: it shows up in the app as a connected host of your daemon, and its agents, terminals, scripts, git and history all live in the VM. Your daemon talks to it over Paseo's protocol and never reads or runs what its agents write. Workspaces stop colliding (a Postgres on port 5432 in one does not clash with another), and what leaves a VM (network destinations, secrets, MCP servers, published ports) is set by you, on this host, in the plugin's screens.

> [!WARNING]
> **Not a security boundary against a hostile agent, yet.** An agent in a sandbox host controls
> that VM, the Paseo daemon in it included: the VM's user has `sudo` and Docker. Paseo has no way
> to mark a connected host as untrusted, so a hostile agent can still try to reach your own daemon,
> and through it your host, through the app. Two paths stay open in Paseo 0.19:
>
> - **Plugins of a sandbox host.** The plugin starts each sandbox's daemon with plugins off, so a
>   sandbox host has no plugin of its own. Since 0.19 the app asks once per host and plugin before
>   it runs a plugin's code. A prompt to allow a plugin of a sandbox host (its host is labelled
>   `sbx · …`) means an agent turned plugins on there: block it, and never allow it. An allowed
>   plugin can run commands on this machine through your daemon, and the app does not ask again
>   when the host later changes that plugin's code. Keep the app's prompt on (General → "Run
>   plugins without asking" turns it off).
> - **Agent tools.** Since 0.19 Paseo's agent tools are on by default, and their orchestration
>   tools reach every connected host, sandbox hosts included: your daemon's agents can start and
>   prompt agents in a sandbox and read their replies, which a hostile agent can word to steer
>   them. Turn the Orchestration group off (Settings → Host → Tools & prompts) unless you want
>   your daemon's agents to work with sandbox hosts.
>
> Sandbox hosts guard against an agent's mistakes and keep projects apart; they do not stop an
> agent that sets out to escape. Run them with agents and code you would run on the host itself.
> The fix needs Paseo to treat a host as untrusted; until it does, this warning stands. Tracked in
> [#2](https://github.com/drungrin/paseo-sbx/issues/2).

## What it shows

### New sandbox workspace

A sidebar item beside Paseo's own New workspace.

- **Template** (optional, at the top): picking one fills the form with its agents and their access, skills, MCP servers, memory and CPUs, workspace mode and extra folders, all still editable; **No template** goes back to the repository's own choices. Under it: what the template stores and lacks, its skills and MCP servers that are gone (remove them to create), and an input for each sandbox-only secret it lacks (an agent card's key counts for its service). Its stored keys show as "Template key" on the agent cards, and an HTTPS endpoint whose token it stores for the same URL needs none typed. A context it pre-selects turns Kubernetes on and must be chosen again. A creation from a template remembers nothing as the repository's choices. See [Templates](#templates).
- **Folder**: one of this host's projects (git or not), or the absolute path of another repository, worktree or folder.
- **Mode**: **Clone (isolated copy)** or **Direct (your folder, read-write)**; Clone is offered only for a repository with a commit. See [Workspace mode and extra folders](#workspace-mode-and-extra-folders).
- **Branch** (Clone only): the branch the sandbox starts from (the one checked out here is preselected) and, optionally, a new branch cut from it in the sandbox's clone only. Direct shows the branch the folder is on and never switches it.
- **Additional folders**: other folders mounted directly, each with an optional path in the sandbox and a read-only switch, checked as you type and again by the server. The mode and the folders are kept as this repository's or folder's next choice, like the agents. See [Workspace mode and extra folders](#workspace-mode-and-extra-folders).
- **Agents**: the agents the sandbox gets, from the catalog this release ships (Claude Code, Codex, Pi and Google Antigravity), as cards with each one's logo, description and version and how it gets its credential. At least one; the choice is kept as the repository's next one (and as the start for a repository with none yet). Each card's badge says how the agent reaches its model ("Host gateway", "ChatGPT sign-in", "Global key", "Endpoint · api.example.com · token hidden by sbx", "Endpoint · 127.0.0.1:8080 · token kept on this host"). Its settings button opens a drawer with two tabs:
  - **Credentials**: the **Access** choice, among the modes this instance offers for that agent (an unavailable one is shown disabled with why: no gateway in your Claude settings, no ChatGPT sign-in, a sign-in that takes precedence over any key), then that mode's fields. **API key**: a key for this sandbox only, or none to use the global one; without any, the agent is installed and turned off. **ChatGPT sign-in**: sign in or out (Codex). **Endpoint (URL + token)**: the URL, the token, Claude Code's token header (Bearer or API key header), Pi's API type and model id (both required), an optional model id for the others; the drawer says where the token will live, from the URL: hidden by sbx for HTTPS on a DNS name (at least 8 characters), kept on this host for HTTP, an IP address or loopback (optional). See [Agents and their credentials](#agents-and-their-credentials).
  - **Network access**: the hosts its kit lets the VM reach (and its endpoint, when it has one).
- **Skills & MCP servers**: a switch per skill of the library (all on to start: a creation without a choice gets every library skill) and per registered MCP server (starting from the repository's pre-selection, or the template's).
- **Kubernetes** (when enabled in plugin settings): off by default. Opt in and choose one context for this sandbox only.
- **Resources**: memory (GiB) and CPUs for the VM, empty for sbx's defaults (a template's value while unchanged).
- **Save as template**: the form's choices, with the keys and tokens typed, as a template (a name already taken needs **Replace**). Started from a template, a secret or token not typed comes from it.
- **Create sandbox workspace** waits, with the reason under it, while an endpoint is incomplete or invalid (no URL, no token for an HTTPS endpoint, a token shorter than 8 characters there, Pi without its API type or model id), while Claude's settings cannot be read and Claude has no other access chosen, or, from a template, while a value it lacks is not given, a skill or MCP server of it is gone, or its Kubernetes context is not chosen again. It shows each step as it runs (cloning, storing the sandbox's keys and endpoint tokens, creating the VM, checking its mounts, its endpoints' network rules, the host front for the Host gateway, endpoints or Kubernetes, the network rules, starting Paseo in the VM, connecting it, opening the workspace) and then opens the new workspace on its sandbox host. Leaving the screen loses nothing: the creation goes on, and **Cancel** undoes it.
- **Sign the sandbox instance in to Docker**, shown while the plugin's own sbx instance is not signed in (see [Requirements](#requirements)).

### Sandbox hosts

A second sidebar item, for every sandbox host of this daemon, in four tabs: **Sandboxes**, **Templates**, **Skills** and **MCP servers**.

**Sandboxes:**

- **In progress**: creations and Recreates under way, with their step and **Cancel**, and failed ones, with **Details** (where **Recreate** builds a failed Recreate's host again) and **Remove** for what is left.
- **Sandboxes**: each sandbox host with its state (running, stopped, archived), its workspace mode, its agents by name, the template it came from, and how many extra folders, skills and MCP servers it has ("all library skills" for one from before per-sandbox skills), with **Open**, **Stop**, **Start** (**Restore** for an archived one), **Manage** and **Remove**.
- **Details**: the host's state, memory and CPUs, its agents (each with its version, on or off and why, and its recorded access: the mode, an endpoint's host and where its token lives; a Codex "API key" recorded before endpoints may have been the ChatGPT sign-in, which those records did not keep; a host created before the catalog shows "Claude (old base)"), "Newer versions available" when this release pins other versions than it was made with, a warning when an agent given the instance's ChatGPT sign-in finds none there (after a sign-out), a notice for a step of B's launch that failed while B still started (such as setting Antigravity's `modelProvider` for its endpoint), its workspace (the mode, the folder or staging clone, each additional folder with its path in the sandbox and read-only or read-write, a worktree's git folder when mounted, each extra worktree's git folder, and the template it came from), image, the disk it adds on this host (its files' changes and its Docker volume), its sandbox name and Paseo port, its Kubernetes contexts (see [Kubernetes](#kubernetes)), **Turn into a template** (a working sandbox: a name, **Replace** for a name already taken, then the values its credential copy lacks asked once, or saved as missing), and seven sections:
  - **Ports**: Paseo's own connection, which stays, and the ports you publish: a VM port on `127.0.0.1:<port you pick>` of this host, with **Open** and **Unpublish**.
  - **Agents**: the same agent cards as New sandbox workspace, starting from the host's recorded access, and its additional folders, to change both with **Recreate** (see [Recreate](#recreate)); the workspace mode is shown, fixed for the host's life.
  - **Network**: the destinations the VM may reach, by where each comes from (the agents' kits, the host front, the agents' endpoints, an older host's Host gateway, the repository), **Allow a destination**, **Test access**, and what the VM tried to reach and was blocked, with **Allow**.
  - **Kubernetes**: this sandbox's selected context and a shortcut to configure Recreate (see [Kubernetes](#kubernetes)).
  - **Skills**: a switch per skill of the library, applied at once, the VM running or not; why its copies could not be refreshed, if so. A sandbox from before per-sandbox skills says to Recreate it to choose.
  - **MCP**: the MCP servers registered for sandbox hosts, each on or off for this sandbox (its repository's next sandboxes start with the same choice), wanted against loaded, live. Registering and removing servers is the **MCP servers** tab.
  - **Secrets**: the secrets that apply to the host (its own and the instance's global ones, by name), and a form to store one for this sandbox only.

**Templates:** each template with its agents, skills, MCP servers and resources, the sandbox it came from, the credentials it stores and lacks, and the skills and MCP servers it has that are gone; **Edit** (name, skills, MCP servers, memory, CPUs) and **Delete**. A sandbox is created from one in New sandbox workspace (a screen cannot open another with a choice in this Paseo).

**Skills:** the library, each skill with the sandboxes and templates that use it; **Add from repository** (GitHub `owner/repository` or a git URL, all its skills or those named, optionally replacing same-name ones), **Import from this host** (with a confirmation when replacing same-name skills), **Update** (one or all) and **Remove** (refused while a sandbox or template uses it). See [Skills](#skills).

**MCP servers:** the registry, each server with its status, auth and who uses it; **Register server**, the `sbx mcp auth` command a sign-in needs, and **Remove** (refused while a sandbox or template uses it).

### Settings

**Settings → Plugins → Docker Sandboxes**: how many minutes a sandbox host keeps its VM running once it has no agent left (30 by default, 0 keeps it running), and **Kubernetes**: a master on/off switch and the host kubeconfig path (see [Kubernetes](#kubernetes)).

## Requirements

- Linux host with `sbx` 0.55 or later. This release was validated with `sbx` 0.55.0 and Paseo 0.19.0. The plugin reads `sbx version` (the `sbx` on the daemon's PATH): with an older sbx it refuses to create, recreate or start sandbox hosts and says why; with another version (newer, a pre-release, or one it cannot read) New sandbox workspace and the plugin's settings page say it has not been validated. The settings page shows the version in use. From 0.55, sbx adds secrets to HTTPS requests only; the Host gateway and Kubernetes go through the host front (below), which does not depend on it.
- Paseo 0.18 or later, with the daemon running from an npm install of `@getpaseo/cli` (a node prefix with `bin/node` and the CLI). Each VM mounts a copy of that install to run its Paseo; the desktop app's bundled runtime has none, and creation then fails with "no Paseo CLI install next to …". Developed with Paseo 0.18.2 and used with 0.19.0. Paseo 0.19 needs Node 22.16 or later, and the VMs run your install's own Node.
- A short `XDG_RUNTIME_DIR` (the usual `/run/user/<uid>`): the plugin keeps a link to its sbx state there, so that sbx binds its sockets inside it (seen with sbx 0.54: it shares one socket link between every instance whose socket path would pass 104 characters).
- A Docker account to sign the plugin's sbx instance in, once (below). Your own `sbx login` does not count: the instance keeps its own sign-in.

## Install

```bash
paseo plugin install npm:@drungrin/paseo-sbx
```

Releases are published on npm. To follow `main`, install from GitHub with `paseo plugin install github:drungrin/paseo-sbx`; Paseo supplies the modules the plugin imports, so it needs no build step. To run a checkout you change, install its directory: `paseo plugin install /path/to/paseo-sbx`.

Then:

1. Open **New sandbox workspace** and, under **Sign the sandbox instance in to Docker**, press **Sign in to Docker**. The screen shows Docker's page and a code: open the page here or on any other device (**Open link**, **Copy link**), check that it shows the code, and confirm with your Docker account. The screen goes on by itself; a code nobody confirms within 15 minutes is given up. The sign-in is the plugin instance's own and is kept in its files, not in your OS keyring.
2. Pick a repository, a branch and the agents, and press **Create sandbox workspace**. The first creation with a given set of agents downloads its kits from Docker Hub and assembles their image (see [Data and downloads](#data-and-downloads)); later ones reuse it.
3. Work in the workspace that opens. It belongs to the sandbox host, `sbx · <repository>/<branch>` in the app's host list.

[OVERVIEW.md](OVERVIEW.md) is the shorter version of this page that Paseo shows for the plugin.

## How it works

| Piece | Where | Role |
| --- | --- | --- |
| Plugin server | Your Paseo daemon (host A) | Creates, starts, stops and removes sandbox hosts; keeps one B daemon per running sandbox host under supervision; applies each repository's network rules and each sandbox's MCP servers and skills; RPCs for the screens |
| Plugin client | The app | **New sandbox workspace**, **Sandbox hosts** and the settings screen; the sidebar item also hands the plugin this daemon's API (`hosts.reconcile`), which the idle observer needs |
| Sandbox-host sbx instance | This host, `~/.local/state/paseo-sbx/hosts/sbx/` | The plugin's own sbx: its sandboxes, images, settings, network policy, secrets and Docker sign-in, apart from your own `sbx` |
| B, the sandbox's Paseo daemon | Inside each VM | Runs from the read-only copy of your daemon's Paseo install, as the VM's user, listening on port 6767 of the VM, published on `127.0.0.1:<port>` of this host |

State lives under `~/.local/state/paseo-sbx/hosts` (respects `XDG_STATE_HOME`):

- `sbx/state`, `sbx/config`, `sbx/cache`: the sandbox-host instance (sbx's `XDG_STATE_HOME`, `XDG_CONFIG_HOME` and `XDG_CACHE_HOME`). `sbx/config` is private to your user: it holds the instance's secrets and Docker sign-in.
- `records/<sandbox>.json`: one record per sandbox host: its repository, branch, staging clone, Paseo port, registration on this daemon, its host front's port and routes, how each agent reaches its model (mode, an endpoint's URL and options, where its token lives, never the token), the MCP servers it is to have and those loaded into it, the skills chosen for it, its state and last error.
- `skills/<sandbox>/`: copies of the skills chosen for that sandbox, mounted read-only in its VM (see [Skills](#skills)); `skills-work/` is where copies are made before they are swapped in.
- `front/<sandbox>.key`: the sandbox's front key (below), private to your user. Kubernetes hosts made before the host front keep it in `kube/<sandbox>.token`.
- `credentials/<sandbox>.json`: the plugin's copy of that sandbox's own credentials: its sandbox-only service secrets and every agent endpoint token (each with the URL it was given for), private to your user (0600, in a 0700 folder). Recreate and "turn into a template" read it, the host front takes its endpoints' tokens from it, and it is never in a record, the VM, an RPC answer or a log (see [Credential copies](#credential-copies)). It replaces `endpoints/<sandbox>.json` (the front's tokens), read in its place until the copy is next written.
- `templates/<id>.json` and `credentials/templates/<id>.json`: the templates (see [Templates](#templates)) and the values of their credentials, the latter private to your user.
- `staging/<sandbox>/<repository>/`: the staging clone each VM starts from.
- `paseo-runtime/`: the copy of this daemon's Paseo install that every VM mounts read-only (about 850 MB), refreshed when the install's path, Paseo version or node binary changes.
- `instance-environment`, `instance-restart-pending`: how the instance's sandboxd was last started, and a marker of a restart that has not finished.

The instance's sbx is given its state through a link, `$XDG_RUNTIME_DIR/psbx-<id>`, made again whenever it is missing (the runtime folder is emptied at logout). To run `sbx` against the instance yourself, put the environment the **MCP** and **Secrets** sections show before it: `XDG_STATE_HOME=… XDG_CONFIG_HOME=… XDG_CACHE_HOME=… DBUS_SESSION_BUS_ADDRESS=… sbx ls`.

### What a sandbox host is made of

- **A staging clone** on this host, in clone mode (the default; see [Workspace mode and extra folders](#workspace-mode-and-extra-folders) for direct mode, which has none): `git clone --no-local` of the repository or worktree you picked, on the branch you picked, with a new branch cut in it if you asked for one. It has the tracked files and the history. Untracked files (such as `.env`) and uncommitted changes stay on this host, and the screen says when uncommitted changes were left out. The source's network remotes are copied without credentials in their URLs; remotes reached by a local path are not.
- **A VM** created with `sbx create --clone` from that staging clone (in direct mode, `sbx create` over your folder), with the extra folders you chose, with sbx's `shell` workload and the chosen agents' mixins (`--kit`), each pinned by tag and digest in this release, the memory and CPUs you chose, its MCP servers as its fixed set, its own skills folder (sbx's store is turned off with `--skills off`), and the Paseo copy mounted read-only. In clone mode, sbx gives the VM a private clone of its own and mounts the staging clone read-only. After creation, the plugin checks every mount in `sbx inspect` (where it is, and that it is read-only or writable as asked) and removes the VM otherwise: sbx 0.54 can mount a read-only path ending in `.0` writable at a mangled place.
- **B**, started by the plugin with `sbx exec` from a fresh `~/.paseo` and a password generated inside the VM. B's config turns off plugins, the relay, usage queries, voice and the web UI, and Paseo 0.19's built-in agent providers, except the host's agents that got their credential. Nothing from your daemon's environment reaches it. On a host with the Host gateway, its agents get the host front's gateway route as their base URL and the front key, read from a file in the VM, as their token (below).
- **A registration** on your daemon as a connected host, labelled `sbx · <repository>/<branch>`, through `127.0.0.1:<port>` with B's password. The password is generated in the VM, where it stays in a file of the VM's user that B reads at each start, and read once by this host, which keeps it only in your daemon's registration.
- **A workspace** opened on B for the clone, which the screen then opens.

A failed or cancelled step undoes the earlier ones. If part of the undo fails, the host is listed as failed under **In progress**, and **Remove** finishes it.

### What crosses the VM's boundary

Only these, each set from this host:

- **B's port**, published on this host's `127.0.0.1` only, protected by B's password.
- **The Paseo copy**, mounted read-only, and **the staging clone**, read-only. In direct mode, **your workspace folder** instead, read-write (and, for a worktree, its repository's git folder).
- **The extra folders** you chose for that sandbox, each read-only or read-write, at its own path or the one you gave.
- **Network destinations**: the instance denies everything by default, and each VM may reach its agents' kits' own destinations (sbx provisions them with each kit: a host without Claude has none of Anthropic's), its host front (with the Host gateway, an endpoint through it, or Kubernetes), its agents' HTTPS endpoints and the destinations of its repository. Nothing else gets out. The `shell` workload brings no destination of its own: unlike the old Claude workload, apt's `deb.debian.org` is not open unless the repository's rules add it.
- **Secrets as placeholders**: the VM sees a placeholder; sbx's proxy on this host swaps it for the real value in HTTPS requests to the service's hosts (an HTTPS endpoint's own host, for its token; sbx 0.55 and later swap nothing in plain HTTP), and only when the VM may reach them.
- **A front key**, on a host with the Host gateway, an endpoint through the front, or Kubernetes: a random key of that sandbox, in `~/.paseo-sbx-front-key` and the VM's kubeconfig. It opens only that sandbox's host front, on this host's loopback, which no other sandbox may reach; the front takes it off and adds the real credential on this host. **Recreate** makes a new one; **Remove** deletes it.
- **MCP servers**: each sandbox has a fixed set, reached through sbx's MCP gateway on this host, which keeps their sign-in tokens and API keys. Its agents cannot add servers.
- **Skills**: copies of the skills chosen for it, read-only at `/home/agent/.claude/skills` and `/home/agent/.agents/skills` (Claude Code, Codex, Pi and Antigravity read one of them). An extra folder may not take or cover those paths.
- **Ports you publish**, on `127.0.0.1` only.
- **Kubernetes**, on a host made with it: the API of the single context chosen for that sandbox, through the host's front, with this host's credentials, which stay here (see [Kubernetes](#kubernetes)).

There are no other mounts: your home, your Claude config and the projects you did not choose are not in the VM.

### Skills

The skills library is sbx's skills store of the plugin's instance (`sbx skills`, an experimental sbx command): skills are added from a GitHub `owner/repository` or a remote git URL (`sbx skills add`; local paths are refused by sbx), imported from this host's `~/.agents/skills`, `~/.claude/skills` and the like (`sbx skills import`), updated from where they came from, and removed. sbx itself would mount the whole store in every VM; the plugin turns that off (`--skills off`) and gives each sandbox its own folder with copies of the skills chosen for it, mounted read-only at `/home/agent/.claude/skills` and `/home/agent/.agents/skills`.

- A change reaches a running VM at once, with no Recreate: choosing or dropping a skill copies it into the folder or takes it out; adding, importing or updating skills in the library refreshes the copies of the sandboxes that have them; **Start** and plugin start refresh them too, without waiting for a library change under way. A copy is made outside the mounted folder and swapped in by renaming, so an agent never sees half a skill.
- A new sandbox gets the skills it is created with, or every skill of the library (a library that cannot be read then refuses the creation, with why); Recreate keeps its own.
- A sandbox made before this (its record says `skills: null`) still sees the whole store until it is Recreated, which gives it every skill the library has, so it loses none. If the library cannot be read then, Recreate is refused rather than done with none.
- A skill a sandbox or a template has chosen cannot be removed from the library; the error names them. A chosen skill the library lost keeps its last copy, and the sandbox's skills show why.

### Credential copies

sbx keeps a sandbox's own secrets and its HTTPS endpoint tokens with the VM and never gives a value back, so the plugin keeps a copy of each sandbox's own: `credentials/<sandbox>.json` (above). It is written when the VM is made (creation, Recreate) and when the **Secrets** section stores or removes a secret, and removed with the host (and by the undo of a failed creation; also when nothing is left in it).

- **Recreate asks only for what it lacks.** A secret or endpoint token it has a copy of is given to the new VM again; a value given in Recreate wins. A token is reused only for the URL it was given for.
- **A failed or cancelled Recreate keeps the copy**, so Recreate again with the same choices has it: the new VM's values join it before the VM is made (its host front reads its tokens when B starts), and once the new VM is up it holds exactly that VM's tokens. An endpoint whose URL the failed Recreate changed keeps only the new URL's token: going back to the old URL asks for its token again.
- **A host made before the copy** has none of what lives only in sbx: Recreate asks for those (a secret sbx lists for the host that is neither kept nor given refuses it before anything changes, named: give it, or remove it in **Secrets** first), and "turn into a template" lists them as missing. A copy that cannot be read is never taken for none: Recreate is refused, naming the file.
- The error of an sbx command that got a value has that value replaced with `***`.

### Templates

A template is what a new sandbox starts from: its agents and their access (an endpoint's URL and options, the gateway, Claude's key), the services of its sandbox-only secrets, its skills and MCP servers, memory and CPUs, a Kubernetes context it pre-selects, and the workspace mode and extra folders as defaults; never the folder, the branch or the network rules (those stay per repository). The values of its secrets and tokens are kept apart, like a host's copy. The server cannot write plugin settings, so templates are plugin files, managed through these RPCs:

- `templates.list`: each template with which of its credentials are stored and which are missing (never a value), and its skills and MCP servers that are gone from the library or the registry.
- `templates.save-from-host`: turns a sandbox host with a usable VM into a template, from its record and its credential copy (its agents as Recreate starts from them; a host from before per-sandbox skills gets the library's skills). A value the copy lacks can be given there; one not given is saved as missing, and creation from the template asks for it.
- `templates.save`: New sandbox's choices as a template; with `fromTemplateId`, a secret or token not given comes from that template (a token only for the same URL).
- `templates.edit` (name, skills, MCP servers, memory, CPUs) and `templates.remove`. Agents and credentials change by saving again: a name already taken needs `replace`, which overwrites that template.

`hosts.create` takes `template`: a field left out comes from the template, and `null` or `[]` clears memory, CPUs, skills, MCP servers, extra folders or Kubernetes; `access` and `secrets` are merged by agent and by service instead, the given ones winning (`secrets: null` drops the template's secrets). A template's skills and MCP servers are what it says: saved without any, it gives none. A value the template lacks, or a skill or MCP server it has that is gone, refuses the creation, named. Kubernetes is only pre-selected: the context must be selected again (with the fresh ticket every selection gets) or cleared with `null`. The host's record keeps `template: {id, name}`. A template is a copy: changing it changes no host, and a host's changes do not reach it.

### Design decisions

- **The plugin's own sbx instance.** Sandbox hosts live in an sbx instance of their own, with separate state, settings and network policy, so your own sandboxes and sbx settings are untouched. Its secrets are kept apart too: the plugin runs sbx with a D-Bus address that leads nowhere, so sbx finds no OS keyring and keeps the instance's secrets and Docker sign-in in files under `sbx/config` instead. Your global sbx secrets (such as `github` or `anthropic`) do not reach sandbox hosts, and the instance needs its own Docker sign-in.
- **The instance is secured before any VM runs.** At plugin start, the plugin sets two sbx settings of the instance to false, `ssh.agentForwardingEnabled` (sbx would let VMs use your SSH agent) and `browser.enabled` (VMs could open URLs in your browser), and drops `SSH_AUTH_SOCK` from every sbx it runs. sandboxd reads its settings when it starts, so a change stops the instance's running VMs (they keep their disks), restarts sandboxd and then starts their B again. It also checks the Docker sign-in. Creations and Starts wait for this, and no B is started while it has not succeeded. After a failure, which then shows on each running host, the next creation or Start tries again; the hosts held back get their B again at the next plugin start, at the end of a Docker sign-in, or with **Stop** and then **Start** on each.
- **Deny by default.** Before the first creation, the instance's global network policy is set to deny everything. A global allow rule, which every sandbox would inherit, stops creation with the rule named.
- **Commits come back through git.** The VM works on its own clone. Commits made there reach this host when you fetch them (see [Working with a sandbox host](#working-with-a-sandbox-host)); nothing is written into your repository by the plugin.
- **The Host gateway through the host front.** When your host Claude settings (`~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR`) set `env.ANTHROPIC_BASE_URL`, each new sandbox with Claude gets a host front: a small server of that sandbox on this host's `127.0.0.1:<port>`, which the VM reaches at `http://host.docker.internal:<port>` and no other sandbox may reach (its network rule is that sandbox's only). B's agents get its gateway route (`/r/claude`) as their base URL and the sandbox's front key as their token. The front checks the key in constant time, takes it and every other credential header off, adds `env.ANTHROPIC_AUTH_TOKEN` (read from your Claude settings at each request, never written to disk by the plugin) and calls the gateway from this host, streaming its answer back as it comes. So any gateway works, plain HTTP or HTTPS, on this host's loopback too; changing it in your Claude settings reaches running sandboxes at once. A base URL with a user or password in it is refused.
- **A front key in the VM, not only placeholders.** Since sbx 0.55 substitutes secrets in HTTPS requests only, the gateway's token and Kubernetes can no longer reach the VM as sbx placeholders. A host with either holds a front key instead: a capability that is useless outside this host's loopback and that sandbox's own front, and guards the front against other local processes. It is never logged, kept on this host only in the plugin's state (mode 0600), rotated by **Recreate** and deleted by **Remove**.
- **Network rules per repository.** Rules are host patterns sbx takes (`registry.npmjs.org:443`, `*.npmjs.org`), shared by every worktree of the repository, applied to the repository's sandbox hosts as you change them, stopped ones included, and to new ones at creation. Removals go first, so a rule sbx refuses never keeps a removed one open. A rule that could not be applied shows on its row with why and is tried again with the next change and at plugin start.
- **Secrets per sandbox.** The **Secrets** section stores a service secret (`github`, `openai`, `anthropic`, …) for one sandbox, removed with it; the value goes to sbx over stdin and is never shown again. A secret is used only for destinations the sandbox may reach. An agent's own key counts only if it is there when the VM is created (below).
- **A pinned agent catalog.** The agents offered, their kits (tag and digest), display data and logos come with the plugin release (`shared/catalog-data.ts`), built by `scripts/build-catalog.ts` from Docker Hub and the [Docker Hardened Images catalog](https://github.com/docker-hardened-images/catalog), and reviewed like code. Nothing is fetched at run time. The script refuses a kit that asks for anything beyond network rules, its proxy-managed API-key credential, install hooks, agent context, read-only skills, opening URLs (which the instance's `browser.enabled` setting keeps off) and ACP (no host ports, volumes or network during install), and records a digest of each kit's capabilities so a new version that changes them shows in the diff. Logos are shown as images, never inline; they are their owners' trademarks, used to identify each agent.
- **MCP servers through sbx's gateway, chosen per sandbox.** Remote servers only (https), registered in the instance (with an API key sent in a header you name, or a sign-in that the section shows the `sbx mcp auth` command for). Each sandbox has its own servers: turning one on or off in its **MCP** section loads or unloads it in that sandbox at once, stopped ones included. A new sandbox gets the servers it is created with, or else its repository's pre-selection (the registered ones of the last choice made for a sandbox of that repository), read once, as its fixed set (`--static-mcp`); Recreate keeps the sandbox's own. A load or unload sbx refuses stays on the section with why and is tried again with the next change and at plugin start. Removing a server takes its API key with it, and is refused while a sandbox has it on (or could not unload it), naming those sandboxes. Upgrading to per-sandbox servers, each existing sandbox keeps the servers it had loaded as its choice: one its repository had on but that never loaded in it (a load sbx refused) is not carried over; turn it on again in that sandbox's **MCP** section.
- **Skills per sandbox.** See [Skills](#skills).
- **Lifecycle.** Once the app has loaded the sidebar since the plugin started (its item hands the plugin this daemon's API), the plugin asks each running host's B, every minute, what it holds. Until then, after a daemon restart for instance, no host is archived or stopped by itself. A host whose workspaces are all archived is archived after two minutes (room for Paseo's Undo): its VM stops and its registration is disabled; **Restore** starts it and opens its workspace again, with its agents' history. A host with workspaces but no agent left stops after the keep-alive; **Start** brings it back. **Stop** keeps the VM's disks, the clone and B's history. A host that does not answer is left alone.
- **B follows your Paseo.** When this daemon's install changes (an upgrade or a node switch), the copy the VMs mount is refreshed at plugin start, and each B runs the new version the next time it starts.
- **Restarts.** VMs keep their disks when Paseo or the plugin restarts; the plugin starts the B of every running host again from its records. A creation the plugin was running when it stopped is marked failed, for **Remove**.
- **Invalid settings fail instead of defaulting.** Falling back to defaults could reopen the network. The plugin keeps the last valid settings it read; without any, it fails with a message pointing to the settings screen.

## Working with a sandbox host

- **Open** in **Sandbox hosts**, or the host in the app's host list, gets you to its workspace. Agents and terminals on that host run in the VM.
- **Commits come back by fetching.** sbx adds a remote named `sandbox-<sandbox>` to the staging clone (**Details** shows both). Run `git fetch sandbox-<sandbox>` in the staging clone, then fetch from the staging clone in your repository:

  ```bash
  git -C <staging clone> fetch sandbox-<sandbox>
  git fetch <staging clone> 'refs/remotes/sandbox-<sandbox>/*:refs/remotes/sandbox/*'
  ```

  **Remove** deletes the VM, with its clone, agents and history, and the staging clone: fetch what you want to keep first.
- **The clone's other branches.** Only the branch you picked and the tags have refs in the VM, but objects of the repository's other branches are in the clone's pack: an agent that looks can read them.
- **A web app in the VM** opens through **Ports**: publish its port on a port of this host, then **Open**. In the VM it must listen on `0.0.0.0`, not `127.0.0.1`. sbx keeps the publication while the VM is stopped and brings it back on Start; the plugin holds its port for that host meanwhile (no other host can publish on it or get it for its Paseo), and publishes it again on Start if sbx did not (if that fails, the host's error says which port and why). Paseo 0.19's desktop app also opens browser tabs on hosts reached through another host, sandbox hosts included; that path was not checked with this plugin yet.
- **A destination the agent needs** shows under **Blocked** in **Network**, with **Allow**, which adds it to the repository's rules. Never allow your Paseo daemon's port or a whole host address: the VM could then reach this host.
- **Where an agent's login comes from**: see [Agents and their credentials](#agents-and-their-credentials).

## Workspace mode and extra folders

Each sandbox gets its workspace folder in one of two modes, chosen when it is created and fixed for its life (to change it, create another sandbox):

| | **Clone** (the default) | **Direct** |
| --- | --- | --- |
| What the VM sees | The staging clone: tracked files and history. Untracked files such as `.env` stay on this host. | Your folder itself, read-write at its own path: untracked files included, and changes land on this host at once. A folder inside a repository gives the VM the whole repository, from its top, as clone mode does. |
| Folder | A git repository or worktree, on a branch with a commit | Any folder: a repository (on whatever is checked out, a detached HEAD or no commit yet included), or a folder outside git, such as the parent folder of several repositories |
| Branch | The one you pick, or a new one cut in the clone | Whatever is checked out; the plugin never switches branches in your folder |
| Recreate | Brings the VM's commits into the staging clone first | Nothing to save: the work is in the folder |
| Remove | Deletes the VM and the staging clone | Deletes the VM; your folder is never touched |

A worktree other than the main one keeps its git data in the main repository's `.git`: in direct mode the plugin mounts that folder too, read-write at its own path, so git works in the VM (unless an extra folder already mounts it read-write). It is found when the sandbox is created, from the folder's `.git` file, and taken only if it names the folder back (a worktree's entry in the main repository, a submodule's `core.worktree`): a `.git` file pointing anywhere else, as a VM that had the folder may write, is refused. It is checked like an extra folder, and kept: **Recreate** never reads it again from the folder, which the VM can change. For the same reason the plugin runs no `git status` in a direct-mode folder (its filters would run what the VM configured on this host).

**Extra folders** are mounted directly in both modes (sbx never clones them): each a folder on this host, at its own path in the VM or at the path you give, read-write unless you mark it read-only. They suit a multi-repository project: the other repositories, shared libraries, docs. Paseo opens a workspace on the sandbox host for the workspace folder only; to work in an extra folder from Paseo, open a workspace on the sandbox host the usual way, with its path. An extra folder that is the top of a non-main worktree (or a submodule) has the same need for its repository's git folder: the plugin mounts it with the extra, at its own path, read-only when every extra that needs it is, once even when several worktrees share it, and not at all when the workspace, its git folder or another extra already mounts it so (inside an extra mounted read-only, it stays read-only as that extra mounts it, even for a writable worktree). It is found at creation and at each **Recreate**, taken only if it names the worktree back (as above; one git cannot read goes without, git then not working in that worktree), and checked like an extra folder: one that would overlap another mount is refused. In clone mode one inside the workspace folder is not mounted, since the VM never reaches that repository: git does not work in that worktree in the VM.

The plugin refuses, before anything is made:

- in either mode, an extra folder that is the workspace folder, holds it or is inside it (in clone mode it would show the VM what the clone leaves out), and an extra folder that is, holds or is inside another one (the VM would reach the inner one through the outer one, read-only or not);
- for an extra folder, and for the workspace folder in direct mode: a path that is not an existing folder or has a colon; `/`; your home folder itself; and any folder that holds or is inside the plugin's state, Paseo's home (`$PASEO_HOME`, else `~/.paseo`) or your own sbx's state (`~/.local/state/sandboxes`, `~/.config/sandboxes`, `~/.config/com.docker.sandboxes`, `~/.cache/sandboxes`, `~/.sbx`), compared after following symlinks;
- a path in the VM that is not absolute, has a colon or `..`, is `/`, is `/home/agent` or a folder above it (the agents are installed there) or inside `/home/agent/.paseo` (B's setup empties it), overlaps `/run/sandbox/source`, the workspace folder, the plugin's state or the repository's git folder, or overlaps the path of another extra folder. A trailing slash is fine.

Your repository's last mode and extra folders are kept in the plugin's settings (`hostWorkspaceMode`, `hostMounts`) for the next sandbox. **Recreate** checks the host's extra folders (or the new ones given) again before anything changes, and in direct mode refuses a workspace folder or git folder that now leads elsewhere (swapped for a symlink); **Start** (and the plugin's start, for running hosts) checks that every folder the VM mounts is still there: a folder that is gone, no longer a folder, unreadable or now leading elsewhere (swapped for a symlink) stops either, named. **Recreate** can leave out an extra folder that is gone, not the workspace folder nor the git folder: for those, put them back or remove the host.

**What direct mode and read-write extra folders give the agents.** They read everything in those folders (`.env` files, keys) and can change or delete any file in them. In a repository they can also write `.git/hooks` and `.git/config` (`core.fsmonitor`, for one), which git on this host runs the next time you use that repository there. Clone mode keeps both out of reach. Two sandboxes may share a folder in direct mode: sbx allows it, and so does the plugin.

## Recreate

A host's agents are fixed when its VM is made. **Recreate**, in a host's **Agents**, makes the VM again with the agents chosen there, at this release's versions; it also moves a host created before the catalog ("Claude (old base)") to the `shell` workload. It keeps the host's name, port, repository, branch, workspace mode, memory and CPUs, and staging clone, and your repository's choice for new sandboxes does not change. Its extra folders are the ones given, else the recorded ones, checked again first. A direct-mode host has no step 1 below: its work is in its folder.

1. B stops, and the VM's commits come into the staging clone: every branch of the VM is fetched from `sandbox-<sandbox>`, and each branch of the staging clone moves forward to the VM's (or is created). Only refs move: nothing is checked out, and git runs without your global config or any hook. The staging clone's files stay as they were, so `git status` there shows the VM's changes as missing; the new VM is cloned from its commits. A stopped host's VM is started for this. If the fetch fails, a branch there moved apart from the VM's, or you **Cancel** here, nothing changes: B starts again (or the VM stops again, if it was stopped).
2. B's registration and the VM go, and with the VM its uncommitted work (in direct mode that work is in your folder, and stays), B's agents and their history, and the host's own secrets in sbx. The new VM gets them again from the plugin's [credential copy](#credential-copies); one stored before the plugin kept a copy is asked for again.
3. The VM is made again from the staging clone (clone mode) or over your folder (direct mode), as at creation: each agent's access (the Host gateway, an endpoint, a key), its own MCP servers and skills (or new ones, if given), the repository's network rules, B with its agents on or off, and its workspace. The ports the host had published are published again.

On the screen, the agent cards start from the host's recorded access: each agent's mode, and an endpoint's URL, header, API type and model, never its token. An endpoint with the same URL needs no token again: the server reuses the one in the host's credential copy (the screen may still ask for an HTTPS endpoint's token; given, it wins).

Through the plugin's RPC, an agent kept without an access chosen for it keeps its recorded endpoint, with its kept token; for a host made before the copy, an HTTPS endpoint's token (or a front endpoint's no longer stored) is asked for, and Recreate is refused before step 1 without it.

If step 3 fails, or you **Cancel** it, what it made is taken away and the host is left failed, with its staging clone and the VM's commits in it (clone mode) or your folder as it was (direct mode): **Recreate** again from its **Details**, or **Remove** it. Only a host a Recreate left failed can be recreated: one that failed while being created or removed is finished with **Remove**.

## Kubernetes

A sandbox host can reach one selected Kubernetes context without its credentials entering the VM.

- **Enable the integration.** In **Settings → Plugins → Docker Sandboxes → Kubernetes**, enable the master switch and configure the kubeconfig (empty uses the daemon's `KUBECONFIG`, else `~/.kube/config`). Read a changed path before saving it; turning the master switch off does not require a readable file. Enabling the switch alone grants nothing.
- **Choose access for one sandbox.** In **New sandbox workspace**, opt in and select one context; the default is no access. The picker shows the server, authentication method, and namespace from the host kubeconfig. The context becomes the default in the generated VM kubeconfig. No other sandbox of the same repository inherits it. To add, change, or remove a sandbox's selection, use **Sandbox hosts → Details → Kubernetes → Configure Recreate**.
- **What crosses.** The sandbox gets the selected identity's API permissions while access is enabled and its front key, which is useless outside its own host front: never the cluster's key, token, or certificate. The picker warns when the selected identity is an admin or its privileges cannot be verified. Prefer a context with only the permissions your agents need.
- **Made with the sandbox.** Opting in adds the kubectl mixin (kubectl 1.36.7, pinned by digest) and the sandbox's host front, its key and network rule (shared with the Host gateway). **Recreate** is required to opt in on an existing sandbox or change its choice. A Recreate that keeps the front keeps its port and makes a new key.
- **Disable and upgrade.** Turning the master switch off revokes access even from running sandboxes. Turning it back on restores only explicitly selected contexts whose saved definitions still match. Upgrading from the inherited settings keeps the master switch and kubeconfig but grants no access to older sandboxes, even if they already contain kubectl. A sandbox without a bound selection needs an explicit choice in Recreate; existing VMs are not rebuilt automatically.
- **The front.** While the host runs, the plugin serves its front on `127.0.0.1:<port>`; the VM reaches it at `host.docker.internal`, through sbx's proxy. The VM's kubeconfig (`~/.kube/paseo-sbx.json`, after the VM's own `~/.kube/config` in B's `KUBECONFIG`) points the selected context at the front and holds only the front key, as kubectl's `as:`. kubectl sends it as `Impersonate-User` over plain HTTP; the front checks the key, takes the header off, and calls the cluster with this host's client certificate, token or user and password, checking its certificate. The cluster sees this host's identity: the agents cannot impersonate anyone.
- **What the front lets through.** Only requests with the key, from no browser (`Origin`), with this host as `Host`, to the context's API path (no `..`, `//` or encoded characters in it), with a fixed list of headers; a request whose forwarded headers or URL hold the key is refused, so it never reaches a cluster. The front follows no redirect. Streams go over WebSocket only: kubectl 1.30 or newer for `exec` and `attach`, and kubectl and the cluster at 1.31 or newer for `port-forward`; SPDY does not pass sbx's proxy, and the front says so.
- **Watches.** sbx's proxy sends a response to the VM only in 4096-byte blocks, or when it ends, so a stream's last bytes wait there. The front ends client-go's informer watches shortly after their last event (or after 1.5 s with none), and client-go resumes them: `kubectl wait`, `rollout status`, `run -i` and `delete` work. `kubectl get -w` and `kubectl logs -f` still show their output late or not at all; use `kubectl wait`, or `kubectl logs` without `-f`.
- **Contexts that sign in with a command.** For an exec plugin (EKS's `aws`, GKE's `gke-gcloud-auth-plugin`, `kubelogin`...), the front runs it on this host when a request needs a credential, as kubectl would, but never interactively: with its input closed and `interactive: false` in `KUBERNETES_EXEC_INFO`. A plugin set to `interactiveMode: Always` is not served, and one that needs a sign-in reports a failure without passing its output to the VM: sign in on this host (`aws sso login`, `gcloud auth login`, `kubelogin`...), and the next request works. An exec credential is kept until a minute before it expires (or until the cluster refuses it), and a context has at most one run at a time, shared by every sandbox host. The plugin must be on the PATH of Paseo's daemon. Use a trusted kubeconfig: permissions checks for selected contexts can also run these commands.
- **When it changes.** The front rereads the kubeconfig when the sandbox starts or when Kubernetes settings change; it does not watch the file. A refresh that sees a different configured path removes the grant and closes open streams, even if the front's key is unavailable. A refresh or Recreate check that compares the selected definition and finds a change also removes the grant. Pick the context again in **Recreate**, even if its name stayed the same. This includes replacement of a static token (including its file contents), certificate, or password. Credentials returned by an unchanged exec configuration can renew normally; the grant does not track which account an external login is using or permissions changed on the cluster.
- **When the configuration is unavailable.** A Start or refresh that cannot read the kubeconfig or resolve the selected context and its credential suspends access without erasing the grant. A successful Recreate listing that cannot resolve the saved context also suspends it, including an empty listing. A Settings preview does not change access, and a Recreate listing that fails to read the kubeconfig at all does not interrupt an already verified route; it cannot verify a selection. Restore the original context and credentials, then stop and start the sandbox. Access resumes only if the definition still matches. **Details** reports guest kubeconfig write failures; an old guest file cannot reopen a closed route.
- **What works in the VM.** kubectl signs in with the front key in its kubeconfig's `as:`: a client that ignores `as:` (some SDKs, tools that build their own credentials) cannot sign in, and agents cannot impersonate (`--as`, `--as-group`). The kubectl kit's kubectl is 1.36.7; another kubectl needs 1.30 or newer for `exec` and `attach`, and 1.31 or newer, with the cluster at 1.31 or newer too, for `port-forward`.
- **Not served.** Clusters behind a `proxy-url`, exec configurations without a command or a supported API version or with `interactiveMode: Always`, and legacy kubeconfig `auth-provider` entries (including `oidc`, even with a current ID token). Configure a non-interactive `exec` credential plugin on this host instead. The plugin does not migrate or write the host kubeconfig. The screens and **Details** show why a context is skipped.

The plugin reads the kubeconfig with this host's `kubectl`: without it, the front says so and serves nothing.

## Agents and their credentials

- **Claude Code**: with a Host gateway in your Claude settings whose token is in `env.ANTHROPIC_AUTH_TOKEN` (or that takes none), nothing more is needed. A key in `env.ANTHROPIC_API_KEY` or an `apiKeyHelper` does not reach the VM: give the gateway's token in `env.ANTHROPIC_AUTH_TOKEN`. Without a gateway, it uses an `anthropic` key: a global one of the sandbox hosts' instance, or one typed on its card for this sandbox only.
- **Codex**: an `openai` API key, global or typed on its card, or a ChatGPT sign-in. To sign in, select Codex and press **Sign in with ChatGPT** on its card (or in a host's **Secrets**). The plugin runs `sbx secret set openai --oauth` on this host and shows OpenAI's page: open it, sign in, and the browser then goes to an address at `http://localhost:1455` that does not load, because it points at the browser's own computer. Copy that whole address into the card and press **Finish sign-in**; the plugin hands it to sbx's listener on this host's loopback. A browser on this host finishes by itself. The tokens stay with sbx: the VM gets placeholders, and Codex talks to `chatgpt.com` on your plan. sbx keeps the sign-in for the whole instance only, and it takes precedence over any OpenAI API key, a sandbox's own included: while signed in, Codex's card asks for no key, and every Codex sandbox created afterwards uses the sign-in. It replaces a global `openai` key. **Sign out of ChatGPT** removes it (the instance's global `openai` credential, and only when that credential is the sign-in); new sandboxes then use an API key again. Codex stops working in running sandboxes created with the sign-in (`chatgpt.com` answers 401), although their Details still show it on: recreate them with an API key.
- **Pi**: an `anthropic` API key. Pi does not use the Host gateway, and its Claude sign-in is not offered yet. Claude Code and Pi cannot be selected together: both kits declare `anthropic`, even when Claude uses the gateway. The picker prevents new selections of this combination, and the server refuses it before removing an existing VM. If both are already selected from an older saved mix, deselect either one before you continue.
- **Google Antigravity**: a `google` secret, global or typed on its card: a Gemini API key. Google sign-in is not offered yet.
- **Decided at creation.** sbx gives an agent its key only if it is stored when the VM is created, and the agent's kit sets it up for that once. An agent without one is installed and turned off in B, so that no agent offers a sign-in inside the VM; a key stored later does not turn it on. Type the key on the agent's card (or store it globally), then **Recreate** the host or create a new sandbox workspace.
- **Endpoints (URL + token), per sandbox.** Instead of its key, each agent can use an endpoint of your choice, for that sandbox only: Claude Code an Anthropic Messages API endpoint, with the token as a bearer token (`ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`) or as `x-api-key` (`ANTHROPIC_API_KEY`); Codex an OpenAI Responses API endpoint (a Paseo provider derived from Codex replaces the built-in one in B, so a sandbox has one Codex); Pi an endpoint of the API type you name (`anthropic-messages`, `openai-completions`, `openai-responses` or `google-generative-ai`) and a model id, written to its `models.json` and made its default; Google Antigravity a Gemini API endpoint (B's launch sets its `modelProvider` again at every start, since the kit drops it without a Google key). A model id is optional except for Pi. Choose it in the agent's drawer on New sandbox workspace or a host's **Agents** (the plugin's `hosts.create` and `hosts.recreate` take it as `access`); a host's **Details** shows each agent's mode, endpoint host and where its token lives.
  - **HTTPS on a DNS name**: the token goes to sbx as a custom secret of that sandbox on the endpoint's host, before the VM is made; the VM sees only its placeholder, which sbx's proxy swaps in the request's credential header. The plugin adds a network rule for the endpoint's `host:port` (443 by default) after the VM is made. sbx 0.55 wants the token on one line, at least 8 characters. Any endpoint token must be visible ASCII characters (it travels in an HTTP header).
  - **Plain HTTP, an IP address or loopback**: sbx adds nothing there, so the request goes through the sandbox's host front, which keeps the token on this host (in the sandbox's credential copy), takes the front key off the agent's own header (`Authorization`, `x-api-key` or `x-goog-api-key`) and adds the token in the header the agent's protocol uses. The token is optional here, for a local server without auth.
  - A Codex endpoint works next to a global `openai` key or the ChatGPT sign-in: Paseo's provider settings win over the kit's (measured with sbx 0.55 and an API key; with the sign-in, by the configuration the kit writes). Claude Code and Pi still cannot share a sandbox, even with endpoints: both kits declare `anthropic`.
  - The custom secret and the rule go with the VM (**Remove**, **Recreate**), and also when a creation fails before its VM exists.
- **Approving the key's domains (provisional).** sbx injects a key only into domains a binding in its instance's `credentials.yaml` approves. Choosing an agent on New sandbox workspace is that approval: the plugin writes the binding for the agent's service with exactly the domains the catalog lists for that service (`api.openai.com` and `openai.com` for Codex's key, and `auth.openai.com` and `chatgpt.com` for its ChatGPT sign-in; `api.anthropic.com` and `mcp-proxy.anthropic.com` for Claude without a gateway, and for Pi; `generativelanguage.googleapis.com` for Antigravity), replacing what was there for that service. A binding holds for the whole instance, so Pi and Claude without a gateway use the same binding in their separate sandboxes; each agent still reaches only the hosts its kit allows. This stands in until approvals get their own screen.

## Upgrading from the old model

Versions before sandbox hosts (0.3.x) ran each agent through providers of their own (**Claude (sandbox)** and **Codex (sandbox)**) on your daemon, in sandboxes of another sbx instance. That model is gone, and the upgrade neither carries nor cleans up anything of it: old sandboxes, their conversations and their agents are not migrated.

**Before upgrading**, if you still use the old model: fetch what you want to keep from each old sandbox, archive its agents, and remove its sandbox from the old **Docker Sandboxes** screen.

**What an upgrade leaves behind** if you did not, and how to clean it by hand (with `XDG_STATE_HOME` set, read it instead of `~/.local/state`):

- **The old providers and the Sandbox terminal** in Paseo's `config.json` (`~/.paseo/config.json`, or under `PASEO_HOME`): the `claude-sbx` and `codex-sbx` entries under `providers`, and the profile with id `paseo-sbx-terminal` under `terminalProfiles`. They stay enabled, and the plugin no longer maintains the launchers they call (in `bin/`, below). Archive the agents of those providers (in the app, or `paseo archive <id>`), then delete the entries and run `paseo reload`, before you delete the folders. If you ran a version of `main` that retired the old model, they are already off and the profile is gone: delete what is left.
- **The old VMs**, in the old instance: list them with `XDG_STATE_HOME=~/.local/state/paseo-sbx/sbx sbx ls` (named `paseo-<workspace>-<8 hex>`), and remove each one with `XDG_STATE_HOME=~/.local/state/paseo-sbx/sbx sbx rm <name>`, which also removes its sandbox secrets and network rules. Then stop that instance's sandboxd with `XDG_STATE_HOME=~/.local/state/paseo-sbx/sbx sbx daemon stop`.
- **The old model's folders** in `~/.local/state/paseo-sbx`: everything there except `hosts/`, which is the sandbox hosts' own. `cli-auth/` held the additional CLIs' shared sign-ins: sandbox hosts get their agents from kits with keys in sbx instead, so it can go too. The rest: `sbx/` is the old instance, `claude/` the old sandboxes' Claude config folders with their conversations, `homes/` the agents' shared homes, and `sandboxes/`, `catalog/`, `bin/`, `agents/`, `workspaces/`, `locks/`, `run/` and a few JSON files. Delete them once the old VMs are removed and that sandboxd is stopped.
- **GSD Path**: if you used it, its `daemon.json` (`~/.gsd-path/daemon.json`) may still list old sandboxes' session folders under `session_dirs`; `~/.local/state/paseo-sbx/gsd-session-dirs.json` lists the ones the old plugin added. Remove those entries.

**Settings** move to version 8 (version 4 dropped the old model's, version 5 keys network rules and MCP servers by repository, merging the lists of its worktrees, version 6 turns the additional CLIs into the agents new sandbox hosts start with: Claude, plus Codex where it was on, globally or for a repository, version 8 keeps only Kubernetes's master switch and kubeconfig path: see [Kubernetes](#kubernetes)), which keeps the sandbox hosts' settings. The other additional CLIs and where they kept their credential go. The old model's other settings go: routing, resources, mounts, forwarded variables, templates, MCP choices, alerts, GSD Path and **Keep idle agents' VMs running** (hours), which is not converted: the sandbox hosts' keep-alive starts at 30 minutes.

## Troubleshooting

- **"the sandbox instance is not signed in to Docker"**: sign it in from **New sandbox workspace**. Hosts held back start once it is signed in.
- **"the sandbox instance could not be secured"** on a host: the plugin could not apply the instance's settings or check its sign-in at start, so it started no B. The message says why. **Stop** and then **Start** on that host tries again and brings its B back. A new creation also tries again, but does not bring back the B of the hosts already held back; a plugin restart does.
- **"no Paseo CLI install next to …"**: the daemon runs from a runtime without an npm install of `@getpaseo/cli`; see [Requirements](#requirements).
- **"the sandbox instance's state link … is too long"** or **"no runtime folder"**: set `XDG_RUNTIME_DIR` for the daemon to a short folder only your user can write to.
- **"Host gateway needs Recreate"** in a host's **Details**: the host was made before the host front with a plain-HTTP gateway, whose token was an sbx placeholder that sbx 0.55 no longer fills in over plain HTTP. **Recreate** it to give it a host front. A Kubernetes host made before the host front needs nothing: its front takes its key from the old token file at the next Start.
- **Claude in a sandbox answers with "paseo-sbx: …"**: the host front could not reach the gateway (502) or found none in your Claude settings (503); the message says which. "not this sandbox's front key" (401) means the VM's `~/.paseo-sbx-front-key` is gone or was changed there: **Recreate** the host to give it a new key.
- **An agent cannot reach a destination**: look under **Blocked** in the host's **Network** and **Allow** it, or **Test access** to see what sbx decides.
- **A rule shows "not applied: …"**: sbx refused it; the reason follows. Fix or remove it in **Network**.
- **An MCP server shows "needs-auth"**: run the command the **MCP** section shows, in a terminal on this host.
- **A host stays offline in the app after Remove**: the app keeps removed hosts until you remove them there too ([getpaseo/paseo#8862](https://github.com/getpaseo/paseo/issues/8862)).
- **Logs**: the plugin's lines in the daemon log start with `[paseo-sbx]`.

## Limits

- Four agents: Claude Code, Codex, Pi and Google Antigravity, each through an API key or an endpoint of that sandbox (Claude Code can use a Host gateway instead, and Codex a ChatGPT sign-in); no agent signs in inside its VM. Not offered yet: Cursor (its kit would put the real key in the VM), Kiro (it signs in inside the VM), OpenCode (it needs a choice among its seven providers) and GitHub Copilot (its CLI checks its token on `api.github.com`, which needs a `github` binding as well as the `copilot` one). A host keeps the agents (and versions) it was created with until you **Recreate** it, which loses the VM's uncommitted work, B's agents and history, and the host's own secrets. Hosts created before the catalog keep sbx's Claude workload until then.
- The native app shows each agent's initial instead of its logo (its images do not draw SVG).
- Kubernetes runs exec plugins with standard input closed (sign in on this host first), does not serve clusters behind a `proxy-url`, and `kubectl get -w` and `logs -f` stall behind sbx's proxy (see [Kubernetes](#kubernetes)).
- Removed and stopped sandbox hosts stay in the app as offline hosts with a History banner until you remove them there, and a host keeps the label it had when the app first saw it ([getpaseo/paseo#8862](https://github.com/getpaseo/paseo/issues/8862)).
- Each running sandbox host is a VM with its own memory, and its disks are files on this host that grow as it writes: **Remove** gives the space back. **Details** shows what each takes.
- Linux only.
- Not a security boundary against a hostile agent: see the warning at the top.

## Data and downloads

Agents send their prompts and tool results to their provider, to the Host gateway your Claude settings name, or to the endpoint chosen for them, as they do on the host. Requests leave the VM through sbx's proxy on this host, which adds the stored secret; the Host gateway's, and those to an endpoint over plain HTTP or loopback, go on through the sandbox's host front, which adds its token. The plugin sends nothing anywhere else.

Each new set of agents downloads its kits from Docker Hub (the `shell` workload and each agent's mixin) and sbx assembles one image for it, kept in the instance and reused by every host with the same agents; the plugin does not ask first. The Paseo copy the VMs mount is a copy of this daemon's install, made on this host. Inside a VM, agents download what they need within its network rules.

The plugin's sbx instance keeps its Docker sign-in, the secrets you store and MCP servers' tokens and API keys in its own files under `~/.local/state/paseo-sbx/hosts/sbx/config`, private to your user. Values reach sbx over stdin and are never shown again or written anywhere else by the plugin.

## Development

```bash
npm install
npm run typecheck
npm test
```

The tests run the server code against stand-ins for sbx and Paseo's API, and real git in temporary folders.

The agent catalog (`shared/catalog-data.ts`) is generated: to move an agent to a new version, change its tag in `scripts/build-catalog.ts` and run `node scripts/build-catalog.ts <checkout of github.com/docker-hardened-images/catalog at the commit the script names>`, then review the diff (digests, hosts, credential domains, capability digests).
