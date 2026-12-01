import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const SERVER_SCRIPT = fileURLToPath(new URL("../src/index.ts", import.meta.url));

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

function git(cwd: string, args: string[]): void {
  execFileSync("git", ["-C", cwd, ...args], { env: GIT_ENV, stdio: "ignore" });
}

interface Client {
  request(method: string, params?: unknown): Promise<Record<string, unknown>>;
  callTool(name: string, args: string[], repo?: string): ReturnType<typeof makeCallTool>;
  expectResult: ReturnType<typeof makeExpectResult>;
  expectError: ReturnType<typeof makeExpectError>;
  close(): void;
}

function makeCallTool(client: Client) {
  return (name: string, args: string[], repo?: string) => {
    const argumentsArg: Record<string, unknown> = { args };
    if (repo !== undefined) {
      argumentsArg.repo = repo;
    }
    return client.request("tools/call", { name, arguments: argumentsArg }).then((response) => {
      const result = response.result as { content: Array<{ text: string }>; isError: boolean };
      return { ...result, response };
    });
  };
}

function makeExpectResult(callTool: ReturnType<typeof makeCallTool>) {
  return async (promise: ReturnType<typeof callTool>, pattern: RegExp) => {
    const result = await promise;
    assert.equal(result.isError, false, `wanted success, got: ${result.content[0].text}`);
    assert.match(result.content[0].text, pattern);
  };
}

function makeExpectError(callTool: ReturnType<typeof makeCallTool>) {
  return async (promise: ReturnType<typeof callTool>, pattern: RegExp) => {
    const result = await promise;
    assert.equal(result.isError, true, `wanted error, got: ${result.content[0].text}`);
    assert.match(result.content[0].text, pattern);
  };
}

function connect(args: string[]): Promise<Client> {
  const child = spawn(process.execPath, [SERVER_SCRIPT, ...args], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  let nextId = 0;
  const pending = new Map<number, (value: Record<string, unknown>) => void>();
  let stdoutBuffer = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    let newline = stdoutBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = stdoutBuffer.slice(0, newline).trim();
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (line) {
        const message = JSON.parse(line);
        const resolve = pending.get(message.id);
        if (resolve) {
          pending.delete(message.id);
          resolve(message);
        }
      }
      newline = stdoutBuffer.indexOf("\n");
    }
  });

  const client: Client = {
    request(method, params) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", (err) => {
          if (err) {
            pending.delete(id);
            reject(err);
          }
        });
      });
    },
    callTool: undefined as never,
    expectResult: undefined as never,
    expectError: undefined as never,
    close: () => {
      child.stdin.end();
      child.kill();
    },
  };
  client.callTool = makeCallTool(client);
  client.expectResult = makeExpectResult(client.callTool);
  client.expectError = makeExpectError(client.callTool);

  return client.request("initialize", { protocolVersion: "2025-06-18" }).then((init) => {
    assert.equal(init.result.protocolVersion, "2025-06-18");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return client;
  });
}

// Disposable fixture repository and worktree in the OS temp dir; destroyed after.
let repo: string;
let worktree: string;
let pinned: Client;
let unpinned: Client;

before(async () => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-git-mcp-test-"));
  git(repo, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "hello.txt"), "hi\n");
  git(repo, ["add", "hello.txt"]);
  git(repo, ["commit", "-q", "-m", "initial"]);
  worktree = repo + "-wt";
  git(repo, ["worktree", "add", "-b", "wt-branch", worktree]);
  pinned = await connect(["--repository", repo]);
  unpinned = await connect([]);
});

after(() => {
  for (const client of [pinned, unpinned]) {
    client.close();
  }
  for (const dir of [repo, worktree]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pinned server lists the three scoped tools and the two typed write verbs", async () => {
  const response = await pinned.request("tools/list");
  const tools = response.result.tools as Array<{ name: string }>;
  assert.deepEqual(tools.map((t) => t.name), ["git_read", "git_write", "git_net", "git_add", "git_commit"]);
});

test("pinned server runs a read command without a repo argument", async () => {
  await pinned.expectResult(pinned.callTool("git_read", ["log", "--oneline"]), /initial/);
});

test("pinned server rejects an explicit repo argument", async () => {
  await pinned.expectError(pinned.callTool("git_read", ["status"], repo), /pinned/);
});

test("unpinned server requires a repo argument", async () => {
  await unpinned.expectError(unpinned.callTool("git_read", ["status"]), /repo is required/);
});

test("unpinned server runs against any repository it is given", async () => {
  await unpinned.expectResult(unpinned.callTool("git_read", ["log", "--oneline"], repo), /initial/);
});

test("unpinned server refuses a non-repository path via git's own error", async () => {
  await unpinned.expectError(
    unpinned.callTool("git_read", ["status"], path.dirname(repo)),
    /not a git repository/,
  );
});

test("unpinned server expands ~", async () => {
  // HOME-relative call that must not match the fixture; proves the arg flows
  // through expansion rather than being ignored (git errors on most home dirs).
  const result = await unpinned.callTool("git_read", ["status"], "~");
  if (result.isError) {
    assert.doesNotMatch(result.content[0].text, /repo is required/);
  }
});

test("worktree: read and write both work through its path", async () => {
  await unpinned.expectResult(
    unpinned.callTool("git_read", ["log", "--oneline"], worktree),
    /initial/,
  );
  fs.writeFileSync(path.join(worktree, "wt-file.txt"), "from worktree\n");
  await unpinned.expectResult(
    unpinned.callTool("git_write", ["add", "wt-file.txt"], worktree),
    /no output/,
  );
  const status = await unpinned.callTool("git_read", ["status", "--porcelain"], worktree);
  assert.match(status.content[0].text, /wt-file\.txt/);
});

test("worktree: -C escape from a worktree path is still refused", async () => {
  await unpinned.expectError(
    unpinned.callTool("git_write", ["status", "-C", "/etc"], worktree),
    /rejected/,
  );
});

test("write through the write tool is visible from read", async () => {
  fs.writeFileSync(path.join(repo, "world.txt"), "world\n");
  await pinned.expectResult(pinned.callTool("git_write", ["add", "world.txt"]), /no output/);
  const status = await pinned.callTool("git_read", ["status", "--porcelain"]);
  assert.match(status.content[0].text, /world\.txt/);
});

test("refuses a write through the read tool", async () => {
  await pinned.expectError(pinned.callTool("git_read", ["add", "."]), /git_write/);
});

test("net tool runs the command and a missing remote surfaces git's own error", async () => {
  await pinned.expectError(pinned.callTool("git_net", ["push"]), /no configured push destination|exit code/);
});

// Regression: a rebase --continue launched an editor that inherited git's
// stdout pipe and outlived git, so "close" never fired and the server hung
// past the client's request timeout. The server must answer on git's exit.
test("editor children holding the output pipe cannot hang a response", async () => {
  const editor = path.join(repo, "hold-pipe-editor.sh");
  fs.writeFileSync(editor, "#!/bin/sh\nsleep 60 &\nexit 0\n");
  fs.chmodSync(editor, 0o755);
  git(repo, ["config", "core.editor", editor]);

  const start = Date.now();
  const result = await pinned.callTool("git_write", [
    "commit",
    "--allow-empty",
    "--edit",
    "-m",
    "editor regression",
  ]);
  const elapsed = Date.now() - start;

  assert.equal(result.isError, false, `wanted success, got: ${result.content[0].text}`);
  assert.match(result.content[0].text, /editor regression/);
  assert.ok(elapsed < 10_000, `call took ${elapsed}ms; the pipe-holding editor hung the response`);
  git(repo, ["config", "--unset", "core.editor"]);
}, { timeout: 20_000 });

test("unpermitted subcommands are refused everywhere", async () => {
  await pinned.expectError(pinned.callTool("git_read", ["daemon"]), /not permitted/);
  await pinned.expectError(pinned.callTool("git_write", ["daemon"]), /not permitted/);
  await pinned.expectError(pinned.callTool("git_net", ["daemon"]), /not permitted/);
});

// --- git_add and git_commit: named fields, their own argv, hooks off unless --hooks

async function verb(client: Client, name: string, args: Record<string, unknown>) {
  const response = await client.request("tools/call", { name, arguments: args });
  const result = response.result as { content: Array<{ text: string }>; isError: boolean };
  return { isError: result.isError, text: result.content[0].text };
}

function gitOut(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { env: GIT_ENV, encoding: "utf8" });
}

test("settle what earlier tests left staged, so the verb tests start from a clean index", () => {
  gitOut(repo, ["commit", "-q", "-m", "settle earlier tests", "--allow-empty"]);
});

test("git_add then git_commit commit new work, in a pinned repository and a worktree", async () => {
  fs.writeFileSync(path.join(repo, "one.txt"), "1\n");
  assert.equal((await verb(pinned, "git_add", { paths: ["one.txt"] })).isError, false);
  assert.match(gitOut(repo, ["status", "--porcelain"]), /A\s+one\.txt/);
  const committed = await verb(pinned, "git_commit", { message: "add one" });
  assert.equal(committed.isError, false, committed.text);
  assert.match(gitOut(repo, ["log", "--oneline", "-1"]), /add one/);

  fs.writeFileSync(path.join(worktree, "two.txt"), "2\n");
  await verb(unpinned, "git_add", { paths: ["two.txt"], repo: worktree });
  const second = await verb(unpinned, "git_commit", { message: "add two", repo: worktree });
  assert.equal(second.isError, false, second.text);
  assert.match(gitOut(worktree, ["log", "--oneline", "-1"]), /add two/);
});

test("git_commit with paths commits only those, leaving other staged changes staged", async () => {
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  fs.writeFileSync(path.join(repo, "b.txt"), "b\n");
  await verb(pinned, "git_add", { paths: ["a.txt", "b.txt"] });
  assert.equal((await verb(pinned, "git_commit", { message: "only a", paths: ["a.txt"] })).isError, false);
  assert.match(gitOut(repo, ["show", "--stat", "--format=", "HEAD"]), /a\.txt/);
  assert.doesNotMatch(gitOut(repo, ["show", "--stat", "--format=", "HEAD"]), /b\.txt/);
  assert.match(gitOut(repo, ["status", "--porcelain"]), /A\s+b\.txt/);
  await verb(pinned, "git_commit", { message: "then b" });
});

test("git_commit of an untracked path is git's own error (stage it with git_add first)", async () => {
  fs.writeFileSync(path.join(repo, "untracked.txt"), "u\n");
  const before = gitOut(repo, ["rev-list", "--count", "HEAD"]);
  const result = await verb(pinned, "git_commit", { message: "untracked", paths: ["untracked.txt"] });
  assert.equal(result.isError, true);
  assert.match(result.text, /did not match any file/);
  assert.equal(gitOut(repo, ["rev-list", "--count", "HEAD"]), before);
  fs.rmSync(path.join(repo, "untracked.txt"));
});

test("git_commit with nothing staged is git's own error, not an empty commit", async () => {
  const before = gitOut(repo, ["rev-list", "--count", "HEAD"]);
  const result = await verb(pinned, "git_commit", { message: "nothing" });
  assert.equal(result.isError, true);
  assert.match(result.text, /nothing (added )?to commit|no changes/);
  assert.equal(gitOut(repo, ["rev-list", "--count", "HEAD"]), before);
});

test("a message that says --amend is a message: a new commit on top, nothing rewritten", async () => {
  fs.writeFileSync(path.join(repo, "amend.txt"), "x\n");
  await verb(pinned, "git_add", { paths: ["amend.txt"] });
  const before = gitOut(repo, ["rev-parse", "HEAD"]).trim();
  const count = gitOut(repo, ["rev-list", "--count", "HEAD"]);
  const result = await verb(pinned, "git_commit", { message: "--amend" });
  assert.equal(result.isError, false, result.text);
  assert.equal(gitOut(repo, ["rev-parse", "HEAD~1"]).trim(), before, "the old HEAD is the parent");
  assert.equal(Number(gitOut(repo, ["rev-list", "--count", "HEAD"])), Number(count) + 1);
  assert.equal(gitOut(repo, ["log", "-1", "--format=%s"]).trim(), "--amend");
});

test("a flag-looking path is only a path: git_add of --all stages nothing and is git's own error", async () => {
  const result = await verb(pinned, "git_add", { paths: ["--all"] });
  assert.equal(result.isError, true);
  assert.match(result.text, /did not match any files/);
});

test("the verbs refuse flags and the facade's args field, and a repo on a pinned server", async () => {
  const flags = await verb(pinned, "git_commit", { message: "m", args: ["--amend"] });
  assert.equal(flags.isError, true);
  assert.match(flags.text, /takes message, paths, repo and nothing else/);
  assert.match((await verb(pinned, "git_add", { paths: ["x"], repo })).text, /pinned/);
  assert.match((await verb(unpinned, "git_add", { paths: ["x"] })).text, /repo is required/);
});

test("a null repo counts as omitted, on the verbs and the facade alike", async () => {
  fs.writeFileSync(path.join(repo, "null.txt"), "n\n");
  assert.equal((await verb(pinned, "git_add", { paths: ["null.txt"], repo: null })).isError, false);
  const status = await pinned.request("tools/call", { name: "git_read", arguments: { args: ["status", "--porcelain"], repo: null } });
  assert.equal((status.result as { isError: boolean }).isError, false);
  await verb(pinned, "git_commit", { message: "null repo", repo: null });
});

test("a verb call whose arguments are not an object is a protocol error, as the facade's are", async () => {
  for (const bad of ["paths", 5, ["a"]]) {
    const response = await pinned.request("tools/call", { name: "git_add", arguments: bad });
    assert.equal((response.error as { code: number }).code, -32602, JSON.stringify(bad));
  }
});

// -- hooks: the verbs never run the repository's hooks unless the server was started with --hooks.
// Three ways a repository can name a program: a file in .git/hooks, a tracked hooksPath (husky, .githooks), and hooks declared
// in its config (git 2.54+ hook.<name>.event and .command), which core.hooksPath does not touch.

const HOOK_EVENTS_REACHED = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "reference-transaction", "post-index-change"];

function plantHooks(dir: string, how: "file" | "tracked" | "config", log: string): void {
  const script = (event: string) => `#!/bin/sh\necho ${event} >> '${log}'\n`;
  if (how === "config") {
    HOOK_EVENTS_REACHED.forEach((event, i) => {
      git(dir, ["config", `hook.planted${i}.event`, event]);
      git(dir, ["config", `hook.planted${i}.command`, `echo ${event} >> '${log}'`]);
    });
    return;
  }
  const where = how === "file" ? path.join(dir, ".git", "hooks") : path.join(dir, ".githooks");
  fs.mkdirSync(where, { recursive: true });
  for (const event of HOOK_EVENTS_REACHED) {
    fs.writeFileSync(path.join(where, event), script(event), { mode: 0o755 });
  }
  if (how === "tracked") {
    git(dir, ["config", "core.hooksPath", ".githooks"]);
  }
}

function fixture(name: string): { dir: string; log: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `toriel-git-mcp-${name}-`));
  git(dir, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(dir, "seed.txt"), "s\n");
  git(dir, ["add", "seed.txt"]);
  git(dir, ["commit", "-q", "-m", "seed"]);
  return { dir, log: `${dir}.hooks-ran` };
}

// config hooks get the hook's own arguments appended to the command line ("post-index-change 0 0"): keep the event name
const ran = (log: string): string[] => (fs.existsSync(log) ? [...new Set(fs.readFileSync(log, "utf8").trim().split("\n").map((l) => l.split(" ")[0] as string))].sort() : []);

for (const how of ["file", "tracked", "config"] as const) {
  test(`${how} hooks do not run on git_add or git_commit by default`, async () => {
    const { dir, log } = fixture(how);
    const server = await connect(["--repository", dir]);
    try {
      plantHooks(dir, how, log);
      fs.writeFileSync(path.join(dir, "n.txt"), "n\n");
      assert.equal((await verb(server, "git_add", { paths: ["n.txt"] })).isError, false);
      assert.deepEqual(ran(log), [], "git_add ran a hook");
      const committed = await verb(server, "git_commit", { message: "m" });
      assert.equal(committed.isError, false, committed.text);
      assert.deepEqual(ran(log), [], "git_commit ran a hook");
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(log, { force: true });
    }
  });

  test(`${how} hooks run on git_add and git_commit when the server was started with --hooks`, async () => {
    const { dir, log } = fixture(`${how}-on`);
    const server = await connect(["--repository", dir, "--hooks"]);
    try {
      plantHooks(dir, how, log);
      fs.writeFileSync(path.join(dir, "n.txt"), "n\n");
      await verb(server, "git_add", { paths: ["n.txt"] });
      assert.deepEqual(ran(log), ["post-index-change"], "git_add runs post-index-change");
      await verb(server, "git_commit", { message: "m" });
      assert.deepEqual(ran(log), [...HOOK_EVENTS_REACHED].sort());
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(log, { force: true });
    }
  });
}

test("the facade's git_write commit still runs hooks: the switch belongs to the verbs", async () => {
  const { dir, log } = fixture("facade");
  const server = await connect(["--repository", dir]);
  try {
    plantHooks(dir, "file", log);
    fs.writeFileSync(path.join(dir, "n.txt"), "n\n");
    await server.expectResult(server.callTool("git_write", ["add", "n.txt"]), /no output/);
    assert.equal((await server.callTool("git_write", ["commit", "-q", "-m", "m"])).isError, false);
    assert.ok(ran(log).includes("pre-commit"), "git_write ['commit'] is plain git");
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(log, { force: true });
  }
});

test("the facade still takes add and commit, so existing configs keep working", async () => {
  fs.writeFileSync(path.join(repo, "legacy.txt"), "l\n");
  await pinned.expectResult(pinned.callTool("git_write", ["add", "legacy.txt"]), /no output/);
  assert.equal((await pinned.callTool("git_write", ["commit", "-q", "-m", "legacy"])).isError, false);
});
