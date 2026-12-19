import { beforeEach, describe, expect, it } from "vitest";

import { redisClient } from "@llmgateway/cache";
import { db, tables } from "@llmgateway/db";

import {
	alertEventKey,
	buildAlertMessage,
	cooldownKey,
	envCountsCacheKey,
	findTargetsOverThreshold,
	metricsForRule,
	platformTargetId,
	processProviderKeyAlerts,
	windowBucketStart,
	markCooldownSent,
} from "./provider-key-alerts.js";

import type {
	ProviderKeyAlertRule,
	ProviderKeyAlertSettings,
} from "@llmgateway/shared/provider-key-alerts";

const ORG = "pka-org";
const KEY = "pka-key";
const MANAGED_KEY = "pka-managed";
const PLATFORM = platformTargetId("anthropic");
const shortRule: ProviderKeyAlertRule = {
	id: "short",
	label: "15m critical",
	enabled: true,
	windowMinutes: 15,
	errorRatePercent: 50,
	minRequests: 10,
	cooldownMinutes: 60,
	includeRetriedErrors: false,
	includeClientErrors: true,
};
const longRule: ProviderKeyAlertRule = {
	id: "long",
	label: "4h warning",
	enabled: true,
	windowMinutes: 240,
	errorRatePercent: 30,
	minRequests: 20,
	cooldownMinutes: 240,
	includeRetriedErrors: false,
	includeClientErrors: true,
};

const counts = {
	targetId: KEY,
	requestCount: 100,
	clientErrorCount: 0,
	gatewayErrorCount: 0,
	upstreamErrorCount: 0,
	retriedGatewayErrorCount: 0,
	retriedUpstreamErrorCount: 0,
};

const settings: ProviderKeyAlertSettings = {
	enabled: true,
	keySource: "byok",
	inApp: true,
	email: true,
	channels: [],
	rules: [shortRule],
};

describe("findTargetsOverThreshold", () => {
	it("flags keys at or above the threshold with enough traffic", () => {
		const hits = findTargetsOverThreshold(shortRule, [
			{ ...counts, targetId: "at", upstreamErrorCount: 50 },
			{ ...counts, targetId: "below", upstreamErrorCount: 49 },
			{ ...counts, targetId: "worse", gatewayErrorCount: 80 },
		]);
		expect(hits.map((hit) => hit.targetId)).toEqual(["worse", "at"]);
		expect(hits[1].errorRate).toBe(50);
	});

	it("counts client errors as errors by default and skips low-traffic keys", () => {
		const hits = findTargetsOverThreshold(shortRule, [
			// 80 client + 12 upstream errors over 100 requests = 92%.
			{
				...counts,
				targetId: "client-heavy",
				clientErrorCount: 80,
				upstreamErrorCount: 12,
			},
			// 9 requests is below minRequests (10).
			{
				...counts,
				targetId: "tiny",
				requestCount: 9,
				gatewayErrorCount: 9,
			},
		]);
		expect(hits.map((hit) => hit.targetId)).toEqual(["client-heavy"]);
		expect(hits[0].errorRate).toBe(92);
	});

	it("drops client errors from both sides when the rule excludes them", () => {
		const row = { ...counts, clientErrorCount: 80, upstreamErrorCount: 12 };
		// 12 errors over the 20 remaining requests = 60%.
		expect(
			metricsForRule({ ...shortRule, includeClientErrors: false }, row),
		).toMatchObject({ requestCount: 20, errorsCount: 12, errorRate: 60 });
	});

	it("drops retried attempts unless the rule includes them", () => {
		// 60 errors over 100 attempts, 50 of them retried elsewhere.
		const row = {
			...counts,
			upstreamErrorCount: 40,
			gatewayErrorCount: 20,
			retriedUpstreamErrorCount: 35,
			retriedGatewayErrorCount: 15,
		};
		// 10 unretried errors over 50 remaining attempts = 20%: below 50%.
		expect(findTargetsOverThreshold(shortRule, [row])).toEqual([]);
		expect(metricsForRule(shortRule, row)).toEqual({
			requestCount: 50,
			errorsCount: 10,
			errorRate: 20,
		});
		const [hit] = findTargetsOverThreshold(
			{ ...shortRule, includeRetriedErrors: true },
			[row],
		);
		expect(hit).toMatchObject({ judgedCount: 100, errorsCount: 60 });
	});
});

describe("windowBucketStart", () => {
	it("widens the window to the start of its first hour", () => {
		const now = new Date("2026-01-01T10:10:00Z");
		expect(windowBucketStart(shortRule, now).toISOString()).toBe(
			"2026-01-01T09:00:00.000Z",
		);
		expect(windowBucketStart(longRule, now).toISOString()).toBe(
			"2026-01-01T06:00:00.000Z",
		);
	});
});

describe("alertEventKey", () => {
	it("is stable inside a cooldown slot", () => {
		const a = alertEventKey(shortRule, KEY, new Date("2026-01-01T10:10:00Z"));
		const b = alertEventKey(shortRule, KEY, new Date("2026-01-01T10:50:00Z"));
		const c = alertEventKey(shortRule, KEY, new Date("2026-01-01T11:10:00Z"));
		expect(a).toBe(b);
		expect(a).not.toBe(c);
	});
});

describe("buildAlertMessage", () => {
	it("lists the worst models first", () => {
		const message = buildAlertMessage(
			shortRule,
			{ kind: "byok" },
			{
				...counts,
				upstreamErrorCount: 60,
				judgedCount: 100,
				errorsCount: 60,
				errorRate: 60,
			},
			[
				{
					...counts,
					usedModel: "openai/gpt-fine",
					requestCount: 50,
					upstreamErrorCount: 10,
				},
				{
					...counts,
					usedModel: "openai/gpt-broken",
					requestCount: 50,
					upstreamErrorCount: 50,
				},
			],
		);
		expect(message).toContain("60.0% of 100 requests failed in the last 15m");
		expect(message).toContain("retried attempts excluded");
		expect(message).toContain(
			"Models affected: openai/gpt-broken 100% (50/50), openai/gpt-fine 20% (10/50).",
		);
	});
});

describe("processProviderKeyAlerts", () => {
	beforeEach(async () => {
		await db.delete(tables.organizationAlertDelivery);
		await db.delete(tables.organizationNotificationChannel);
		await db.delete(tables.organizationAlert);
		await db.delete(tables.notification);
		await db.delete(tables.notificationPreference);
		await db.delete(tables.providerKeyHourlyStats);
		await db.delete(tables.log);
		await db.delete(tables.providerKey);
		await db.delete(tables.project);
		await db.delete(tables.userOrganization);
		await db.delete(tables.organization);
		await db.delete(tables.user);
		await redisClient.del(
			cooldownKey(ORG, shortRule.id, KEY),
			cooldownKey(ORG, shortRule.id, PLATFORM),
			cooldownKey(ORG, shortRule.id, platformTargetId("openai")),
		);

		await db.insert(tables.user).values([
			{ id: "pka-owner", email: "owner@example.com", emailVerified: true },
			{ id: "pka-dev", email: "developer@example.com", emailVerified: true },
		]);
		await db.insert(tables.organization).values({
			id: ORG,
			name: "Test Organization",
			billingEmail: "owner@example.com",
			providerKeyAlertSettings: settings,
		});
		await db.insert(tables.userOrganization).values([
			{ userId: "pka-owner", organizationId: ORG, role: "owner" },
			{ userId: "pka-dev", organizationId: ORG, role: "developer" },
		]);
		await db.insert(tables.project).values({
			id: "pka-project",
			organizationId: ORG,
			name: "Test Project",
		});
		await db.insert(tables.providerKey).values([
			{
				id: KEY,
				organizationId: ORG,
				provider: "openai",
				description: "Team key",
				tokenCiphertext: "x",
				tokenMasked: "sk-••••",
				tokenHash: "h",
			},
			{
				id: MANAGED_KEY,
				managed: true,
				provider: "anthropic",
				tokenCiphertext: "x",
				tokenMasked: "sk-••••",
				tokenHash: "h2",
			},
		]);
		const hour = new Date();
		hour.setUTCMinutes(0, 0, 0);
		await db.insert(tables.providerKeyHourlyStats).values([
			{
				providerKeyId: KEY,
				projectId: "pka-project",
				hourTimestamp: hour,
				requestCount: 40,
				errorCount: 30,
				clientErrorCount: 10,
				gatewayErrorCount: 20,
			},
			// The platform credential fails for this org's credit traffic too.
			{
				providerKeyId: MANAGED_KEY,
				projectId: "pka-project",
				hourTimestamp: hour,
				requestCount: 20,
				errorCount: 15,
				upstreamErrorCount: 15,
			},
		]);
	});

	async function alertTitles() {
		const alerts = await db.query.organizationAlert.findMany({
			where: { organizationId: ORG },
			orderBy: { title: "asc" },
		});
		return alerts.map((alert) => alert.title);
	}

	it("alerts owners and admins once per cooldown", async () => {
		await processProviderKeyAlerts();
		await processProviderKeyAlerts();

		const alerts = await db.query.organizationAlert.findMany({
			where: { organizationId: ORG },
		});
		expect(alerts).toHaveLength(1);
		expect(alerts[0].type).toBe("provider_key_errors");
		expect(alerts[0].title).toBe(
			"OpenAI key Team key is failing your requests",
		);
		// 10 client + 20 gateway errors over 40 requests.
		expect(alerts[0].message).toContain("75.0% of 40 requests");
		expect(alerts[0].href).toBe(`/dashboard/${ORG}/org/provider-keys`);

		const notifications = await db.query.notification.findMany({
			where: { organizationId: ORG },
		});
		expect(notifications.map((n) => n.userId)).toEqual(["pka-owner"]);
		expect(notifications[0]).toMatchObject({ inApp: true, email: true });
	});

	it("resumes a failed fan-out under its original event key", async () => {
		// A pass reserved the cooldown in an earlier slot and failed before the
		// alert row was written; the marker it left behind pins its event key.
		const twoSlotsMs = 2 * shortRule.cooldownMinutes * 60_000;
		const earlier = new Date(Date.now() - twoSlotsMs);
		const pinned = alertEventKey(shortRule, KEY, earlier);
		const cooldown = cooldownKey(ORG, shortRule.id, KEY);
		await redisClient.set(cooldown, `pending:${pinned}`, "EX", 3600);

		await processProviderKeyAlerts();
		const alerts = await db.query.organizationAlert.findMany({
			where: { organizationId: ORG },
		});
		expect(alerts).toHaveLength(1);
		expect(alerts[0].eventKey).toBe(`${ORG}:${pinned}`);
		expect(await redisClient.get(cooldown)).toBe("sent");
		expect(await redisClient.ttl(cooldown)).toBeLessThanOrEqual(3600);

		// Another pass inside the cooldown is a no-op.
		await processProviderKeyAlerts();
		expect(
			await db.query.organizationAlert.findMany({
				where: { organizationId: ORG },
			}),
		).toHaveLength(1);
	});

	it("does not raise a second alert when a pass retries a sent alert", async () => {
		await processProviderKeyAlerts();
		// Simulate a fan-out that wrote the alert row but failed afterwards: the
		// marker stays pending and the retry dedupes on the event key.
		const cooldown = cooldownKey(ORG, shortRule.id, KEY);
		const [alert] = await db.query.organizationAlert.findMany({
			where: { organizationId: ORG },
		});
		await redisClient.set(
			cooldown,
			`pending:${alert.eventKey.slice(ORG.length + 1)}`,
			"KEEPTTL",
		);
		await processProviderKeyAlerts();
		expect(
			await db.query.organizationAlert.findMany({
				where: { organizationId: ORG },
			}),
		).toHaveLength(1);
		expect(await redisClient.get(cooldown)).toBe("sent");
	});

	it("marks a cooldown sent only while its marker still exists", async () => {
		const cooldown = cooldownKey(ORG, shortRule.id, KEY);
		await redisClient.del(cooldown);
		await markCooldownSent(cooldown);
		expect(await redisClient.exists(cooldown)).toBe(0);

		await redisClient.set(cooldown, "pending:x", "EX", 600);
		await markCooldownSent(cooldown);
		expect(await redisClient.get(cooldown)).toBe("sent");
		const ttl = await redisClient.ttl(cooldown);
		expect(ttl).toBeGreaterThan(0);
		expect(ttl).toBeLessThanOrEqual(600);
	});

	it("drops Slack delivery without enterprise access", async () => {
		await db.update(tables.organization).set({
			providerKeyAlertSettings: { ...settings, channels: ["slack"] },
		});
		await db.insert(tables.organizationNotificationChannel).values({
			id: "pka-slack",
			organizationId: ORG,
			kind: "slack",
			config: "unused",
		});
		await processProviderKeyAlerts();
		expect(await db.query.organizationAlertDelivery.findMany()).toHaveLength(0);
	});

	it("judges platform credentials per provider when selected", async () => {
		await db.update(tables.organization).set({
			providerKeyAlertSettings: { ...settings, keySource: "platform" },
		});
		await processProviderKeyAlerts();
		expect(await alertTitles()).toEqual([
			"LLM Gateway's Anthropic credentials are failing your requests",
		]);
		const [alert] = await db.query.organizationAlert.findMany({
			where: { organizationId: ORG },
		});
		expect(alert.message).toContain("75.0% of 20 credit requests");
		expect(alert.href).toBe("/providers/anthropic");
	});

	it("counts credit traffic on environment credentials, which has no key row", async () => {
		await db.update(tables.organization).set({
			providerKeyAlertSettings: { ...settings, keySource: "platform" },
		});
		await db.delete(tables.providerKeyHourlyStats);
		const createdAt = new Date(Date.now() - 60_000);
		await db.insert(tables.log).values(
			Array.from({ length: 20 }, (_, i) => ({
				requestId: `pka-env-${i}`,
				organizationId: ORG,
				projectId: "pka-project",
				apiKeyId: "pka-api-key",
				providerKeyId: null,
				createdAt,
				duration: 100,
				requestedModel: "gpt-4o",
				usedModel: "gpt-4o",
				usedProvider: "openai",
				responseSize: 0,
				mode: "credits" as const,
				usedMode: "credits" as const,
				unifiedFinishReason: i < 15 ? "upstream_error" : "completed",
			})),
		);
		await processProviderKeyAlerts();
		expect(await alertTitles()).toEqual([
			"LLM Gateway's OpenAI credentials are failing your requests",
		]);
		const [alert] = await db.query.organizationAlert.findMany({
			where: { organizationId: ORG },
		});
		expect(alert.message).toContain("75.0% of 20 credit requests");
		expect(alert.message).toContain("gpt-4o 75% (15/20)");
	});

	it("serves settled hours of environment-credential traffic from the cache", async () => {
		const rule = { ...longRule, minRequests: 10 };
		await db.update(tables.organization).set({
			providerKeyAlertSettings: {
				...settings,
				keySource: "platform",
				rules: [rule],
			},
		});
		await db.delete(tables.providerKeyHourlyStats);
		const now = new Date();
		const hourMs = 3_600_000;
		const twoHoursMs = 2 * hourMs;
		const currentHourMs = Math.floor(now.getTime() / hourMs) * hourMs;
		const settledHour = new Date(currentHourMs - twoHoursMs);
		const fiveMinutesMs = 5 * 60_000;
		const cooldown = cooldownKey(ORG, rule.id, platformTargetId("openai"));
		await redisClient.del(envCountsCacheKey(ORG, settledHour), cooldown);
		await db.insert(tables.log).values(
			Array.from({ length: 20 }, (_, i) => ({
				requestId: `pka-settled-${i}`,
				organizationId: ORG,
				projectId: "pka-project",
				apiKeyId: "pka-api-key",
				providerKeyId: null,
				createdAt: new Date(settledHour.getTime() + fiveMinutesMs),
				duration: 100,
				requestedModel: "gpt-4o",
				usedModel: "gpt-4o",
				usedProvider: "openai",
				responseSize: 0,
				mode: "credits" as const,
				usedMode: "credits" as const,
				unifiedFinishReason: i < 15 ? "upstream_error" : "completed",
			})),
		);
		const openaiTitle =
			"LLM Gateway's OpenAI credentials are failing your requests";

		await processProviderKeyAlerts(now);
		expect(await alertTitles()).toEqual([openaiTitle]);
		const cached = await redisClient.get(envCountsCacheKey(ORG, settledHour));
		expect(JSON.parse(cached ?? "null")).toMatchObject({
			openai: { requestCount: 20, upstreamErrorCount: 15 },
		});

		// The next pass judges the settled hour without reading its log rows.
		await db.delete(tables.log);
		await db.delete(tables.notification);
		await db.delete(tables.organizationAlert);
		await redisClient.del(cooldown);
		await processProviderKeyAlerts(now);
		expect(await alertTitles()).toEqual([openaiTitle]);
		await redisClient.del(envCountsCacheKey(ORG, settledHour), cooldown);
	});

	function creditLogs(
		prefix: string,
		createdAt: Date,
		usedProvider: string,
		finishReason: (i: number) => string,
	) {
		return Array.from({ length: 20 }, (_, i) => ({
			requestId: `${prefix}-${i}`,
			organizationId: ORG,
			projectId: "pka-project",
			apiKeyId: "pka-api-key",
			providerKeyId: null,
			createdAt,
			duration: 100,
			requestedModel: "gpt-4o",
			usedModel: "gpt-4o",
			usedProvider,
			responseSize: 0,
			mode: "credits" as const,
			usedMode: "credits" as const,
			unifiedFinishReason: finishReason(i),
		}));
	}

	it("ignores requests the gateway rejected before reaching a credential", async () => {
		await db.update(tables.organization).set({
			providerKeyAlertSettings: { ...settings, keySource: "platform" },
		});
		await db.delete(tables.providerKeyHourlyStats);
		await db
			.insert(tables.log)
			.values(
				creditLogs(
					"pka-rejected",
					new Date(Date.now() - 60_000),
					"llmgateway",
					() => "client_error",
				),
			);
		await processProviderKeyAlerts();
		expect(await alertTitles()).toEqual([]);
	});

	it("reads environment-credential traffic once and judges each rule on its own window", async () => {
		const short = { ...shortRule, minRequests: 10 };
		const long = { ...longRule, minRequests: 10 };
		await db.update(tables.organization).set({
			providerKeyAlertSettings: {
				...settings,
				keySource: "platform",
				rules: [short, long],
			},
		});
		await db.delete(tables.providerKeyHourlyStats);
		const now = new Date();
		const hourMs = 3_600_000;
		const currentHourMs = Math.floor(now.getTime() / hourMs) * hourMs;
		const target = platformTargetId("openai");
		const keys = [
			...Array.from({ length: 6 }, (_, i) => {
				const backMs = i * hourMs;
				return envCountsCacheKey(ORG, new Date(currentHourMs - backMs));
			}),
			cooldownKey(ORG, short.id, target),
			cooldownKey(ORG, long.id, target),
		];
		await redisClient.del(...keys);
		const twoHoursMs = 2 * hourMs;
		const fiveMinutesMs = 5 * 60_000;
		// Failures only two hours back: inside the 4h window, outside the 15m one.
		await db
			.insert(tables.log)
			.values(
				creditLogs(
					"pka-multi",
					new Date(currentHourMs - twoHoursMs + fiveMinutesMs),
					"openai",
					(i) => (i < 15 ? "upstream_error" : "completed"),
				),
			);
		await processProviderKeyAlerts(now);
		const alerts = await db.query.organizationAlert.findMany({
			where: { organizationId: ORG },
		});
		expect(alerts).toHaveLength(1);
		expect(alerts[0].message).toContain(`the "${long.label}" rule`);
		await redisClient.del(...keys);
	});

	it("judges both kinds when the source is any", async () => {
		await db.update(tables.organization).set({
			providerKeyAlertSettings: { ...settings, keySource: "any" },
		});
		await processProviderKeyAlerts();
		expect(await alertTitles()).toEqual([
			"LLM Gateway's Anthropic credentials are failing your requests",
			"OpenAI key Team key is failing your requests",
		]);
	});

	it("does nothing while the alerts are off", async () => {
		await db.update(tables.organization).set({
			providerKeyAlertSettings: { ...settings, enabled: false },
		});
		await processProviderKeyAlerts();
		expect(
			await db.query.organizationAlert.findMany({
				where: { organizationId: ORG },
			}),
		).toHaveLength(0);
	});

	it("ignores platform credentials and inactive keys for the byok source", async () => {
		await db.update(tables.providerKey).set({ status: "inactive" });
		await processProviderKeyAlerts();
		expect(
			await db.query.organizationAlert.findMany({
				where: { organizationId: ORG },
			}),
		).toHaveLength(0);
	});

	it("stays quiet when the failures were retried elsewhere", async () => {
		await db
			.update(tables.providerKeyHourlyStats)
			.set({ clientErrorCount: 0, retriedGatewayErrorCount: 20 });
		await processProviderKeyAlerts();
		expect(
			await db.query.organizationAlert.findMany({
				where: { organizationId: ORG },
			}),
		).toHaveLength(0);
	});

	it("skips keys below the threshold", async () => {
		await db
			.update(tables.providerKeyHourlyStats)
			.set({ clientErrorCount: 0, gatewayErrorCount: 10 });
		await processProviderKeyAlerts();
		expect(
			await db.query.organizationAlert.findMany({
				where: { organizationId: ORG },
			}),
		).toHaveLength(0);
	});
});
