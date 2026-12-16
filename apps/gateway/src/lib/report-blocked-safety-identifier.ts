import { randomUUID } from "node:crypto";

import { redisClient } from "@llmgateway/cache";
import { openChildSafetyReviewCase } from "@llmgateway/db";
import { logger, toError } from "@llmgateway/logger";
import { getProviderDefinition } from "@llmgateway/models";

import { isEuGatewayMode } from "./eu-mode.js";
import { trackPendingWork } from "./pending-work.js";
import { SAFETY_IDENTIFIER_BLOCKED_CODE } from "./safety-identifier-errors.js";

export interface BlockedSafetyIdentifierContext {
	organizationId: string;
	projectId: string;
	apiKeyId: string;
	requestId: string;
	usedProvider: string;
	usedModel: string;
	/**
	 * The attempt carried the organization's identifier: a platform credential
	 * with forwarding on. BYOK and custom-provider attempts send none, so their
	 * block is not about the organization and may come from a tenant endpoint.
	 */
	sentSafetyIdentifier: boolean;
}

// A blocked organization fails every request. Each instance checks the
// fleet-wide window at most once per local window, and the fleet records one
// hit per organization per hour, so provider hits cannot crowd content-filter
// evidence out of the case view. A claim holds only briefly until its write
// commits, so a writer that dies mid-write does not hide the next block.
const LOCAL_INTERVAL_MS = 5 * 60 * 1000;
const FLEET_INTERVAL_SECONDS = 60 * 60;
const PENDING_CLAIM_SECONDS = 60;
const RELEASE_SCRIPT =
	'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end return 0';
const EXTEND_SCRIPT =
	'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("expire", KEYS[1], ARGV[2]) end return 0';
const lastCheckedAt = new Map<string, number>();

export function resetBlockedSafetyIdentifierReports(): void {
	lastCheckedAt.clear();
}

export function blockedSafetyIdentifierWindowKey(
	organizationId: string,
): string {
	return `child_safety_review:safety_identifier_blocked:${organizationId}`;
}

async function claimFleetWindow(
	organizationId: string,
	token: string,
): Promise<boolean> {
	try {
		const results = await redisClient
			.pipeline()
			.set(
				blockedSafetyIdentifierWindowKey(organizationId),
				token,
				"EX",
				PENDING_CLAIM_SECONDS,
				"NX",
			)
			.exec();
		const [error, reply] = results?.[0] ?? [];
		if (error) {
			throw error;
		}
		return reply === "OK";
	} catch (error) {
		// Fail open: the local window still bounds the writes.
		logger.warn("Blocked safety identifier review window unavailable", {
			organizationId,
			error: toError(error),
		});
		return true;
	}
}

/**
 * Runs a script on the window only while it still holds this write's claim.
 * A failure is logged: the pending claim expires on its own.
 */
async function updateOwnClaim(
	script: string,
	organizationId: string,
	token: string,
	...args: string[]
): Promise<void> {
	try {
		const results = await redisClient
			.pipeline()
			.eval(
				script,
				1,
				blockedSafetyIdentifierWindowKey(organizationId),
				token,
				...args,
			)
			.exec();
		const [error] = results?.[0] ?? [];
		if (error) {
			throw error;
		}
	} catch (error) {
		logger.warn("Failed to update blocked safety identifier review window", {
			organizationId,
			error: toError(error),
		});
	}
}

async function recordReviewHit(
	context: BlockedSafetyIdentifierContext,
): Promise<void> {
	const token = randomUUID();
	if (!(await claimFleetWindow(context.organizationId, token))) {
		return;
	}
	try {
		await openChildSafetyReviewCase({
			organizationId: context.organizationId,
			source: "provider_safety_identifier",
			trigger: SAFETY_IDENTIFIER_BLOCKED_CODE,
			requestId: context.requestId,
			projectId: context.projectId,
			apiKeyId: context.apiKeyId,
			provider: context.usedProvider,
			model: context.usedModel,
		});
	} catch (error) {
		await updateOwnClaim(RELEASE_SCRIPT, context.organizationId, token);
		throw error;
	}
	await updateOwnClaim(
		EXTEND_SCRIPT,
		context.organizationId,
		token,
		String(FLEET_INTERVAL_SECONDS),
	);
}

/**
 * Surfaces the block for human review; the request itself is already failed.
 * Opens or extends the organization's child-safety review case (review only,
 * never a suspension), detached from the request, when a provider that
 * receives the organization's identifier blocked it.
 */
export function reportBlockedSafetyIdentifier(
	context: BlockedSafetyIdentifierContext,
): void {
	logger.warn("Upstream provider blocked the organization safety identifier", {
		...context,
	});
	// The EU gateway writes no review case data.
	if (isEuGatewayMode()) {
		return;
	}
	if (
		!context.sentSafetyIdentifier ||
		getProviderDefinition(context.usedProvider)?.forwardsSafetyIdentifier !==
			true
	) {
		return;
	}
	const now = Date.now();
	const last = lastCheckedAt.get(context.organizationId);
	if (last !== undefined && now - last < LOCAL_INTERVAL_MS) {
		return;
	}
	lastCheckedAt.set(context.organizationId, now);
	void trackPendingWork(
		recordReviewHit(context).catch((error: unknown) => {
			// Let the next blocked request try again, unless a newer write
			// already opened another window.
			if (lastCheckedAt.get(context.organizationId) === now) {
				lastCheckedAt.delete(context.organizationId);
			}
			logger.error("Failed to open a blocked safety identifier review case", {
				organizationId: context.organizationId,
				requestId: context.requestId,
				error: toError(error),
			});
		}),
	);
}
