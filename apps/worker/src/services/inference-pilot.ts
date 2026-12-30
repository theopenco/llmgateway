import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { z } from "zod";

import { getStopSignal } from "@/shutdown.js";

import {
	airsideInferencePricing,
	createAirsideGatewayFetch,
	providerVerificationCredentialFingerprint,
	readProviderKey,
	airsideProofWindow,
	lockAirsideProofDeployment,
} from "@llmgateway/actions";
import { db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import {
	claimVerificationProviderKey,
	liveVerificationMapping,
} from "./daily-model-verifications.js";
import {
	checkBatch,
	tokenId,
	probePrompt,
	preflightVerifier,
} from "./flashprove.js";

import type { ProofResult } from "./flashprove.js";
import type { AirsideProofBinding } from "@llmgateway/actions";

const DAY = 86400000;
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const pilot = z.object({
	start: z.iso.date(),
	mappingId: z.string().min(1),
	providerId: z.string().min(1),
	externalId: z.string().min(1),
	baseUrl: z.url({ protocol: /^https$/ }),
	checkpoint: z.string().min(1).max(200),
	commitment: digest,
	verifierImage: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
type Pilot = z.infer<typeof pilot>;

export function pilotSlot(start: string, now: Date) {
	const elapsed = now.getTime() - Date.parse(start);
	if (elapsed < 0 || elapsed >= 30 * DAY) {
		return null;
	}
	return airsideProofWindow(now.getTime());
}

async function activeDeployment(config: Pilot) {
	const live = await liveVerificationMapping(config.mappingId);
	if (
		!live?.claim ||
		!live.draftModelId ||
		live.mapping.region ||
		live.mapping.decisions ||
		live.mapping.providerId !== config.providerId ||
		live.mapping.externalId !== config.externalId ||
		(live.mapping.apiFormat &&
			live.mapping.apiFormat !== "openai-chat-completions")
	) {
		return null;
	}
	const key = await claimVerificationProviderKey(live.claim, live.target);
	if (!key || (live.claim.customBaseUrl ?? key.baseUrl) !== config.baseUrl) {
		return null;
	}
	return {
		draftModelId: live.draftModelId,
		key,
		fingerprint: providerVerificationCredentialFingerprint(key, config.baseUrl),
		target: live.target,
		pricing: airsideInferencePricing(live.target, live.mapping),
	};
}

type Deployment = NonNullable<Awaited<ReturnType<typeof activeDeployment>>>;
type Run = (
	id: string,
	size: number,
	slot: number,
	deployment: Deployment,
) => Promise<ProofResult>;

export async function runInferencePilot(config: Pilot, now: Date, run: Run) {
	const window = pilotSlot(config.start, now);
	if (!window) {
		return;
	}
	const id = [
		config.mappingId,
		now.toISOString().slice(0, 10),
		window.slot,
	].join(":");
	const table = tables.providerInferenceProof;
	if (
		await db.query.providerInferenceProof.findFirst({
			where: { id: { eq: id } },
			columns: { id: true },
		})
	) {
		return;
	}
	const deployment = await activeDeployment(config);
	if (!deployment) {
		return;
	}
	const [claim] = await db
		.insert(table)
		.values({
			id,
			draftModelId: deployment.draftModelId,
			createdAt: now,
			commitment: config.commitment,
			checkpoint: config.checkpoint,
			probeCount: 0,
		})
		.onConflictDoNothing()
		.returning({ id: table.id });
	if (!claim) {
		return;
	}
	let result: ProofResult = { status: "unavailable", proofLatencyMs: null };
	try {
		const observed = await run(id, window.size, window.slot, deployment);
		const current = await activeDeployment(config);
		if (
			current?.draftModelId === deployment.draftModelId &&
			current.fingerprint === deployment.fingerprint
		) {
			result = observed;
		}
	} catch {
		logger.warn("Airside inference proof could not be collected", {
			mappingId: config.mappingId,
		});
	}
	await db
		.update(table)
		.set({ ...result, completedAt: new Date() })
		.where(eq(table.id, id));
	if (result.status !== "passed" || (result.proofLatencyMs ?? 0) >= 900000) {
		logger.warn("Airside inference proof needs review", {
			mappingId: config.mappingId,
			status: result.status,
			proofLatencyMs: result.proofLatencyMs,
		});
	}
}

export async function dispatchProofPoll(
	binding: AirsideProofBinding & { draftModelId: string },
	start: (token: string) => Promise<Response>,
): Promise<Response> {
	const { response } = await db.transaction(async (tx) => {
		const current = await lockAirsideProofDeployment(tx, binding);
		if (
			!current ||
			current.draftModelId !== binding.draftModelId ||
			(current.deactivatedAt && current.deactivatedAt.getTime() <= Date.now())
		) {
			throw new Error("Deployment changed");
		}
		const response = start(readProviderKey(current.key));
		void response.catch(() => undefined);
		return { response };
	});
	return await response;
}

export async function scheduleInferencePilot(directory: string) {
	const dir = resolve(directory);
	const config = pilot.parse(
		JSON.parse(await readFile(join(dir, "pilot.json"), "utf8")),
	);
	const url = new URL(config.baseUrl);
	if (url.username || url.password || url.search || url.hash) {
		throw new Error("Invalid proof origin");
	}
	const root = config.baseUrl.replace(/\/$/, "");
	const baseUrl = root.endsWith("/v1") ? root : root + "/v1";
	const now = new Date();
	const { endsAt } = airsideProofWindow(now.getTime());
	await runInferencePilot(config, now, async (id, size, slot, deployment) => {
		const pins = z
			.strictObject({
				vouched: z.string().min(1).max(79),
				model: z.literal(config.commitment),
				vk: digest,
				text: digest,
				safeguards: digest,
			})
			.parse(JSON.parse(await readFile(join(dir, "pins"), "utf8")));
		const { prompts, stops } = z
			.object({
				prompts: z.array(probePrompt).length(size),
				stops: z.array(tokenId).min(1),
			})
			.parse(
				JSON.parse(
					await readFile(join(dir, "prompts", slot + ".json"), "utf8"),
				),
			);
		if (new Set(prompts.map((p) => p.join(","))).size !== size) {
			throw new Error("Duplicate probe prompt");
		}
		const signal = getStopSignal();
		await preflightVerifier(config.verifierImage, pins, prompts, stops, signal);
		const { key, pricing, target } = deployment;
		const binding = {
			proofMappingId: config.mappingId,
			providerKeyId: key.id,
			target: { ...target, credentialFingerprint: deployment.fingerprint },
		};
		const gateway = createAirsideGatewayFetch({
			...binding,
			runId: id,
			responseFormat: "airside-proof-token-ids",
			pricing,
		});
		const stillActive = async () => {
			const current = await activeDeployment(config);
			if (
				current?.draftModelId !== deployment.draftModelId ||
				current.fingerprint !== deployment.fingerprint
			) {
				throw new Error("Deployment changed");
			}
		};
		return await checkBatch({
			verifierImage: config.verifierImage,
			sendBefore: endsAt,
			prompts,
			stops,
			baseUrl,
			inferenceToken: readProviderKey(key),
			dispatchPoll: (start) =>
				dispatchProofPoll(
					{ ...binding, draftModelId: deployment.draftModelId },
					start,
				),
			externalId: config.externalId,
			pins,
			signal,
			infer: gateway,
			stillActive,
		});
	});
}
