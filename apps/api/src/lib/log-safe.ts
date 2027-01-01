import { HTTPException } from "hono/http-exception";

import { DrizzleQueryError } from "@llmgateway/db";

/**
 * What the server log may keep of an error near lead data: its class. Messages
 * of databases, Gmail and Resend can quote addresses and email text.
 */
export function errorClass(error: unknown): string {
	return error instanceof Error ? error.constructor.name : typeof error;
}

/**
 * An account id or a path without the address in it: the id of a lead with no
 * company domain is `lead:<address>`.
 */
export function withoutAddresses(text: string): string {
	return text.replace(/[^\s/]*(?:@|%40)[^\s/]*/gi, "[address]");
}

/** A failed query without its values, which the error's message holds. */
export function queryErrorForLog(error: DrizzleQueryError) {
	const { cause } = error;
	return {
		error: DrizzleQueryError.name,
		code: cause && "code" in cause ? cause.code : undefined,
		query: error.query,
		stack: error.stack
			?.split("\n")
			.filter((line) => line.startsWith("    at "))
			.join("\n"),
	};
}

/** An unexpected error as the server log may keep it. */
export function loggableError(error: unknown) {
	return error instanceof DrizzleQueryError
		? queryErrorForLog(error)
		: error instanceof Error
			? error
			: new Error(String(error));
}

/** Its message is for the admin who asked: the server log gets its class only. */
export class AdminOnlyHTTPException extends HTTPException {}
