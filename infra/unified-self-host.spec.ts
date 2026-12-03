import { readFileSync } from "node:fs";

import { describe, expect, test } from "vitest";

function read(file: string): string {
	return readFileSync(new URL(file, import.meta.url), "utf8");
}

const DATA_STORE_PORT =
	/^\s*-\s*["']?(?:[\d.]+:)?\d+:(?:5432|6379)(?:\/tcp)?["']?\s*(?:#.*)?$/m;

describe("unified self-host data stores", () => {
	test("bundled Redis listens on loopback with protected mode on", () => {
		const command = read("./supervisord.conf")
			.split("\n")
			.find((line) => line.startsWith("command=/usr/local/bin/redis-server"));

		expect(command).toBeDefined();
		expect(command).toMatch(/--bind 127\.0\.0\.1(?: -::1)?(?:\s|$)/);
		expect(command).not.toContain("0.0.0.0");
		expect(command).not.toContain("--protected-mode no");
	});

	test.each([
		"./docker-compose.unified.yml",
		"./docker-compose.unified.local.yml",
	])("%s publishes no PostgreSQL or Redis port", (file) => {
		expect(read(file)).not.toMatch(DATA_STORE_PORT);
	});

	test("unified image does not expose PostgreSQL or Redis", () => {
		const expose = read("./unified.dockerfile")
			.split("\n")
			.filter((line) => line.startsWith("EXPOSE"))
			.join(" ");

		expect(expose).not.toMatch(/\b(?:5432|6379)\b/);
	});
});
