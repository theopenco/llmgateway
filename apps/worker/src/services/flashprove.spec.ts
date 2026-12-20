import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import {
	checkBatch,
	verifierStatus,
	probeRoom,
	preflightStatus,
	validateProbeTokens,
} from "./flashprove.js";

vi.mock("node:timers/promises", { spy: true });
vi.mock("@llmgateway/shared/url-safety-node", () => ({
	fetchSafeUserUrl: vi.fn(),
}));
const commitment = "b".repeat(64);
const prompts = Array.from({ length: 31 }, (_, i) => [
	i,
	...Array<number>(1200).fill(1),
]);
const options = {
	baseUrl: "https://carrier.example/v1",
	externalId: "fixture",
	pins: {
		model: commitment,
		vk: "c".repeat(64),
		text: "d".repeat(64),
		safeguards: "e".repeat(64),
		vouched: "nobody",
	},
	verifierImage: "sha256:" + "f".repeat(64),
	inferenceToken: "fixture",
	dispatchPoll: (start: (token: string) => Promise<Response>) =>
		start("poll-fixture"),
	prompts,
	stops: [2],
	sendBefore: Number.MAX_SAFE_INTEGER,
	signal: new AbortController().signal,
};
const bundle = {
	proof_id: "sample-1",
	model_id: options.externalId,
	commitment_hash: commitment,
	flashprove_version: "0.20.0",
	proof: Buffer.from("proof").toString("base64"),
	receipts: Buffer.from("receipts").toString("base64"),
};
function reply(id = "sample-1") {
	return Response.json(
		{ choices: [{ token_ids: [7, 2] }] },
		{ headers: { "x-llmgateway-proof-id": id } },
	);
}
afterEach(() => {
	vi.clearAllMocks();
	vi.useRealTimers();
});
describe("FlashProve client", () => {
	it("books the whole prompt and generation limit against the pinned length keys", () => {
		const facts = { rooms: { to1K: 1024, to2K: 2048, to4K: 4096, to8K: 8191 } };
		expect(probeRoom(facts, [1024, 1024])).toBe("to2K");
		expect(probeRoom(facts, [1025, 1872])).toBe("to2K");
		expect(() => probeRoom(facts, [1024, 1025])).toThrow("scoring bands");
		expect(() => probeRoom({ most: 1024 }, [1024])).toThrow();
		expect(() =>
			probeRoom({ rooms: { to1K: 1024, to2K: 2048 } }, [1200]),
		).toThrow();
		expect(() =>
			probeRoom({ rooms: { to1K: 1024, to2K: 1999 } }, [1872]),
		).toThrow();
		expect(() => probeRoom(facts, [800, 1200])).toThrow();
	});

	it("checks the entire prompt group and stops against the selected room before dispatch", () => {
		const facts = { vocabulary: 8, start: 0, most: 2048 };
		const valid = [0, ...Array<number>(1200).fill(7)];
		validateProbeTokens(facts, [valid], [0, 7]);
		validateProbeTokens({ ...facts, start: null }, [[3, ...valid]], [2]);
		validateProbeTokens({ vocabulary: 8, most: 2048 }, [[4, ...valid]], [2]);
		expect(() => validateProbeTokens(facts, [valid], [2, 8])).toThrow("stop");
		expect(() =>
			validateProbeTokens(facts, [valid, [...valid, 8]], [2]),
		).toThrow("vocabulary");
		expect(() =>
			validateProbeTokens(facts, [valid, [1, ...valid]], [2]),
		).toThrow("start");
		expect(() =>
			validateProbeTokens({ ...facts, most: 1201 }, [valid], [2]),
		).toThrow();
		expect(() =>
			validateProbeTokens({ start: 0, most: 2048 }, [valid], [2]),
		).toThrow();
	});
	it("requires a qualified commitment verdict and never treats it as an inference result", () => {
		const accepted =
			"PASSED (the commit proofs alone, without Lean, with the proved verifier on all proofs, its programs taken on trust)";
		expect(preflightStatus(0, accepted)).toBe(true);
		expect(verifierStatus(0, accepted)).toBe("unavailable");
		expect(
			verifierStatus(
				0,
				"PASSED (the text's digest unread, with the proved verifier on all proofs)",
			),
		).toBe("unavailable");
		for (const line of [
			"PASSED (the commit proofs alone, without the proved verifier)",
			"PASSED (with the proved verifier on all proofs)",
			accepted.replace("without Lean", "toys allowed"),
			accepted.replace("without Lean", "the text's digest unread"),
			"NO VERDICT: missing length key",
			"",
		]) {
			expect(preflightStatus(0, line)).toBe(false);
		}
		expect(preflightStatus(3, accepted)).toBe(false);
	});
	it("uses gateway-observed token IDs and unique gateway seeds, never the carrier's account of a request", async () => {
		const seeds = new Set<string>();
		const infer = vi.fn<typeof fetch>(async (input, init) => {
			expect(input).toBe("https://carrier.example/v1/completions");
			const headers = new Headers(init?.headers);
			expect(headers.get("x-llmgateway-prove")).toBe("1");
			expect(headers.get("x-llmgateway-proof-room")).toBe("to2K");
			const seed = headers.get("x-llmgateway-proof-seed")!;
			expect(seed).toMatch(/^[a-f0-9]{64}$/);
			seeds.add(seed);
			expect(JSON.parse(String(init?.body))).toMatchObject({
				temperature: 0,
				model: "fixture",
				max_tokens: 128,
			});
			return reply();
		});
		vi.mocked(fetchSafeUserUrl).mockResolvedValueOnce(
			Response.json({
				...bundle,
				prompt_token_ids: [0],
				completion_token_ids: [4],
				status: "passed",
			}),
		);
		let workspace = "";
		const result = await checkBatch(
			{ ...options, infer },
			async (_dir, work) => {
				workspace = work;
				expect((await stat(join(work, ".."))).mode & 0o077).toBe(0);
				for (const path of [".", "batch"]) {
					expect((await stat(join(work, path))).mode & 0o005).toBe(0o005);
				}
				for (const path of [
					"pins",
					"requests",
					"batch/room",
					"batch/proof",
					"batch/receipts",
				]) {
					expect((await stat(join(work, path))).mode & 0o004).toBe(0o004);
				}
				const rows = (await readFile(join(work, "requests"), "utf8"))
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				expect(rows.map((row) => row.prompt)).toEqual(prompts);
				expect(rows.map((row) => row.seed)).toEqual([...seeds]);
				expect(rows[0]).toMatchObject({
					reply: [7, 2],
					temperature: 0,
					limit: 128,
					stops: [2],
				});
				expect(await readFile(join(work, "batch/proof"), "utf8")).toBe("proof");
				expect((await readFile(join(work, "batch/room"), "utf8")).trim()).toBe(
					"to2K",
				);
				return { status: "rejected", verdict: "NO: test" };
			},
		);
		expect(fetchSafeUserUrl).toHaveBeenCalledWith(
			"https://carrier.example/v1/proofs/sample-1",
			expect.objectContaining({
				headers: { authorization: "Bearer poll-fixture" },
			}),
		);
		expect(seeds.size).toBe(31);
		expect(result.status).toBe("rejected");
		await expect(readFile(join(workspace, "requests"))).rejects.toThrow();
	});
	it("stops before the next paid probe when the last UTC slot expires", async () => {
		vi.useFakeTimers();
		const midnight = Date.UTC(2026, 1, 1);
		vi.setSystemTime(midnight - 10);
		const timeout = vi.spyOn(AbortSignal, "timeout");
		const infer = vi.fn(async () => {
			vi.setSystemTime(midnight);
			return reply();
		});
		await expect(
			checkBatch({ ...options, infer, sendBefore: midnight }),
		).rejects.toThrow("window");
		expect(infer).toHaveBeenCalledTimes(1);
		expect(timeout).toHaveBeenCalledWith(10);
		timeout.mockRestore();
		expect(fetchSafeUserUrl).not.toHaveBeenCalled();
	});
	it("never follows an arbitrary handle or combines proof groups", async () => {
		for (const id of ["../wrong", "second"]) {
			let i = 0;
			await expect(
				checkBatch({
					...options,
					infer: async () => reply(i++ === 0 ? "sample-1" : id),
				}),
			).rejects.toThrow();
		}
		expect(fetchSafeUserUrl).not.toHaveBeenCalled();
	});
	it("refuses an unpinned commitment even when the carrier reports success", async () => {
		vi.mocked(fetchSafeUserUrl).mockResolvedValueOnce(
			Response.json({
				...bundle,
				commitment_hash: "a".repeat(64),
				status: "passed",
			}),
		);
		const verify = vi.fn();
		await expect(
			checkBatch({ ...options, infer: async () => reply() }, verify),
		).rejects.toThrow();
		expect(verify).not.toHaveBeenCalled();
	});
	it("requires fresh authorization on every pending proof poll", async () => {
		vi.mocked(delay).mockResolvedValueOnce(undefined);
		vi.mocked(fetchSafeUserUrl).mockResolvedValueOnce(
			new Response(null, { status: 202 }),
		);
		const dispatchPoll = vi
			.fn(options.dispatchPoll)
			.mockImplementationOnce(options.dispatchPoll)
			.mockRejectedValueOnce(new Error("Deployment changed"));
		await expect(
			checkBatch({ ...options, dispatchPoll, infer: async () => reply() }),
		).rejects.toThrow("Deployment changed");
		expect(dispatchPoll).toHaveBeenCalledTimes(2);
		expect(fetchSafeUserUrl).toHaveBeenCalledTimes(1);
	});
	it("does not start a poll that expired waiting for admission", async () => {
		vi.useFakeTimers();
		const result = await checkBatch({
			...options,
			infer: async () => reply(),
			dispatchPoll: (start) => {
				vi.setSystemTime(Date.now() + 3600001);
				return options.dispatchPoll(start);
			},
		});
		expect(result.status).toBe("expired");
		expect(fetchSafeUserUrl).not.toHaveBeenCalled();
	});
	it("honors the proof deadline instead of passing a missing proof", async () => {
		vi.useFakeTimers();
		vi.mocked(fetchSafeUserUrl).mockImplementationOnce(async () => {
			vi.setSystemTime(Date.now() + 3600001);
			return new Response(null, { status: 202 });
		});
		const result = await checkBatch({ ...options, infer: async () => reply() });
		expect(result.status).toBe("expired");
	});
	it("accepts only a final qualified verdict from the local verifier", () => {
		expect(
			verifierStatus(0, "PASSED (with the proved verifier on all proofs)"),
		).toBe("passed");
		for (const line of [
			"PASSED (toys allowed)",
			"PASSED (without the proved verifier)",
			"PASSED (not shown sound)",
			"PASSED (the commit proofs alone)",
			"NOT PASSED",
			"",
		]) {
			expect(verifierStatus(0, line)).not.toBe("passed");
		}
		expect(verifierStatus(1, "NO: invalid")).toBe("rejected");
		expect(verifierStatus(2, "NOT PASSED")).toBe("not_passed");
		expect(
			verifierStatus(2, "NOT PASSED (with the proved verifier on each yes)"),
		).toBe("not_passed");
		for (const code of [1, 2, 4, 6]) {
			for (const line of [
				"",
				"python3: can't open file 'check.py'",
				"NO VERDICT: missing programs",
				"PASSED (with the proved verifier on all proofs)",
			]) {
				expect(verifierStatus(code, line)).toBe("unavailable");
			}
		}
		expect(verifierStatus(2, "NOT PASSED: unknown error")).toBe("unavailable");
		expect(verifierStatus(4, "NOT PASSED")).toBe("unavailable");
		expect(verifierStatus(6, "ALARM")).toBe("unavailable");
		expect(verifierStatus(4, "ALARM")).toBe("alarm");
		expect(verifierStatus(6, "CONSISTENT, too few to judge")).toBe(
			"inconclusive",
		);
	});
});
