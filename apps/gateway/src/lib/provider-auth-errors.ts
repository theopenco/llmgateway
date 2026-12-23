const INVALID_PROVIDER_CREDENTIAL_PATTERNS = [
	/\binvalid_api_key\b/i,
	/incorrect api key provided/i,
	/api key not valid/i,
	/api key not found/i,
	/please pass a valid api key/i,
	// Google's 400 for an expired or malformed key.
	/api key expired\. please renew the api key/i,
	/"reason":\s*"API_KEY_INVALID"/,
	/your (?:openai )?api key has been (?:invalidated|revoked|disabled|deactivated)/i,
	// Anthropic's 400 for a disabled account.
	/this organization has been disabled/i,
];

export function hasInvalidProviderCredentialError(errorText?: string): boolean {
	if (!errorText) {
		return false;
	}

	return INVALID_PROVIDER_CREDENTIAL_PATTERNS.some((pattern) =>
		pattern.test(errorText),
	);
}
