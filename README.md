# toriel-git-mcp

A small MCP stdio server that exposes git as three permission-scoped facade
tools plus two typed write verbs, over one pinned repository or one per call.
No dependencies, no build step; runs directly under node 22.18+ (type
stripping).

The point is not git functionality - any agent can shell out to git. The point
is that each class of git operation becomes a separately named tool, so a
permission layer can allow, ask, or deny per class without parsing shell
commands.

## Tools

| tool        | class | annotation          | examples                                        |
| ----------- | ----- | ------------------- | ----------------------------------------------- |
| `git_read`  | read  | `readOnlyHint`      | status, log, diff, show, blame, branch/tag list  |
| `git_write` | write | `destructiveHint`   | add, commit, restore, reset, rebase, branch -D   |
| `git_net`   | net   | `destructiveHint`   | push, pull, fetch, ls-remote, clone, submodule   |
| `git_add`   | verb  | `destructiveHint: false` | stage named paths                            |
| `git_commit`| verb  | `destructiveHint: false` | commit with a message                        |

The three facade tools take the same single argument:

```json
{ "args": ["log", "--oneline", "-5"] }
```

The first element must be the git subcommand (options-before-subcommand is
rejected). Arguments go to git as argv - never through a shell.

### Typed verbs: git_add and git_commit

Every write through `git_write` takes any argv (`reset`, `rebase`, `branch -D`),
so an agent that should only commit had to be granted the whole facade. The two
verbs take named fields and build their own argv, so "may stage and commit" can
be granted as a class without granting the rest:

`git_add` takes `{ "paths": ["src/a.ts", "README.md"] }`; `git_commit` takes
`{ "message": "Fix the parser", "paths": ["src/a.ts"] }` (`paths` optional). Both
also take `repo` on a server that is not pinned.

- `git_add` runs `git add -- <paths>`; `["."]` stages everything. A path is
  always a path, never a flag, whatever it looks like. Paths are git
  pathspecs, relative to the repository path (the worktree root, or the
  directory given as `repo`): globs and `:(...)` magic work.
- `git_commit` runs `git commit -m <message> [-- <paths>]`. With `paths` it
  commits only those paths' current content and leaves other staged changes
  staged (stage new files first: an untracked path is git's own error);
  without, what is staged. There is no `--amend`, `--allow-empty`, `-a` or
  signing flag, and no way to add one: any field other than `message`, `paths`
  and `repo` is refused, `args` included. A message that says `--amend` is only
  a message.
- Limits: at most 1000 paths per call, each 1-4096 bytes (UTF-8), 256 KiB in
  all; a message of at most 64 KiB; no NUL byte anywhere.
- Both carry the same floor as the facade (pinned repository, sanitized
  environment, output cap, timeout) and are annotated `destructiveHint: false`.
- **Hooks do not run on `git_add` or `git_commit`** unless the server was
  started with `--hooks`. A hook is a program the repository names, and a
  tracked one (husky, `.githooks`) is a file an agent can edit; running it from
  a verb granted as a class would let an agent run what it wrote. Git has two
  ways to name a hook and the server closes both: `-c core.hooksPath=/dev/null`
  makes every file-based lookup (`.git/hooks`, a tracked `core.hooksPath`) find
  nothing, and `-c hook.<event>.enabled=false` for every event silences the
  hooks a repository's config declares (`hook.<name>.event` and `.command`,
  git 2.54+), which `hooksPath` does not touch. On a git that predates config
  hooks the second is ignored and unneeded. `git add` runs hooks too
  (`post-index-change`), hence both verbs. A `--hooks` entry is a deliberate
  choice made in the MCP config, never by the caller. Your own pre-commit checks
  do not run for agent commits unless you opt in.
- **The switch belongs to the verbs.** `git_write ["commit", ...]` is plain git
  and still runs the repository's hooks.
- **What still runs from the repository's config with hooks off:** programs git
  starts for reasons other than hooks. A `clean`/`smudge` filter that a tracked
  `.gitattributes` selects (Git LFS is the usual one) runs on `git add` and on
  `git commit -- <paths>`; `gpg.program` runs when commit signing is on;
  `core.fsmonitor` can name a program. A tracked file can pick a filter by
  name, but the filter's command lives in config, and through this server's
  tools only `git_write` (which takes any argv, so it stays an ask) can change
  config. Anything that can write `.git/config` by another route (a file tool
  with access to the git directory) can plant one that a verb then runs.

`git_write` still accepts `add` and `commit` with any arguments, so existing
configs keep working.

Class-mixed subcommands resolve by their arguments: `branch` and `tag` are
readable in list forms but classify as write with `-D`/`-a`; `stash` reads only
`list`/`show`; `config` reads only `--get*`/`--list`; `remote` reads only
`-v`/`show`/`get-url`; `reflog expire`/`delete` and `--output` are writes. Each
tool refuses invocations that classify outside its own class and names the tool
that owns them.

## Security model

Defense in depth, two layers:

1. The permission layer (e.g. pi-permission-system) decides whether a call to
   `git_read`/`git_write`/`git_net`/`git_add`/`git_commit` is allowed at all.
2. The server itself enforces a floor on every call, including allowed ones:
   - The repository is pinned once at startup via `--repository`; `git -C` is
     prepended by the server and `-C`, `--git-dir`, `--work-tree`,
     `--namespace`, `--super-prefix`, `--exec-path` are rejected.
   - Config injection is rejected (`-c key=val`, `-ckey=val`).
   - Transport helpers and protocol tricks are rejected (`--upload-pack`,
     `--receive-pack`, `--exec`, `--server-option`, `-o`, `ext::` URLs).
   - Dangerous `GIT_*` environment variables are stripped from the child
     environment (`GIT_DIR`, `GIT_CONFIG_*`, `GIT_SSH*`, ...), and
     `GIT_TERMINAL_PROMPT=0` prevents hangs on credential prompts.
   - Output is capped at 512 KiB per stream, commands time out after 30 s,
     and failures return exit code plus stderr instead of being swallowed.

A rule misconfiguration degrades to a prompt or an error, never to a sandbox
escape.

## Setup with pi

`~/.pi/agent/mcp.json` (user level) or `<project>/.pi/mcp.json` (project level):

```json
{
  "mcpServers": {
    "git": {
      "command": "node",
      "args": ["/home/ron/projects/toriel-git-mcp/src/index.ts", "--repository", "/home/ron/projects/whatever"]
    }
  }
}
```

Add `"--hooks"` to `args` to let `git_commit` run the repository's hooks (see above).
One server instance is pinned to one repository; add one entry per project. Without
`--repository` every call passes `repo` instead (toriel does this).

## Setup with pi-permission-system

MCP calls resolve to targets including the bare tool name, so:

```json
{
  "permission": {
    "mcp": {
      "git_read": "allow",
      "git_add": "allow",
      "git_commit": "allow",
      "git_write": "ask",
      "git_net": "deny"
    }
  }
}
```

Reads, staging and committing run without friction, other writes prompt, and
network operations are refused outright. `git_net` is deny-by-default by design; enable it only deliberately.

## Development

```sh
npm test    # unit + stdio integration tests against a disposable fixture repo
```

Run the server by hand (it speaks newline-delimited JSON-RPC on stdin):

```sh
node src/index.ts --repository ~/projects/somerepo
```

## Layout

- `src/policy.ts` - classification tables, read screens, deny floor (pure, unit tested)
- `src/git.ts` - process spawn, env sanitization, output caps, timeout
- `src/protocol.ts` - minimal MCP JSON-RPC over stdio
- `src/verbs.ts` - git_add and git_commit: fields in, fixed argv out (pure, unit tested)
- `src/server.ts` - tool descriptors and the tools/call handler
- `src/index.ts` - argument parsing and wiring
