/**
 * What a log line may keep of an error near personal data: its class, code and
 * status. The message of a database, mail or webhook error can quote the data.
 */
export function errorForLog(error: unknown): {
	error: string;
	code?: string;
	status?: number;
} {
	if (!(error instanceof Error)) {
		return { error: typeof error };
	}
	const { code, status } = error as Error & {
		code?: unknown;
		status?: unknown;
	};
	return {
		error: error.constructor.name,
		...(typeof code === "string" ? { code } : {}),
		...(typeof status === "number" ? { status } : {}),
	};
}
