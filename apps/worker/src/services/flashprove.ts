import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { z } from "zod";

import { logRefusedUrl } from "@llmgateway/actions";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import type { tables } from "@llmgateway/db";

export const tokenId = z.int().nonnegative().max(0xffffffff);

type Proof = typeof tables.providerInferenceProof.$inferSelect;
type Verdict = Pick<Proof, "status" | "verdict">;
export type ProofResult = Pick<Proof, "status" | "proofLatencyMs"> &
	Partial<Pick<Proof, "verdict">>;
const MAX_OUTPUT = 128;

const ROOM = "to2K";
export const probePrompt = z
	.array(tokenId)
	.min(1024)
	.max(2000 - MAX_OUTPUT);
const containerOptions = [
	"run",
	"--rm",
	"--pull=never",
	"--network=none",
	"--read-only",
	"--cap-drop=ALL",
	"--security-opt=no-new-privileges",
	"--user=65534:65534",
	"--pids-limit=256",
	"--cpus=4",
	"--memory=8g",
];
function dockerEnv() {
	return {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		DOCKER_HOST: process.env.DOCKER_HOST,
	};
}

export function probeRoom(facts: unknown, lengths: number[]) {
	const capacity = z.int().positive();
	const { rooms } = z
		.object({
			rooms: z.strictObject({
				to1K: capacity,
				to2K: capacity,
				to4K: capacity,
				to8K: capacity,
			}),
		})
		.parse(facts);
	if (
		lengths.some((length) => length <= 1024) &&
		lengths.some((length) => length > 1024)
	) {
		throw new Error("Do not mix FlashProve prompt scoring bands");
	}
	const keys = Object.entries(rooms).sort(([, a], [, b]) => a - b);
	for (const length of lengths) {
		const booked = keys.find(([, most]) => length + MAX_OUTPUT <= most);
		if (booked?.[0] !== ROOM) {
			throw new Error("Prompt and reply budget must book the to2K length key");
		}
	}
	return ROOM;
}

export function validateProbeTokens(
	facts: unknown,
	prompts: number[][],
	stops: number[],
) {
	const { vocabulary, start, most } = z
		.object({
			vocabulary: z.int().positive(),
			start: tokenId.nullish(),
			most: z.int().positive(),
		})
		.parse(facts);
	const outside = (id: number) =>
		!Number.isInteger(id) || id < 0 || id >= vocabulary;
	if (stops.some(outside)) {
		throw new Error("Proof stop token outside room vocabulary");
	}
	for (const prompt of prompts) {
		if (prompt.length + MAX_OUTPUT > most) {
			throw new Error("Prompt and reply exceed room capacity");
		}
		if (typeof start === "number" && prompt[0] !== start) {
			throw new Error("Missing required prompt start token");
		}
		if (prompt.some(outside)) {
			throw new Error("Prompt token outside room vocabulary");
		}
	}
}

async function verifierFacts(
	image: string,
	file: string,
	signal: AbortSignal,
): Promise<unknown> {
	const { stdout } = await promisify(execFile)(
		"docker",
		[...containerOptions, "--entrypoint=/bin/cat", image, "/opt/vk/" + file],
		{ env: dockerEnv(), signal, timeout: 30000, encoding: "utf8" },
	);
	return JSON.parse(stdout);
}

export async function preflightVerifier(
	image: string,
	pins: Batch["pins"],
	prompts: number[][],
	stops: number[],
	signal: AbortSignal,
) {
	const room = probeRoom(
		await verifierFacts(image, "facts", signal),
		prompts.map((prompt) => prompt.length),
	);
	validateProbeTokens(
		await verifierFacts(image, room + ".facts", signal),
		prompts,
		stops,
	);
	const { code, line } = await withVerifierInputs(
		pins,
		async (work) => await invokeVerifier(image, work, signal, "commitments"),
	);
	if (!preflightStatus(code, line)) {
		throw new Error("FlashProve verifier inputs unavailable");
	}
}

const HOUR = 60 * 60 * 1000;
const MAX_BUNDLE_BYTES = 48 * 1024 * 1024;
const completion = z.object({
	choices: z.tuple([
		z.object({ token_ids: z.array(tokenId).min(1).max(MAX_OUTPUT) }),
	]),
});
interface Batch {
	verifierImage: string;
	externalId: string;
	baseUrl: string;
	pins: {
		model: string;
		vk: string;
		text: string;
		safeguards: string;
		vouched: string;
	};
	inferenceToken: string;
	dispatchPoll: (
		start: (token: string) => Promise<Response>,
	) => Promise<Response>;
	stops: number[];
	prompts: number[][];
	infer: typeof fetch;
	signal: AbortSignal;
	sendBefore: number;
	stillActive?: () => Promise<void>;
}

function qualifiedPass(code: number | null, line: string) {
	return (
		code === 0 &&
		/^PASSED \(.*with the proved verifier on all proofs.*\)$/.test(line) &&
		!/toys allowed|not shown sound|without the proved verifier|the key has no spec|digest unread/.test(
			line,
		)
	);
}

export function preflightStatus(code: number | null, line: string) {
	return qualifiedPass(code, line) && line.includes("the commit proofs alone");
}

export function verifierStatus(
	code: number | null,
	line: string,
): Proof["status"] {
	if (qualifiedPass(code, line) && !line.includes("the commit proofs alone")) {
		return "passed";
	}
	if (code === 1 && /^NO: .+/.test(line)) {
		return "rejected";
	}
	if (code === 2 && /^NOT PASSED(?: \(.+\))?$/.test(line)) {
		return "not_passed";
	}
	if (code === 4 && /^ALARM(?: \(.+\))?$/.test(line)) {
		return "alarm";
	}
	if (
		code === 6 &&
		/^CONSISTENT, (?:too few to judge|without texts)(?: \(.+\))?$/.test(line)
	) {
		return "inconclusive";
	}
	return "unavailable";
}

async function withVerifierInputs<T>(
	pins: Batch["pins"],
	run: (
		work: string,
		writeInput: (name: string, data: string | Buffer) => Promise<void>,
	) => Promise<T>,
): Promise<T> {
	const root = await mkdtemp(join(tmpdir(), "airside-proof-"));
	const work = join(root, "input");
	try {
		await mkdir(join(work, "batch"), { recursive: true });
		// Only the read-only mount is shared with the verifier UID; its parent stays private.
		await chmod(work, 0o755);
		await chmod(join(work, "batch"), 0o755);
		const writeInput = async (name: string, data: string | Buffer) => {
			const path = join(work, name);
			await writeFile(path, data);
			await chmod(path, 0o644);
		};

		await writeInput("pins", JSON.stringify(pins));
		return await run(work, writeInput);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}
async function invokeVerifier(
	image: string,
	work: string,
	signal: AbortSignal,
	phase: "commitments" | "batch",
): Promise<{ code: number | null; line: string }> {
	const setup =
		phase === "commitments"
			? "mkdir batch"
			: "cp /input/requests .; cp -R /input/batch .";
	const flags = phase === "commitments" ? "--once" : "--requests requests";
	const command = [
		"umask 077",
		"cp /input/pins .",
		setup,
		"mkdir batch/keep",
		"cp /opt/keep/weights.proof /opt/keep/weights.names /opt/keep/safeguard.proof /opt/keep/safeguard.names batch/keep/",
		"python3 -I /opt/FlashProve/run/lean.py accept /opt/vk /opt/public >&2 || exit 3",
		...(phase === "commitments"
			? ["python3 -I /opt/flashprove-hold.py " + ROOM + " >&2 || exit 3"]
			: []),
		"exec python3 -I /opt/FlashProve/check.py /opt/vk pins batch " +
			flags +
			" --text /opt/text --kept --listed --seconds 120",
	].join("; ");
	return await new Promise((resolve) => {
		execFile(
			"docker",
			[
				...containerOptions,
				"--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=3g,uid=65534,gid=65534,mode=0700",
				"--env=HOME=/tmp",
				"--workdir=/tmp",
				"--mount",
				"type=bind,src=" + work + ",dst=/input,readonly",
				"--entrypoint=/usr/bin/timeout",
				image,
				"--kill-after=5s",
				"240s",
				"/bin/sh",
				"-ec",
				command,
			],
			{
				cwd: work,
				env: dockerEnv(),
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
				resolve({ code, line });
			},
		);
	});
}

async function runVerifier(
	image: string,
	work: string,
	signal: AbortSignal,
): Promise<Verdict> {
	const { code, line } = await invokeVerifier(image, work, signal, "batch");
	return { status: verifierStatus(code, line), verdict: line.slice(0, 2000) };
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
	const { baseUrl, signal } = options;
	while (Date.now() < deadline) {
		const timeout = AbortSignal.any([
			signal,
			AbortSignal.timeout(Math.max(1, Math.min(60000, deadline - Date.now()))),
		]);
		const response = await options.dispatchPoll((token) => {
			timeout.throwIfAborted();
			if (Date.now() >= deadline) {
				throw new Error("Proof deadline passed");
			}
			return fetchSafeUserUrl(baseUrl + "/proofs/" + id, {
				headers: { authorization: "Bearer " + token },
				signal: timeout,
			}).catch((error: unknown) => {
				logRefusedUrl(error, { route: "inference proof" });
				throw error;
			});
		});
		if (response.status === 200) {
			const binary = z.string().min(4).base64();
			return z
				.object({
					proof_id: z.literal(id),
					model_id: z.literal(options.externalId),
					commitment_hash: z.literal(options.pins.model),
					flashprove_version: z.literal("0.20.0"),
					room: z.literal(ROOM).optional(),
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
	const { baseUrl, inferenceToken, prompts, externalId, infer, signal, stops } =
		options;
	const batchId = randomUUID();
	const requests: string[] = [];
	let proofId: string | undefined;
	let firstReply = 0;
	for (const prompt of prompts) {
		await options.stillActive?.();
		const remaining = options.sendBefore - Date.now();
		if (remaining <= 0) {
			throw new Error("Probe window closed");
		}
		const seed = randomBytes(32).toString("hex");
		const response = await infer(baseUrl + "/completions", {
			method: "POST",
			signal: AbortSignal.any([
				signal,
				AbortSignal.timeout(Math.min(30000, remaining)),
			]),
			headers: {
				authorization: "Bearer " + inferenceToken,
				"content-type": "application/json",
				"x-llmgateway-prove": "1",
				"x-llmgateway-proof-seed": seed,
				"x-llmgateway-proof-room": ROOM,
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
	return await withVerifierInputs(options.pins, async (work, writeInput) => {
		await writeInput("batch/room", ROOM + "\n");
		await writeInput("requests", requests.join("\n") + "\n");
		for (const name of ["proof", "receipts", "layout"] as const) {
			const bytes = bundle[name];
			if (bytes) {
				await writeInput("batch/" + name, Buffer.from(bytes, "base64"));
			}
		}
		return {
			...(await verify(options.verifierImage, work, signal)),
			proofLatencyMs,
		};
	});
}
