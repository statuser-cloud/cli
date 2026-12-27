# Statuser CLI

[![npm version](https://img.shields.io/npm/v/@statuser/cli.svg)](https://www.npmjs.com/package/@statuser/cli)
[![CI](https://github.com/statuser-cloud/cli/actions/workflows/ci.yml/badge.svg)](https://github.com/statuser-cloud/cli/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[Русский](README.md) | English

Command-line interface for [Statuser](https://statuser.cloud) — website, API, and server uptime monitoring. Add and configure servers, manage servers and browser scenario checks as code, pause checks during deployments, manage planned maintenance and status page incident reports, and send heartbeats from cron jobs. Runs on top of the [Statuser public API](https://statuser.cloud/api-reference) using API key authentication.

```console
$ statuser scenarios test checks/checkout.spec.ts
Running scenario…
Scenario failed.
Test: checkout flow
Error: expect(locator).toBeVisible() failed
Locator: getByRole('heading', { name: 'My orders' })
Screenshot: https://…/screenshot.png
Video: https://…/video.webm
Trace: https://…/trace.zip
```

## Table of Contents

- [Installation](#installation)
- [Quick Start](#quick-start)
- [Servers](#servers)
- [Servers as Code](#servers-as-code)
- [Scenarios](#scenarios)
- [Deployments & Maintenance Windows](#deployments--maintenance-windows)
- [Heartbeat](#heartbeat)
- [Incidents](#incidents)
- [Status Page Reports](#status-page-reports)
- [Ready-made CI Files](#ready-made-ci-files)
- [Reference](#reference)

## Installation

Via npm (requires Node.js 22.13 or newer):

```bash
npm install -g @statuser/cli
```

The package name is `@statuser/cli`, and the binary command is `statuser`.

In CI, you don't need to install it globally — `npx` is enough:

```bash
npx -y @statuser/cli scenarios deploy
```

Without Node.js — single-command install that downloads the binary from the [latest release](https://github.com/statuser-cloud/cli/releases/latest):

```bash
curl -fsSL https://statuser.cloud/cli/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://statuser.cloud/cli/install.ps1 | iex
```

The installer puts `statuser` into `/usr/local/bin` if writable without sudo, otherwise into `~/.local/bin`, or `%LOCALAPPDATA%\Programs\statuser` on Windows (adding it to the user `PATH`). The archive is verified against `SHA256SUMS` from the same release before installation. Set `STATUSER_VERSION` for a specific version (e.g. `curl … | STATUSER_VERSION=0.1.1 sh`) or `STATUSER_INSTALL_DIR` for a custom target directory.

Via Homebrew on macOS and Linux:

```bash
brew install statuser-cloud/tap/statuser
```

Or manually from the releases page:

```bash
curl -fsSL https://github.com/statuser-cloud/cli/releases/latest/download/statuser-linux-x64.tar.gz | tar -xz
sudo mv statuser /usr/local/bin/
```

Other builds: `linux-arm64`, `macos-arm64`, `macos-x64`, or `statuser-windows-x64.zip`, with checksums in `SHA256SUMS`. On macOS, a binary downloaded via a browser runs after `xattr -d com.apple.quarantine statuser`.

Help text and CLI messages follow the system locale: Russian if `LANG` starts with `ru`, otherwise English. Help for any command: `statuser <command> --help`.

## Quick Start

1. Create an API key in the [Statuser dashboard](https://statuser.cloud/my/account/api-keys): "Account settings → API keys".
2. Save it on your machine:

   ```console
   $ statuser login
   API key (Statuser dashboard → Account settings → API keys):
   Done: you@example.com. Key saved to /home/you/.config/statuser/config.json
   ```

3. List your account servers:

   ```console
   $ statuser servers list
   ID    Name               Protocol  Status  Host                     Project
   1874  Online store       http      online  https://shop.example.com 100000
   2041  Customer login     scenario  online  scenario://2041          100000
   ```

The key file has owner-only permissions. In CI, pass the key via the `STATUSER_API_KEY` environment variable rather than a CLI flag, because command arguments are visible in shell history and process lists.

## Servers

```bash
statuser servers add https://shop.example.com --name "Online store" --project 100000
statuser servers add 203.0.113.10 --name "Gateway"
statuser servers add db.example.com --protocol tcp --port 5432
statuser servers add --protocol heartbeat --name "DB backup" --interval 86400

statuser servers list --project 100000 --protocol http
statuser servers get 101
statuser servers checks 101 --since 7d
statuser servers test-notify 101
statuser servers update 101 --name "Online store (prod)" --host https://shop.example.org
statuser servers delete 101
```

The protocol is inferred from the target: URLs default to HTTP checks, IP addresses to ping. For a bare domain without a scheme, pass `--protocol`. Other settings default to the same values as in the dashboard. If the API rejects creation, the CLI reports it before writing. Without `--project`, the server is added to the oldest project in the account.

- `checks` shows check results for a period (24h by default): status and latency per location.
- `test-notify` sends a test notification to the same channels that would receive a real incident alert.
- `update` with `--name`, `--host`, or `--description` updates a single server.
- `delete` removes a server along with its check history and incidents, so it asks for confirmation first. In non-interactive CI, pass `--yes`.

### Bulk import and bulk actions

```bash
statuser servers import hosts.csv --protocol http --project 100000 --dry-run
statuser servers import tcp-hosts.csv --protocol tcp --port 5432
cat domains.txt | statuser servers import - --protocol dns --dns-types A,AAAA

statuser servers update --project 100000 --interval 60 --regions msk-1,spb-1 --dry-run
statuser servers update --project 100000 --protocol http --ssl --domain
statuser servers update 101 102 --latency-alert 800
statuser servers move 101 102 --to 200000
statuser servers move --project 100000 --to 200000 --dry-run
```

`servers import <file|->` creates up to 100 monitors per `/v1/servers/bulk` request (larger files are automatically split into batches) from CSV, TSV, or line-separated lists (`host`, `port`, and `name` columns plus `#` comments are supported; HTTP URLs and IPs auto-detect the protocol). Duplicates and items exceeding the plan quota are reported per row in stdout and `--json`.

`servers update` supports `--interval`, `--timeout`, `--regions`, `--confirm-delay`, `--ssl` / `--no-ssl`, `--domain` / `--no-domain`, `--blocklist` / `--no-blocklist`, `--latency-alert <ms>` / `--no-latency-alert`. Only changed fields are sent; servers whose protocol doesn't support a flag (such as `--ssl` on ping) are skipped with a note. `servers move` moves monitors to another project `--to <id>` (moved monitors adopt the target project's notification rules and are removed from the old project's status pages). One failed server does not stop the rest; `--json` returns `done`, `skipped`, and `failed`.

## Servers as Code

Project servers can be declared in `statuser.json` under `servers`: HTTP, keyword, ping, TCP, DNS, heartbeat, and LLM checks.

```bash
statuser export --project 100000 -o statuser.json   # export current state
statuser diff                                       # preview what apply would change
statuser apply                                      # converge project to file
```

```json
{
  "project_id": 100000,
  "servers": [
    {
      "id": 1874,
      "name": "Online store",
      "protocol": "http",
      "host": "https://shop.example.com",
      "check_interval": 60,
      "locations": ["msk-1", "spb-1"],
      "is_ssl_check": true,
      "headers": [{ "key": "Authorization", "value": "$SHOP_API_TOKEN" }]
    },
    { "name": "DB backup", "protocol": "heartbeat", "check_interval": 86400 }
  ],
  "scenarios": []
}
```

- Field names match the [Statuser API](https://statuser.cloud/api-reference). A server is matched by `id`, or by `name` within the project when `id` is omitted.
- Because the API never returns secrets, reference them via environment variables: `"http_auth_password": "$SHOP_PASSWORD"`. `statuser export` replaces secret header values with similar references and prints the variable names. Escape a literal value starting with `$` as `$$…`. Hosts, request bodies, and usernames are exported as-is, so review the file before committing.
- `apply` validates the entire file before the first write. If a write stops on an early API rejection or before a connection is established, re-running `apply` continues from where it left off. If a write failed with an unknown outcome (timeout, dropped response, `5xx`), run `statuser diff` before retrying.
- `apply` never deletes servers or changes their protocol. Existing servers not listed in the file are only shown in the plan.

## Scenarios

A scenario is a Playwright test that Statuser runs on a schedule in a real browser: login flows, checkout, or multi-step API chains. With the CLI, tests live alongside your application code and deploy with it.

### Test

`checks/checkout.spec.ts`:

```ts
import { test, expect } from '@playwright/test';

test('checkout flow', async ({ page }) => {
  await page.goto('https://shop.example.com/login');
  await page.getByLabel('Email').fill(process.env.SHOP_LOGIN!);
  await page.getByLabel('Password').fill(process.env.SHOP_PASSWORD!);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'My orders' })).toBeVisible();
});
```

Single file up to 64 KB. Only `@playwright/test` is available; local helper imports are not supported. Always pass credentials through `process.env`.

### Test before deploying

```bash
statuser scenarios test checks/checkout.spec.ts \
  --location msk-1 --env SHOP_LOGIN='$SHOP_LOGIN' --env SHOP_PASSWORD='$SHOP_PASSWORD'
```

No server is created, and check history and incidents are untouched. A `$NAME` value is read from your local environment so secrets stay out of shell history. Links to screenshots, videos, and traces stay valid for one hour.

### Deploy

`statuser.json` in your repository root:

```json
{
  "project_id": 100000,
  "scenarios": [
    {
      "name": "Checkout flow",
      "file": "checks/checkout.spec.ts",
      "interval": 900,
      "timeout": 60,
      "location": "msk-1",
      "env": { "SHOP_LOGIN": "$SHOP_LOGIN", "SHOP_PASSWORD": "$SHOP_PASSWORD" }
    }
  ]
}
```

```console
$ statuser scenarios deploy --dry-run
Plan for project #100000:
  + create "Checkout flow"
  ~ update "Customer login" (#2041): interval
Dry run (--dry-run), nothing was changed.

$ statuser scenarios deploy
```

| Field        | Description                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------- |
| `project_id` | Target project ID (`statuser projects list` prints project IDs)                                         |
| `name`       | Server name in Statuser, used to match scenarios within the project                                     |
| `id`         | Optional; needed when renaming an existing scenario (without it, a new name creates a new server)       |
| `file`       | Path to the test file relative to `statuser.json`                                                       |
| `interval`   | Check interval in seconds: minimum `900` on **Pro** and `600` on **Team**, up to `86400`, and `>= timeout`. Scenario default: `900` |
| `timeout`    | Run timeout in seconds: `15`, `30`, `45`, `60`, or `120`. Default: `30`                                 |
| `location`   | Probe location: `msk-1`, `spb-1`, `ala-1`, `nyc-1`, or `ams-1`. Default: `msk-1`                        |
| `env`        | Scenario environment variables (uppercase keys; `$NAME` reads the variable from the CI environment)      |

- The entire config is validated before any write: an error in the fifth scenario won't leave the first four partially deployed.
- `env` sets the complete variable map: keys removed from the file are deleted on the server. If `env` is omitted, existing server variables stay untouched.
- Project scenarios omitted from `statuser.json` are not deleted — they are only listed in the plan.
- Scenario count, minimum interval, and maximum timeout depend on your plan.

### Run after deploying

```bash
statuser scenarios run 2041
```

Triggers the saved scenario immediately with the same effects as a scheduled check: results are recorded in history and failures open an incident. The API never returns secret variable values; the CLI masks values matching local environment variables and warns about the rest.

Exit codes for `scenarios test` and `scenarios run`: `0` passed, `4` failed, `1` sandbox or API error.

## Deployments & Maintenance Windows

Pausing checks prevents false alerts during deploys, while planned maintenance notices inform customers about expected downtime.

### Pause checks during deploy

If a service returns errors while restarting, checks would trigger false alerts. Pause them before deploy and resume afterwards:

```bash
statuser servers pause --project 100000 --json > paused.json

# … deploy …

statuser servers resume --from paused.json
```

`resume --from` only resumes servers that were paused by that `pause` step — servers that were already paused stay paused.

### Planned maintenance on a status page

When downtime affects customers (for example, a database migration or a 30-minute upgrade), publish planned maintenance: it appears on the status page and notifies subscribers by email.

Schedule in advance:

```bash
statuser maintenance schedule --page 12 --all-servers --at "$MAINTENANCE_AT" --for 1h \
  --title "Database migration" --description "The store will be unavailable for up to 30 minutes"
statuser maintenance list --page 12
statuser maintenance delete 77 --page 12
```

`--at` must be a future ISO 8601 timestamp, e.g. `2027-01-20T03:00+03:00`.

Start and end when work happens right now:

```bash
statuser maintenance start --page 12 --all-servers \
  --title "Database migration" --description "The store will be unavailable for up to 30 minutes" \
  --for 30m --json > maintenance.json

# … work …

statuser maintenance end --page 12 "$(jq .id maintenance.json)" --message "Maintenance completed"
```

- `--servers 101,102` selects specific status page servers; `--all-servers` selects all. `--for` sets duration (`30m`, `2h`, `1h30m`). `--at` schedules a future start time.
- `--silence-alerts` on `maintenance start` and `maintenance schedule` automatically creates a linked maintenance window in the project so alerts are suppressed and status page uptime isn't affected. Without it, status page maintenance does not mute alerts.
- `maintenance end` without `--message` only adjusts the end time. With `--message`, a timeline update is posted and subscribers are notified. Re-running `end` is idempotent and won't duplicate the message.

### Maintenance windows (suppress alerts without a status page)

To suppress incident notifications during deployments, nightly backups, or scheduled work without publishing to a status page, use `maintenance-windows`:

```bash
# One-off window starting now for 30 minutes
statuser maintenance-windows start --all-servers --project 100000 --title "Release rollout" --for 30m

# Recurring window (every Sunday 03:00–05:00 MSK)
statuser maintenance-windows create --servers 101,102 --title "Nightly backup" \
  --starts-at 2026-12-13T03:00+03:00 --for 2h --timezone Europe/Moscow \
  --freq weekly --weekdays 7

# List, inspect, update, end early, and delete
statuser maintenance-windows list --state upcoming
statuser maintenance-windows get 100012
statuser maintenance-windows update 100012 --title "Nightly DB backup"
statuser maintenance-windows end 100012
statuser maintenance-windows delete 100012 --yes
```

Checks still run and incidents are recorded during a window, while notifications are held until the window ends (if the server is still down when the window ends, the alert is sent immediately).

## Heartbeat

```bash
STATUSER_HEARTBEAT_TOKEN=… statuser run -- ./backup.sh
```

If the command exits with code `0`, Statuser records an "ok" ping; any non-zero code sends a failure ping and opens an incident immediately (automatically passing the exit code or signal as the failure reason, without capturing the command output). `statuser run` exits with the child command's exact exit code: if the ping itself fails due to a network issue, a successful backup is not turned into a failed step. If the child process is killed by a signal, the exit code is `128 + signal`, following standard shell conventions.

Crontab example:

```cron
0 3 * * * STATUSER_HEARTBEAT_TOKEN=… /usr/local/bin/statuser run -- /opt/scripts/backup.sh
```

Cron uses a minimal `PATH`, so specify the full path to `statuser` (check with `which statuser`).

- The token is the final path segment of the heartbeat server URL: `https://hb.statuser.cloud/<token>`. No API key is needed on the host running cron. Pass the token via an environment variable rather than `--heartbeat`, so it isn't exposed in process listings.
- If an API key is already configured on the machine, you can pass the server ID instead of copying the token: `statuser run --server 101 -- ./backup.sh`.
- Until the first ping arrives, Statuser does not track missed runs. Set the server interval and grace period with headroom for the longest run.
- Standalone ping without wrapping a command: `statuser heartbeat ping "$TOKEN"` (add `--fail` for a failure ping, and optionally `--error "pg_dump timeout"` to record a reason). Do not pass secrets in `--error`: command arguments are visible in the process list and the value is stored by Statuser.
- Ready-to-use PostgreSQL, MySQL, and MS SQL backup scripts, generic cron wrappers, and systemd timer templates live in [statuser-cloud/examples](https://github.com/statuser-cloud/examples).

## Incidents

```bash
statuser incidents list --open
statuser incidents list --since 7d --project 100000
statuser incidents get 5021
statuser incidents ai 5021                      # Statuser AI analysis
statuser incidents pdf 5021 -o incident-5021.pdf
statuser incidents comment 5021 -m "Deployed fix"
statuser incidents delete 5021
```

`--since` and `--until` filter by incident start time (`24h`, `7d`, or a date). Diagnostics and Statuser AI summaries are available on paid plans. PDF files are written with owner-only permissions; existing files are overwritten only with `--force`. `delete` asks for confirmation, same as deleting servers.

## Status Page Reports

Public incident reports appear on your status page and notify subscribers by email.

```bash
statuser reports create --page 12 --all-servers --status degraded \
  --title "Slow payments" --message "Investigating elevated payment latency"
statuser reports update 88 --page 12 --message "Root cause found, deploying fix"
statuser reports resolve 88 --page 12 --message "Payments are back to normal"
statuser reports list --page 12
```

`--message` is required in every command because it is delivered to subscribers in the status page's language. `resolve` on an already-resolved report sends nothing, so CI steps can safely be re-run.

## Ready-made CI Files

Copy these snippets into your repository and update the project ID and secret names. (More examples in [statuser-cloud/examples](https://github.com/statuser-cloud/examples).)

### GitHub Actions

Test and deploy Playwright scenarios when tests change:

```yaml
name: Statuser Scenarios
on:
  push:
    branches: [main]
    paths: ['checks/**', 'statuser.json']

jobs:
  deploy:
    runs-on: ubuntu-latest
    env:
      STATUSER_API_KEY: ${{ secrets.STATUSER_API_KEY }}
      SHOP_LOGIN: ${{ secrets.SHOP_LOGIN }}
      SHOP_PASSWORD: ${{ secrets.SHOP_PASSWORD }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Run scenario tests from statuser.json
        run: |
          node -e '
            const fs = require("fs");
            const { execFileSync } = require("child_process");
            const cfg = JSON.parse(fs.readFileSync("statuser.json", "utf8"));
            for (const s of cfg.scenarios || []) {
              const args = ["-y", "@statuser/cli", "scenarios", "test", s.file];
              if (s.location) args.push("--location", s.location);
              if (s.timeout) args.push("--timeout", String(s.timeout));
              for (const [k, v] of Object.entries(s.env || {})) args.push("--env", `${k}=${v}`);
              execFileSync("npx", args, { stdio: "inherit" });
            }
          '
      - name: Deploy
        run: npx -y @statuser/cli scenarios deploy
```

### GitLab CI

Time-bounded maintenance window around deployment (`resource_group` serializes concurrent deploys to the same project, and `--for 30m` ensures alerts resume automatically even on runner loss or job timeout):

```yaml
deploy:
  image: node:22
  resource_group: statuser-deploy
  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  variables:
    STATUSER_PROJECT: '100000'
  before_script:
    - npx -y @statuser/cli maintenance-windows start --all-servers --project "$STATUSER_PROJECT" --title "Deploy $CI_COMMIT_SHORT_SHA" --for 30m --json > maintenance.json
  script:
    - ./deploy.sh
  after_script:
    - |
      if [ -s maintenance.json ]; then
        WINDOW_ID="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync("maintenance.json", "utf8")).id))')"
        npx -y @statuser/cli maintenance-windows end "$WINDOW_ID"
      fi
```

Store `STATUSER_API_KEY` as a protected and masked CI/CD variable in GitLab project settings and set `--for` to cover your maximum deploy duration.

## Reference

### Shell completion

`statuser completion` prints an autocompletion script for commands, flags, and flag values:

```bash
statuser completion bash > ~/.local/share/bash-completion/completions/statuser
statuser completion zsh > "${fpath[1]}/_statuser"
statuser completion fish > ~/.config/fish/completions/statuser.fish
```

Homebrew installs shell completions automatically along with the CLI.

### Other commands

```bash
statuser projects list
statuser pages list
statuser api /v1/servers/101 -X PATCH -F check_interval=120
statuser whoami
statuser logout
```

`projects list` and `pages list` return IDs for `--project` and `--page`.

`statuser api` calls any [Statuser API](https://statuser.cloud/api-reference) endpoint, similar to `gh api`. `-F` sends fields in query parameters for GET/DELETE or JSON body for other methods (parsing JSON types like `-F on=true`), while `-f` always sends a string. Send a full JSON body with `--input file.json` or `--input -` from stdin.

With `--json`, any command prints machine-readable JSON to `stdout` while progress and diagnostics go to `stderr`. `--debug` logs requests with keys and tokens redacted.

### Environment variables

| Variable                   | Description                                           |
| -------------------------- | ----------------------------------------------------- |
| `STATUSER_API_KEY`         | API key (takes precedence over `statuser login`)      |
| `STATUSER_HEARTBEAT_TOKEN` | Heartbeat token for `statuser run` and `heartbeat ping` |
| `STATUSER_API_URL`         | API base URL (default: `https://api.statuser.cloud`)  |
| `LANG`, `LC_ALL`           | Output language (`ru…` for Russian, otherwise English) |

### Exit codes

| Code | Meaning                                                |
| ---- | ------------------------------------------------------ |
| `0`  | Success                                                |
| `1`  | API error, network error, or scenario sandbox failure  |
| `2`  | Invalid arguments or configuration file                |
| `3`  | Missing or rejected API key                            |
| `4`  | Scenario check failed (`scenarios test`, `scenarios run`) |

### How it works

- **Scenarios run in Statuser's isolated sandbox** in the chosen probe region, matching scheduled runs — so `scenarios test` reflects what monitoring actually sees, not your local office network.
- **Keys are sent only to the configured API origin.** The CLI never follows redirects and refuses to reuse a key stored for another API URL.
- **The CLI never deletes resources implicitly.** `apply` and `deploy` only report extra servers; deletions require an explicit `delete` command with confirmation.
- **Retries happen only when a request never left the client.** Connection setup failures retry twice; `429` responses respect `Retry-After`. If a write may have reached the server (`timeout`, `5xx`, dropped connection), `apply` and `deploy` stop and report an unknown outcome; run `statuser diff` before retrying.

## See Also

- [Statuser MCP Server](https://github.com/statuser-cloud/mcp) — the same Statuser API for AI clients (Claude Code, Cursor, VS Code, Windsurf)
- [Statuser Examples](https://github.com/statuser-cloud/examples) — ready-to-use PostgreSQL/MySQL/MS SQL backup scripts, cron wrappers, systemd timers, and CI/CD templates
- [Statuser Documentation](https://statuser.cloud/docs) and [API Reference](https://statuser.cloud/api-reference)

## Feedback

Bug reports and feature requests: [issues](https://github.com/statuser-cloud/cli/issues). For security vulnerabilities, please report privately — see [SECURITY.md](SECURITY.md).

General API questions: [Statuser API Reference](https://statuser.cloud/api-reference) or [info@statuser.cloud](mailto:info@statuser.cloud).

## License

MIT — see [LICENSE](LICENSE).
