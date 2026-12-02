#!/usr/bin/env node
import { pathToFileURL } from "node:url";

export interface HomebrewFormulaInput {
	readonly version: string;
	readonly url: string;
	readonly sha256: string;
	readonly homepage?: string;
	readonly desc?: string;
	readonly license?: string;
}

/**
 * Renders a Homebrew Ruby formula for `pr-shepherd` installed from a prebuilt npm tarball
 * attached to a GitHub Release.
 */
export function renderHomebrewFormula(input: HomebrewFormulaInput): string {
	const desc = input.desc ?? "Stateful local PR review shepherd with TUI and human-gated GitHub reviews";
	const homepage = input.homepage ?? "https://github.com/basetta/pr-shepherd";
	const lines = [
		"class PrShepherd < Formula",
		`  desc ${JSON.stringify(desc)}`,
		`  homepage ${JSON.stringify(homepage)}`,
		`  url ${JSON.stringify(input.url)}`,
		`  sha256 ${JSON.stringify(input.sha256)}`,
		...(input.license ? [`  license ${JSON.stringify(input.license)}`] : []),
		"",
		'  depends_on "gh"',
		'  depends_on "node"',
		"",
		"  def install",
		'    system "npm", "install", *std_npm_args',
		'    (bin/"pr-shepherd").write_env_script libexec/"bin/pr-shepherd",',
		'      PATH: "#{Formula["node"].opt_bin}:$PATH"',
		"  end",
		"",
		"  test do",
		'    assert_match version.to_s, shell_output("#{bin}/pr-shepherd --version")',
		'    assert_match "pr-shepherd", shell_output("#{bin}/pr-shepherd --help")',
		"  end",
		"end",
		"",
	];
	return lines.join("\n");
}

function parseCliArgs(argv: readonly string[]): HomebrewFormulaInput {
	const getFlag = (name: string): string | undefined => {
		const idx = argv.indexOf(name);
		return idx >= 0 ? argv[idx + 1] : undefined;
	};
	const version = getFlag("--version")?.trim();
	const url = getFlag("--url")?.trim();
	const sha256 = getFlag("--sha256")?.trim();
	const homepage = getFlag("--homepage")?.trim();
	const desc = getFlag("--desc")?.trim();
	const license = getFlag("--license")?.trim();

	if (!version || !url || !sha256) {
		throw new Error(
			"Usage: node tools/render-homebrew-formula.ts --version <x.y.z> --url <tarball-url> --sha256 <hex> [--license <spdx>]",
		);
	}
	return {
		version,
		url,
		sha256,
		...(homepage ? { homepage } : {}),
		...(desc ? { desc } : {}),
		...(license ? { license } : {}),
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const input = parseCliArgs(process.argv.slice(2));
	process.stdout.write(renderHomebrewFormula(input));
}
