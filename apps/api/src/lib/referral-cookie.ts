import { logger } from "@llmgateway/logger";

const REFERRAL_COOKIE_PATTERN = /(?:^|;\s*)llmgateway_referral=([^;]+)/;

/**
 * Reads the referral organization ID from a Cookie header. A value that is not
 * valid percent-encoding (the API always sets it with encodeURIComponent, so
 * only a forged cookie can be malformed) is ignored instead of failing sign-up.
 */
export function parseReferralCookie(cookieHeader: string): string | null {
	const match = cookieHeader.match(REFERRAL_COOKIE_PATTERN);
	if (!match) {
		return null;
	}
	try {
		return decodeURIComponent(match[1]);
	} catch (error) {
		if (error instanceof URIError) {
			logger.warn("Ignoring malformed referral cookie");
			return null;
		}
		throw error;
	}
}
