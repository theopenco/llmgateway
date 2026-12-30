import { assertApiKeyNotExpired } from "@/lib/api-key-usage-limits.js";
import {
	findApiKeyByToken,
	findKeyCreatorVerification,
	findProjectById,
	getUnverifiedAccountSettings,
	hasVerifiedOwner,
	isCompanyAccountCached,
} from "@/lib/cached-queries.js";
import { CodedHTTPException } from "@/lib/error-response.js";

import { logger, toError } from "@llmgateway/logger";
import {
	EMAIL_NOT_VERIFIED_CODE,
	EMAIL_NOT_VERIFIED_MESSAGE,
	KEY_EMAIL_NOT_VERIFIED_MESSAGE,
	unverifiedActionVerdict,
} from "@llmgateway/shared/unverified-accounts";

import type { ApiKey } from "@llmgateway/db";

interface Restriction {
	key: ApiKey;
	organizationId: string | undefined;
	refuse: boolean;
	message: string;
}

/** Whether an open session already logged that its account is unverified. */
export interface UnverifiedWarning {
	logged: boolean;
}

async function loadRestriction(token: string): Promise<Restriction | null> {
	const { unverifiedActions, unverifiedActionsSince, unverifiedKeys } =
		await getUnverifiedAccountSettings();
	if (unverifiedActions === "off" && unverifiedKeys === "off") {
		return null;
	}
	const key = await findApiKeyByToken(token);
	// The route answers an unknown or inactive key itself.
	if (key?.status !== "active") {
		return null;
	}
	// A Lounge or dashboard chat is an account action, not key traffic: its key
	// is issued behind the scenes.
	const actionsMode = key.kind === "playground" ? unverifiedActions : "off";
	if (actionsMode === "off" && unverifiedKeys === "off") {
		return null;
	}
	const creator = await findKeyCreatorVerification(key.createdBy);
	if (
		!creator ||
		creator.emailVerified ||
		(await isCompanyAccountCached(key.createdBy))
	) {
		return null;
	}
	const organizationId = (await findProjectById(key.projectId))?.organizationId;
	// A verified owner answers for the organization's keys, not for what its
	// members do in the Lounge.
	const keysMode =
		unverifiedKeys !== "off" &&
		organizationId &&
		(await hasVerifiedOwner(organizationId))
			? "off"
			: unverifiedKeys;
	const verdict = unverifiedActionVerdict(
		{ unverifiedActions: actionsMode, unverifiedActionsSince },
		creator,
	);
	if (verdict === "allow" && keysMode === "off") {
		return null;
	}
	const refusedAsAction = verdict === "refuse";
	return {
		key,
		organizationId,
		refuse: refusedAsAction || keysMode === "enforce",
		message: refusedAsAction
			? EMAIL_NOT_VERIFIED_MESSAGE
			: KEY_EMAIL_NOT_VERIFIED_MESSAGE,
	};
}

/**
 * Refuses a model request on a key whose creator has not verified their email,
 * as far as the admin's sign-in protection setting says so. A verified owner of
 * the key's organization, or a creator who only signs in through their company,
 * lets it through. Hosted only, since other deployments send no verification
 * mail. Fails open: a lookup outage must not refuse valid keys.
 *
 * An open session is checked again and again. It passes its `sessionWarning`, so
 * that only its first use is logged. A refusal always is.
 */
export async function assertKeyCreatorVerified(
	token: string,
	path: string,
	sessionWarning?: UnverifiedWarning,
): Promise<void> {
	if (process.env.HOSTED !== "true") {
		return;
	}
	let restriction: Restriction | null;
	try {
		restriction = await loadRestriction(token);
	} catch (error) {
		logger.error("Unverified account check failed", toError(error));
		return;
	}
	if (!restriction) {
		return;
	}
	if (restriction.refuse || !sessionWarning?.logged) {
		logger.warn("API key of an unverified account used", {
			apiKeyId: restriction.key.id,
			organizationId: restriction.organizationId,
			refused: restriction.refuse,
			path,
		});
		if (sessionWarning) {
			sessionWarning.logged = true;
		}
	}
	if (restriction.refuse) {
		// Verifying does not bring an expired key back, so that answer comes first.
		assertApiKeyNotExpired(restriction.key);
		throw new CodedHTTPException(403, {
			message: restriction.message,
			code: EMAIL_NOT_VERIFIED_CODE,
		});
	}
}
