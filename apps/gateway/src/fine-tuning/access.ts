import { createHmac } from "node:crypto";

import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { assertApiKeyNotExpired } from "@/lib/api-key-usage-limits.js";
import {
	confirmMemberProjectAccess,
	findUserOrganizationBudget,
} from "@/lib/cached-queries.js";
import {
	assertProviderCompliant,
	getEffectiveRetentionLevel,
} from "@/lib/compliance.js";
import { parseApiTokenFromHeaders } from "@/lib/extract-api-token.js";
import { throwIamException, validateRequestModelAccess } from "@/lib/iam.js";
import { assertOrganizationUsable } from "@/lib/organization-access.js";

import { readProviderKey } from "@llmgateway/actions";
import { and, db, eq, providerKeyAllowsModel, tables } from "@llmgateway/db";
import { isLiveMapping, models } from "@llmgateway/models";
import {
	getApiKeyFingerprints,
	getApiKeyHashSecrets,
} from "@llmgateway/shared/api-key-hash";
import { forwardedIpHeaders } from "@llmgateway/shared/client-ip";

import type { getAuthenticatedReadAccess } from "@/lib/gateway-read-access.js";

export type GatewayAccess = Awaited<
	ReturnType<typeof getAuthenticatedReadAccess>
>;
export type TrainingAccess = Awaited<ReturnType<typeof authorizeTraining>>;

const snapshots = {
	"gpt-4.1-2025-04-14": "gpt-4.1",
	"gpt-4.1-mini-2025-04-14": "gpt-4.1-mini",
	"gpt-4o-2024-08-06": "gpt-4o",
	"gpt-4o-mini-2024-07-18": "gpt-4o-mini",
} as const;

const binding = z.strictObject({
	projectId: z.string().min(1),
	apiKeyId: z.string().min(1),
	providerKeyId: z.string().min(1),
	model: z.enum(Object.keys(snapshots) as (keyof typeof snapshots)[]),
});

function configuredBinding(access: GatewayAccess) {
	const config = process.env.OPENAI_FINE_TUNING_BINDINGS;
	if (!config) {
		return;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(config);
	} catch {
		throw new HTTPException(503, {
			message: "Invalid fine-tuning configuration",
		});
	}
	const bindings = binding.array().max(1000).safeParse(parsed);
	if (!bindings.success) {
		throw new HTTPException(503, {
			message: "Invalid fine-tuning configuration",
		});
	}
	const matches = bindings.data.filter(
		(entry) =>
			entry.projectId === access.project.id &&
			entry.apiKeyId === access.apiKey.id,
	);
	return matches.length === 1 ? matches[0] : undefined;
}

function denied(message: string): never {
	throw new HTTPException(403, { message });
}

export async function authorizeTraining(
	access: GatewayAccess,
	request: Request,
	operation: "submit" | "manage" | "delete",
) {
	const config = configuredBinding(access);
	if (!config || !access.apiKey.tokenHash) {
		denied("Fine-tuning is not enabled for this project and key");
	}
	const modelId = snapshots[config.model];
	const {
		apiKey: keys,
		providerKey,
		project: projects,
		organization: organizations,
	} = tables;
	const [current] = await db
		.select({
			credential: providerKey,
			apiKey: keys,
			project: projects,
			organization: organizations,
		})
		.from(providerKey)
		.innerJoin(organizations, eq(organizations.id, providerKey.organizationId))
		.innerJoin(projects, eq(projects.organizationId, organizations.id))
		.innerJoin(keys, eq(keys.projectId, projects.id))
		.where(
			and(
				eq(keys.id, access.apiKey.id),
				eq(keys.tokenHash, access.apiKey.tokenHash),
				eq(keys.status, "active"),
				eq(keys.kind, "regular"),
				eq(keys.keyType, "user"),
				eq(keys.createdBy, access.apiKey.createdBy),
				eq(projects.id, access.project.id),
				eq(projects.status, "active"),
				eq(projects.mode, "api-keys"),
				eq(organizations.id, access.organization.id),
				eq(organizations.status, "active"),
				eq(organizations.kind, "default"),
				eq(providerKey.id, config.providerKeyId),
				eq(providerKey.provider, "openai"),
				eq(providerKey.status, "active"),
				eq(providerKey.managed, false),
			),
		)
		.limit(1);
	if (
		!current ||
		current.credential.baseUrl ||
		current.credential.config ||
		!providerKeyAllowsModel(current.credential.allowedModels, modelId)
	) {
		denied(
			"Fine-tuning requires an active, eligible OpenAI BYOK credential and an API keys project",
		);
	}
	const { credential, organization, apiKey, project } = current;
	assertApiKeyNotExpired(apiKey);
	assertOrganizationUsable(organization);
	if (
		!(await confirmMemberProjectAccess(
			apiKey.createdBy,
			organization.id,
			project.id,
		))
	) {
		denied("Project access denied");
	}
	if (
		operation !== "manage" &&
		organization.legalHoldUntil &&
		organization.legalHoldUntil > new Date()
	) {
		throw new HTTPException(409, {
			message:
				"Fine-tuning files cannot be changed at this time. Contact support.",
		});
	}
	if (
		getEffectiveRetentionLevel(organization, apiKey) !== "retain" ||
		[organization, apiKey].some(
			({ providerCompliancePolicy: policy }) =>
				policy?.enabled &&
				(policy.blockApiTraining || policy.blockPromptLogging),
		)
	) {
		denied("Fine-tuning conflicts with the retention or training policy");
	}
	const model = models.find((item) => item.id === modelId);
	const mapping = model?.providers.find((item) => item.providerId === "openai");
	if (
		!model ||
		!mapping ||
		(operation === "submit" && !isLiveMapping(mapping))
	) {
		denied("This fine-tuning model is not available");
	}
	const validation = await validateRequestModelAccess({
		apiKey,
		organizationId: organization.id,
		providerAccessRestriction: organization.providerAccessRestriction,
		requestedModel: modelId,
		requestedProvider: "openai",
		activeModelInfo: model,
		clientIp: access.clientIp,
		iamRules: access.iamRules,
	});
	if (!validation.allowed) {
		throwIamException(validation.reason ?? "Fine-tuning model access denied");
	}
	await assertProviderCompliant(
		organization,
		"openai",
		{ organizationId: organization.id, modelId, apiKeyId: apiKey.id },
		apiKey,
	);
	if (operation === "submit") {
		const member = await findUserOrganizationBudget(
			apiKey.createdBy,
			organization.id,
		);
		// Training has no gateway price. Inference budgets cannot bound its cost.
		const spendLimited = [apiKey, project, member, member?.teamBudget].some(
			(item) =>
				item && (item.usageLimit !== null || item.periodUsageLimit !== null),
		);
		const cappedCredential = [
			credential.usageLimit,
			credential.maxRpm,
			credential.maxRpd,
			credential.maxTpm,
			credential.maxTpd,
		].some((limit) => limit !== null);
		const hasPricingRules = Object.values(access.iamRules).some((rules) =>
			rules.some((rule) => rule.ruleType.endsWith("_pricing")),
		);
		if (
			!member ||
			spendLimited ||
			cappedCredential ||
			credential.modelRateLimits?.[modelId] ||
			hasPricingRules
		) {
			denied(
				"Fine-tuning is not available with inference pricing, spend or credential limits",
			);
		}
	}
	const token = readProviderKey(credential);
	const ids = [organization.id, project.id, apiKey.id, credential.id];
	const gatewayToken = parseApiTokenFromHeaders((name) =>
		request.headers.get(name),
	);
	const secretIndex = gatewayToken
		? getApiKeyFingerprints(gatewayToken).indexOf(access.apiKey.tokenHash)
		: -1;
	const secret = getApiKeyHashSecrets()[secretIndex];
	if (!secret) {
		denied("Fine-tuning requires the original API key");
	}
	const scope = createHmac("sha256", secret)
		.update("fine-tuning:v1:")
		.update(JSON.stringify([...ids, token, config.model]))
		.digest("base64url");
	const quotaScope = createHmac("sha256", secret)
		.update("fine-tuning:quota:v1:")
		.update(JSON.stringify([...ids, config.model]))
		.digest("base64url");
	return {
		scope,
		quotaScope,
		model: config.model,
		headers: {
			...forwardedIpHeaders(request.headers),
			Authorization: `Bearer ${token}`,
		},
		signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
	};
}
