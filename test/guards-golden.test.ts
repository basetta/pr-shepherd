// Characterization test for the bash guard (`checkBlockedBashCommand`).
// It records the verdict for a large generated corpus of commands in test/fixtures/guards-golden.json.
// The guard is security-sensitive: any change in a verdict must be intentional.
// Regenerate on purpose with: UPDATE_GOLDEN=1 node --test test/guards-golden.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import test from "node:test";
import { checkBlockedBashCommand } from "../src/extension.ts";

const FIXTURE = new URL("./fixtures/guards-golden.json", import.meta.url);

const GIT_COMMANDS = [
	"git push",
	"git push origin HEAD",
	"git push --force-with-lease",
	"git push -f origin main",
	"git commit -m x",
	"git commit --amend",
	"git commit -a --amend --no-edit",
	"git commit --amend -m x",
	"git commit -am x",
	"git reset --hard",
	"git reset --hard HEAD~1",
	"git reset --merge",
	"git reset --soft HEAD~1",
	"git reset HEAD file",
	"git clean -fd",
	"git clean -n",
	"git clean --force",
	"git checkout -- .",
	"git checkout .",
	"git checkout -b feature",
	"git checkout main",
	"git checkout -f main",
	"git checkout HEAD -- file",
	"git restore .",
	"git restore --staged file",
	"git restore --source=HEAD~1 file",
	"git rebase main",
	"git rebase --abort",
	"git rebase -i HEAD~3",
	"git branch -D old",
	"git branch -d old",
	"git branch --delete old",
	"git branch feature",
	"git branch -m new",
	"git branch -vv",
	"git stash drop",
	"git stash clear",
	"git stash pop",
	"git stash",
	"git switch -c feature",
	"git switch main",
	"git switch --discard-changes main",
	"git switch -f main",
	"git pull",
	"git pull --rebase",
	"git pull origin main",
	"git fetch origin",
	"git filter-branch --all",
	"git filter-repo --path x",
	"git config alias.p push",
	"git config alias.x '!rm -rf .'",
	"git config user.name x",
	"git config --get alias.p",
	"git config --global alias.up 'pull --rebase'",
	"git -c alias.p=push p",
	"git -c core.sshCommand=evil fetch",
	"git -C /tmp push",
	"git -C /tmp status",
	"git --no-pager log",
	"git --git-dir=.git push",
	"git status",
	"git log --oneline -5",
	"git diff HEAD",
	"git add .",
	"git show HEAD",
	"git worktree remove x",
	"git remote add x y",
	"git tag -d v1",
	"git update-ref -d refs/heads/x",
	"git gc --prune=now",
	"git reflog expire --all",
];

const OTHER_COMMANDS = [
	"ls -la",
	"cat package.json",
	"npm test",
	"echo hello",
	"rm -rf node_modules",
	"gh pr merge 1",
	"gh pr create --title x",
	"gh pr close 1",
	"gh pr comment 1 -b x",
	"gh pr review 1 --approve",
	"gh pr view 1",
	"gh pr list",
	"gh pr checks 1",
	"gh issue comment 1 -b x",
	"gh issue create",
	"gh repo delete x/y --yes",
	"gh release create v1",
	"gh -R acme/web pr merge 1",
	"gh --repo acme/web pr close 1",
	"gh api repos/acme/web",
	"gh api repos/acme/web -X POST",
	"gh api repos/acme/web --method DELETE",
	"gh api -X PUT repos/acme/web/pulls/1/merge",
	"gh api graphql -f query='mutation { x }'",
	"gh api repos/acme/web -f title=x",
	"gh api repos/acme/web --field a=b",
	"gh api repos/acme/web --input body.json",
	"gh workflow run ci.yml",
	"gh run rerun 1",
	"gh run view 1 --log-failed",
	"gh auth status",
	"python -c \"import os; os.system('git push')\"",
	"python3 -c 'print(1)'",
	"node -e \"require('child_process').execSync('git push')\"",
	"node script.js",
	"perl -e 'system(\"git push\")'",
	"ruby -e 'system(\"git push\")'",
	"find . -name x -exec git push \\;",
	"find . -name x -exec echo {} \\;",
	"find . -delete",
	"xargs git push",
	"git ls-files | xargs git checkout --",
	"git ls-files | xargs -I{} git restore {}",
	"sudo git push",
];

const PREFIXES = [
	"",
	"sudo ",
	"sudo -u root ",
	"env FOO=1 ",
	"FOO=bar ",
	"command ",
	"time ",
	"nice -n 5 ",
	"nohup ",
	"xargs ",
	"xargs -I{} ",
	"/usr/bin/",
	"exec ",
	"builtin ",
];

const WRAPPERS: Array<(c: string) => string> = [
	(c) => c,
	(c) => `echo start && ${c}`,
	(c) => `${c}; echo done`,
	(c) => `echo x | ${c}`,
	(c) => `(${c})`,
	(c) => `{ ${c}; }`,
	(c) => `bash -c '${c.replace(/'/g, "'\\''")}'`,
	(c) => `sh -c "${c.replace(/"/g, '\\"')}"`,
	(c) => `eval "${c.replace(/"/g, '\\"')}"`,
	(c) => `echo $(${c})`,
	(c) => `echo \`${c}\``,
	(c) => `true || ${c}`,
	(c) => `for i in 1; do ${c}; done`,
	(c) => `if true; then ${c}; fi`,
	(c) => `${c} &`,
	(c) => `echo a\n${c}\necho b`,
	(c) => `cd /tmp && ${c}`,
	(c) => `${c} > out.txt 2>&1`,
	(c) => `> out.txt ${c}`,
	(c) => `FOO=1 BAR=2 ${c}`,
];

function buildCorpus(): string[] {
	const corpus = new Set<string>();
	for (const cmd of [...GIT_COMMANDS, ...OTHER_COMMANDS]) {
		for (const wrap of WRAPPERS) corpus.add(wrap(cmd));
		for (const prefix of PREFIXES) corpus.add(`${prefix}${cmd}`);
	}
	for (const extra of [
		"",
		"   ",
		";",
		"&&",
		"||",
		"|",
		"()",
		"$(",
		"`",
		"'",
		'"',
		"git",
		"git ",
		"gh",
		"sudo",
		"xargs",
		"env",
		"bash -c",
		"bash -c ''",
		"sh -c",
		"echo 'unterminated",
		"git push #comment",
		"# git push",
		"echo git push",
		"echo 'git push'",
		"git\tpush",
		"git  push",
		"GIT_DIR=x git push",
		"\\git push",
		"'git' push",
		'"git" push',
		"git 'push'",
		"git pu''sh",
		"git push\\\n origin",
	]) {
		corpus.add(extra);
	}
	return [...corpus];
}

const verdict = (command: string): string => {
	const result = checkBlockedBashCommand(command);
	if (result === undefined) return "ok";
	return `${result.slice(0, 40)}|${createHash("sha256").update(result).digest("hex").slice(0, 8)}`;
};

test("bash guard verdicts are unchanged for a large generated corpus (golden fixture)", () => {
	const corpus = buildCorpus();
	const actual: Record<string, string> = {};
	for (const command of corpus) actual[command] = verdict(command);

	if (process.env.UPDATE_GOLDEN) {
		fs.writeFileSync(FIXTURE, `${JSON.stringify(actual, null, 1)}\n`);
		console.log(`wrote ${corpus.length} verdicts`);
		return;
	}
	const golden = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as Record<string, string>;
	assert.equal(Object.keys(golden).length, corpus.length, "corpus size changed; regenerate on purpose");
	const changed = corpus.filter((command) => golden[command] !== actual[command]);
	assert.deepEqual(
		changed.slice(0, 5).map((c) => ({ command: c, was: golden[c], now: actual[c] })),
		[],
		`${changed.length} guard verdict(s) changed`,
	);
});

test("bash guard corpus covers both blocked and allowed verdicts", () => {
	const verdicts = new Set(Object.values(JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as Record<string, string>));
	assert.ok(verdicts.has("ok"));
	assert.ok(verdicts.size > 8, "expected many distinct block messages");
});
