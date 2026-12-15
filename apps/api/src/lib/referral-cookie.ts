import { logger } from "@llmgateway/logger";

const REFERRAL_COOKIE_PATTERN = /(?:^|;\s*)llmgateway_referral=([^;]+)/;

/**
 * Reads the referral organization ID from a Cookie header. The API always sets
 * it with encodeURIComponent, so only a forged cookie holds invalid
 * percent-encoding or a NUL byte (which Postgres rejects); that value is
 * ignored instead of failing sign-up.
 */
export function parseReferralCookie(cookieHeader: string): string | null {
	const match = cookieHeader.match(REFERRAL_COOKIE_PATTERN);
	if (!match) {
		return null;
	}
	try {
		const referralOrganizationId = decodeURIComponent(match[1]);
		if (!referralOrganizationId.includes("\0")) {
			return referralOrganizationId;
		}
	} catch (error) {
		if (!(error instanceof URIError)) {
			throw error;
		}
	}
	logger.warn("Ignoring malformed referral cookie");
	return null;
}
