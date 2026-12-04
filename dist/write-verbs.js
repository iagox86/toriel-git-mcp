/* generated from src/write-verbs.ts by scripts/build.mjs: do not edit; npm run build */ // Typed write verbs: git_add and git_commit (the read verbs are verbs.ts). Unlike the git_write facade, which takes any argv, each
// of these takes a few named fields and builds its own argv, so a permission layer can grant them as a class ("an agent may
// commit") without granting reset, rebase or branch -D. Nothing a caller sends becomes a flag: paths always follow `--`, the
// message is the value of `-m`, and the fixed parts (no --amend, no --allow-empty, no -a, no --no-verify) are not options at
// all. Pure, so it is unit tested directly.
import { floorViolation } from "./policy.js";
import { REPO_PROPERTY } from "./verbs.js";

/**
 * Bounds on argv, not statements about repositories: how many paths, how long each (in bytes: a path is UTF-8 on the command
 * line), and how many in all. Linux limits one argument to 128 KiB and all of argv to about 2 MiB; these keep well inside.
 */
export const MAX_PATHS = 1000;
export const MAX_PATH_BYTES = 4096;
export const MAX_PATHS_TOTAL_BYTES = 256 * 1024;
/** The longest commit message, in bytes. */
export const MAX_MESSAGE_BYTES = 64 * 1024;

/**
 * Every hook event git knows (githooks(5), git 2.56). Config-declared hooks (hook.<name>.event and .command in the repository's
 * config) ignore core.hooksPath, but hook.<event>.enabled=false silences all hooks of an event, whatever their name.
 */
export const HOOK_EVENTS                    = [
  "applypatch-msg", "pre-applypatch", "post-applypatch", "pre-commit", "pre-merge-commit", "prepare-commit-msg", "commit-msg",
  "post-commit", "pre-rebase", "post-checkout", "post-merge", "pre-push", "pre-receive", "update", "proc-receive", "post-receive",
  "post-update", "reference-transaction", "push-to-checkout", "pre-auto-gc", "post-rewrite", "sendemail-validate",
  "fsmonitor-watchman", "p4-changelist", "p4-prepare-changelist", "p4-post-changelist", "p4-pre-submit", "post-index-change",
];

/**
 * Config the verbs run with unless the server was started with --hooks. A hook is a program the repository names, and the
 * tracked ones (husky, .githooks) are files an agent can edit; running them from a verb granted as a class would let an agent
 * run what it wrote. Two layers, since each misses what the other catches: core.hooksPath pointed at /dev/null makes every
 * file-based hook lookup fail (git treats that as "no hook"), and hook.<event>.enabled=false silences the hooks the repository's
 * config declares, which hooksPath does not touch. `git add` runs hooks too (post-index-change), so both verbs get this.
 */
/**
 * Config that stays on whatever --hooks says: programs git would start from repository config on any index refresh. A
 * core.fsmonitor named in .git/config runs on `git add` and `git commit` (probed on git 2.56.1), as it does on the reads the
 * read verbs pin it off for (git.ts).
 */
export const PROGRAMS_OFF                    = ["core.fsmonitor=false", "core.fsmonitorHook=false"];

export const HOOKS_OFF                    = ["core.hooksPath=/dev/null", ...HOOK_EVENTS.map((event) => `hook.${event}.enabled=false`)];

/** The `-c` pairs a write verb runs with: the program pins always, and the hooks off unless the server was started with --hooks. */
function configFor(options                    )           {
  return [...PROGRAMS_OFF, ...(options.hooks ? [] : HOOKS_OFF)];
}

                                                     

                            
                      
                      
                                       
                                                                                   
                                      
                              
                                                                                                      
                                                                                                                              
 

function pathsOf(value         , required         )                                          {
  if (value === undefined) {
    return required ? { error: "paths is required: a non-empty array of paths relative to the repository" } : { paths: [] };
  }
  if (!Array.isArray(value) || !value.every((p) => typeof p === "string")) {
    return { error: 'paths must be an array of strings, e.g. ["src/a.ts", "README.md"]' };
  }
  if (required && value.length === 0) {
    return { error: 'paths must not be empty (use ["."] for everything under the repository)' };
  }
  if (value.length > MAX_PATHS) {
    return { error: `at most ${MAX_PATHS} paths per call (got ${value.length})` };
  }
  let total = 0;
  for (const p of value            ) {
    const bytes = Buffer.byteLength(p, "utf8");
    total += bytes;
    if (p === "" || bytes > MAX_PATH_BYTES || p.includes("\0")) {
      return { error: `a path must be 1-${MAX_PATH_BYTES} bytes with no NUL byte` };
    }
  }
  if (total > MAX_PATHS_TOTAL_BYTES) {
    return { error: `the paths add up to ${total} bytes; at most ${MAX_PATHS_TOTAL_BYTES} per call` };
  }
  // defense in depth, as for the read verbs: the same floor the facades are held to (a path after -- is only a path to git)
  const violation = floorViolation(value            );
  if (violation) {
    return { error: `path "${violation}" is rejected: it can escape the repository, inject config, or invoke transport helpers` };
  }
  return { paths: value             };
}

/** Refuse a field the verb does not have: `args` and friends are how an agent would try to smuggle in a flag. */
function unknownField(args                         , allowed                   , verb        )                     {
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  return extra.length > 0 ? `${verb} takes ${allowed.join(", ")} and nothing else (got ${extra.join(", ")})` : undefined;
}

export const WRITE_VERBS                       = [
  {
    name: "git_add",
    description:
      "Stage files: git add -- <paths>. Paths are git pathspecs relative to the repository path (globs and :(...) magic work); use [\".\"] for everything. Takes no flags (no -f, -A, -p, -u). Deletions are staged with the same call naming the deleted path. Git hooks do not run unless the server was started with --hooks; filters a .gitattributes selects (LFS, say) still do.",
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    properties: {
      paths: { type: "array", items: { type: "string", minLength: 1, maxLength: MAX_PATH_BYTES }, minItems: 1, maxItems: MAX_PATHS, description: "Paths (pathspecs) to stage, relative to the repository path." },
    },
    required: ["paths"],
    build(args, options) {
      const bad = unknownField(args, ["paths", "repo"], "git_add");
      if (bad) {
        return { error: bad };
      }
      const p = pathsOf(args.paths, true);
      if ("error" in p) {
        return p;
      }
      return { argv: ["add", "--", ...p.paths], config: configFor(options) };
    },
  },
  {
    name: "git_commit",
    description:
      "Commit what is staged: git commit -m <message>. With paths (git pathspecs relative to the repository path), commit only those paths' current content and leave other staged changes staged; stage new files with git_add first, since an untracked path is an error. No --amend, no --allow-empty, no -a, no signing flags; git hooks do not run unless the server was started with --hooks. An empty commit is an error.",
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    properties: {
      message: { type: "string", minLength: 1, description: "The commit message, subject and body." },
      paths: { type: "array", items: { type: "string", minLength: 1, maxLength: MAX_PATH_BYTES }, maxItems: MAX_PATHS, description: "Commit only these paths (pathspecs relative to the repository path). Omit to commit the staged changes." },
    },
    required: ["message"],
    build(args, options) {
      const bad = unknownField(args, ["message", "paths", "repo"], "git_commit");
      if (bad) {
        return { error: bad };
      }
      const message = args.message;
      if (typeof message !== "string" || message.trim() === "") {
        return { error: "message is required: a non-empty string" };
      }
      if (message.includes("\0") || Buffer.byteLength(message, "utf8") > MAX_MESSAGE_BYTES) {
        return { error: `the message must have no NUL byte and be at most ${MAX_MESSAGE_BYTES} bytes` };
      }
      const p = pathsOf(args.paths, false);
      if ("error" in p) {
        return p;
      }
      return {
        argv: ["commit", "-m", message, ...(p.paths.length > 0 ? ["--", ...p.paths] : [])],
        config: configFor(options),
      };
    },
  },
];

export function writeVerbNamed(name         )                        {
  return WRITE_VERBS.find((v) => v.name === name);
}
