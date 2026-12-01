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

```json
{ "paths": ["src/a.ts", "README.md"] }                       // git_add
{ "message": "Fix the parser", "paths": ["src/a.ts"] }        // git_commit; paths optional
```

- `git_add` runs `git add -- <paths>`; `["."]` stages everything. A path is
  always a path, never a flag, whatever it looks like.
- `git_commit` runs `git commit -m <message> [-- <paths>]`. With `paths` it
  commits only those paths' current content (stage new files first); without,
  what is staged. There is no `--amend`, `--allow-empty`, `-a` or signing flag,
  and no way to add one: any field other than `message`, `paths` and `repo` is
  refused, `args` included.
- Both carry the same floor as the facade (pinned repository, sanitized
  environment, output cap, timeout) and are annotated `destructiveHint: false`.
- **Hooks do not run on `git_commit`** unless the server was started with
  `--hooks`. A hook is a program the repository names, and a tracked one
  (husky, `.githooks`) is a file an agent can edit; running it from a verb
  granted as a class would let an agent run what it wrote. The server passes
  `-c core.hooksPath=/dev/null`; a `--hooks` entry is a deliberate choice made
  in the MCP config, never by the caller. Your own pre-commit checks do not run
  for agent commits unless you opt in.
- Other repository config still applies (`gpg.program`, `core.fsmonitor`, ...).
  Only `git_write` can change it (it takes any argv, so it stays an ask).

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
   `git_read`/`git_write`/`git_net` is allowed at all.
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
      "args": ["/home/ron/projects/toriel-git-mcp/src/index.ts", "--repository", "/home/ron/projects/whatever"]    }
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
