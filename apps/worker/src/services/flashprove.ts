import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { z } from "zod";

import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import type { tables } from "@llmgateway/db";

type Proof = typeof tables.providerInferenceProof.$inferSelect;
type Verdict = Pick<Proof, "status" | "verdict">;
export type ProofResult = Pick<Proof, "status" | "proofLatencyMs"> &
	Partial<Pick<Proof, "verdict">>;
const MAX_OUTPUT = 128;
const HOUR = 60 * 60 * 1000;
const MAX_BUNDLE_BYTES = 48 * 1024 * 1024;
export const tokenId = z.int().nonnegative().max(0xffffffff);
const completion = z.object({
	choices: z.tuple([
		z.object({ token_ids: z.array(tokenId).min(1).max(MAX_OUTPUT) }),
	]),
});
interface Batch {
	dir: string;
	externalId: string;
	baseUrl: string;
	pins: {
		model: string;
		vk: string;
		text: string;
		safeguards: string;
		vouched: string;
	};
	token: string;
	stops: number[];
	prompts: number[][];
	infer: typeof fetch;
	signal: AbortSignal;
	stillActive?: () => Promise<void>;
}

export function verifierStatus(
	code: number | null,
	line: string,
): Proof["status"] {
	if (
		code === 0 &&
		/^PASSED \(.*with the proved verifier on all proofs.*\)$/.test(line) &&
		!/toys allowed|not shown sound|without the proved verifier|the commit proofs alone|the key has no spec/.test(
			line,
		)
	) {
		return "passed";
	}
	if (code === 1 && line.startsWith("NO:")) {
		return "rejected";
	}
	if (code === 2) {
		return "not_passed";
	}
	if (code === 4) {
		return "alarm";
	}
	if (code === 6) {
		return "inconclusive";
	}
	return "unavailable";
}

async function runVerifier(
	dir: string,
	work: string,
	signal: AbortSignal,
): Promise<Verdict> {
	const batch = join(work, "batch");
	await cp(join(dir, "keep"), join(batch, "keep"), { recursive: true });
	return await new Promise((resolve) => {
		execFile(
			"python3",
			[
				"-I",
				join(dir, "FlashProve/check.py"),
				join(dir, "vk"),
				join(work, "pins"),
				batch,
				"--requests",
				join(work, "requests"),
				"--text",
				join(dir, "text"),
				"--kept",
				"--listed",
				"--seconds",
				"120",
			],
			{
				cwd: work,
				env: { PATH: process.env.PATH, HOME: process.env.HOME },
				timeout: 300000,
				signal,
				maxBuffer: 1024 * 1024,
				encoding: "utf8",
			},
			(error, stdout) => {
				const line = stdout.trimEnd().split("\n").at(-1) ?? "";
				const code = error
					? typeof error.code === "number"
						? error.code
						: null
					: 0;
				resolve({
					status: verifierStatus(code, line),
					verdict: line.slice(0, 2000),
				});
			},
		);
	});
}

async function boundedJson(
	response: Response,
	signal: AbortSignal,
): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader) {
		throw new Error("Missing proof");
	}
	const cancel = () => {
		void reader.cancel().catch(() => undefined);
	};
	signal.addEventListener("abort", cancel, { once: true });
	try {
		const chunks: Uint8Array[] = [];
		let length = 0;
		while (true) {
			signal.throwIfAborted();
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			length += value.byteLength;
			if (length > MAX_BUNDLE_BYTES) {
				throw new Error("Oversized proof");
			}
			chunks.push(value);
		}
		signal.throwIfAborted();
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
	}
}

async function fetchBatch(options: Batch, id: string, deadline: number) {
	const { baseUrl, token, signal } = options;
	while (Date.now() < deadline) {
		await options.stillActive?.();
		if (Date.now() >= deadline) {
			return null;
		}
		const timeout = AbortSignal.any([
			signal,
			AbortSignal.timeout(Math.max(1, Math.min(60000, deadline - Date.now()))),
		]);
		const response = await fetchSafeUserUrl(baseUrl + "/proofs/" + id, {
			headers: { authorization: "Bearer " + token },
			signal: timeout,
		});
		if (response.status === 200) {
			const binary = z.string().min(4).base64();
			return z
				.object({
					proof_id: z.literal(id),
					model_id: z.literal(options.externalId),
					commitment_hash: z.literal(options.pins.model),
					flashprove_version: z.literal("0.20.0"),
					proof: binary,
					receipts: binary,
					layout: binary.optional(),
				})
				.parse(await boundedJson(response, timeout));
		}
		await response.body?.cancel();
		if (response.status !== 202) {
			throw new Error("Proof unavailable");
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			return null;
		}
		await delay(Math.min(30000, remaining), undefined, { signal });
	}
	return null;
}

export async function checkBatch(
	options: Batch,
	verify = runVerifier,
): Promise<ProofResult> {
	const { baseUrl, token, prompts, externalId, infer, signal, stops } = options;
	const batchId = randomUUID();
	const requests: string[] = [];
	let proofId: string | undefined;
	let firstReply = 0;
	for (const prompt of prompts) {
		const seed = randomBytes(32).toString("hex");
		const response = await infer(baseUrl + "/completions", {
			method: "POST",
			signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
			headers: {
				authorization: "Bearer " + token,
				"content-type": "application/json",
				"x-llmgateway-prove": "1",
				"x-llmgateway-proof-seed": seed,
				"x-llmgateway-proof-batch": batchId,
				"x-llmgateway-proof-index": String(requests.length),
				"x-llmgateway-proof-count": String(prompts.length),
			},
			body: JSON.stringify({
				model: externalId,
				prompt,
				temperature: 0,
				max_tokens: MAX_OUTPUT,
				return_token_ids: true,
				stream: false,
			}),
		});
		const handle = response.headers.get("x-llmgateway-proof-id");
		if (
			!response.ok ||
			!handle ||
			!/^[a-zA-Z0-9_-]{1,128}$/.test(handle) ||
			(proofId && handle !== proofId)
		) {
			await response.body?.cancel();
			throw new Error("Missing or inconsistent proof handle");
		}
		firstReply ||= Date.now();
		proofId = handle;
		const reply = completion.parse(await response.json()).choices[0].token_ids;
		requests.push(
			JSON.stringify({
				prompt,
				reply,
				seed,
				temperature: 0,
				limit: MAX_OUTPUT,
				stops,
			}),
		);
	}
	if (!proofId) {
		throw new Error("Empty proof group");
	}
	const bundle = await fetchBatch(options, proofId, firstReply + HOUR).catch(
		(error: unknown) => {
			if (Date.now() >= firstReply + HOUR) {
				return null;
			}
			throw error;
		},
	);
	const proofLatencyMs = Date.now() - firstReply;
	if (!bundle || proofLatencyMs >= HOUR) {
		return { status: "expired", proofLatencyMs: null };
	}
	const work = await mkdtemp(join(tmpdir(), "airside-proof-"));
	try {
		await mkdir(join(work, "batch"));
		await writeFile(join(work, "pins"), JSON.stringify(options.pins));
		await writeFile(join(work, "requests"), requests.join("\n") + "\n");
		for (const name of ["proof", "receipts", "layout"] as const) {
			const bytes = bundle[name];
			if (bytes) {
				await writeFile(
					join(work, "batch", name),
					Buffer.from(bytes, "base64"),
				);
			}
		}
		return { ...(await verify(options.dir, work, signal)), proofLatencyMs };
	} finally {
		await rm(work, { recursive: true, force: true });
	}
}
