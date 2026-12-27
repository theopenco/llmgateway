// Preloaded into the TypeScript gateway (node --import) for the size scenario only: writes every
// file the process resolved to BENCH_LOADED_FILES when it exits.
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const files = new Set();
registerHooks({
	resolve(specifier, context, nextResolve) {
		const resolved = nextResolve(specifier, context);
		if (resolved.url.startsWith("file:")) {
			files.add(fileURLToPath(resolved.url));
		}
		return resolved;
	},
});
process.on("exit", () => {
	writeFileSync(process.env.BENCH_LOADED_FILES, [...files].join("\n"));
});
