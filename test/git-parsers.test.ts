import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCheckBucket } from "../src/git/ci.ts";
import { parsePaginatedJsonArray } from "../src/git/comments.ts";

test("normalizeCheckBucket trusts a known bucket and falls back to the check state", () => {
	assert.equal(normalizeCheckBucket("PASS", undefined), "pass");
	assert.equal(normalizeCheckBucket("fail", "SUCCESS"), "fail");
	assert.equal(normalizeCheckBucket(undefined, "TIMED_OUT"), "fail");
	assert.equal(normalizeCheckBucket("", "neutral"), "pass");
	assert.equal(normalizeCheckBucket(undefined, "IN_PROGRESS"), "pending");
	assert.equal(normalizeCheckBucket(undefined, "SKIPPED"), "skipping");
	assert.equal(normalizeCheckBucket(undefined, "CANCELLED"), "cancel");
	assert.equal(normalizeCheckBucket("weird", "???"), "unknown");
	assert.equal(normalizeCheckBucket(undefined, undefined), "unknown");
});

test("parsePaginatedJsonArray merges gh --paginate page concatenations and tolerates empty or non-array output", () => {
	assert.deepEqual(parsePaginatedJsonArray<number>(""), []);
	assert.deepEqual(parsePaginatedJsonArray<number>("  \n"), []);
	assert.deepEqual(parsePaginatedJsonArray<number>("[1,2]"), [1, 2]);
	assert.deepEqual(parsePaginatedJsonArray<number>("[1,2][3]\n[4]"), [1, 2, 3, 4]);
	assert.deepEqual(parsePaginatedJsonArray<number>('{"a":1}'), []);
	assert.throws(() => parsePaginatedJsonArray("[1,"), SyntaxError);
});
