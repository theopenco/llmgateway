import { HTTPException } from "hono/http-exception";

import { db } from "@llmgateway/db";
import { accountBlockMessage } from "@llmgateway/shared/account-block";
import { getApiKeyFingerprints } from "@llmgateway/shared/api-key-hash";

import type { Context, Next } from "hono";

/**
 * LLM SDK: authentication for browser requests bearing an ephemeral
 * end-user session token (`es_…`). Validates the token + expiry, loads the bound
 * wallet, and stashes the resolved session on the context. Shared by the wallet
 * endpoints and the session-refresh endpoint.
 */
export interface AuthenticatedSession {
	sessionId: string;
	/** Stored hash of the presented token; refresh rotates only this token. */
	tokenHash: string;
	walletId: string;
	endCustomerId: string;
	projectId: string;
	organizationId: string;
	/** `test` wallets top up against the Stripe sandbox. */
	mode: "live" | "test";
	markupPercent: number;
	/** Top-up bonus multiplier (percent) funded from the developer org's credits. */
	bonusPercent: number;
	/** Origins allowed to call with this session (CORS), from the project. */
	allowedOrigins: string[] | null;
	/** Developer's brand, shown on the end-user's receipt. Falls back to the project name. */
	brandName: string;
	/** Appended to our statement-descriptor prefix on the top-up charge. */
	statementDescriptorSuffix: string | null;
}

declare module "hono" {
	interface ContextVariableMap {
		endUserSession?: AuthenticatedSession;
	}
}

/** The caller's session. Throws the answer for a token that may not act. */
async function signIn(c: Context): Promise<AuthenticatedSession> {
	const authHeader = c.req.header("Authorization");
	const token = authHeader?.startsWith("Bearer ")
		? authHeader.slice("Bearer ".length).trim()
		: c.req.header("x-api-key")?.trim();

	if (!token) {
		throw new HTTPException(401, {
			message:
				"Missing session token. Pass it as 'Authorization: Bearer es_…'.",
		});
	}

	const session = await db.query.endUserSession.findFirst({
		where: {
			tokenHash: { in: getApiKeyFingerprints(token) },
			status: { eq: "active" },
		},
		with: {
			wallet: {
				with: { endCustomer: true, project: true, organization: true },
			},
		},
	});

	if (!session || !session.wallet) {
		throw new HTTPException(401, { message: "Invalid session token" });
	}

	if (session.expiresAt.getTime() < Date.now()) {
		throw new HTTPException(401, {
			message: "Session expired. Mint a fresh session token from your backend.",
		});
	}

	if (session.wallet.status !== "active") {
		throw new HTTPException(402, { message: "Wallet is frozen" });
	}

	// Reject sessions whose end customer was blocked/deleted or whose project was
	// deactivated/deleted after the token was minted.
	if (
		session.wallet.endCustomer &&
		session.wallet.endCustomer.status !== "active"
	) {
		throw new HTTPException(401, { message: "End customer is inactive" });
	}

	// Deleting, blocking or risk-flagging the organization revokes its
	// outstanding sessions, matching the gateway.
	const organization = session.wallet.organization;
	if (!organization || organization.status !== "active") {
		throw new HTTPException(403, {
			message: accountBlockMessage(
				organization?.blockReason,
				"Organization is not active",
			),
		});
	}
	if (organization.riskFlagged) {
		throw new HTTPException(403, { message: "Organization is under review" });
	}

	const projectStatus = session.wallet.project?.status;
	if (projectStatus && projectStatus !== "active") {
		throw new HTTPException(401, { message: "Project is inactive" });
	}

	// Turning off end-user sessions revokes outstanding tokens, not only minting.
	if (session.wallet.project && !session.wallet.project.endUserEnabled) {
		throw new HTTPException(401, {
			message: "End-user sessions are disabled for this project",
		});
	}

	// Defense-in-depth origin allowlist (see gateway chat handler).
	const allowedOrigins = session.wallet.project?.allowedOrigins ?? null;
	const origin = c.req.header("Origin");
	if (
		origin &&
		allowedOrigins &&
		allowedOrigins.length > 0 &&
		!allowedOrigins.includes(origin)
	) {
		throw new HTTPException(403, {
			message: "Origin not allowed for this project",
		});
	}

	const markupPercent = Number(
		session.wallet.markupPercentOverride ??
			session.wallet.project?.endUserMarkupPercent ??
			"0",
	);

	const bonusPercent = Number(
		session.wallet.bonusPercentOverride ??
			session.wallet.project?.endUserTopUpBonusPercent ??
			"0",
	);

	return {
		sessionId: session.id,
		tokenHash: session.tokenHash,
		walletId: session.wallet.id,
		endCustomerId: session.wallet.endCustomerId,
		projectId: session.wallet.projectId,
		organizationId: session.wallet.organizationId,
		mode: session.wallet.mode,
		markupPercent: Number.isFinite(markupPercent) ? markupPercent : 0,
		bonusPercent: Number.isFinite(bonusPercent) ? bonusPercent : 0,
		allowedOrigins: session.wallet.project?.allowedOrigins ?? null,
		brandName:
			session.wallet.project?.endUserBrandName ??
			session.wallet.project?.name ??
			"LLM Gateway",
		statementDescriptorSuffix:
			session.wallet.project?.endUserStatementDescriptorSuffix ?? null,
	};
}

export async function endUserSessionAuth(c: Context, next: Next) {
	c.set("endUserSession", await signIn(c));
	c.set("recheckSignIn", async () => {
		// The route reads it after the body, so it sees the current top-up settings.
		c.set("endUserSession", await signIn(c));
		return {};
	});
	await next();
}
