/* generated from src/server.ts by scripts/build.mjs: do not edit; npm run build */ import { homedir } from "node:os";
import path from "node:path";
import { formatGitResult, runGit } from "./git.js";
import { classify, floorViolation,               } from "./policy.js";
import { invalidParams,                 } from "./protocol.js";
import { buildVerbArgv, REPO_PROPERTY, VERB_TOOLS,               } from "./verbs.js";
import { WRITE_VERBS,                } from "./write-verbs.js";

                                
                                                                                                                                   
                  
 

                      
               
                     
                      
                                       
                                       
              
 

                    
                 
                   
                      
                                       
                                      
             
 

/** A typed write verb (git_add, git_commit): named fields in, its own argv out, never gitClass "read". */
                         
                          
                    
                      
                                       
                                       
                
                   
 

                                                      

const ARGS_SCHEMA = {
  type: "object",
  properties: {
    args: {
      type: "array",
      items: { type: "string" },
      description:
        'git arguments, first element is the subcommand, e.g. ["log", "--oneline", "-5"]. Passed to git as argv, never through a shell.',
    },
    repo: {
      type: "string",
      description:
        "Path to the repository or worktree to operate on (absolute or ~-prefixed). Omit only when the server was started with --repository.",
    },
  },
  required: ["args"],
  additionalProperties: false,
}         ;

export function expandRepoPath(input        )         {
  if (input === "~") {
    return homedir();
  }
  if (input.startsWith("~/")) {
    return path.join(homedir(), input.slice(2));
  }
  return path.resolve(input);
}

export function buildTools(repo         )             {
  const scope = repo
    ? `All commands run in the pinned repository ${repo}; do not pass repo.`
    : "Every call must pass repo: a path to the repository or worktree to operate on (absolute or ~-prefixed).";
  const facades               = [
    {
      name: "git_read",
      gitClass: "read",
      description:
        `Run a read-only git command: status, log, diff, show, blame, branch (list forms), tag (list forms), stash list/show, config --get/--list, grep, rev-parse, ls-files, and similar. Mutating and network subcommands are rejected. ${scope}`,
      inputSchema: ARGS_SCHEMA,
      annotations: { readOnlyHint: true },
      verb: false,
    },
    {
      name: "git_write",
      gitClass: "write",
      description:
        `Run a repository-mutating git command: restore, switch, checkout, reset, revert, cherry-pick, rebase, merge, stash (push/pop/apply), branch/tag deletion or creation, and similar. No network operations. For plain staging and committing prefer git_add and git_commit, which take named fields instead of arguments. ${scope}`,
      inputSchema: ARGS_SCHEMA,
      annotations: { destructiveHint: true },
      verb: false,
    },
    {
      name: "git_net",
      gitClass: "net",
      description:
        `Run a network git command: push, pull, fetch, ls-remote, clone, submodule. Typically gated behind an approval rule in the permission config. ${scope}`,
      inputSchema: ARGS_SCHEMA,
      annotations: { destructiveHint: true, openWorldHint: true },
      verb: false,
    },
  ];
  // Structured verbs: typed params, server-built argv, read-class hardening
  // inherited from the shared execution path.
  const verbs             = VERB_TOOLS.map((tool) => ({
    name: tool.name,
    gitClass: "read",
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations,
    verb: true,
  }));
  // Typed write verbs: named fields, server-built argv, hooks off unless --hooks. Not read-class, so no read hardening; their own
  // floor is in write-verbs.ts.
  const writeVerbs                  = WRITE_VERBS.map((write) => ({
    name: write.name,
    gitClass: "write",
    description: `${write.description} ${scope}`,
    inputSchema: {
      type: "object",
      properties: { ...write.properties, repo: REPO_PROPERTY },
      required: write.required,
      additionalProperties: false,
    },
    annotations: write.annotations,
    verb: "write",
    write,
  }));
  return [...facades, ...verbs, ...writeVerbs];
}

export function createHandler(repo         , options                = {})             {
  const tools = buildTools(repo);
  return (method        , params         ) => {
    if (method === "tools/list") {
      return {
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: tool.annotations,
        })),
      };
    }

    const { name, arguments: callParams } = params     
                     
                          
     ;
    const spec = tools.find((tool) => tool.name === name);
    if (!spec) {
      return errorResult(`unknown tool: ${String(name)}`);
    }

    if (spec.verb === "write") {
      // The typed write verbs: an object of named fields (git_add, git_commit), their own argv, and config that keeps the
      // repository's hooks off unless the server was started with --hooks.
      if (callParams !== undefined && (typeof callParams !== "object" || callParams === null || Array.isArray(callParams))) {
        return errorResult(`parameters must be an object, e.g. { "paths": ["a.txt"] }`);
      }
      const fields = (callParams ?? {})                           ;
      const where = resolveRepoPath(repo, fields.repo, '{ "paths": ["a.txt"], "repo": "/home/me/project" }');
      if (where.error) {
        return errorResult(where.error);
      }
      const made = spec.write.build(fields, { hooks: options.hooks === true });
      if ("error" in made) {
        return errorResult(made.error);
      }
      return runGit(where.path, made.argv, { gitClass: "write", config: made.config }).then((result) => {
        const { text, isError } = formatGitResult(result);
        return { content: [{ type: "text", text }], isError };
      });
    }

    if (spec.verb) {
      // Structured verbs take an object of typed params, not the args array.
      // Omitted arguments is an empty object (every git_status/git_log param
      // is optional).
      if (
        callParams !== undefined &&
        (typeof callParams !== "object" || callParams === null || Array.isArray(callParams))
      ) {
        return errorResult(
          `parameters must be an object, e.g. { rev: "HEAD" }`,
        );
      }
      const record = (callParams ?? {})                           ;
      const built = buildVerbArgv(spec.name, record);
      if (built.error) {
        return errorResult(built.error);
      }
      const repoResolution = resolveRepoPath(repo, record.repo ?? undefined, '{ rev: "HEAD", repo: "/home/me/project" }');
      if (repoResolution.error) {
        return errorResult(repoResolution.error);
      }
      // Defense in depth: server-built argv must pass the same floor the
      // facades are held to. The builder guarantees it; the check is cheap.
      const violation = floorViolation(built.argv);
      if (violation) {
        return errorResult(
          `argument "${violation}" is rejected: it can escape the pinned repository, inject config, or invoke transport helpers`,
        );
      }
      return runGit(repoResolution.path, built.argv, { gitClass: "read" }).then((result) => {
        const { text, isError } = formatGitResult(result);
        return { content: [{ type: "text", text }], isError };
      });
    }

    const argv = (callParams                                  )?.args;
    if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === "string")) {
      throw invalidParams("args must be a non-empty array of strings, e.g. { args: [\"status\"] }");
    }
    const [cmd, ...rest] = argv;
    if (cmd.startsWith("-")) {
      return errorResult(
        `the first argument must be the git subcommand, not an option (got "${cmd}")`,
      );
    }

    const repoResolution = resolveRepoPath(repo, (callParams                                  )?.repo, '{ args: ["status"], repo: "/home/me/project" }');
    if (repoResolution.error) {
      return errorResult(repoResolution.error);
    }

    const violation = floorViolation(argv);
    if (violation) {
      return errorResult(
        `argument "${violation}" is rejected: it can escape the pinned repository, inject config, or invoke transport helpers`,
      );
    }

    const actual = classify(cmd, rest);
    if (actual === null) {
      return errorResult(`git subcommand "${cmd}" is not permitted by this server`);
    }
    if (actual !== spec.gitClass) {
      const owner = tools.find((tool) => tool.gitClass === actual)?.name ?? actual;
      return errorResult(
        `"${cmd}" with these arguments is a ${actual} operation; call ${owner} instead`,
      );
    }

    // actual === spec.gitClass past the check above; passing the class lets
    // runGit apply read-class hardening (no-helper flags, GIT_ALLOW_PROTOCOL=file).
    return runGit(repoResolution.path, argv, { gitClass: actual }).then((result) => {
      const { text, isError } = formatGitResult(result);
      return { content: [{ type: "text", text }], isError };
    });
  };
}

// Shared repo pin/expand handling for facades and verbs. Returns the path to
// run in, or an error message for the response.
function resolveRepoPath(
  pinned                    ,
  requested         ,
  example        ,
)                                       {
  // a null repo counts as omitted, as a client that sends null for an unset field means it
  requested = requested ?? undefined;
  if (pinned) {
    if (requested !== undefined) {
      return { error: `this server is pinned to ${pinned}; omit the repo argument` };
    }
    return { path: pinned };
  }
  if (typeof requested !== "string" || requested.trim() === "") {
    return { error: `repo is required: pass the path to the repository or worktree, e.g. ${example}` };
  }
  return { path: expandRepoPath(requested) };
}

function errorResult(text        )                                                               {
  return { content: [{ type: "text", text }], isError: true };
}
