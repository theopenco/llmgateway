/**
 * Upstream error bodies that report OUR provider account as out of funds —
 * trial quota exhausted, credit balance too low, spending limit reached —
 * rather than a fault in the caller's request. Providers disagree on the
 * status code: some answer 402, others (e.g. Anthropic) a plain 400.
 */
const EXHAUSTED_PROVIDER_ACCOUNT_PATTERNS = [
	/credit balance is too low/i,
	/insufficient balance/i,
	/reaching the monthly spending limit/i,
	/free trial quota for the service has been exhausted/i,
	// Azure's 400 for a deployment with no quota left on our resource.
	/insufficient quota available for instant inference/i,
	// OpenAI's 400 once the account's hard limit is hit.
	/billing hard limit has been reached/i,
	/"billing_hard_limit_reached"/,
	/exceeded your current quota/i,
	/"insufficient_quota"/,
	/account is not active, please check your billing/i,
	// Anthropic's 400 for a workspace or organization spend limit.
	/reached your specified (?:\w+ )?api usage limits/i,
	// Alibaba's 400 for an account with overdue payments.
	/"Arrearage"/,
	/make sure your account is in good standing/i,
	// Google, when the project behind the key has no billing account.
	/enable billing on (?:your )?project/i,
	/requires billing to be enabled/i,
];

export function hasExhaustedProviderAccountError(errorText?: string): boolean {
	if (!errorText) {
		return false;
	}

	return EXHAUSTED_PROVIDER_ACCOUNT_PATTERNS.some((pattern) =>
		pattern.test(errorText),
	);
}
