import { isDeepStrictEqual } from "node:util";

import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { and, db, eq, tables, isNull } from "@llmgateway/db";

const partsSchema = z.array(z.record(z.string(), z.unknown()));
const approvalPartSchema = z
	.object({
		type: z.string(),
		toolName: z.string().optional(),
		toolCallId: z.string(),
		state: z.string(),
		input: z.unknown().optional(),
		approval: z
			.object({ signature: z.string().optional() })
			.passthrough()
			.optional(),
	})
	.passthrough();
const uncertainOutcome =
	"The result could not be confirmed. Check the connected app before asking to run this action again.";

function readParts(value: string) {
	try {
		const parsed = partsSchema.safeParse(JSON.parse(value));
		return parsed.success ? parsed.data : undefined;
	} catch {
		return undefined;
	}
}

const claimSchema = z.array(
	z.object({ id: z.string(), expiresAt: z.number() }),
);
const CLAIM_WINDOW_MS = 5 * 60_000;

function pendingClaims(metadata: Record<string, unknown> | null) {
	const claims = claimSchema.safeParse(metadata?.toolClaims);
	return claims.success
		? claims.data.filter(({ expiresAt }) => expiresAt > Date.now())
		: [];
}

export function toolHistoryMetadata(metadata: Record<string, unknown> | null) {
	if (!metadata?.toolClaims) {
		return metadata;
	}
	const { toolClaims: _claims, ...rest } = metadata;
	return { ...rest, toolContinuation: pendingClaims(metadata).length === 0 };
}

export async function executePersistedToolApproval({
	chatId,
	userId,
	messageId,
	toolCallId,
	connectorId,
	toolName,
	input,
	approved,
	ready,
	execute,
}: {
	userId: string;
	chatId?: string;
	messageId: string;
	toolCallId: string;
	connectorId: string;
	toolName: string;
	input: Record<string, unknown>;
	approved: boolean;
	ready: () => Promise<unknown>;
	execute: () => Promise<unknown>;
}) {
	const [message] = await db
		.select({
			chatId: tables.message.chatId,
			tools: tables.message.tools,
			metadata: tables.message.metadata,
		})
		.from(tables.message)
		.innerJoin(tables.chat, eq(tables.message.chatId, tables.chat.id))
		.where(
			and(
				eq(tables.message.id, messageId),
				eq(tables.message.role, "assistant"),
				eq(tables.chat.userId, userId),
				eq(tables.chat.status, "active"),
			),
		);
	const parts = message?.tools ? readParts(message.tools) : undefined;
	if (!message?.tools || !parts) {
		throw new HTTPException(404, { message: "Tool request not found" });
	}
	if (
		(chatId !== undefined || message.metadata?.movedToolHistory === true) &&
		chatId !== message.chatId
	) {
		throw new HTTPException(409, {
			message:
				"This request belongs to a different version. Reopen that conversation to review the action.",
		});
	}
	const parsedPart = approvalPartSchema.safeParse(
		parts.find((candidate) => candidate.toolCallId === toolCallId),
	);
	const part = parsedPart.success ? parsedPart.data : undefined;
	if (!part || part.state !== "approval-requested") {
		throw new HTTPException(409, {
			message:
				"This tool request has already been answered. Reload the conversation.",
		});
	}
	const expectedName = `${connectorId.replaceAll("-", "_")}__${toolName}`;
	if (
		(part.toolName ?? part.type.slice(5)) !== expectedName ||
		!isDeepStrictEqual(part.input, input) ||
		(approved && !part.approval?.signature)
	) {
		throw new HTTPException(400, {
			message: "The tool request does not match the saved approval",
		});
	}
	if (approved) {
		await ready();
	}
	const claimedParts = parts.map((candidate) =>
		candidate.toolCallId === toolCallId
			? {
					...candidate,
					state: approved ? "output-error" : "output-denied",
					approval: { ...part.approval, approved },
					...(approved ? { errorText: uncertainOutcome } : {}),
				}
			: candidate,
	);
	const claimed = JSON.stringify(claimedParts);
	const [updated] = await db
		.update(tables.message)
		.set({
			tools: claimed,
			metadata: {
				...message.metadata,
				toolContinuation: false,
				toolClaims: [
					...pendingClaims(message.metadata),
					{ id: toolCallId, expiresAt: Date.now() + CLAIM_WINDOW_MS },
				],
			},
		})
		.where(
			and(
				eq(tables.message.id, messageId),
				eq(tables.message.tools, message.tools),
				message.metadata === null
					? isNull(tables.message.metadata)
					: eq(tables.message.metadata, message.metadata),
				eq(tables.message.chatId, message.chatId),
			),
		)
		.returning({ id: tables.message.id });
	if (!updated) {
		throw new HTTPException(409, {
			message:
				"The saved tool request changed. Reload the conversation to check its status.",
		});
	}
	let output: unknown = null;
	let failure: HTTPException | undefined;
	if (approved) {
		try {
			output = await execute();
		} catch (cause) {
			failure = new HTTPException(502, { message: uncertainOutcome, cause });
		}
	}
	const saved = await db.transaction(async (tx) => {
		const [current] = await tx
			.select()
			.from(tables.message)
			.where(eq(tables.message.id, messageId))
			.for("update");
		const currentParts = current?.tools ? readParts(current.tools) : undefined;
		if (!current || !currentParts) {
			throw new HTTPException(410, {
				message: "The conversation changed while the tool was running",
			});
		}
		const completed = currentParts.map((candidate) => {
			if (failure || candidate.toolCallId !== toolCallId) {
				return candidate;
			}
			const next: Record<string, unknown> = {
				...candidate,
				state: approved ? "output-available" : "output-denied",
				...(approved ? { output } : {}),
			};
			delete next.errorText;
			return next;
		});
		const tools = JSON.stringify(completed);
		const toolClaims = pendingClaims(current.metadata).filter(
			({ id }) => id !== toolCallId,
		);
		await tx
			.update(tables.message)
			.set({
				tools,
				metadata: {
					...current.metadata,
					toolClaims: toolClaims.length ? toolClaims : undefined,
					toolContinuation: toolClaims.length === 0,
				},
			})
			.where(eq(tables.message.id, messageId));
		return { chatId: current.chatId, tools, pending: toolClaims.length > 0 };
	});
	if (failure) {
		throw failure;
	}
	if (saved.chatId !== message.chatId) {
		throw new HTTPException(409, {
			message:
				"This chat changed. The tool result was saved to the previous version. Open it from chat history to continue.",
		});
	}
	if (saved.pending) {
		throw new HTTPException(409, {
			message:
				"This result was saved. Another connector is still running. Reload the chat before continuing.",
		});
	}
	return { result: JSON.stringify(output), tools: saved.tools };
}

export function preserveAnsweredToolCalls(
	existing: string | null,
	incoming: string | null | undefined,
) {
	if (!existing || incoming === undefined) {
		return incoming;
	}
	const answered = (state: unknown) =>
		["output-available", "output-error", "output-denied"].includes(
			String(state),
		);
	const previous = readParts(existing);
	if (!previous) {
		return incoming;
	}
	const next = incoming ? readParts(incoming) : [];
	if (!next) {
		throw new HTTPException(400, {
			message: "Tool parts must be a JSON array of objects",
		});
	}
	for (const part of previous) {
		if (typeof part.toolCallId !== "string" || !answered(part.state)) {
			continue;
		}
		const index = next.findIndex(
			(candidate) => candidate.toolCallId === part.toolCallId,
		);
		if (index === -1) {
			next.push(part);
		} else if (part.state !== "output-error" || !answered(next[index].state)) {
			next[index] = part;
		}
	}
	return JSON.stringify(next);
}

export function copyToolHistory(tools: string | null) {
	if (!tools) {
		return tools;
	}
	const parts = readParts(tools);
	if (!parts) {
		return tools;
	}
	for (const part of parts) {
		if (
			part.state === "approval-requested" ||
			part.state === "approval-responded"
		) {
			part.state = "output-error";
			part.errorText =
				"This action belongs to the original conversation. Check that chat before trying it again.";
			delete part.approval;
		}
	}
	return JSON.stringify(parts);
}
