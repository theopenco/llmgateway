import {
	findApiKeyByToken,
	findKeyCreatorVerification,
	getUnverifiedAccountSettings,
} from "@/lib/cached-queries.js";
import { CodedHTTPException } from "@/lib/error-response.js";

import { logger, toError } from "@llmgateway/logger";
import {
	coversUnverifiedAccount,
	EMAIL_NOT_VERIFIED_CODE,
	EMAIL_NOT_VERIFIED_MESSAGE,
	KEY_EMAIL_NOT_VERIFIED_MESSAGE,
} from "@llmgateway/shared/unverified-accounts";

interface Restriction {
	apiKeyId: string;
	refuse: boolean;
	message: string;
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
	if (!creator || creator.emailVerified) {
		return null;
	}
	if (coversUnverifiedAccount(actionsMode, unverifiedActionsSince, creator)) {
		return {
			apiKeyId: key.id,
			refuse: true,
			message: EMAIL_NOT_VERIFIED_MESSAGE,
		};
	}
	return unverifiedKeys === "off"
		? null
		: {
				apiKeyId: key.id,
				refuse: unverifiedKeys === "enforce",
				message: KEY_EMAIL_NOT_VERIFIED_MESSAGE,
			};
}

/**
 * Refuses a model request on a key whose creator has not verified their email,
 * as far as the admin's sign-in protection setting says so. Hosted only, since
 * other deployments send no verification mail. Fails open: a lookup outage must
 * not refuse valid keys.
 */
export async function assertKeyCreatorVerified(
	token: string,
	path: string,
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
	logger.warn("API key of an unverified account used", {
		apiKeyId: restriction.apiKeyId,
		refused: restriction.refuse,
		path,
	});
	if (restriction.refuse) {
		throw new CodedHTTPException(403, {
			message: restriction.message,
			code: EMAIL_NOT_VERIFIED_CODE,
		});
	}
}
