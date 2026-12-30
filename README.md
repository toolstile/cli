# toolstile

Check the MCP server configs your AI agents use, in one command:

```sh
npx toolstile audit
```

It reads the configs of Claude Code, Claude Desktop, Cursor, Codex, VS Code,
Windsurf, Devin Desktop, Gemini CLI, Cline, Grok Build, OpenCode, Kiro and
Antigravity and grades them for:

| Check | Severity |
| --- | --- |
| API keys, tokens and passwords written into config files: `env`, headers, arguments, URL parameters and paths, and `${VAR:-default}` values | high |
| Remote servers reached over plain `http://`, also through `mcp-remote` | high |
| Docker or Podman containers run with `--privileged`, the Docker or Podman socket or host networking (`--network host`) | high |
| The same credential pasted into several clients' configs | medium |
| Config files holding secrets that other accounts can reach (file and folder permissions) | medium |
| `npx`, `uvx` and `docker` servers that run whatever version is newest | medium |
| Filesystem servers that can read your whole home folder or disk | medium |
| Permission rules that approve every tool of a server without asking | medium |
| Tools on a client's auto-approve list | low |

It also lists servers set up separately in several clients. That is context, not
scored: remote servers need an entry per client.

```text
toolstile audit · local MCP config check · nothing leaves this machine

  Grade C  71/100   2 high · 1 medium
  10 MCP servers in 4 files from Claude Code, Cursor, Codex

HIGH  Plaintext secrets (2)
  Anything that can read these files can use the credentials, including
  backups, dotfile syncs and other tools.

  • github (Cursor)  GitHub token
    ~/.cursor/mcp.json  mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN
  • linear (Claude Code)  authorization header
    ~/.claude.json  mcpServers.linear.headers.Authorization

  Fix Move them into environment variables, or use the server's OAuth sign-in.
      Rotate any secret in a file that was shared or synced.
…
Fix them: npx toolstile audit --fix (shows every change; you pick which to apply)
```

## Fix what it finds

```sh
npx toolstile audit --fix
```

lists every change it can make, as a diff with secret values hidden, then lets
you pick which to apply (space toggles, enter applies):

```text
  1.  HIGH   github (Cursor): move secret to $TOOLSTILE_MCP_GITHUB_GITHUB_PERSONAL_ACCESS_TOKEN
             ~/.cursor/mcp.json  mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN
             - "••••"
             + "${env:TOOLSTILE_MCP_GITHUB_GITHUB_PERSONAL_ACCESS_TOKEN}"
  2.  MEDIUM linear (Claude Code): pin linear-mcp to 1.4.2
             ~/.claude.json  mcpServers.linear.args[1]
             - "linear-mcp"
             + "linear-mcp@1.4.2"
```

| Finding | What `--fix` does |
| --- | --- |
| Plaintext secret in `env` or a header | Replaces the value with a variable reference in the client's own syntax (`${NAME}` for Claude Code, Gemini CLI, Grok Build and Kiro, `${env:NAME}` for Cursor, VS Code and Windsurf, `{env:NAME}` for OpenCode, `bearer_token_env_var` / `env_http_headers` for Codex). Kiro asks you to approve each variable the first time it reads one. The value goes into `~/.config/toolstile/secrets.env` (mode 600), and one line in your shell profile (`~/.zshrc`, `~/.bash_profile` or `~/.bashrc`, `~/.profile`, or fish's `conf.d`) loads it. The variable is named after the server and the key, such as `TOOLSTILE_MCP_PG_DATABASE_URL`, so no other tool picks it up as its own setting; the server still gets the value as `DATABASE_URL`. A secret shared by several clients becomes one variable. |
| Config file with secrets readable by other accounts | `chmod 600` |
| Unpinned npm or PyPI package | Pins the version that is current now, looked up on npm or PyPI |
| Rule that approves a whole server, or `enableAllProjectMcpServers` | Removes it. These start unselected, since the agent then asks before each tool. |

Everything else (secrets in arguments, URLs or `${VAR:-default}` values, Codex
`env` values, because Codex cannot pass a variable on under another name, Claude
Desktop and Cline, which cannot read variables, Antigravity, which documents no variable references,
Devin Desktop, Windows, `http://` servers, containers with host-level access,
Docker images, broad filesystem roots and auto-approve lists) is listed with what to change by hand.

Each edited file is checked before it is written: it must parse to exactly the
planned result, or it is left alone. So is a file that is not valid UTF-8; when
that is your shell profile or `secrets.env`, no secret is moved. JSON files keep their comments and layout;
a Codex server's table is rewritten in place. The original files are copied to
`~/.config/toolstile/backups/` first. They still hold the old secrets, so delete
them once your agents work. After moving secrets, open a new terminal and restart
your agents so they start with the variables, and rotate any secret that sat in a
shared or synced file.

Releases up to 0.10.0 saved secrets under the key's own name, such as
`DATABASE_URL`, which other tools may read too. Those setups keep working and
`--fix` does not change them. It lists each older name still in `secrets.env`, the
agents that use it and the name to change it to.

`--dry-run` only shows the changes; `--yes` (or `-y`) applies the ones that start
selected without asking.

## The audit only reads

- Reads config files on your machine. Writes nothing unless you ask for a card,
  or run `--fix` and confirm the changes.
- Makes no network requests and collects no telemetry. (`--fix` looks up the
  current version of the unpinned packages it offers to pin on npm or PyPI. Only
  the separate `auth` and `mcp` commands below talk to Toolstile, and only when
  you run them.)
- Never prints, stores or sends secret values. Findings name the file and key,
  for example `mcpServers.github.env.GITHUB_TOKEN`, and the kind of secret.
- Never quotes a config file: one that cannot be read or parsed is listed with a
  reason and position only, for example `invalid TOML at line 3, column 12`.
- Plain TypeScript with two runtime dependencies
  ([smol-toml](https://github.com/squirrelchat/smol-toml), for Codex's TOML
  config, and [jsonc-parser](https://github.com/microsoft/node-jsonc-parser), so
  `--fix` keeps comments and layout in JSON files) and an optional one ([resvg-js](https://github.com/thx/resvg-js), only
  to render `--card` as PNG). Read it before you run it.

## Options

```text
--fix               Suggest fixes and apply the ones you select
-y, --yes           With --fix: apply the fixes that start selected, without asking
--dry-run           With --fix: only show the changes
--json              Print results as JSON
--card [file]       Write a shareable grade card (default toolstile-audit.png;
                    use a .svg name for SVG). Contains only the grade and counts.
--redact            Hide your home folder and project paths, for posting the output
--project <dir>     Also scan project configs in <dir> (default: current directory)
--no-project        Scan only user-level configs
--fail-on <level>   Exit with code 1 if any finding is at or above high, medium or low
```

`--fail-on high` makes it usable in CI or a pre-commit hook for repositories that
check in `.mcp.json`, `.cursor/mcp.json` or `.vscode/mcp.json`.

Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | The audit ran, and no finding reached the `--fail-on` level (or `--fail-on` was not set) |
| 1 | A finding is at or above the `--fail-on` level |
| 2 | Invalid options, or the audit itself failed |

## Scoring

Each distinct problem has a weight: 10 for a leaked secret, plain-http remote or
privileged container; 4 for readable secret files, unpinned packages, broad
filesystem access and whole-server auto-approval; 2 for each copied secret; 1 for
auto-approved tools. A secret pasted into several files counts as one leak. The
score is `100 / (1 + weight / 50)`: one leaked secret scores 83 (B), four score
about 56 (D). Grades: A 90+, B 75+, C 60+, D 40+, F below 40.

## Share your grade

```sh
npx toolstile audit --card
```

writes a 1200×630 image with your grade and counts (no server names, paths or
values) and prints a ready-to-post link. To post the text report instead, add
`--redact` so it shows `~` and `<project>` in place of your folders.

## Files it reads

| Client | User config | Project config |
| --- | --- | --- |
| Claude Code | `~/.claude.json`, `~/.claude/settings.json` | `.mcp.json`, `.claude/settings*.json` |
| Claude Desktop | `claude_desktop_config.json` in the app's config folder | |
| Cursor | `~/.cursor/mcp.json` | `.cursor/mcp.json` |
| Codex | `$CODEX_HOME/config.toml` (default `~/.codex`) | `.codex/config.toml` |
| VS Code | user `settings.json` and `mcp.json` | `.vscode/mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | |
| Devin Desktop | `~/.config/devin/mcp_config.json` (`%APPDATA%\devin` on Windows) | `.devin/mcp_config.json`, `.devin/mcp_config.local.json` |
| Gemini CLI | `~/.gemini/settings.json` | `.gemini/settings.json` |
| Cline | `cline_mcp_settings.json` in VS Code or Cursor storage | |
| Grok Build | `~/.grok/config.toml` | `.grok/config.toml` |
| OpenCode | `opencode.json` or `opencode.jsonc` in `$XDG_CONFIG_HOME/opencode` (default `~/.config/opencode`) | `opencode.json(c)`, `.opencode/opencode.json(c)` |
| Kiro | `~/.kiro/settings/mcp.json` | `.kiro/settings/mcp.json` |
| Antigravity | `~/.gemini/config/mcp_config.json` (and `~/.gemini/antigravity/mcp_config.json` from releases before 2.0) | `.agents/mcp_config.json` |

## Connect your agents to Toolstile

If you use [Toolstile](https://www.toolstile.com)
([free account](https://app.toolstile.com/auth/sign-up)), the CLI can also sign in
and set up the agents on a machine for you, in one command:

```sh
npx toolstile mcp setup --enable claude-code
```

If the machine is not signed in yet, `mcp setup` first prints a link and a code.
Open the link on any device with a browser (your laptop or phone) and sign in.
The page fills in the code and this machine's name; edit the name if you like,
check the code matches and approve. A machine that signed in before keeps the
name it has in the dashboard, even when its hostname has changed. Setup then
carries on by itself. The machine appears under that name in the Toolstile
dashboard. Nothing has to reach the machine you are signing in, so it works over
SSH, in containers and on servers without a browser.

`npx toolstile auth login` runs only the sign-in, the same way. Setup also signs
in again when the saved sign-in has expired, or when it targets a server this
machine is not signed in to yet.

`mcp setup` lists the agents it finds (Claude Code, Claude Desktop, Cursor,
Codex, VS Code, Windsurf, Devin Desktop, Gemini CLI, Cline, Grok Build, OpenCode,
Kiro, Antigravity) and lets you turn each one on or
off. Run it again any time to change the selection. Setup only turns off agents
you untick or name with `--disable`. An agent that uses another workspace or
server is listed with that place and unticked: tick it to move it here, or leave
it alone. Each enabled agent appears
under this machine in the Toolstile dashboard with its own access, so you can
grant, limit or revoke it there; then choose which MCP servers it can use.

```text
Which agents on this machine should use Toolstile?
› ◉ Claude Code  ~/.claude.json
  ○ Cursor  ~/.cursor/mcp.json
  ◉ Codex  ~/.codex/config.toml
↑/↓ move · space toggle · a all · enter save · esc cancel
```

Without a terminal, pass the choice as flags:
`npx toolstile mcp setup --enable claude-code,codex --disable cursor`.
Agents you do not name stay as they are.

How it stays out of your configs: an enabled agent's config gets a `toolstile`
server that runs `npx -y toolstile@<version> mcp proxy --agent <agent>`. The proxy
relays the agent's MCP messages to Toolstile using that agent's own token, which
lives only in the CLI's credentials file (`~/.config/toolstile/credentials.json`,
readable by you alone; `%APPDATA%\toolstile` on Windows). No token is written
into the agent's config, so `toolstile audit` has nothing to flag. JSON configs
with comments are not rewritten, and neither is a config that is not valid UTF-8;
setup prints the entry to add yourself. In the
`config.toml` of Codex and Grok Build only the `toolstile` server changes: setup
checks the edited file before it writes it, refuses if anything else would
change, and first copies the original to `~/.config/toolstile/backups/`, readable
by you alone.

The CLI keeps the credentials file, `--fix`'s `secrets.env` and config backups in one
folder: `$TOOLSTILE_CONFIG_DIR` when set, otherwise `%APPDATA%\toolstile` on
Windows and `$XDG_CONFIG_HOME/toolstile` (default `~/.config/toolstile`)
elsewhere.

`npx toolstile auth logout` ends the CLI's sign-in to the current server. Agents
you enabled keep working until you turn them off with `mcp setup` or delete the
device in the dashboard.

### Cloud, self-hosted or local

The `auth` and `mcp` commands work with three kinds of Toolstile server:

| Server | How to pick it |
| --- | --- |
| Toolstile Cloud, `https://app.toolstile.com` | The default |
| A self-hosted server | `--server https://toolstile.example.com` |
| The self-hosted server on this machine | `--local` |

`--local` uses the `origin` from the server's `instance.json`, in
`$TOOLSTILE_DATA_DIR` (default `~/.local/share/toolstile`), or
`http://127.0.0.1:4310` when there is none. The CLI reads only that field; the
file's keys are never printed or copied. Plain `http://` works only for
`localhost`, `127.0.0.0/8` and `[::1]`; every other server must use `https://`.

The CLI keeps one sign-in per server. The last server you signed in to is the
current one. Each command uses `--server` or `--local` when given, then the
`TOOLSTILE_SERVER` environment variable (`TOOLSTILE_URL` also works), then the
current server.

```sh
npx toolstile auth login --local          # sign in to the server on this machine
npx toolstile mcp setup --enable codex    # set up Codex there, the current server now
npx toolstile auth status                 # every saved sign-in; * marks the current one
npx toolstile whoami --server https://app.toolstile.com
npx toolstile auth logout --all           # sign out everywhere
```

A self-hosted server has no workspaces, so setup does not ask for one and
`--workspace` is refused. Each agent uses one server, and agents on one machine
can use different servers: setup on one server leaves agents that use another
alone. Turning on an agent that uses another server moves it, so setup asks
first; without a terminal, add `--switch`. Its access on the old server is
removed when this machine is still signed in there. Moving an agent to another
workspace works the same way: ticking it in the list asks first, and naming it
with `--enable` moves it.

An agent's token is only ever sent to the server that issued it. `mcp proxy`
ignores `--server`, `--local` and `TOOLSTILE_SERVER`, and never follows a
redirect.

| Option | Command | Meaning |
| --- | --- | --- |
| `--server <url>` | `auth login`, `auth logout`, `whoami`, `mcp setup` | Use this server (default: `TOOLSTILE_SERVER`, else the current one) |
| `--local` | `auth login`, `auth logout`, `whoami`, `mcp setup` | Use the self-hosted server on this machine |
| `--all` | `auth logout` | Sign out of every server |
| `--json` | `auth status`, `whoami` | Print JSON |
| `--no-browser` | `auth login`, `mcp setup` | Do not try to open a browser on this machine |
| `--enable <agents>` | `mcp setup` | Turn these on without prompting (comma-separated) |
| `--disable <agents>` | `mcp setup` | Turn these off without prompting. Agents named in neither option stay as they are |
| `--switch` | `mcp setup` | Move agents that use another server or workspace to this one without asking |
| `--workspace <slug>` | `mcp setup` | Toolstile Cloud workspace the agents use (default: the last one, or personal) |
| `--device-name <name>` | `mcp setup` | Name for this machine in the dashboard (default: the name it already has, or its hostname) |

## Run Toolstile on your machine

Toolstile's open-source server runs as one executable with its own embedded
database: no Docker, database server or Node.js setup. The CLI downloads it,
checks it against its published SHA-256 checksum and starts it:

```sh
npx toolstile server start
```

The server runs in the background at `http://127.0.0.1:4310` and keeps running
after you close the terminal. On a new instance `start` also prints a one-time
setup link (it works once and expires after 15 minutes; each start prints a new
one until an account exists). Open it, create your account and follow the guided
setup. Stop the server with:

```sh
npx toolstile server stop
```

Connect Claude Code to your own server with:

```sh
claude mcp add --transport http toolstile http://127.0.0.1:4310/mcp
```

| Command | What it does |
| --- | --- |
| `server start [--email <you@example.com>]` | Installs on first use and initializes a new instance, then starts the server in the background and waits until it answers. `--email` prints an invitation link for that address instead, for instances other people reach over the network |
| `server start --foreground` | Runs the server in the terminal until Ctrl-C, for systemd, launchd, containers and debugging |
| `server stop` | Shuts the server down and waits until it has exited |
| `server install [--edge \| --release <tag>] [--from <file>]` | Installs the latest release, the edge build of the newest main, a named release or a file you built |
| `server upgrade` | Refuses while the server runs; backs up the instance, then installs the latest release and keeps the previous executable |
| `server uninstall` | Removes the executable; your data and backups stay |
| `server reset-password <you@example.com>` | Sets a new password for an account that cannot sign in. Run `server stop` first. It asks for the password in the terminal, signs out every browser and removes the account's recovery codes and other sign-in methods, such as Google or GitHub. Agents stay connected unless you choose to disconnect them. Needs a server version after 0.5.0; `server version` shows yours |
| `server bootstrap`, `operator`, `backup`, `restore`, `version` | Run the server's own commands |

Builds exist for macOS on Apple silicon and Linux (x64 and arm64). The executable
lives in `~/.local/share/toolstile-server` (`$TOOLSTILE_SERVER_HOME`), its data in
`~/.local/share/toolstile` (`--data-dir` or `$TOOLSTILE_DATA_DIR`). For an instance
in another folder, give `stop` the same `--data-dir` as `start`.

A server in the background writes its output to `server.log` in the data folder,
which only you can read. Each start begins a new log and keeps the one before it
as `server.log.previous`.

## Use it from code

```ts
import { audit } from "toolstile";

const { grade, findings } = audit();
```

## About

Built by [Akshit Kr Nagpal](https://akshit.io) as part of
[Toolstile](https://www.toolstile.com), an MCP gateway that keeps upstream
credentials off your machines and lets you choose which tools each agent can use.
The audit works on its own and does not require a Toolstile account. To connect
your MCP servers once and choose what each agent can use,
[create a free Toolstile account](https://app.toolstile.com/auth/sign-up).

Questions and reports: support@toolstile.com.

## Development

Development requires [Vite+](https://viteplus.dev) (`vp`). It picks Node.js from
`.node-version` and pnpm from `packageManager`; run every command through it:

```sh
vp install
vp run typecheck
vp run test    # builds dist, then runs the tests with vp test
vp run build
```

Development needs Node.js 22.18+, 24.11+ or 26+. The published CLI still runs on
Node.js 18 and later.

## Releases

The npm package is published by [GitHub Actions](.github/workflows/publish.yml)
with npm trusted publishing and provenance, so each release links back to the
commit and workflow that built it. No npm token is stored anywhere.

Every merge to main publishes an edge build, `<version>-edge.<short sha>`, under
the npm `edge` tag: try it with `npx toolstile@edge`. Tagging `v<version>` on main
publishes the stable release under `latest`, which plain `npx toolstile` uses.

## License

[MIT](LICENSE)
