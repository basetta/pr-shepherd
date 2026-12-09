import type readline from "node:readline/promises";
import type { Models } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { LoadedPiConfig } from "../../pi-models.ts";
import type { PrShepherd } from "../../shepherd.ts";
import type { EventLogEntry } from "../../tui.ts";
import type { UpdateCheckResult } from "../../update-check.ts";

export type ReplOptions = {
	readonly shepherd: PrShepherd;
	readonly models: Models;
	readonly piConfig: LoadedPiConfig;
	readonly dbPath: string;
	readonly pollIntervalMs: number;
	readonly detectionSource: string;
	readonly configured: boolean;
	readonly thinkingLevel?: string;
	readonly currentModel: () => ModelRef;
	readonly onModelChanged: (model: ModelRef) => void;
	readonly subscribeEvents: (listener: (msg: string) => void) => () => void;
	readonly getEventHistory: () => readonly EventLogEntry[];
	readonly updateCheck?: Promise<UpdateCheckResult | undefined>;
};

/** What REPL command handlers need. */
export interface ReplContext {
	readonly shepherd: PrShepherd;
	readonly models: Models;
	readonly piConfig: LoadedPiConfig;
	readonly options: ReplOptions;
	readonly rl: readline.Interface;
}
