import { and, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { logger } from "@llmgateway/logger";
import {
	isLiveMapping,
	models,
	type ModelDefinition,
} from "@llmgateway/models";
import { getApiKeyFingerprints } from "@llmgateway/shared/api-key-hash";

import { db } from "./db.js";
import {
	apiKey,
	appOauthGrant as grant,
	organization,
	project,
	user,
	userOrganization as member,
} from "./schema.js";

export const APP_OAUTH_SCOPE = "inference:chat";
export const APP_OAUTH_PREFIX = "llmgoa_";
export const APP_OAUTH_TTL = 15 * 60;
export const APP_OAUTH_REQUESTS = 10;
export const APP_OAUTH_USAGE_LIMIT = "1";
export const APP_OAUTH_OUTPUT_LIMIT = 1024;
export const APP_OAUTH_PAGE_SIZE = 50;

const redirectUri = z
	.string()
	.max(1024)
	.refine((value) => {
		const url = URL.parse(value);
		return (
			url?.protocol === "https:" &&
			url.href === value &&
			!url.username &&
			!url.password &&
			!/[?#*]/.test(value)
		);
	});

const registrations = z
	.array(
		z.strictObject({
			id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
			name: z.string().trim().min(1).max(80),
			redirectUris: z.array(redirectUri).min(1).max(8),
			model: z
				.string()
				.max(160)
				.regex(/^[a-z0-9-]+\/[a-zA-Z0-9_.-]+$/),
		}),
	)
	.max(100);

export function registeredOauthApp(clientId: string, redirect: string) {
	const raw = process.env.APP_OAUTH_CLIENTS;
	if (!raw) {
		return null;
	}
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch (error) {
		if (error instanceof SyntaxError) {
			logger.error("APP_OAUTH_CLIENTS is not valid JSON");
			return null;
		}
		throw error;
	}
	const result = registrations.safeParse(value);
	if (!result.success) {
		logger.error(
			"APP_OAUTH_CLIENTS must be an array of valid app registrations",
		);
		return null;
	}
	const matches = result.data.filter((client) => client.id === clientId);
	const client = matches[0];
	if (matches.length !== 1 || !client.redirectUris.includes(redirect)) {
		return null;
	}
	const [provider, id] = client.model.split("/");
	const model: ModelDefinition | undefined = models.find(
		(item) => item.id === id,
	);
	if (
		!model ||
		model.family === "llmgateway" ||
		model.output?.some((output) => output !== "text") ||
		!model.providers.some(
			(mapping) => mapping.providerId === provider && isLiveMapping(mapping),
		)
	) {
		return null;
	}
	return client;
}

export function appAccessTokenHashes(token: string) {
	return getApiKeyFingerprints(`app-oauth:access:${token}`);
}

function eligibleOwner() {
	return and(
		eq(user.status, "active"),
		eq(user.emailVerified, true),
		ne(user.riskStatus, "flagged"),
		eq(member.role, "owner"),
		eq(organization.kind, "default"),
		eq(organization.status, "active"),
		eq(organization.riskFlagged, false),
		eq(project.status, "active"),
		ne(project.mode, "api-keys"),
	);
}

export function appOauthProjects(
	userId: string,
	selection?: {
		projectId: string;
		organizationId: string;
		membershipId: string;
	},
	page = 1,
) {
	return db
		.select({
			projectId: project.id,
			projectName: project.name,
			organizationId: organization.id,
			organizationName: organization.name,
			membershipId: member.id,
		})
		.from(member)
		.innerJoin(user, eq(user.id, member.userId))
		.innerJoin(organization, eq(organization.id, member.organizationId))
		.innerJoin(project, eq(project.organizationId, organization.id))
		.where(
			and(
				eligibleOwner(),
				eq(user.id, userId),
				selection &&
					and(
						eq(project.id, selection.projectId),
						eq(organization.id, selection.organizationId),
						eq(member.id, selection.membershipId),
					),
			),
		)
		.orderBy(organization.name, project.name, project.id)
		.limit(selection ? 1 : APP_OAUTH_PAGE_SIZE + 1)
		.offset((page - 1) * APP_OAUTH_PAGE_SIZE);
}

export async function findAppOauthGrant(token: string) {
	const [row] = await db
		.select({ grant, apiKey, project })
		.from(grant)
		.innerJoin(
			apiKey,
			and(
				eq(apiKey.id, grant.apiKeyId),
				eq(apiKey.tokenHash, grant.keyHash),
				eq(apiKey.createdBy, grant.userId),
				eq(apiKey.projectId, grant.projectId),
			),
		)
		.innerJoin(
			project,
			and(
				eq(project.id, grant.projectId),
				eq(project.organizationId, grant.organizationId),
			),
		)
		.innerJoin(organization, eq(organization.id, grant.organizationId))
		.innerJoin(
			member,
			and(
				eq(member.id, grant.membershipId),
				eq(member.organizationId, grant.organizationId),
				eq(member.userId, grant.userId),
			),
		)
		.innerJoin(user, eq(user.id, grant.userId))
		.where(
			and(
				eligibleOwner(),
				inArray(grant.accessTokenHash, appAccessTokenHashes(token)),
				eq(grant.scope, APP_OAUTH_SCOPE),
				gt(grant.expiresAt, new Date()),
				gt(grant.requestsRemaining, 0),
				eq(apiKey.status, "active"),
				eq(apiKey.keyType, "user"),
				eq(apiKey.kind, "regular"),
				gt(apiKey.expiresAt, new Date()),
			),
		)
		.limit(1);
	if (
		!row ||
		registeredOauthApp(row.grant.clientId, row.grant.redirectUri)?.model !==
			row.grant.model
	) {
		return null;
	}
	return row;
}

export async function claimAppOauthRequest(apiKeyId: string) {
	const rows = await db
		.update(grant)
		.set({ requestsRemaining: sql`${grant.requestsRemaining} - 1` })
		.where(
			and(
				eq(grant.apiKeyId, apiKeyId),
				gt(grant.requestsRemaining, 0),
				gt(grant.expiresAt, new Date()),
			),
		)
		.returning({ id: grant.apiKeyId });
	return rows.length === 1;
}
