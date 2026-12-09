import assert from "node:assert/strict";
import test from "node:test";
import {
	commandBase,
	splitShellSegments,
	stripCommandWrappers,
	tokenizeShellSegment,
} from "../src/extension/guards/shell-parse.ts";

test("splitShellSegments splits on operators, newlines, groups, and substitutions but not inside quotes", () => {
	assert.deepEqual(splitShellSegments("a && b; c | d"), ["a", "b", "c", "d"]);
	assert.deepEqual(splitShellSegments("echo 'a && b' && c"), ["echo 'a && b'", "c"]);
	assert.deepEqual(splitShellSegments('echo "x;y"; z'), ['echo "x;y"', "z"]);
	assert.deepEqual(splitShellSegments("a\nb"), ["a", "b"]);
	assert.deepEqual(splitShellSegments("(a; b)"), ["a", "b"]);
	assert.deepEqual(splitShellSegments("echo $(a && b)"), ["echo", "a", "b"]);
	assert.deepEqual(splitShellSegments("a || b &"), ["a", "b"]);
	assert.deepEqual(splitShellSegments("x > f; y"), ["x > f", "y"]);
});

test("tokenizeShellSegment removes quotes and joins split words", () => {
	assert.deepEqual(tokenizeShellSegment("git push origin"), ["git", "push", "origin"]);
	assert.deepEqual(tokenizeShellSegment("git 'push' \"x y\""), ["git", "push", "x y"]);
	assert.deepEqual(tokenizeShellSegment("git pu''sh"), ["git", "push"]);
	assert.deepEqual(tokenizeShellSegment("FOO=1 git status"), ["FOO=1", "git", "status"]);
	assert.deepEqual(tokenizeShellSegment("echo \\ a"), ["echo", " a"]);
});

test("stripCommandWrappers unwraps sudo, env, xargs, nice, and command to the real command", () => {
	assert.deepEqual(stripCommandWrappers(["sudo", "git", "push"]).tokens, ["git", "push"]);
	assert.deepEqual(stripCommandWrappers(["env", "FOO=1", "git", "push"]).tokens, ["git", "push"]);
	assert.deepEqual(stripCommandWrappers(["xargs", "-I{}", "git", "restore", "{}"]).tokens, ["git", "restore", "{}"]);
	assert.deepEqual(stripCommandWrappers(["nice", "-n", "5", "git", "status"]).tokens, ["git", "status"]);
	assert.deepEqual(stripCommandWrappers(["command", "git", "push"]).tokens, ["git", "push"]);
	assert.deepEqual(stripCommandWrappers(["git", "push"]).tokens, ["git", "push"]);
});

test("commandBase strips directories", () => {
	assert.equal(commandBase("/usr/bin/git"), "git");
	assert.equal(commandBase("git"), "git");
});
