export const PLATFORM_PROVIDER_ERROR_MESSAGE =
	"The upstream provider could not complete this request. Please retry later.";

export const PLATFORM_PROVIDER_REJECTION_MESSAGE =
	"The upstream provider rejected this request.";

/**
 * Wording about keys, billing or projects. A platform-key client error that
 * carries it keeps its status but loses the provider's text.
 */
export const ACCOUNT_WORDING_PATTERN =
	/\bapi[ _-]?key\b|\bbilling\b|\bcredit balance\b|\bprojects?\/[\w-]+|\bproject (?:number|id)?\s*(?:[:#]\s*)?\d{6,}|\b(?:org|proj)[-_][A-Za-z0-9]{8,}/i;
