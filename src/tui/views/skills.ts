import type { DiscoveredSkill, SkillSource } from "../../skills.ts";
import { BOLD, BRIGHT_GREEN, CYAN, DIM, GREEN, INVERSE, MAGENTA, padRight, RESET, truncateAnsi, truncatePlain, YELLOW } from "../ansi.ts";
import { applySelectedRowBg, BG_PILL_ACTIVE, FG_BORDER, FG_MUTED, FG_TEXT } from "../theme.ts";

export function formatSkillSourceBadge(source: SkillSource): string {
	switch (source) {
		case "repo":
			return `${GREEN}[repo]${RESET}`;
		case "config":
			return `${CYAN}[config]${RESET}`;
		case "user":
			return `${MAGENTA}[user]${RESET}`;
		case "pi":
			return `${YELLOW}[pi]${RESET}`;
		case "claude":
			return `${BRIGHT_GREEN}[claude]${RESET}`;
	}
}

export function filterSkills(skills: readonly DiscoveredSkill[], query: string): DiscoveredSkill[] {
	const trimmed = query.trim().toLowerCase();
	if (!trimmed) return [...skills];
	const terms = trimmed.split(/\s+/).filter(Boolean);
	const scored: Array<{ skill: DiscoveredSkill; score: number }> = [];
	for (const skill of skills) {
		const nameLower = skill.name.toLowerCase();
		const descLower = skill.description.toLowerCase();
		const srcLower = skill.source.toLowerCase();
		const haystack = `${nameLower} ${descLower} ${srcLower} ${skill.filePath.toLowerCase()}`;
		let allMatch = true;
		let score = 0;
		for (const term of terms) {
			if (!haystack.includes(term)) {
				allMatch = false;
				break;
			}
			if (nameLower === term) score += 100;
			else if (nameLower.startsWith(term)) score += 60;
			else if (nameLower.includes(term)) score += 35;
			else if (srcLower === term) score += 20;
			else score += 10;
		}
		if (allMatch) {
			scored.push({ skill, score });
		}
	}
	scored.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
	return scored.map((s) => s.skill);
}

export interface RenderSkillPickerOptions {
	readonly ownerRepo: string;
	readonly skills: readonly DiscoveredSkill[];
	readonly totalCount: number;
	readonly selectedIndex: number;
	readonly selectedNames: ReadonlySet<string>;
	readonly query: string;
	readonly cols: number;
	readonly height: number;
}

export function renderSkillPickerPane(options: RenderSkillPickerOptions): string[] {
	const { ownerRepo, skills, totalCount, selectedIndex, selectedNames, query, cols, height } = options;
	const chosenCount = selectedNames.size;
	const selBadge =
		chosenCount > 0
			? `${BG_PILL_ACTIVE}${GREEN}${BOLD} ${chosenCount} selected: ${truncatePlain([...selectedNames].join(", "), Math.max(12, Math.floor(cols * 0.35)))} ${RESET}`
			: `${BG_PILL_ACTIVE}${CYAN}${BOLD} 0 selected (ad-hoc task) ${RESET}`;

	const searchLine = ` ${YELLOW}${BOLD}Filter:${RESET} ${FG_TEXT}${query}${RESET}${INVERSE} ${RESET}  ${FG_MUTED}(${skills.length}/${totalCount} skills — type to filter, Space toggle, c clear, Enter continue)${RESET}`;
	const lines: string[] = [
		truncateAnsi(` ${FG_TEXT}${BOLD}Select Skills${RESET} ${DIM}for${RESET} ${CYAN}${BOLD}${ownerRepo}${RESET}   ${selBadge}`, cols),
		truncateAnsi(searchLine, cols),
		`${FG_BORDER}${"─".repeat(cols)}${RESET}`,
	];

	const viewport = Math.max(1, height - 3);
	if (totalCount === 0) {
		lines.push("");
		lines.push(
			truncateAnsi(
				`  ${DIM}No SKILL.md files discovered for ${ownerRepo}.${RESET}`,
				cols,
			),
		);
		lines.push(
			truncateAnsi(
				`  ${FG_TEXT}Press ${BOLD}${GREEN}Enter${RESET}${FG_TEXT} to run an ad-hoc repository task without skills, or add skills under ${CYAN}.agents/skills/<name>/SKILL.md${RESET}${FG_TEXT}.${RESET}`,
				cols,
			),
		);
	} else if (skills.length === 0) {
		lines.push(`  ${DIM}No skills match "${query}". Press Backspace to edit filter or Enter to continue with current selection.${RESET}`);
	} else {
		const clampedIdx = Math.max(0, Math.min(selectedIndex, skills.length - 1));
		const start = Math.max(
			0,
			Math.min(clampedIdx - Math.floor(viewport / 2), Math.max(0, skills.length - viewport)),
		);
		const nameWidth = Math.min(28, Math.max(16, Math.floor(cols * 0.25)));
		for (let i = start; i < Math.min(skills.length, start + viewport); i++) {
			const skill = skills[i]!;
			const isSel = i === clampedIdx;
			const isChecked = selectedNames.has(skill.name);
			const checkBox = isChecked ? `${GREEN}${BOLD}[x]${RESET}` : `${FG_MUTED}[ ]${RESET}`;
			const defaultTag = skill.isDefault ? ` ${YELLOW}★${RESET}` : "";
			const srcBadge = formatSkillSourceBadge(skill.source);
			const nameCol = padRight(truncatePlain(skill.name, nameWidth), nameWidth);
			const descBudget = Math.max(10, cols - nameWidth - 22);
			const descText = skill.description ? truncatePlain(skill.description, descBudget) : "(no description)";
			const body = `${checkBox} ${FG_TEXT}${isSel ? BOLD : ""}${nameCol}${RESET}${defaultTag} ${srcBadge} ${FG_MUTED}${descText}${RESET}`;
			lines.push(isSel ? applySelectedRowBg(body, cols) : truncateAnsi(`  ${body}`, cols));
		}
	}

	while (lines.length < height) lines.push("");
	return lines.slice(0, height);
}
