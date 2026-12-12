import { describe, expect, it } from "vitest";

import { getSharedSessionsAccess, isSharedSessionAgent } from "./access.js";

import type { SharedSessionsAccessInput } from "./access.js";

const enabled = {
	enabled: true,
	scope: "member",
	injectContext: true,
	retentionDays: 30,
} as const;

function input(
	overrides: Partial<SharedSessionsAccessInput> = {},
): SharedSessionsAccessInput {
	return {
		organization: { id: "org", plan: "enterprise", enterpriseFeatures: null },
		project: { sharedSessions: enabled },
		apiKey: { keyType: "user", kind: "regular" },
		contentStorageForbidden: false,
		...overrides,
	};
}

describe("getSharedSessionsAccess", () => {
	it("returns the project's settings for an enterprise developer key", () => {
		expect(getSharedSessionsAccess(input())).toEqual(enabled);
	});

	it.each([
		[
			"a project that never configured them",
			{ project: { sharedSessions: null } },
		],
		[
			"a project that turned them off",
			{ project: { sharedSessions: { ...enabled, enabled: false } } },
		],
		["a missing project", { project: undefined }],
		[
			"an organization below the enterprise plan",
			{ organization: { id: "org", plan: "pro", enterpriseFeatures: null } },
		],
		[
			"an enterprise organization without the feature",
			{
				organization: {
					id: "org",
					plan: "enterprise",
					enterpriseFeatures: ["sso", "skills"],
				},
			},
		],
		[
			"zero data retention or the EU gateway",
			{ contentStorageForbidden: true },
		],
		[
			"an end-user platform key",
			{ apiKey: { keyType: "end_user_customer", kind: "regular" } },
		],
		["a playground key", { apiKey: { keyType: "user", kind: "playground" } }],
	] as const)("is off for %s", (_name, overrides) => {
		expect(getSharedSessionsAccess(input(overrides))).toBeNull();
	});
});

describe("isSharedSessionAgent", () => {
	it("accepts coding agents and rejects everything else", () => {
		expect(isSharedSessionAgent("claude.com/claude-code")).toBe(true);
		expect(isSharedSessionAgent("codex")).toBe(true);
		expect(isSharedSessionAgent("opencode")).toBe(true);
		expect(isSharedSessionAgent("n8n")).toBe(false);
		expect(isSharedSessionAgent("openai-sdk")).toBe(false);
		expect(isSharedSessionAgent("my-production-app")).toBe(false);
		expect(isSharedSessionAgent(undefined)).toBe(false);
	});
});
