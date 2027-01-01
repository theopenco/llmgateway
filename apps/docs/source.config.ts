import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import {
	defineDocs,
	frontmatterSchema,
	metaSchema,
	defineConfig,
} from "fumadocs-mdx/config";
import lastModified from "fumadocs-mdx/plugins/last-modified";

import { remarkRoutingDefaults } from "./lib/remark-routing-defaults";

// Written by scripts/update-content-modified.mjs; absent until the first build.
const contentModifiedPath = resolve("lib/content-modified.json");
const contentModified: Record<string, string> = existsSync(contentModifiedPath)
	? JSON.parse(readFileSync(contentModifiedPath, "utf8"))
	: {};
const apiReferenceKeys = ["(gateway)/(api)", "(airside)/(api)"];

export const { docs, meta } = defineDocs({
	dir: "content",
	docs: {
		schema: frontmatterSchema,
		postprocess: {
			includeProcessedMarkdown: true,
		},
	},
	meta: {
		schema: metaSchema,
	},
});

const lastModifiedPlugin = lastModified({
	versionControl: async (filePath) => {
		const key = relative(resolve("content"), filePath).replaceAll("\\", "/");
		const reference = apiReferenceKeys.find((prefix) =>
			key.startsWith(`${prefix}/`),
		);
		const lastModified =
			contentModified[key] ??
			(reference ? contentModified[reference] : undefined);
		return lastModified ? new Date(lastModified) : undefined;
	},
});

export default defineConfig({
	mdxOptions: {
		remarkPlugins: [remarkRoutingDefaults],
	},
	plugins: [
		{
			...lastModifiedPlugin,
			doc: {
				// The plugin only works after its config hook. In fumadocs-mdx 15 the
				// MDX and meta loaders each initialize the core they share, which swaps
				// in new plugins before running their hooks; a page compiled in between
				// fails with "fn is not a function". Run the hook first: it only binds
				// versionControl.
				async vfile(file) {
					await lastModifiedPlugin.config?.call(this, this.core.getConfig());
					return await lastModifiedPlugin.doc?.vfile?.call(this, file);
				},
			},
		},
	],
});
