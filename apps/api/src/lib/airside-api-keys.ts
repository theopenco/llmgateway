import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	and,
	db,
	eq,
	gt,
	isNull,
	lt,
	ne,
	or,
	shortid,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	getAirsideApiKeyPrefix,
	getApiKeyFingerprints,
	hashApiKeyForStorage,
} from "@llmgateway/shared/api-key-hash";

import { errorClass } from "./log-safe.js";

import type { ContentfulStatusCode } from "hono/utils/http-status";

/** Usable keys a company may hold; revoked and expired ones do not count. */
export const MAX_AIRSIDE_API_KEYS = 10;

export const AIRSIDE_KEYS_OWNERS_ONLY =
	"Only company owners can manage API keys.";

const LAST_USED_RESOLUTION_MS = 60_000;

export const airsideKeyAccessSchema = z.enum(["read", "read_write"]);

/** Whom a verified key acts for. The company comes from here and nowhere else. */
export interface AirsideActor {
	keyId: string;
	keyName: string;
	access: z.infer<typeof airsideKeyAccessSchema>;
	expiresAt: Date | null;
	providerCompanyId: string;
	companyName: string;
	/** The key's creator, recorded as whoever filed or changed something. */
	userId: string;
}

/** An answer of the public Airside API with its own stable `code`. */
export class AirsideApiError extends HTTPException {
	public readonly code: string;

	public constructor(
		status: ContentfulStatusCode,
		code: string,
		message: string,
	) {
		super(status, { message });
		this.code = code;
	}
}

type KeyRow = typeof tables.providerCompanyApiKey.$inferSelect;

function isLive(row: Pick<KeyRow, "revokedAt" | "expiresAt">): boolean {
	return !row.revokedAt && (!row.expiresAt || row.expiresAt > new Date());
}

/**
 * The company behind an `Authorization` header. A key works only while its
 * creator is a verified owner of the company, and only while the company has an
 * approved provider.
 */
export async function authenticateAirsideKey(
	authorization: string | undefined,
): Promise<AirsideActor> {
	const token = /^Bearer\s+(\S+)$/i.exec(authorization ?? "")?.[1];
	if (!token) {
		throw new AirsideApiError(
			401,
			"invalid_api_key",
			"Send your Airside API key as `Authorization: Bearer <key>`.",
		);
	}
	const row = await db.query.providerCompanyApiKey.findFirst({
		where: { tokenHash: { in: getApiKeyFingerprints(token) } },
		with: {
			creator: { columns: { id: true, status: true, emailVerified: true } },
			providerCompany: {
				columns: { id: true, name: true },
				with: {
					members: {
						where: { role: { eq: "owner" } },
						columns: { userId: true },
					},
					claims: {
						where: { status: { eq: "active" } },
						columns: { id: true },
						limit: 1,
					},
				},
			},
		},
	});
	if (!row?.providerCompany || row.revokedAt) {
		throw new AirsideApiError(
			401,
			"invalid_api_key",
			"This Airside API key is not valid.",
		);
	}
	if (!isLive(row)) {
		throw new AirsideApiError(
			401,
			"api_key_expired",
			"This Airside API key has expired.",
		);
	}
	const { creator, providerCompany } = row;
	if (
		!creator ||
		creator.status === "deactivated" ||
		!creator.emailVerified ||
		!providerCompany.members.some((member) => member.userId === creator.id)
	) {
		throw new AirsideApiError(
			403,
			"key_creator_not_owner",
			"The person who created this key no longer owns the company. Ask an owner for a new key.",
		);
	}
	if (providerCompany.claims.length === 0) {
		throw new AirsideApiError(
			403,
			"no_active_provider",
			"The company has no approved provider.",
		);
	}
	void touchLastUsed(row);
	return {
		keyId: row.id,
		keyName: row.name,
		access: row.access,
		expiresAt: row.expiresAt,
		providerCompanyId: providerCompany.id,
		companyName: providerCompany.name,
		userId: creator.id,
	};
}

async function touchLastUsed({ id }: Pick<KeyRow, "id">): Promise<void> {
	const { lastUsedAt } = tables.providerCompanyApiKey;
	try {
		await db
			.update(tables.providerCompanyApiKey)
			.set({ lastUsedAt: new Date() })
			.where(
				and(
					eq(tables.providerCompanyApiKey.id, id),
					or(
						isNull(lastUsedAt),
						lt(lastUsedAt, new Date(Date.now() - LAST_USED_RESOLUTION_MS)),
					),
				),
			);
	} catch (error) {
		logger.warn("Failed to record the last use of an Airside API key", {
			keyId: id,
			error: errorClass(error),
		});
	}
}

async function lockCompany(tx: Pick<typeof db, "select">, id: string) {
	await tx
		.select({ id: tables.providerCompany.id })
		.from(tables.providerCompany)
		.where(eq(tables.providerCompany.id, id))
		.for("update");
}

/** Creates a key. `token` is returned here once and never stored. */
export async function createAirsideKey(input: {
	providerCompanyId: string;
	userId: string;
	name: string;
	access: AirsideActor["access"];
	expiresAt: Date | null;
}) {
	const { providerCompanyId, userId, name, access, expiresAt } = input;
	const token = getAirsideApiKeyPrefix() + shortid(40);
	const row = await db.transaction(async (tx) => {
		// Creations take turns, so two at once cannot pass the limit together.
		await lockCompany(tx, providerCompanyId);
		// Ownership may have moved since the caller was checked.
		const [owner] = await tx
			.select({ id: tables.providerCompanyMember.id })
			.from(tables.providerCompanyMember)
			.where(
				and(
					eq(tables.providerCompanyMember.providerCompanyId, providerCompanyId),
					eq(tables.providerCompanyMember.userId, userId),
					eq(tables.providerCompanyMember.role, "owner"),
				),
			);
		if (!owner) {
			throw new HTTPException(403, { message: AIRSIDE_KEYS_OWNERS_ONLY });
		}
		const usable = await tx.$count(
			tables.providerCompanyApiKey,
			and(
				eq(tables.providerCompanyApiKey.providerCompanyId, providerCompanyId),
				isNull(tables.providerCompanyApiKey.revokedAt),
				or(
					isNull(tables.providerCompanyApiKey.expiresAt),
					gt(tables.providerCompanyApiKey.expiresAt, new Date()),
				),
			),
		);
		if (usable >= MAX_AIRSIDE_API_KEYS) {
			throw new HTTPException(409, {
				message: `A company can have ${MAX_AIRSIDE_API_KEYS} active API keys. Revoke one first.`,
			});
		}
		const [created] = await tx
			.insert(tables.providerCompanyApiKey)
			.values({
				providerCompanyId,
				name,
				access,
				expiresAt,
				createdBy: userId,
				...hashApiKeyForStorage(token),
			})
			.returning();
		return created;
	});
	return { row, token };
}

/** Revokes for good. Resolves to false when the company has no such live key. */
export async function revokeAirsideKey(
	providerCompanyId: string,
	keyId: string,
	userId: string,
): Promise<boolean> {
	const revoked = await db
		.update(tables.providerCompanyApiKey)
		.set({ revokedAt: new Date(), revokedBy: userId })
		.where(
			and(
				eq(tables.providerCompanyApiKey.id, keyId),
				eq(tables.providerCompanyApiKey.providerCompanyId, providerCompanyId),
				isNull(tables.providerCompanyApiKey.revokedAt),
			),
		)
		.returning({ id: tables.providerCompanyApiKey.id });
	return revoked.length > 0;
}

/**
 * Revokes the keys of everyone but `ownerId` as ownership moves, so a former
 * owner's key does not work again if they ever own the company again. Call it
 * before the roles change: it holds back keys being created meanwhile.
 */
export async function revokeFormerOwnersKeys(
	tx: Pick<typeof db, "select" | "update">,
	{
		providerCompanyId,
		ownerId,
		revokedBy,
	}: { providerCompanyId: string; ownerId: string; revokedBy: string | null },
): Promise<void> {
	await lockCompany(tx, providerCompanyId);
	await tx
		.update(tables.providerCompanyApiKey)
		.set({ revokedAt: new Date(), revokedBy })
		.where(
			and(
				eq(tables.providerCompanyApiKey.providerCompanyId, providerCompanyId),
				isNull(tables.providerCompanyApiKey.revokedAt),
				or(
					isNull(tables.providerCompanyApiKey.createdBy),
					ne(tables.providerCompanyApiKey.createdBy, ownerId),
				),
			),
		);
}

export const airsideKeySchema = z.object({
	id: z.string(),
	name: z.string(),
	maskedToken: z.string(),
	access: airsideKeyAccessSchema,
	// "blocked": its creator is no longer an owner, so the API refuses it.
	status: z.enum(["active", "expired", "blocked", "revoked"]),
	createdAt: z.string(),
	expiresAt: z.string().nullable(),
	lastUsedAt: z.string().nullable(),
	revokedAt: z.string().nullable(),
	createdByEmail: z.string().nullable(),
});

/** The company's keys, newest first, never with a token or its hash. */
export async function listAirsideKeys(
	providerCompanyId: string,
	{ includeRevoked = false }: { includeRevoked?: boolean } = {},
): Promise<z.infer<typeof airsideKeySchema>[]> {
	const [rows, owners] = await Promise.all([
		db.query.providerCompanyApiKey.findMany({
			where: {
				providerCompanyId: { eq: providerCompanyId },
				...(includeRevoked ? {} : { revokedAt: { isNull: true } }),
			},
			columns: { tokenHash: false },
			with: { creator: { columns: { email: true } } },
			orderBy: { createdAt: "desc", id: "desc" },
		}),
		db.query.providerCompanyMember.findMany({
			where: {
				providerCompanyId: { eq: providerCompanyId },
				role: { eq: "owner" },
			},
			columns: { userId: true },
		}),
	]);
	const ownerIds = new Set(owners.map((owner) => owner.userId));
	return rows.map((row) => ({
		id: row.id,
		name: row.name,
		maskedToken: row.tokenMasked,
		access: row.access,
		status: row.revokedAt
			? "revoked"
			: !isLive(row)
				? "expired"
				: row.createdBy && ownerIds.has(row.createdBy)
					? "active"
					: "blocked",
		createdAt: row.createdAt.toISOString(),
		expiresAt: row.expiresAt?.toISOString() ?? null,
		lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
		revokedAt: row.revokedAt?.toISOString() ?? null,
		createdByEmail: row.creator?.email ?? null,
	}));
}
