// Barrel: bash guard split into src/extension/guards/* (parser, option tables, git/gh rules, block messages).
export { checkBlockedBashCommand, isDirectGitPushCommand } from "./guards/check.ts";
