# Design: prism-cli as one local tool with three jobs

> **Historical design document.** It records what was proposed and why. For shipped behavior see the [User Guide](../USER_GUIDE.md#using-prism-locally), the [command reference](CLI-REFERENCE.md) and the [prism-cli Overview](PRISM-CLI-OVERVIEW.md), which also holds the decisions and status that used to be in `PRISM-CLI-STATUS.md`.
>
> Status when written: draft for review; everything except `enable codewatch` was a proposal. All of it has since shipped except `install transformation-center` (blocked) and `security design-review` (dropped).
> Source: the roadmap slide "prism-cli: one tool, three jobs".

## Summary

prism-cli today is a set of installer groups (`bootstrapper`, `workshop`, `securityagent`, `bedrock-protection`, `assessment`, `git`, `parse-code-tool`). The roadmap reorganises the developer-facing surface around three jobs:

| Job | Commands | Needs AWS? |
|---|---|---|
| **Observe** | `version`, `enable codewatch`, `enable codeburn`, `enable security`, `dashboard`, `export otel --endpoint`, `install transformation-center` | No, except `install transformation-center` (open) |
| **Secure** (AWS Continuum / Security Agent) | `security design-review`, `security threat-model`, `security code-review`, `security pentest`, `security findings` | Yes |
| **Advise** (AWS account) | `aws connect` (read-only), `aws check`, `aws recommend` | Yes, read-only |

The existing groups stay. New top-level groups (`enable`, `security`, `aws`, plus the single commands `version`, `dashboard`, `export`, `install`) are added next to them, and old commands that move become aliases that print a deprecation line and call the new code.

## Settled decisions

These were agreed with the user before this doc was written.

1. **Commit trailers and the token tracker are retired.** The `prepare-commit-msg` hook installed by `bootstrapper install-git-hooks` (AI-Origin trailers plus token/cost limits) is obsolete. `enable codewatch` replaces it and removes it when found.
2. **Usage tracking is codeburn.** codeburn already ships a local web UI (`codeburn web`) and JSON export (`codeburn export`). PRISM does not rebuild either.
3. **`codewatch` is the local git-hook gate.** It is the blocking gitleaks `pre-commit` plus the report-only reviewer `pre-push` (originally built as `enable security`). It is unrelated to the npm package named `codewatch`.
4. **`prism-cli dashboard`** is a local web UI:
   - bound to `127.0.0.1` only, on a random port, with a one-time token in the URL;
   - opens the browser; reads local files only, so the panels below need no AWS credentials;
   - a static single-page app bundled in the CLI, following the `assessment/web.ts` pattern (Node `http` server, HTML built in TypeScript, random session token);
   - `--json` prints the same data instead of serving it;
   - finds repos on its own: it scans the home directory (3 levels) for every git repo, wherever it is run from, and lists the current repo first.
5. **`enable codewatch`** installs those hooks (spec and implementation below).
6. **`enable security` is the Security Agent setup.** It is not an alias for codewatch. It replaces `securityagent setup` with a scoped, confirmed, idempotent version; see [`enable security`](#enable-security-built) and [its implementation](#enable-security-implementation).

## How the new commands fit the CLI

Commands are auto-registered: each folder under `cli/src/commands/<group>/` is a command group and each file in it a subcommand (`cli/src/index.ts`). That gives `prism-cli <group> <command>` for free, which fits `enable codewatch`, `security pentest` and `aws check`.

Single-word top-level commands (`version`, `dashboard`) and commands with a positional object (`export otel`, `install transformation-center`) do not fit the two-level layout as cleanly:

- `export otel` and `install transformation-center` are two-level already (`export/otel.ts`, `install/transformation-center.ts`).
- `version` and `dashboard` need a small extension to `index.ts`: a `commands/_top/` folder whose files register as top-level commands (built on `feat/dashboard`: files in `_top/` attach to `program` directly; everything else is unchanged). `--version` keeps working; `version` adds more detail (CLI version, installed hooks, codeburn version, reviewer tool).

Proposed layout:

```
commands/
  _top/        version.ts, dashboard.ts          (new: top-level commands)
  enable/      codewatch.ts (built), codeburn.ts, security.ts (built: Security Agent setup)
  export/      otel.ts
  install/     transformation-center.ts
  security/    design-review.ts, threat-model.ts, code-review.ts, pentest.ts, findings.ts
  aws/         connect.ts, check.ts, recommend.ts
  codewatch/   pre-commit.ts, pre-push.ts (built; hook entry points called by the installed hooks)
  bootstrapper/, workshop/, securityagent/, bedrock-protection/, assessment/, parse-code-tool/  (unchanged)
```

Shared logic moves out of command files into `cli/src/<area>/` modules (as done for `cli/src/codewatch/`), so an old command and its new alias call the same function instead of duplicating it.

### Keeping old commands working

An old command that moves keeps its file and becomes a thin alias:

1. print one `⚠ "<old>" is deprecated; use "<new>"` line on stderr;
2. accept its old flags (retired flags are accepted and ignored with a note, so pinned scripts do not fail on an unknown option);
3. call the new implementation.

Aliases stay for at least one minor release after the new command ships, and their descriptions start with `[deprecated]` so `--help` shows the new name.

| Old | New | Status |
|---|---|---|
| `bootstrapper install-git-hooks` | `enable codewatch` | **Done:** deprecated alias. Old trailer flags are ignored. |
| `securityagent setup` | `enable security` | **Done:** deprecated alias with the same flags. It now asks before deploying (`--yes` for unattended runs). |
| `git commit-trailers` | (none) | Kept, marked `[deprecated]`, because already-installed `prepare-commit-msg` hooks call it. Remove after one release. |
| `bootstrapper setup-otel-sync` | `enable codeburn` | **Done:** deprecated alias with the same flags. |
| `workshop perform-pen-test` | `security pentest` (workshop target only) | Proposed alias |
| `bedrock-protection scan-account` | `aws check` (Bedrock section) | Proposed alias |
| `workshop verify-setup` | `dashboard` setup panel + `version` | Keep; reuse its checks |

## Observe

### `version` (new)
- **Reuses:** `package.json` version (as `--version` does today); the setup checks below for the extra detail.
- **Prints:** CLI version, Node version, codeburn version and sync status, installed PRISM hooks, configured reviewer.
- **Open questions:** Should it check npm for a newer release (a network call) or stay offline?

### `enable codeburn` (mostly reuse)
- **Reuses:** `bootstrapper setup-otel-sync` (installs codeburn, runs `codeburn sync setup`, schedules `codeburn sync push --attribution` every 12h via crontab/launchd/Task Scheduler, logs to `~/.prism/logs`). `workshop verify-setup` `checkCodeburn`.
- **New:** the command name and alias only.
- **Open questions:** Is "enable" also responsible for installing codeburn itself, or only for wiring sync? Should attribution remain on by default now that commit trailers are gone (what does `--attribution` attribute to without trailers)?

### `enable codewatch` (built)
The local git-hook gate. See [enable codewatch: implementation](#enable-codewatch-implementation).
- **Reuses:** `.gitleaks.toml` starter and `.prism/gitleaks-baseline.json` from `install-eval-harness` (the starter config is now a shared module both use); the review rules `install-eval-harness` installs; the hook backup convention of `install-git-hooks` (`<hook>.pre-prism`).
- **New:** hooks, reviewer adapters, result schema and writer.

### `enable security` (built)
- **Decided:** it is the Security Agent setup and the setup step for the Secure commands; `securityagent setup` is its deprecated alias. **Not** codewatch.
- **Reuses:** the `securityagent setup` steps (deploy, agent space, application and role, repo snapshot, code review, SSM), made safe: only the pipeline stack is deployed, a diff and a confirmation come first, `--dry-run` and `--status` are read-only, and re-runs change nothing. `bootstrapper/security-agent/setup.sh` (the findings webhook config) is not used; it is a separate, older path.
- **Fixes on the way:** the code review id goes to `/prism/continuum/code-review-id/<repo-slug>`, the parameter the eval gate reads (the old command wrote an unslugged name nothing read); code reviews are listed from `codeReviewSummaries` (the old code read `codeReviews`, which the API does not return); the agent space is matched by id or name, not taken as the first one listed.
- **Once per machine (1.17):** writes `~/.prism/security.json` from any directory; no repo is needed. With `--repo` it also sets up the repo's code review and writes the repo override `.prism/security.local.json` (per developer, never committed; added to `.git/info/exclude` when not already ignored). The dashboard's setup checklist and Security Agent page read the resolved record. `.prism/config.json` stays the committed team file.
- **Open question:** Observe or Secure on the slide? It is the only Observe command that needs AWS credentials.

### `dashboard` (built on `feat/dashboard`)
- **Code:** `cli/src/commands/_top/dashboard.ts` (top-level commands now live in `commands/_top/`), data collectors and server in `cli/src/dashboard/`.
- **Reuses:** the `assessment/web.ts` pattern (Node `http`, HTML generated in TypeScript, random token); the codewatch result schema; schedule detection moved out of `setup-otel-sync` into `utils/otel-sync-schedule.ts`; the tool probe in `utils/tool-check.ts`, now shared with `verify-setup` and codewatch.
- **Serving:** `127.0.0.1` only (a constant, no flag), random free port unless `--port`. A per-run 256-bit token is accepted once from `/?token=`, exchanged for an `HttpOnly; SameSite=Strict` cookie named per port, and required on every request. `Host` must be `127.0.0.1:<port>` or `localhost:<port>` (DNS-rebinding guard). GET only, no CORS headers, strict CSP with a per-response nonce, no external resources. Ctrl-C stops it.
- **Data:** local files only, no AWS calls. `--json` prints the same payload (`prism.dashboard.v2`) and exits.
- **Repo discovery** (`discoverRepos()` in `cli/src/dashboard/repos.ts`): scans the home directory, or `--root <dir>`, up to 3 levels deep for every git repo (a `.git` directory, or a `.git` file for linked worktrees and submodules), from any working directory. A repo without codewatch is listed and shown as missing. It never enters hidden directories (`.git`, `.cache`, `.venv`, ...), `node_modules`, `Library`, `build`, `dist`, `target` or `venv`; does not follow symlinks; stops at any git repo, so nested repos are skipped; treats unreadable directories as skips; and is capped at 200 repos and 20,000 listed directories. The repo containing the working directory is listed first. Measured on the author's home directory: 34 repos in about 52 ms, 57 directories listed. `--all` is kept as a no-op that prints a deprecation note.
- **Panels:**
  1. **Codewatch** (`.prism/results/`): the machine-level secret-scanning banner, then one summary row per repo that has codewatch installed or has results (high/medium/low from the latest reviews, last run, reviewer, unscanned commits, gitleaks warning), most high findings first; with none, one line says to run `prism-cli enable codewatch` inside a repo. Below it, each repo's detail sits in a collapsed `<details>`: a **Commits** table, a 20-run trend, gitleaks blocks and commits pushed without a scan.
     - **Commits** (`cli/src/dashboard/commits.ts`): the commits in each pre-push review's range (`base..tip`), plus commits matched to a pre-commit scan, plus commits detected as unscanned; newest first, at most 50 ("showing 50 of N"). Columns: short sha, subject, branch, author date, secret scan, review.
     - **Secret scan** matches pre-commit results by tree id: ok, not scanned (gitleaks missing), no-verify (pushed with no matching scan), or secrets found (committed despite a finding). Blocked attempts never became commits and stay in the gitleaks-blocks list.
     - **Review** attributes each finding to the commit that introduced its line with `git blame -l -L <line>,<line> <tip> -- <file>`. When blame fails, the line is out of range, or blame names a commit outside the push, the finding stays on the tip, marked "in push of <tip>". Rows show their own high/medium/low, reviewer and model; "reviewed, clean", "not reviewed" or "review failed" otherwise. A commit in several reviews uses the newest and says "reviewed Nx". Expanding a row lists its findings.
     - **Cost:** one `git log --all` per repo (parents, tree, date, subject) expands every range in memory; blame runs once per distinct finding location, cached per request. Measured: 2 blame calls in about 10 ms, log 4–31 ms, on the smoke repos. `--json` carries the same rows in `repos[].codewatch.commits` with this timing. The current repo starts expanded; a repo with no results says to run `cd <repo> && prism-cli enable codewatch`.
  2. **Usage** (`codeburn export -f json`, two runs: default for Today, `--from <1st> --to <today>` for this month): today and month totals, top 5 models and projects. "codeburn not installed", "no data" and error states. Points at `codeburn web` as a command, not a link.
  3. **Setup checklist**: the machine section (codeburn installed; scheduled sync and last sync-log write; gitleaks; AWS credentials by presence only, no STS) and "Codewatch per repo (N of M installed)": the current repo and installed repos (with their reviewer) are listed, and repos without codewatch sit in a collapsed "K repos without codewatch" group, each with the fix `cd <repo> && prism-cli enable codewatch`. The CI eval workflow, OIDC and Security Agent rows were removed: they could only ever show local guesses.
  The machine section also has a **Codewatch global hooks** row (ok / not installed / warn when the global `core.hooksPath` points elsewhere). Per repo, a repo covered by the global hooks shows "ok (global)", a repo whose own `core.hooksPath` bypasses them shows warn with the per-repo fix, and `git config prism.codewatch false` shows "opted out". The header's "N with codewatch" counts globally covered repos.
  **Global-install suggestion:** when the global hooks are not installed and at least 2 repos are missing codewatch, an info callout above the per-repo list suggests `prism-cli enable codewatch --global` (warn style suggesting `--global --force` when a foreign global `core.hooksPath` is set). The empty Codewatch panel suggests `--global` first. `--json` carries the same data in `suggestions[]`. Text only: the page has no action buttons.
  **Scan report** (`cli/src/dashboard/report.ts`, one module for the page, the Markdown route and the CLI): one pre-push review plus the pre-commit scans of the commits it covers.
     - **Routes:** `GET /report/<id>` (HTML) and `GET /report/<id>.md` (Markdown download), behind the same token cookie and Host check. `<id>` is a result file name without `.json`; the route accepts only `[A-Za-z0-9_-]` and the id is looked up in the `.prism/results/` listings of the dashboard's own repos, never turned into a path.
     - **Content:** header (repo, branch, pushed range with commit count, reviewer and model, start/finish/duration, status with reason, score, a prominent warning when the diff was truncated); the reviewer's summary as plain text; totals by severity and category; findings grouped by file, worst first, each with the commit it is attributed to (same blame attribution as the Commits table); the pre-commit scan state of every commit in the range and the gitleaks blocks on that branch since the previous review (rule and file:line only, never a secret value); and the commits with their counts.
     - **Print:** `@media print` gives a one-column layout, so the browser's Print, then Save as PDF, produces the report.
     - **Links:** each commit row's Review cell, the Last run time in the repo summary, and a per-repo "Scans" list of the last 20 reviews.
     - **CLI:** `prism-cli codewatch report [--repo <path>] [--id <result-id> | --commit <sha>] [--format md|html|json] [--output <file>]`, defaulting to the current repo, its latest review, Markdown and stdout. `html` is self-contained (inline CSS, no script).
  4. **Security runs (1.18):** every `security-review`, `security-threat-model` and `security-pentest` result in every repo (`cli/src/dashboard/security-runs.ts`), one row per job (a verdict beats its pending record, then a known scope, then the newest write), newest first, at most 500 rows. The run id is the result file name. The Dashboard shows the latest 5 and links to the full table on the Security Agent page. The drill-down `#security/run/<repoId>/<runId>` reads `GET /api/security-run`, which matches both ids against the server's repo list and that repo's result files. Results save the full description or threat statement (`Finding.description`), and threat models save `wall_s` and `service_duration_s`. `batch-get-findings` returns no remediation text (its `Finding` has `reasoning` and `codeRemediationTask`, which needs `StartCodeRemediation`), so code reviews and pentests show none. The runner records the run a Security Agent action wrote (`runWrittenSince`, by file time) for the drawer's link. The older per-repo panel (`security.ts`) still feeds the Security Agent page's results card, the badge and the repo page.
  5. **Auto-check of pending runs (1.21.3):** `GET /api/security-check` (both transports) starts the due checks of every pending run and answers at once with `{pending, checking, due, generation}` (`cli/src/dashboard/security-autocheck.ts`). A check is the fetch command itself, `security findings --job <id>`, `security threats --job <id>` or `security findings --pentest <id>` without `--wait`, spawned with no shell in the repo with the actions' `--profile`/`--region` (`awsArgs`), so its account and setup checks, its in-place completion of the pending record and its redaction are the command's own. What the command wrote decides the outcome (a FAILED job exits 1 but saves its verdict); exit 2 means still running; anything else is a failed check whose last `Error:` line, redacted and with home as `~`, becomes the reason. One check per job in flight, at most two at once, none while an action holds the lock, again after 55 s when AWS said running, and after a failure a doubling backoff up to 30 min. The payload rows carry the last check (`check`); a pending run the check found running reads `running` past the stale window, and `stale?` / `no verdict yet` remain only after a failed check. The page calls the route after each load of `/api/data` while a run is pending (never in a snapshot, never in a hidden tab) and every 5 s while a check runs, and reloads the data when `generation` moves past the payload's `security_check_gen`.
  5. **Advise** (later): output of `aws check`.
  6. **Security Agent page** (`#security`, `#security/<repo-id>`; 1.14.0; `cli/src/dashboard/security-agent.ts` server side, `security-page.ts` page): the existing Security Agent commands, run in a repo picked from the dashboard's own discovered list.
     - **No new state.** prism-cli has no flag to pick an agent space: code-review, findings, threat-model, threats and the CI gate use SSM `/prism/continuum/agent-space-id` for the account and region (pentest makes its own per-run space). The page shows every space read-only, marks the one SSM names, and changes the account or region only through the usual credential resolution. It writes no SSM parameter and no config. A later CLI change could add `--agent-space` (with the same guard as the marker: never chosen by a committed file).
     - **Routes:** `GET /api/security-agent` (no AWS call): per repo, the profile and region prism-cli resolves *in that repo* (`resolveAwsIdentity` with the repo as `repoRoot`), the marker, the exact command line of each action, the copy-only lines, the write notices, the last lookup, the setup gate (`security-gate.ts`, 1.19: AWS connected, set up for the account in use, agent space verified) and the start guards (a running review, a reviewed HEAD). `POST /api/security-agent/spaces {repo, refresh?}`: the read-only lookup (`sts get-caller-identity`, `securityagent list-agent-spaces` and `batch-get-agent-spaces`, `ssm get-parameter` for the agent space and scan bucket), async `execFile` with no shell, 20 s per call, refusing any verb that is not get/list/describe; the page starts it by itself once the gate's first two steps pass; a good answer kept for the dashboard session per profile and region, a failure kept only to show, with its class (credentials, denied with the IAM action, other); under the action runner's lock. The write actions need the gate to pass; `security-code-review-force` ids pass `--force` for the guard's Start another anyway. Account ids leave the server as their last 4 digits.
     - **Actions** (`actions.ts`, all `repo: true`, cwd = the repo, `--profile`/`--region` appended by the server from that repo's resolution, checked against the profile and region patterns): `security-status` (`enable security --status`), `security-dry-run` (`--dry-run`), `security-findings`, `security-threats`, `security-pentest-findings` (read-only), and the dashboard's only AWS-writing actions, `security-code-review` (`--no-wait`), `security-code-review-full` (`--full --no-wait`) and `security-threat-model` (`--no-wait`). These need `confirm: true` and a write gate: a current lookup for the repo's account and region that found the space prism-cli uses and the scan bucket. The dialog text comes from the same lookup ("Uploads <repo> source at HEAD to the scan bucket <bucket> in account ••••<last4> / <region> and starts a <code review|threat model> job"), with Cancel focused. `enable security` (it deploys a stack and asks twice; `--yes` would also skip CDK's IAM-broadening approval) and every `security pentest` command (deploys, hours of cost; `--status` tears down; `--dry-run` is not guarded read-only in code) stay copy-only.
     - **Badge:** failed credentials (the lookup), no space for prism-cli after a lookup, a HIGH or CRITICAL latest code review, threat model or finished pentest, and a pending code review or threat model, for the picked repo. A running pentest is not counted.
     - **Layout:** two columns from 1060 px (repo, results, start work | account, spaces, health), one below; cards `min-width:0`, commands wrap, the spaces and health are stacked lists, so nothing scrolls the page sideways.
  7. **Settings › AWS** (1.15.0): only the account the AWS commands default to. It shows the saved `aws connect` connection (masked account, verified time, in use or not, file) and runs these actions:
     - `aws-connect`: `aws connect --profile <p> --region <r>`. The page sends the two names; the server accepts them only when they are on its own lists, read fresh for each request: the section names of `~/.aws/config` and `~/.aws/credentials` (`profileChoices()` reuses `iniKeys()`, which drops every value but a region), and the fixed `REGIONS` list plus any profile-configured region. It also checks them against the CLI's name rules and refuses a value that starts with `-`.
     - `aws-connect-status` (`--status`) and `aws-disconnect` (`--clear`, confirm).
     - With stdin closed and both flags given, `aws connect` never prompts. Its reads are STS, IAM aliases, Organizations and the attached policies. It writes `~/.prism/aws.json` only, so no CLI flag was needed.
     - Check now and `/api/check-now` are gone; Re-verify replaces them. `team info` moved to Usage sync.
  8. **AccountGuard** (`#accountguard`; 1.15.0; `accountguard.ts` server, `accountguard-page.ts` page): the connected account's cached `aws check` results.
     - `GET /api/accountguard` makes no AWS call. It returns the newest full run (no `--section`) for the connection's account and region, its checks with `indeterminateCause()`, `buildRecommendations()` (aws recommend's own ranking), the baseline and the diff, the earlier runs, the badge, and the exact command lines.
     - Runs reach the page as opaque ids (sha256 of the result path, 16 hex), because result file names carry the account id. Accounts appear as their last 4 digits.
     - Baseline: the oldest full run until marked. `POST /api/accountguard/baseline {run}` takes a listed opaque id and writes `~/.prism/accountguard.json` (0600) under the action lock.
     - Diff by check id, with retired ids mapped: new failures, fixed (FAIL to PASS), no longer checked (FAIL to INDETERMINATE), and still failing.
     - Actions: `accountguard-check` (`aws check`) and `accountguard-recommend` (`aws recommend`), each with the connection's `--profile`/`--region`, run with cwd `~` so results land in `~/.prism/results/`, and refused when nothing is connected.
     - The badge counts failing HIGH and CRITICAL checks. The Dashboard's AWS section is one line per account linking here.
     - Follow-ups: `aws check` should record the INDETERMINATE cause itself, since its detail says "Needs X" for any failed read; `aws connect --json`; a `run_id` in the result; baselines shared with the CLI.
- **Open questions:**
  - codeburn's export schema (`codeburn.export.v2`, checked against 0.9.24): which versions do we support?

### `export otel --endpoint` (new, thin)
- **Reuses:** codeburn's OTEL push (`codeburn sync push`), which `setup-otel-sync` schedules.
- **New:** pass-through to a user-supplied OTLP endpoint for teams with their own collector; optionally also export `.prism/results/` as OTEL events.
- **Open questions:** Does codeburn support a custom endpoint directly (then this is a wrapper), or does PRISM need its own exporter? Which auth headers must be supported? Should local gate results be exported, given they are per-developer?

### `install transformation-center` (unknown scope)
- **Reuses:** nothing identified in the repo.
- **Open questions:** What is "transformation center" (AWS Transform? an internal portal?), what does installing it mean locally, and does it need AWS credentials?

## Secure (AWS Continuum / Security Agent)

All of these call AWS and need credentials; none run in hooks.

### Setup step
- **Built:** `prism-cli enable security` (see under Observe).
- **Proposal:** `security` commands detect a missing agent space and print the one command to run (`prism-cli enable security`).

### `security design-review`, `security threat-model` (new)
- **Reuses:** the agent-space lookup and SSM parameter convention in the CI gate (`/prism/continuum/code-review-id/<repo>`).
- **Open questions:** Which Security Agent APIs back these (design review and threat model are not used anywhere in the repo yet)? What is the input: a spec under `specs/`, a design doc path, or a repo? Where do results go: `.prism/results/` with `kind: design-review`, or only the Security Agent console?

### `security code-review` (built)
- **Code:** `cli/src/security/review.ts`, `cli/src/commands/security/code-review.ts`.
- **Reuses:** the CI gate's calls (`start-code-review-job` with `--diff-source {"s3Uri": ...}`, `batch-get-code-review-jobs`, `list-findings --code-review-job-id`), plus `batch-get-findings` for descriptions and code locations. It also reuses `enable security`'s region and credential resolution, identity block, redaction and error handler. **Which code review:** SSM (`agent-space-id` plus `code-review-id/<repo-slug>`) is the source of truth, since a repo file can be committed by anyone and would otherwise choose where code is uploaded and reviewed; an untracked `.prism/security.local.json` is a fallback only when SSM is empty (a tracked one is ignored, a mismatch warns and SSM wins), and the legacy `config.json` block is never read. The result records the service's job duration (`updatedAt - createdAt`) next to our wall time, and finding paths are repo-relative with the service's sandbox prefix stripped (`raw_file` keeps the original).
- **Decided: synchronous.** It waits with backoff (10 s, doubling, 60 s cap) until `COMPLETED`, `FAILED` or `STOPPED`. `--timeout` (30 min) exits 2 and Ctrl-C exits 130, both with a `security findings --job <id>` hint; the job is never cancelled. `--no-wait` is the async escape hatch.
- **Decided: a pending record first.** Right after `start-code-review-job` it writes a result with `status: pending` (job, code review, agent space, region, account, scope, base/tip/branch/upstream, start time). The end of the wait rewrites that same file, never a second one, so dashboard dedupe stays one file per job. Timeout, Ctrl-C, a failed poll or a closed terminal leave it pending for `security findings`.
- **Decided: poll retries.** A failed `batch-get-code-review-jobs` is retried 3 times (2, 4, 8 s) unless it is about credentials, permissions, an old CLI or a missing job. The final failure prints the error and the fetch-later hint.
- **Decided: scope.** The default is the branch diff `base...HEAD`, with the codewatch pre-push base (upstream, else `origin/HEAD`). `--full` starts the job without a diff source.
- **Decided: refresh the review context.** A diff job reviews the patch with the code review's source asset (`repo/<slug>/latest.zip`) as context. `start-code-review-job` takes only `--diff-source` (AWS CLI 2.36: no per-job source), so both scopes upload `git archive HEAD` there before starting the job (skipped when the MD5 matches), and the result records `security.context_commit`. Without this, a live diff job reported a finding in code that existed only in an older zip. Trade-off: the asset is shared with CI, so it holds whichever HEAD reviewed last. The CI gate has the same stale-context gap for existing code reviews (it uploads the zip only when it first creates the code review); not changed here.
- **Decided: exit codes.** It reports only (exit 0) by default; `--fail-on <level>` gives CI-style fail-closed use; a failed job exits 1.
- **Writes:** the S3 uploads (the context zip and, for a diff, the patch; each skipped when the ETag equals the MD5), starting the job, and the local result. Nothing else.

### `security pentest` (reuse, guarded)
- **Reuses:** `workshop perform-pen-test` (deploys sample-app, sets up Lambda + API Gateway, domain verification).
- **Guard:** runs only against targets the customer owns and authorizes. The command requires the target to pass Security Agent domain verification and asks for explicit confirmation naming the target; there is no flag that skips verification.
- **Open questions:** Beyond domain verification, what evidence of authorization is required (account ownership of the endpoint, a written scope)? Does the workshop variant stay a separate alias that targets sample-app only?

### `security findings` (built)
- **Code:** `cli/src/commands/security/findings.ts` (same module as `code-review`).
- **Read-only.** Without `--job` it first completes the newest pending record for this account, region and code review (naming older ones), keeping its scope and commits; only with none pending does it take the latest job from the API (`list-code-review-jobs-for-code-review`, newest `createdAt`). `--job <id>` also completes that job's pending record if one exists. `--severity` and `--json` as before. A job still running exits 2; `--wait` reuses the poller.
- **Decided: cache locally.** Each fetch writes a `security-review` result to `.prism/results/`, the file the dashboard reads, so the dashboard stays credential-free. It does not merge in codewatch results; those keep their own panel.
- **Result shape:** the codewatch schema, with `kind: security-review`, `hook: manual` and `tool: security-agent`. Each finding's `severity` maps the risk level onto high/medium/low (critical and high -> high), and the finding also carries `risk_level`, `title`, `cwe` and `finding_id`. A `security` block holds the job ID, code review, agent space, region, account, context commit, scope (`diff`, `full`, or `unknown` when fetched later with no pending record), job status and counts per risk level. `status: pending` (security-review only) means started, no verdict yet; its `finished_at` equals `started_at` until completed.

## Advise (AWS account)

### `aws connect` (new, read-only)
- **Proposal:** records which profile/role to use and verifies with `sts get-caller-identity`. Read-only by construction: it stores a profile name, never credentials, and refuses roles whose name suggests write access unless confirmed.
- **Open questions:** Store the profile per repo (`.prism/config.json`, committed) or per user (`~/.prism/`)? Should it create a read-only role (that is a write) or only document one?

### `aws check` (reuse)
- **Reuses:** Startup Advisor's account checks for everything general, and `bedrock-protection scan-account` (`utils/audit-iam.ts`, `utils/audit-bedrock.ts`) for Bedrock.
- **PRISM adds only:** AI-DLC checks and Bedrock checks (invocation logging, spend guardrails, model access, Guardrails, LLMjacking exposure).
- **Open questions:** How is Startup Advisor consumed: a library, a CLI, or an API? Its license and version pinning? Which AI-DLC checks are account-level rather than repo-level?

### `aws recommend` (new)
- **Reuses:** findings from `aws check`.
- **Open questions:** Static mapping from finding to recommendation, or model-generated? If model-generated, does it run through Bedrock in the customer's account?

## enable codewatch: implementation

Built on `feat/enable-security` (the branch keeps its original name). Entry points: `prism-cli enable codewatch` installs; the hooks call `prism-cli codewatch pre-commit` and `prism-cli codewatch pre-push`.

### What it installs

| Piece | Behaviour |
|---|---|
| `pre-commit` hook | `gitleaks protect --staged --redact` with `.gitleaks.toml` and `.prism/gitleaks-baseline.json` when present. **Blocks** on a finding. Also blocks when gitleaks runs but cannot produce a verdict. A missing gitleaks never blocks (decided): it warns, allows the commit and records `status: skipped`, `reason: gitleaks-missing` (CI's gitleaks step is the backstop). Works without prism-cli: the hook falls back to calling gitleaks directly. |
| `pre-push` hook | Reviews the branch diff (`git diff <upstream>...<head>`, lock files excluded, capped at 200,000 characters) with the configured reviewer. **Report only:** always exits 0, including when the reviewer is missing, crashes, times out (default 300s) or returns unparseable output. Prints a short summary. |
| `.prism/review/rules.md` | The one tool-neutral rule set. Seeded from `.kiro/steering/code-review.md` if the repo has one (keeps team edits), else from the bundled rules `install-eval-harness` ships. |
| `.prism/config.json` `eval.reviewer` | Team default reviewer, merged into the existing file. Optional `eval.model` and `eval.timeout_seconds`. |
| `.gitignore` | Adds `.prism/results/`. |

### Reviewers

One interface (`cli/src/codewatch/reviewers/types.ts`), one file per tool. An adapter only builds argv and parses output; running, timeouts and error handling are shared.

| Tool | Invocation | Rules passed as | Tools allowed |
|---|---|---|---|
| `kiro` | `kiro-cli chat --no-interactive --trust-tools=fs_read --model auto "<prompt>"` | context: the prompt tells kiro to read `.prism/review/rules.md` and the diff file | `fs_read` only |
| `claude` | `claude -p --output-format json --allowed-tools Read,Grep,Glob --disallowed-tools Bash,Edit,Write,...` (prompt on stdin) | inline in the prompt | `Read`, `Grep`, `Glob` |

- **Detection at install:** whichever is on PATH; if both, the installer asks (`--reviewer` skips the question; with no TTY it uses the existing setting, else `claude`).
- **Developer override:** `git config prism.reviewer <kiro|claude>` (per clone, never committed). Chosen over an env var because it persists across shells and IDE-launched git.
- **Fallback:** if the selected tool is not installed, another installed one is used and the result records the tool actually used. A Claude Code user never needs kiro-cli.
- **CI stays on kiro-cli.** The only CI change: both eval-gate templates copy `.prism/review/rules.md` over `.kiro/steering/code-review.md` before the review step when the file exists, so CI and local review use the same rules.

### Results

Each run writes `.prism/results/<commit12|tree-<tree12>>-<UTC time>-<hook>-<kind>.json` (mode 0600, written atomically). The schema is `PrismResult` in `cli/src/codewatch/results.ts`:

```ts
{
  schema_version: 1,
  kind: 'secrets' | 'review',
  hook: 'pre-commit' | 'pre-push' | 'ci' | 'manual',
  status: 'ok' | 'findings' | 'error' | 'skipped',
  tool: 'gitleaks' | 'kiro' | 'claude' | 'none',
  tool_version, model,              // model: as reported, else as requested, else null
  commit, tree, branch, upstream, base,
  started_at, finished_at,          // ISO 8601 UTC
  findings: [{ severity: 'high'|'medium'|'low', category: 'quality'|'security',
               rule, file, line, message }],
  summary, score, reason
}
```

- gitleaks findings use the same schema (`severity: high`, `category: security`, `rule` = gitleaks RuleID). The secret value is never read from the report.
- **Skipped checks:** pre-commit records the staged tree id, which equals the tree of the commit it becomes. At pre-push, each pushed commit whose tree has no pre-commit result gets a `kind: secrets, status: skipped` result. This catches `git commit --no-verify`; it also flags commits made by rebase, cherry-pick or merge (no commit hook runs), which the `reason` says. A skipped pre-push (`git push --no-verify`) cannot be seen locally at push time; the dashboard can detect it as a pushed commit with no pre-push review result.

### Uninstall and existing hooks

- Existing hooks are moved to `<hook>.pre-prism` (the `install-git-hooks` convention) and **called first** by the PRISM hook, so a team's hook keeps running. A second backup never overwrites the first.
- `--uninstall` removes only hooks carrying the PRISM marker and moves backups back. Rules, config and results are kept.
- Hooks are found with `git rev-parse --git-path hooks`, so `core.hooksPath` and linked worktrees work.
- Hooks written before the rename (marker `# prism-cli enable security`, calling the removed `prism-cli git pre-commit`/`git pre-push`) are recognised as PRISM hooks: install overwrites them in place and uninstall removes them. There is no compatibility shim for the old command names.

### Global install (`--global`)

`prism-cli enable codewatch --global` covers every existing and future repo with no per-repo step:

- Writes `pre-commit` and `pre-push` (same marker plus `# prism-codewatch-global`) to `~/.prism/hooks/` and runs `git config --global core.hooksPath ~/.prism/hooks`.
- A global `core.hooksPath` makes git ignore each repo's `.git/hooks`, so the global hooks run the repo-local hook themselves, after codewatch, with the same arguments and (for pre-push) the same buffered stdin, and pass its exit code through. A per-repo codewatch hook is never run twice: the team hook it had backed up (`<hook>.pre-prism`) runs instead.
- pre-commit: a gitleaks finding blocks before the repo hook runs. pre-push: codewatch's part stays report-only; the repo hook's exit code still counts.
- Any `core.hooksPath` git sees that is not ours (`git config --show-origin --show-scope --get-all core.hooksPath`, read outside a repo: system, global, included files, command line) is refused, with the path and the file that sets it, and the per-repo install is offered (asked in a terminal, the per-repo commands printed otherwise). Some tools manage git hooks that way (often at the system level) and reset other values. Only a value in the user's own global config file can be replaced, with `--force`: it is saved to `~/.prism/hooks/.previous-hookspath`, and its hooks are chained too (`.chain-hookspath`).
- The per-repo install writes into `$(git rev-parse --git-common-dir)/hooks` (or the repo's own local `core.hooksPath`) and never sets `core.hooksPath`. With another tool's hooks dir in use the dashboard says the hooks run "only if" that tool calls the repo's hooks; when `~/.prism/hooks` holds our hooks but `core.hooksPath` no longer points there, it warns that the global hooks are no longer active.
- Opt a repo out with `git config prism.codewatch false` (repo-local hooks still run). A repo that sets its own `core.hooksPath` (husky) overrides the global one and is not covered.
- Results go to each repo's `.prism/results/`, created on demand and excluded through `.git/info/exclude`, so a repo that never had `.prism/` stays clean. Without a repo rules file, pre-push reviews against the bundled default rules.
- `--reviewer` with `--global` sets `git config --global prism.reviewer`.
- `--global --uninstall` restores the saved value (or unsets it), removes only marked files, and never touches repo-local hooks. If `core.hooksPath` was changed to something else since, it is left alone.
- `bootstrapper install-git-hooks --global` still ignores its old flag; it does not map to this.

### The old hook

`bootstrapper install-git-hooks` is now a **deprecated alias** for `enable codewatch` (chosen over a deprecation-only error so existing docs and scripts keep working). `enable codewatch` removes a PRISM `prepare-commit-msg` (identified by `AI-Origin`) and restores whatever it had backed up. `git commit-trailers` stays, marked deprecated, because hooks already installed in other repos call it. Not touched automatically: `~/.git-templates/hooks/prepare-commit-msg` (from the old `--global`) and the Claude Code `SessionStart` entry in `~/.claude/settings.json`; the alias prints a note for the template.

## enable security: implementation

Code: `cli/src/commands/enable/security.ts` (flags, real runners), `cli/src/security/` (`setup.ts` plan and apply, `config.ts` the machine setup and the resolution order, `cfn-diff.ts` template diff, `repo.ts` repo slug, `errors.ts` AWS error messages, `marker.ts` the repo override and the legacy `.prism/config.json` block).

### Once per machine (1.17)
**Decision:** "enable security should be across the whole machine and done once, not per repo." Everything `enable security` deploys is account-wide (the stack, agent space, role, scan bucket, the three CDK-owned SSM parameters, the application). The only per-repo part is the CI eval gate's code review: the snapshot `repo/<slug>/latest.zip`, the code review `<slug>-ci-diff-scan` and the SSM pointer `/prism/continuum/code-review-id/<slug>`. No CI step, marker or file is needed for it, and the gate already creates all three on its first run when the pointer is missing. So:

- `enable security` writes `~/.prism/security.json` (`{ agentSpaceId, applicationId, region, account, setupAt }`, atomic, mode 0600, `setupAt` kept on a no-op re-run), like `aws connect`'s `~/.prism/aws.json`: no credentials, the account shown as its last 4 digits. Without `--repo` it reads only flags and this file, so the result is the same in every directory. A run that resolves to another account or region than an existing machine setup stops after STS and before any change (`machineSetupChange`); `--repo` then writes only the repo override, and `--replace` changes the machine default.
- `security code-review` creates the repo's code review lazily, after it uploads `latest.zip` (which it already did), with the gate's title, the service role from SSM, and `put-parameter` without `--overwrite`; a code review with that title is reused, looked up across every page of `list-code-reviews` (`listCodeReviews`, which `enable security` and `--status` use too). `security findings` before that says so. `enable security --repo [host/owner/name]` (the old `--repo <id>` keeps working and now also opts in) does it up front and writes the repo override.
- **Resolution** for every security command (`config.ts loadSetup`, applied in `begin`): `--region` > repo override `.prism/security.local.json` (present and not tracked by git) > `~/.prism/security.json` > stop before any AWS call with `SETUP_HINT`. The record's region comes before `AWS_REGION` and the `aws connect` region in `resolveRegion`, because the agent space lives in one region. SSM stays the source of truth for the ids; a record is a fallback only for the same account and region, and another account is warned about. Existing repo files need no migration. `--status` adds `Setup` and `Repo override` rows. `security pentest` does not use the record (it makes its own space).
- **Dashboard:** `/api/security-agent` returns each repo's resolved record (`setup`), the machine record and one `setupCommand` with no `cd`; the region the Run actions get is the record's, as in the CLI. Listener, token, CSP and action allowlist are unchanged; `enable security` stays copy-only. `cli/src/commands/securityagent/setup.ts` is the deprecated alias, built like `install-git-hooks`: a warning, then the same action with the same flags.

### Flow
0. **Notice and region:** before any AWS call, a notice that the command deploys a Security Agent space, an IAM service role and policies, an encrypted S3 scan bucket and SSM parameters into the account the credentials point to and may incur cost (`--status` and `--dry-run` print a one-line read-only notice). The region is `--region`, else `AWS_REGION`, else `AWS_DEFAULT_REGION`, else `aws configure get region [--profile p]`; none resolving is a refusal. It is passed to every `aws` call and to CDK (`CDK_DEFAULT_REGION`, `AWS_DEFAULT_REGION`, `AWS_REGION`). `--profile` has no default and is passed only when given, so the standard credential chain applies. After STS, the account and alias, caller ARN, region and its source, and the credential source (from `--profile`, `AWS_PROFILE`, environment keys, or "the default chain"; credentials are never read) are printed.
1. **Preflight:** `aws --version` must be v2.36 or later (the CI gate's own floor for the `securityagent` code review commands). `sts get-caller-identity` gives the account; `iam list-account-aliases` gives the alias when the caller may read it.
2. **Repo (`--repo` only):** `git rev-parse --show-toplevel` and the `origin` remote, normalized to `host/owner/name` with userinfo and ports dropped (`--repo <id>` overrides). The slug, S3 key, SSM name and code review title are computed exactly as `prism-eval-gate.yml` computes them, so the gate finds what this command creates. Without `--repo` the per-repo items are skipped; `--repo` outside a git repo stops.
3. **Stack:** `cdk synth -o <tmp>/cdk.out -c enableSecurityAgent=true [--context ...]` for the whole app (CDK has no per-stack synth), then a resource diff of `PrismD1MetricsPipeline.template.json` against `cloudformation get-template --template-stage Original`. `cdk diff --app <tmp>/cdk.out PrismD1MetricsPipeline --exclusively` still runs; its full text goes to `<tmp>/cdk-diff.txt`.
4. **Service lookups:** the three CDK-owned SSM parameters, `list-agent-spaces` (matched by the SSM id, else by name), `list-applications` plus `get-application` (role check), `list-code-reviews` (by the SSM id, else by the gate's title), and for a missing code review `git archive HEAD` plus `s3api head-object` to compare the ETag with the archive's MD5.
5. **Plan:** each item is ok, create, update, conflict, skip, or "after deploy" when the stack is not there yet. Every change prints its exact `aws ...` command (placeholders for ids that do not exist yet). `--dry-run` stops here. A guard refuses any write call in `--dry-run` and `--status`.
6. **Confirm:** one prompt naming the account ID, alias and region; `--yes` skips it; no terminal and no `--yes` refuses. An SSM conflict asks again.
7. **Apply:** `cdk deploy --app <tmp>/cdk.out PrismD1MetricsPipeline --exclusively`, the same assembly that was diffed. Interactively CDK keeps its default `--require-approval broadening`; with `--yes` it gets `never`, because `--yes` is the user's approval of the plan. Then, after a re-read: `create-application` and `update-application --role-arn` (the sequence the old command used), `s3api put-object` (single-part, so the ETag is the MD5), `create-code-review`, `ssm put-parameter` (`--overwrite` only for an approved conflict).
8. **Records:** `~/.prism/security.json` always (see above). With `--repo`, the repo override `.prism/security.local.json` with `{ agentSpaceId, applicationId, codeReviewId, region, account, setupAt }`; `setupAt` is kept when nothing else changed, so an idempotent re-run leaves the file alone. Before writing, `git check-ignore` decides whether the path needs adding to `info/exclude` (`git rev-parse --path-format=absolute --git-path info/exclude`, so worktrees use their own file); `.gitignore` is never edited, and the line is never added twice. It is kept out of `.prism/config.json` because that file is committed for the team reviewer and the record holds the account ID. A legacy `security` block in `config.json` is still read (the local file wins), reported by `--status`, and moved on the next successful run: the new file is written first, then only the `security` key is removed, with the file's indent and trailing newline kept.

### Which stack, and why
**Two layouts, one per account.** `infra/lib/security-agent-resources.ts` holds the Security Agent resources (the `SecurityAgent` construct, the OIDC bucket-policy statement, the `ContinuumCiPolicy` managed policy and its output), and both stacks call it: `PrismD1MetricsPipeline` with `enableSecurityAgent=true` (the original layout, using `PrismDataKey`), and the new `PrismD1SecurityAgent` (`infra/lib/security-agent-stack.ts`) with its own rotating, retained KMS key `alias/prism-d1-security-agent-key`, or `securityAgentKmsKeyArn=<arn>` to import one. With `securityAgentStandalone=true` the app builds only that stack; with both flags it refuses to synthesize. Construct ids are relative to the stack, so the pipeline's synthesized templates (pipeline, API, dashboard, dummy account, `skipVpc`) are byte-identical before and after the extraction: existing deployments see no change.

**Migration rule.** `enable security` reads both stacks. Security Agent in the pipeline: keep the pipeline layout. Standalone stack deployed: keep it. Neither: deploy the standalone stack, leaving any pipeline stack untouched. An agent space named `prism-d1-security` that neither stack owns, or both stacks holding the resources: stop. Nothing is ever moved between stacks, because moving would delete and recreate the agent space (and its code reviews) or need a CloudFormation resource import. Both layouts use the same fixed names and exports (`PrismD1SecurityAgentSpaceId`, `PrismD1SecurityAgentRoleArn`, `PrismD1SecurityAgentDomainIds` when domains are set, `PrismD1ContinuumScanBucket`), so consumers do not change and CloudFormation refuses a second copy.

**What standalone-only loses.** `SecurityAgentProcessor` and the remediation tracker read the pipeline's tables and stay in the pipeline. The eval gate's code review works, but its findings events have no `prism-d1-metrics` bus to land on until the pipeline is deployed (without `enableSecurityAgent`); nothing is backfilled.

**Pipeline layout detail (original analysis):** Every Security Agent resource is in `PrismD1MetricsPipeline` (the `SecurityAgent` construct, the `ContinuumCiPolicy` managed policy, and CDK's auto-delete provider for the scan bucket). Synthesized with and without `enableSecurityAgent=true` (skipVpc on, dummy account), `PrismD1Api` and `PrismD1Dashboard` are byte-identical and the pipeline stack only gains outputs, so deploying the pipeline stack alone cannot break its dependents. Deploy happens when the stack is missing, has no agent space, or a Security Agent resource differs; differences only elsewhere in the stack are listed and not deployed.

### Deploy diff summary
Counts of resources added, changed and removed, then by name every IAM and resource-policy change (IAM, bucket, queue, topic and event-bus policies, KMS keys, Lambda permissions), every security-group and network change, and every public endpoint (API Gateway, load balancers, CloudFront, function URLs, Cognito domains); other resources are counted by type. Modified means `Type`, `Properties`, `DependsOn` or `Condition` differ; `Metadata` and `AWS::CDK::Metadata` are ignored. Removals get a warning to pass the original `--context`.

### Errors
No credentials keeps the old first line ("Failed to get account ID. Check your AWS credentials."). An unknown `securityagent` command names v2.36 and the version found. An AccessDenied names the operation and the IAM action (from the error text, else derived from the argv). Everything printed is passed through a redactor for access keys, secret keys and session tokens.

### Not in this version
No uninstall or teardown: deleting an agent space, code reviews or the scan bucket needs its own design and explicit sign-off.

## Open questions

1. **Decided: `enable security` is the Security Agent setup** (built; `securityagent setup` is its alias). Still open: does it sit under Observe or Secure on the slide?
2. **transformation-center:** what is it and what does installing it do locally?
3. **codeburn attribution:** with commit trailers retired, what does `codeburn sync push --attribution` attribute usage to, and should it stay on?
4. **Decided: repo discovery is a home-directory scan.** The dashboard scans `~` (or `--root`) 3 levels deep from any working directory and lists every git repo; a registry is not needed for now.
5. **`dashboard` setup panel:** decided to show codewatch only per repo; CI workflow, OIDC and Security Agent rows are gone.
6. **codeburn export schema:** which codeburn versions do we support, and is `codeburn export` JSON stable?
7. **`export otel`:** does codeburn accept a custom endpoint, and should local gate results be exported?
8. **Security Agent APIs:** which APIs back `design-review` and `threat-model`, and what input do they take?
9. **`security pentest` authorization:** what evidence beyond domain verification is required?
10. **`aws connect`:** store the profile per repo or per user; create a read-only role or only document one?
11. **Startup Advisor:** how are its checks consumed (library, CLI, API), and under what license and versioning?
12. **`aws recommend`:** static mapping or model-generated, and if model-generated, where does inference run?
13. **`version`:** offline only, or check npm for updates?
14. **Decided: codewatch pre-commit without gitleaks never blocks.** The hook warns, allows the commit, and records a `secrets` result with `status: skipped` and `reason: gitleaks-missing`. The dashboard shows a warning banner counting those commits, and its gitleaks checklist row is a warning.
15. **Rebase noise:** the skipped-check heuristic flags rebased commits. Acceptable for v1, or should pre-push skip commits whose patch-id matches a scanned one?
