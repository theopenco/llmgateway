import { afterEach, describe, expect, it, vi } from "vitest";

import {
	defaultLowTrustSexualImagesSettings,
	isLowTrustOrganization,
	normalizeLowTrustSexualImagesSettings,
} from "./low-trust-sexual-images.js";

const NOW = new Date("2026-12-01T00:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const policy = { maxOrgAgeDays: 30, minLifetimeSpend: 100 };

function org(ageDays: number, overrides: Record<string, unknown> = {}) {
	const ageMs = ageDays * DAY_MS;
	return {
		plan: "pro",
		createdAt: new Date(NOW.getTime() - ageMs),
		trustTierOverride: null,
		contentFilterLogOnly: false,
		...overrides,
	};
}

describe("isLowTrustOrganization", () => {
	it("treats an organization younger than the age limit as low-trust without loading spend", async () => {
		const spend = vi.fn(() => 1_000_000);
		expect(await isLowTrustOrganization(policy, org(29.9), spend, NOW)).toBe(
			true,
		);
		expect(spend).not.toHaveBeenCalled();
	});

	it("uses spend once the organization is past the age limit", async () => {
		expect(
			await isLowTrustOrganization(policy, org(30), () => 99.99, NOW),
		).toBe(true);
		expect(await isLowTrustOrganization(policy, org(30), () => 100, NOW)).toBe(
			false,
		);
		expect(
			await isLowTrustOrganization(policy, org(365), async () => 250, NOW),
		).toBe(false);
	});

	it("reads createdAt from a JSON-mirrored row", async () => {
		const mirrored = { ...org(1), createdAt: org(1).createdAt.toISOString() };
		expect(await isLowTrustOrganization(policy, mirrored, () => 500, NOW)).toBe(
			true,
		);
	});

	it("never treats enterprise, overridden or log-only organizations as low-trust", async () => {
		const spend = () => 0;
		for (const overrides of [
			{ plan: "enterprise" },
			{ trustTierOverride: 0 },
			{ trustTierOverride: 4 },
			{ contentFilterLogOnly: true },
		]) {
			expect(
				await isLowTrustOrganization(policy, org(0, overrides), spend, NOW),
			).toBe(false);
		}
	});
});

describe("low-trust sexual image settings", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("is on by default only for the hosted service", () => {
		vi.stubEnv("HOSTED", "true");
		expect(defaultLowTrustSexualImagesSettings()).toEqual({
			enabled: true,
			maxOrgAgeDays: 30,
			minLifetimeSpend: 100,
			sexualThreshold: 0.5,
		});
		vi.stubEnv("HOSTED", "false");
		expect(defaultLowTrustSexualImagesSettings().enabled).toBe(false);
	});

	it("fills missing fields and falls back on invalid ones", () => {
		vi.stubEnv("HOSTED", "true");
		expect(normalizeLowTrustSexualImagesSettings(undefined).enabled).toBe(true);
		expect(
			normalizeLowTrustSexualImagesSettings({ enabled: false }),
		).toMatchObject({ enabled: false, sexualThreshold: 0.5 });
		expect(
			normalizeLowTrustSexualImagesSettings({ sexualThreshold: 0.01 })
				.sexualThreshold,
		).toBe(0.5);
	});
});
