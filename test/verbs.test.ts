import assert from "node:assert/strict";
import { test } from "node:test";
import { HOOKS_OFF, MAX_MESSAGE_BYTES, MAX_PATHS, VERBS, verbNamed } from "../src/verbs.ts";

const add = verbNamed("git_add")!;
const commit = verbNamed("git_commit")!;
const off = { hooks: false };
const on = { hooks: true };

test("git_add builds add -- paths, with no flag from input", () => {
  assert.deepEqual(add.build({ paths: ["a.txt", "dir/b.txt"] }, off), { argv: ["add", "--", "a.txt", "dir/b.txt"], config: [] });
  // a path that looks like a flag is a path: it follows --
  assert.deepEqual(add.build({ paths: ["--force", "-A"] }, off), { argv: ["add", "--", "--force", "-A"], config: [] });
});

test("git_add refuses missing, empty, malformed and oversized paths", () => {
  for (const paths of [undefined, [], "a.txt", [1], [""], ["a\0b"], ["x".repeat(5000)], Array.from({ length: MAX_PATHS + 1 }, (_, i) => `f${i}`)]) {
    assert.ok("error" in add.build({ paths }, off), JSON.stringify(paths)?.slice(0, 40));
  }
});

test("git_commit builds commit -m message, with the paths after -- when given", () => {
  assert.deepEqual(commit.build({ message: "fix the thing" }, off), { argv: ["commit", "-m", "fix the thing"], config: [...HOOKS_OFF] });
  assert.deepEqual(commit.build({ message: "m", paths: ["a", "b"] }, off), { argv: ["commit", "-m", "m", "--", "a", "b"], config: [...HOOKS_OFF] });
});

test("git_commit keeps a message that looks like a flag as the value of -m", () => {
  const built = commit.build({ message: "--amend" }, off);
  assert.deepEqual("argv" in built && built.argv, ["commit", "-m", "--amend"]);
});

test("git_commit turns the hooks off unless the server was started with --hooks", () => {
  assert.deepEqual("config" in commit.build({ message: "m" }, off) && (commit.build({ message: "m" }, off) as { config: string[] }).config, ["core.hooksPath=/dev/null"]);
  assert.deepEqual((commit.build({ message: "m" }, on) as { config: string[] }).config, []);
});

test("git_commit refuses a missing, blank or oversized message and bad paths", () => {
  for (const message of [undefined, "", "   \n", 5, "a\0b", "x".repeat(MAX_MESSAGE_BYTES + 1)]) {
    assert.ok("error" in commit.build({ message }, off), String(message).slice(0, 20));
  }
  assert.ok("error" in commit.build({ message: "m", paths: "a" }, off));
  assert.ok("error" in commit.build({ message: "m", paths: [""] }, off));
});

test("neither verb accepts a field it does not have: args, amend, all, flags", () => {
  for (const extra of [{ args: ["--amend"] }, { amend: true }, { all: true }, { "no-verify": true }]) {
    const a = add.build({ paths: ["a"], ...extra }, off);
    const c = commit.build({ message: "m", ...extra }, off);
    assert.match("error" in a ? a.error : "", /takes paths, repo and nothing else/, JSON.stringify(extra));
    assert.match("error" in c ? c.error : "", /takes message, paths, repo and nothing else/, JSON.stringify(extra));
  }
});

test("the verbs are annotated as non-destructive so they can be granted as a class", () => {
  for (const verb of VERBS) {
    assert.equal(verb.annotations.destructiveHint, false, verb.name);
    assert.notEqual(verb.annotations.readOnlyHint, true, verb.name);
  }
});
