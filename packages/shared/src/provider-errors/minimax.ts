/** MiniMax codes that name a cause other than an upstream failure. */
const ERROR_STATUS = new Map<number, 401 | 402 | 429>([
	[1002, 429], // rate limit
	[1004, 401], // authentication failed
	[1008, 402], // insufficient balance
	[1041, 429], // connection limit
	[2049, 401], // invalid API key
	[2056, 429], // usage limit
]);
/** Sensitive input or output, invisible characters, invalid parameters. */
const REQUEST_ERRORS: ReadonlySet<number> = new Set([1026, 1027, 1042, 2013]);

/** What a non-zero MiniMax code, which arrives inside an HTTP 200, means. */
export function classifyMinimaxError(code: number): {
	status: 401 | 402 | 429 | 502;
	/** The provider refused the request itself, so its text stays visible. */
	aboutRequest: boolean;
} {
	return {
		status: ERROR_STATUS.get(code) ?? 502,
		aboutRequest: REQUEST_ERRORS.has(code),
	};
}
