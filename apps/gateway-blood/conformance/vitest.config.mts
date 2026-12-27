import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { mergeConfig } from "vitest/config";

import root from "../../../vitest.config.mjs";

import type { Plugin } from "vitest/config";
const HERE = fileURLToPath(new URL(".", import.meta.url));

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const SOURCE = at("../../gateway/src/");

/** The specs that send requests to the whole gateway. */
const files = readdirSync(SOURCE, { recursive: true, encoding: "utf8" })
	.filter((file) => file.endsWith(".spec.ts"))
	.filter((file) =>
		/from "(?:(?:@|\.{1,2}(?:\/\.\.)*)\/app|\.\/test-utils\/canceled-request-cost)\.js"/.test(
			readFileSync(SOURCE + file, "utf8"),
		),
	)
	.map((file) => SOURCE + file);

/** Hands these specs the gateway in the other process for `app.ts`. */
const overHttp: Plugin = {
	name: "gateway-over-http",
	enforce: "pre",
	async resolveId(source, importer) {
		if (importer?.startsWith(HERE) && /^@(?:llmgateway)?\//.test(source)) {
			// This folder has no packages of its own.
			return await this.resolve(source, SOURCE + "app.ts");
		}
		if (!importer?.startsWith(SOURCE)) {
			return undefined;
		}
		if (/(?:^|\/)app\.js$/.test(source)) {
			return at("./app.ts");
		}
		return /\/pending-work\.js$/.test(source) &&
			/\.spec\.ts$|\/canceled-request-cost\.ts$/.test(importer)
			? at("./pending.ts")
			: undefined;
	},
};

const config = mergeConfig(root, {
	root: at("../../.."),
	plugins: [overHttp],
	test: {
		setupFiles: [at("./setup.ts")],
		maxWorkers: Number(process.env.CONFORMANCE_WORKERS ?? 3),
		testTimeout: 30_000,
	},
});
config.test.include = files;
config.test.globalSetup = [at("./databases.ts")];
config.test.reporters = [at("./reporter.ts")];
export default config;
