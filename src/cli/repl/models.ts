import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { collectAvailableModels } from "../../config.ts";
import { BOLD, DIM, GREEN, RESET, YELLOW } from "../colors.ts";
import type { ReplContext } from "./context.ts";

export async function handleModelCommand(ctx: ReplContext, cmd: string, rest: string[]): Promise<boolean> {
	const { shepherd, models, piConfig, options } = ctx;
	switch (cmd) {
		case "models": {
			const filter = rest.join(" ").trim().toLowerCase();
			const cur = options.currentModel();
			const available = await collectAvailableModels(models, piConfig, cur);
			const matched = filter
				? available.filter((m) => `${m.provider}/${m.modelId} ${m.tag}`.toLowerCase().includes(filter))
				: available;
			if (matched.length === 0) {
				console.log(`No available models${filter ? ` matching "${filter}"` : ""}.`);
			} else {
				console.log(`  ${BOLD}Available models (${matched.length}):${RESET}`);
				for (const m of matched) {
					const isCur = m.provider === cur.provider && m.modelId === cur.modelId;
					const mark = isCur ? `${GREEN}*${RESET}` : " ";
					const reasoning = m.reasoning ? " · reasoning" : "";
					console.log(`  ${mark} ${m.provider}/${m.modelId} ${DIM}[${m.tag}${reasoning}]${RESET}`);
				}
			}
			break;
		}

		case "model": {
			if (rest.length === 0) {
				const cur = options.currentModel();
				console.log(`  ${BOLD}Default model:${RESET} ${cur.provider}/${cur.modelId}`);
				const rows = await shepherd.listPrs(BACKGROUND_CONTEXT);
				const overrides = rows.filter(
					(r) => r.model && (r.model.provider !== cur.provider || r.model.modelId !== cur.modelId),
				);
				if (overrides.length > 0) {
					console.log(`  ${BOLD}Per-PR overrides:${RESET}`);
					for (const r of overrides) {
						console.log(`    - ${r.ref.key}: ${r.model!.provider}/${r.model!.modelId}`);
					}
				}
				console.log(
					`${DIM}Usage: model <provider>/<modelId>  |  model <pr> <provider>/<modelId>  |  models [filter]${RESET}`,
				);
				break;
			}

			const isPerPr = rest.length >= 2 && rest[1]!.includes("/");
			const targetPr = isPerPr ? rest[0] : undefined;
			const spec = isPerPr ? rest[1]! : rest[0]!;
			if (!spec.includes("/")) {
				console.log("Usage: model <provider>/<modelId>  or  model <pr> <provider>/<modelId>");
				break;
			}
			const slash = spec.indexOf("/");
			const nextModel = { provider: spec.slice(0, slash), modelId: spec.slice(slash + 1) };
			if (!models.getModel(nextModel.provider, nextModel.modelId)) {
				console.log(
					`${YELLOW}Warning: ${nextModel.provider}/${nextModel.modelId} was not found in the loaded model catalog. Run 'models' to list available models.${RESET}`,
				);
				break;
			}
			if (targetPr) {
				const ref = await shepherd.setPrModel(targetPr, nextModel, BACKGROUND_CONTEXT);
				console.log(`${GREEN}Updated model for ${ref.key} to ${nextModel.provider}/${nextModel.modelId}.${RESET}`);
			} else {
				await shepherd.setModel(nextModel, BACKGROUND_CONTEXT);
				options.onModelChanged(nextModel);
				console.log(
					`${GREEN}Updated default model to ${nextModel.provider}/${nextModel.modelId} (saved & applied to all PRs).${RESET}`,
				);
			}
			break;
		}
		default:
			return false;
	}
	return true;
}
