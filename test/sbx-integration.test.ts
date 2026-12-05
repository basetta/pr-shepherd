import test from "node:test";

// Real sbx is optional and is not installed in CI. Set PR_SHEPHERD_SBX_INTEGRATION=1
// on a machine that already has a signed-in local sbx to exercise a live microVM.
test("real sbx integration", { skip: process.env.PR_SHEPHERD_SBX_INTEGRATION !== "1" }, async () => {
	const { spawn } = await import("node:child_process");
	const version = await new Promise<number>((resolve) => {
		const child = spawn("sbx", ["--no-input", "version"], { stdio: "ignore" });
		child.on("error", () => resolve(127));
		child.on("close", (code) => resolve(typeof code === "number" ? code : 1));
	});
	if (version !== 0) {
		throw new Error("PR_SHEPHERD_SBX_INTEGRATION=1 but sbx version failed");
	}
});
