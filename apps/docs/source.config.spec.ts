import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Plugin } from "fumadocs-mdx";

type VFileHook = NonNullable<NonNullable<Plugin["doc"]>["vfile"]>;

const modified = "2026-01-02T03:04:05.000Z";
let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "docs-source-config-"));
	mkdirSync(join(root, "lib"));
	writeFileSync(
		join(root, "lib/content-modified.json"),
		JSON.stringify({ "guide.mdx": modified }),
	);
	vi.spyOn(process, "cwd").mockReturnValue(root);
	vi.resetModules();
});

afterEach(() => {
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

describe("source config plugins", () => {
	// The MDX and meta loaders each initialize the core they share. The second
	// one replaces the plugins and runs their config hooks a tick later, while
	// pages are already compiling with the new plugins.
	it("dates a page compiled before the config hooks ran", async () => {
		const { default: config } = await import("./source.config");
		const context = {
			core: { getOptions: () => ({}), getConfig: () => ({}) },
			collection: { name: "docs" },
			filePath: join(root, "content/guide.mdx"),
			source: "",
		} as unknown as ThisParameterType<VFileHook>;
		const file = { data: {} } as Parameters<VFileHook>[0];

		for (const plugin of (config.plugins ?? []) as Plugin[]) {
			await plugin.doc?.vfile?.call(context, file);
		}

		expect(file.data["mdx-export"]).toEqual([
			{ name: "lastModified", value: new Date(modified) },
		]);
	});
});
