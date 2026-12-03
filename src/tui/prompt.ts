import { BOLD, DIM, INVERSE, RESET, truncatePlain, visibleLength, YELLOW } from "./ansi.ts";
import type { InputPromptState } from "./types.ts";

export interface PromptKeyInput {
	readonly name?: string;
	readonly ctrl?: boolean;
	readonly meta?: boolean;
}

export type PromptKeyOutcome = "updated" | "submit" | "cancel" | "ignored";

function clampCursor(value: string, cursor: number | undefined): number {
	const raw = cursor === undefined ? value.length : cursor;
	return Math.max(0, Math.min(value.length, raw));
}

function prevCodepointBoundary(value: string, cursor: number): number {
	if (cursor <= 0) return 0;
	const chars = Array.from(value.slice(0, cursor));
	chars.pop();
	return chars.join("").length;
}

function nextCodepointBoundary(value: string, cursor: number): number {
	if (cursor >= value.length) return value.length;
	const cp = value.codePointAt(cursor);
	if (cp === undefined) return value.length;
	return Math.min(value.length, cursor + String.fromCodePoint(cp).length);
}

/**
 * Applies a keypress to an inline text prompt with full cursor editing support:
 * ←/→, Home/Ctrl+A, End/Ctrl+E, Backspace, Delete/Ctrl+D, Ctrl+W, Ctrl+U, Ctrl+K.
 */
export function applyPromptKey(
	state: InputPromptState,
	str: string | undefined,
	key: PromptKeyInput,
): PromptKeyOutcome {
	const cursor = clampCursor(state.value, state.cursor);
	state.cursor = cursor;

	if (key.name === "escape") return "cancel";
	if (key.name === "return" || key.name === "enter") return "submit";

	if (key.name === "left" || (key.ctrl && key.name === "b")) {
		const next = prevCodepointBoundary(state.value, cursor);
		if (next === cursor) return "ignored";
		state.cursor = next;
		return "updated";
	}
	if (key.name === "right" || (key.ctrl && key.name === "f")) {
		const next = nextCodepointBoundary(state.value, cursor);
		if (next === cursor) return "ignored";
		state.cursor = next;
		return "updated";
	}
	if (key.name === "home" || (key.ctrl && key.name === "a")) {
		if (cursor === 0) return "ignored";
		state.cursor = 0;
		return "updated";
	}
	if (key.name === "end" || (key.ctrl && key.name === "e")) {
		if (cursor === state.value.length) return "ignored";
		state.cursor = state.value.length;
		return "updated";
	}
	if (key.ctrl && key.name === "u") {
		if (cursor === 0) return "ignored";
		state.value = state.value.slice(cursor);
		state.cursor = 0;
		return "updated";
	}
	if (key.ctrl && key.name === "k") {
		if (cursor >= state.value.length) return "ignored";
		state.value = state.value.slice(0, cursor);
		return "updated";
	}
	if (key.ctrl && key.name === "w") {
		if (cursor === 0) return "ignored";
		const before = state.value.slice(0, cursor);
		const trimmedRight = before.replace(/\s+$/, "");
		const cutIdx = trimmedRight.search(/\S+$/);
		const nextCursor = Math.max(cutIdx, 0);
		state.value = `${state.value.slice(0, nextCursor)}${state.value.slice(cursor)}`;
		state.cursor = nextCursor;
		return "updated";
	}
	if (key.name === "backspace") {
		if (cursor === 0) return "ignored";
		const prev = prevCodepointBoundary(state.value, cursor);
		state.value = `${state.value.slice(0, prev)}${state.value.slice(cursor)}`;
		state.cursor = prev;
		return "updated";
	}
	if (key.name === "delete" || (key.ctrl && key.name === "d")) {
		if (cursor >= state.value.length) return "ignored";
		const next = nextCodepointBoundary(state.value, cursor);
		state.value = `${state.value.slice(0, cursor)}${state.value.slice(next)}`;
		return "updated";
	}
	if (str && !key.ctrl && !key.meta && str >= " ") {
		state.value = `${state.value.slice(0, cursor)}${str}${state.value.slice(cursor)}`;
		state.cursor = cursor + str.length;
		return "updated";
	}
	return "ignored";
}

/**
 * Renders a single-line inline prompt that scrolls horizontally around `cursor`
 * and never exceeds `cols` visible columns.
 */
export function renderInlinePromptLine(
	label: string,
	value: string,
	rawCursor: number | undefined,
	cols: number,
): string {
	const safeCols = Math.max(20, cols);
	const minFieldWidth = Math.min(20, Math.floor(safeCols * 0.45));
	const maxLabelWidth = Math.max(6, safeCols - minFieldWidth - 2);
	const clippedLabel = truncatePlain(label, maxLabelWidth);
	const prefix = `${YELLOW}${BOLD}${clippedLabel}:${RESET} `;
	const prefixWidth = visibleLength(clippedLabel) + 2;
	const fieldWidth = Math.max(4, safeCols - prefixWidth);

	const cursor = clampCursor(value, rawCursor);
	const chars = Array.from(value);
	// Convert UTF-16 cursor index to codepoint index
	const cursorCharIdx = Array.from(value.slice(0, cursor)).length;

	// Determine horizontal window [winStart, winEnd) in codepoint indices
	// Reserve 1 cell for cursor block at end of input, and up to 2 cells for ‹ / › markers.
	const totalSlots = chars.length + 1; // +1 for trailing cursor block
	let winStart = 0;
	let usableWidth = fieldWidth;

	if (totalSlots > fieldWidth) {
		usableWidth = Math.max(2, fieldWidth - 2); // leave room for ‹ and ›
		winStart = Math.max(0, cursorCharIdx - usableWidth + 1);
		const maxStart = Math.max(0, totalSlots - usableWidth);
		if (winStart > maxStart) winStart = maxStart;
	}

	const hasLeft = winStart > 0;
	const budgetAfterLeft = fieldWidth - (hasLeft ? 1 : 0);

	let rendered = "";
	let used = 0;
	let idx = winStart;
	let hasRight = false;

	while (idx < chars.length) {
		const ch = chars[idx]!;
		const chWidth = Math.max(1, visibleLength(ch));
		const needsRightRoom = idx < chars.length - 1 || cursorCharIdx === chars.length;
		const limit = needsRightRoom ? budgetAfterLeft - 1 : budgetAfterLeft;
		if (used + chWidth > limit) {
			hasRight = true;
			break;
		}
		if (idx === cursorCharIdx) {
			rendered += `${INVERSE}${ch}${RESET}`;
		} else {
			rendered += ch;
		}
		used += chWidth;
		idx += 1;
	}

	if (cursorCharIdx === chars.length && !hasRight && used < budgetAfterLeft) {
		rendered += `${INVERSE} ${RESET}`;
		used += 1;
	}

	const leftMarker = hasLeft ? `${DIM}‹${RESET}` : "";
	const rightMarker = hasRight ? `${DIM}›${RESET}` : "";
	return `${prefix}${leftMarker}${rendered}${rightMarker}`;
}
