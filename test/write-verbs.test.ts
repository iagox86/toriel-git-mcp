import assert from "node:assert/strict";
import { test } from "node:test";
import { HOOK_EVENTS, HOOKS_OFF, PROGRAMS_OFF, MAX_MESSAGE_BYTES, MAX_PATH_BYTES, MAX_PATHS, MAX_PATHS_TOTAL_BYTES, WRITE_VERBS, writeVerbNamed } from "../src/write-verbs.ts";

const add = writeVerbNamed("git_add")!;
const commit = writeVerbNamed("git_commit")!;
const off = { hooks: false };
const on = { hooks: true };

test("git_add builds add -- paths, with no flag from input", () => {
  assert.deepEqual(add.build({ paths: ["a.txt", "dir/b.txt"] }, off), { argv: ["add", "--", "a.txt", "dir/b.txt"], config: [...PROGRAMS_OFF, ...HOOKS_OFF] });
  // a path that looks like a flag is a path: it follows --
  assert.deepEqual(add.build({ paths: ["--force", "-A"] }, off), { argv: ["add", "--", "--force", "-A"], config: [...PROGRAMS_OFF, ...HOOKS_OFF] });
});

test("git_add refuses missing, empty, malformed and oversized paths", () => {
  const fat = Array.from({ length: MAX_PATHS }, () => "\u00e9".repeat(MAX_PATH_BYTES / 2)); // 1000 paths of 4096 bytes: over the total
  for (const paths of [undefined, [], "a.txt", [1], [""], ["a\0b"], ["x".repeat(MAX_PATH_BYTES + 1)], ["\u00e9".repeat(MAX_PATH_BYTES / 2 + 1)], fat, Array.from({ length: MAX_PATHS + 1 }, (_, i) => `f${i}`)]) {
    assert.ok("error" in add.build({ paths }, off), JSON.stringify(paths)?.slice(0, 40));
  }
  assert.ok(MAX_PATHS * MAX_PATH_BYTES > MAX_PATHS_TOTAL_BYTES, "the total cap is tighter than count times length");
  assert.ok("argv" in add.build({ paths: ["\u00e9".repeat(MAX_PATH_BYTES / 2)] }, off), "a path is measured in bytes, and this one fits");
});

test("git_commit builds commit -m message, with the paths after -- when given", () => {
  assert.deepEqual(commit.build({ message: "fix the thing" }, off), { argv: ["commit", "-m", "fix the thing"], config: [...PROGRAMS_OFF, ...HOOKS_OFF] });
  assert.deepEqual(commit.build({ message: "m", paths: ["a", "b"] }, off), { argv: ["commit", "-m", "m", "--", "a", "b"], config: [...PROGRAMS_OFF, ...HOOKS_OFF] });
});

test("git_commit keeps a message that looks like a flag as the value of -m", () => {
  const built = commit.build({ message: "--amend" }, off);
  assert.deepEqual("argv" in built && built.argv, ["commit", "-m", "--amend"]);
});

test("both verbs turn the hooks off unless the server was started with --hooks", () => {
  for (const verb of [add, commit]) {
    const args = verb === add ? { paths: ["a"] } : { message: "m" };
    const off_ = verb.build(args, off) as { config: string[] };
    assert.ok(off_.config.includes("core.hooksPath=/dev/null"), `${verb.name}: file-based hooks`);
    for (const event of ["pre-commit", "commit-msg", "post-commit", "reference-transaction", "post-index-change", "pre-auto-gc"]) {
      assert.ok(off_.config.includes(`hook.${event}.enabled=false`), `${verb.name}: config-declared ${event} hooks`);
    }
    // --hooks lets hooks run, and nothing else: the program pins stay
    assert.deepEqual((verb.build(args, on) as { config: string[] }).config, [...PROGRAMS_OFF], `${verb.name} with --hooks`);
    assert.ok(off_.config.includes("core.fsmonitor=false") && off_.config.includes("core.fsmonitorHook=false"), `${verb.name}: fsmonitor`);
  }
  assert.equal(new Set(HOOK_EVENTS).size, HOOK_EVENTS.length, "no event listed twice");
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

test("the verbs' schemas bound each path and say the paths are pathspecs", () => {
  for (const verb of WRITE_VERBS) {
    const items = (verb.properties.paths as { items: { minLength: number; maxLength: number } }).items;
    assert.deepEqual([items.minLength, items.maxLength], [1, MAX_PATH_BYTES], verb.name);
    assert.match(verb.description, /pathspec/);
    assert.match(verb.description, /hooks do not run unless the server was started with --hooks/);
  }
});

test("the verbs are annotated as non-destructive so they can be granted as a class", () => {
  for (const verb of WRITE_VERBS) {
    assert.equal(verb.annotations.destructiveHint, false, verb.name);
    assert.notEqual(verb.annotations.readOnlyHint, true, verb.name);
  }
});
