import { afterEach, beforeEach } from "vitest";

import {
	getPasswordResetRecipientRateLimitKey,
	redisClient,
} from "@/auth/config.js";

export function isolatePasswordResetQuota(...recipients: string[]) {
	const keys = recipients.map(getPasswordResetRecipientRateLimitKey);
	async function clearQuota() {
		await redisClient.del(...keys);
	}

	beforeEach(clearQuota);
	afterEach(clearQuota);
}
