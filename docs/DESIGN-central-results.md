# Central result storage

Status: implemented in 1.21.20.

## Problem

Repo-scoped codewatch and Security Agent results used to live in each checkout's
`.prism/results`. That loses history when a clone or Kiro Crew bot worktree is
removed, and it makes a bot's reviews invisible to the main checkout.

## Layout

```
~/.prism/results/
  aws-...json                 # home-level aws check runs (unchanged)
  repos/
    r-<hash>/                 # keyed by normalized origin remote
      <result>.json
      <result>.log
    r-<hash>.meta.json        # name, remote, last-seen paths
    p-<hash>/                 # keyed by git common dir when no origin
      <result>.json
    p-<hash>.meta.json
    id-<PRISM_REPO_ID>/       # explicit override
      <result>.json
    id-<PRISM_REPO_ID>.meta.json
```

`PRISM_RESULTS_DIR` replaces `~/.prism/results`. `PRISM_REPO_ID` replaces the
computed repo key and must be letters, digits, `_` or `-`, at most 100
characters. It is process-wide: set it for one command or one checkout's shell,
not globally, unless sharing one history across repos is intended. Invalid
values make writes fail and readers fall back to the legacy store.

The repo key is:

1. `PRISM_REPO_ID` when set;
2. otherwise `r-<sha256(normalized origin)>`;
3. otherwise `p-<sha256(git common dir)>`;
4. for a non-Git directory, `p-<sha256(path)>`.

Normalization strips credentials, scheme, `.git` and trailing slashes. Linked
worktrees share the git common directory, so a bot's worktree and its main
checkout use the same key when there is no origin remote. With an origin remote,
all clones and worktrees share the key too.

## Reads and writes

- Repo-scoped writes go only to the central directory.
- Reads merge the legacy `<repo>/.prism/results` first, then the central
  directory. The same result id in both stores is one run; central wins.
- Home-level `aws check` results outside a repo stay as flat files in
  `~/.prism/results`; they never move into a `repos/<key>` directory.
- The dashboard, MCP tools, status line, reports, security runs, AccountGuard
  and the pre-push gate all use the merged reader.
- `<key>.meta.json` records the last known name, sanitized remote and paths for
  each central repo, so a caller can list archived history without the checkout.
  One file per repo avoids a shared-index write race between concurrent hooks.
- Origin parsing is deliberately small: it reads the shared Git config without
  following `includeIf` or worktree-specific config. An IPv6 remote host falls
  back to the common-dir key.

## Compatibility

No migration is required. Existing repo-local files remain readable. An older
CLI will not see central-only results, which is the expected version boundary.
New files are written atomically with mode `0600`; directories use `0700`.

## Implementation

- `cli/src/codewatch/result-paths.ts`: pure path and repo-identity helpers.
- `cli/src/codewatch/result-store.ts`: dual-store readers, central writers,
  per-repo metadata and home-level routing.
- `cli/src/codewatch/results.ts`: schema, file naming, and the legacy reader
  and writer used by the store.