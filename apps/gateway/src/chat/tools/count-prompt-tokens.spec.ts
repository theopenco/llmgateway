import { once } from "node:events";
import { inspect } from "node:util";
import { Worker } from "node:worker_threads";

import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";

import { logger } from "@llmgateway/logger";

import {
	countTokens,
	hasPublishedTokenizer,
	toolTexts,
} from "./count-prompt-tokens.js";
import { createPause } from "./prompt-digest.js";

import type { CountRequest } from "./count-prompt-tokens.worker.js";

const OPENAI = "gpt-5";
const ANTHROPIC = "claude-opus-4-8";
const OTHER = "deepseek-v3.1";

const count = async (texts: string | Iterable<string>, modelId: string) => {
	const group = typeof texts === "string" ? [texts] : texts;
	return (await countTokens([group], modelId, createPause()))[0];
};
const tokens = async (texts: string | Iterable<string>, modelId: string) =>
	(await count(texts, modelId)).least;

/**
 * What public tokenizers count: OpenAI's, the last one published for Claude,
 * and the lowest of Command R+, DeepSeek V3, Gemini, Gemma 3, GPT-4, Llama 3,
 * Mistral Nemo and Qwen 3.
 */
const SAMPLES = {
	English: {
		text: "All human beings are born free and equal in dignity and rights. They are endowed with reason and conscience and should act towards one another in a spirit of brotherhood.",
		counts: { [OPENAI]: 33, [ANTHROPIC]: 33, [OTHER]: 32 },
	},
	German: {
		text: "Alle Menschen sind frei und gleich an Würde und Rechten geboren. Sie sind mit Vernunft und Gewissen begabt und sollen einander im Geist der Brüderlichkeit begegnen.",
		counts: { [OPENAI]: 38, [ANTHROPIC]: 50, [OTHER]: 31 },
	},
	Chinese: {
		text: "人人生而自由，在尊严和权利上一律平等。他们赋有理性和良心，并应以兄弟关系的精神相对待。",
		counts: { [OPENAI]: 35, [ANTHROPIC]: 49, [OTHER]: 27 },
	},
	code: {
		text: "export function sum(values: readonly number[]): number {\n\tlet total = 0;\n\tfor (const value of values) {\n\t\ttotal += value;\n\t}\n\treturn total;\n}\n",
		counts: { [OPENAI]: 35, [ANTHROPIC]: 46, [OTHER]: 35 },
	},
	JSON: {
		text: '{"id":"item_7919","name":"Entry 1","price":"13.37","active":false,"tags":["alpha","beta"],"created_at":"2023-11-15T22:13:20.000Z"}',
		counts: { [OPENAI]: 50, [ANTHROPIC]: 49, [OTHER]: 49 },
	},
	table: {
		text: "| 1 | 17 | ok |\n| 2 | 34 | ok |\n| 3 | 51 | ok |\n| 4 | 68 | ok |",
		counts: { [OPENAI]: 36, [ANTHROPIC]: 31, [OTHER]: 36 },
	},
	emoji: {
		text: "🙂🚀🎉👍🏽 🙂🚀🎉👍🏽",
		counts: { [OPENAI]: 16, [ANTHROPIC]: 26, [OTHER]: 10 },
	},
	rule: {
		text: "-".repeat(64),
		counts: { [OPENAI]: 1, [ANTHROPIC]: 1, [OTHER]: 1 },
	},
};

describe("counting the tokens of a prompt", () => {
	test.each(Object.entries(SAMPLES))(
		"%s is never counted above a public tokenizer",
		async (_, { text, counts }) => {
			expect(await tokens(text, OPENAI)).toBe(counts[OPENAI]);
			for (const model of [ANTHROPIC, OTHER] as const) {
				const counted = await tokens(text, model);
				expect(counted).toBeLessThanOrEqual(counts[model]);
				expect(counted).toBeGreaterThanOrEqual(Math.floor(counts[model] * 0.5));
			}
		},
	);

	test("only models OpenAI publishes the tokenizer for are counted exactly", () => {
		for (const model of ["gpt-4o-mini", "gpt-4.1", "gpt-5.6-sol", "o3"]) {
			expect(hasPublishedTokenizer(model)).toBe(true);
		}
		for (const model of ["gpt-4", "gpt-4-turbo", "gpt-6.1-sol", "o30"]) {
			expect(hasPublishedTokenizer(model)).toBe(false);
		}
	});

	test("cutting a text into pieces adds nothing", async () => {
		const { English, code, Chinese } = SAMPLES;
		// Neighbours do not merge across a space.
		const words = ` ${English.text}`.repeat(200);
		expect(await tokens(words, OPENAI)).toBe(33 * 200);
		for (const { text, counts } of [code, Chinese]) {
			const counted = await tokens(text.repeat(200), OPENAI);
			expect(counted).toBeLessThanOrEqual(counts[OPENAI] * 200);
			expect(counted).toBeGreaterThan(counts[OPENAI] * 200 * 0.97);
		}
	});

	test("a pair is not cut, and a special token is only text", async () => {
		const text = `x${"🙂".repeat(2000)}`;
		expect(await tokens(text, OPENAI)).toBeLessThanOrEqual(2001);
		expect(await tokens("<|endoftext|>", OPENAI)).toBeGreaterThan(1);
	});

	test("accents written apart count like the usual ones", async () => {
		const text = "Mọi người đều sinh ra tự do và bình đẳng.";
		expect(await tokens(text.normalize("NFD"), OTHER)).toBe(
			await tokens(text, OTHER),
		);
	});

	test.each([
		["one text", [` ${SAMPLES.English.text}`.repeat(6000)]],
		[
			"many short texts",
			Array.from({ length: 6000 }, () => ` ${SAMPLES.English.text}`),
		],
	])("a long prompt in %s is counted in part", async (_, texts) => {
		const counted = await tokens(texts, OPENAI);
		expect(counted).toBeLessThanOrEqual(33 * 6000);
		expect(counted).toBeGreaterThan(33 * 6000 * 0.8);
	});

	/** The longest that anything else waits meanwhile, in milliseconds. */
	async function longestWait(run: () => Promise<unknown>) {
		let longest = 0;
		let last = performance.now();
		let running = true;
		const measure = () => {
			const now = performance.now();
			longest = Math.max(longest, now - last);
			last = now;
			if (running) {
				setImmediate(measure);
			}
		};
		setImmediate(measure);
		await run();
		running = false;
		return longest;
	}

	test("20 MB counted eight times at once do not hold up the event loop", async () => {
		const text = SAMPLES.Chinese.text.repeat(5e5);
		await tokens("warm up", OTHER);
		const start = performance.now();
		const longest = await longestWait(
			async () =>
				await Promise.all(Array.from({ length: 8 }, () => tokens(text, OTHER))),
		);
		// Counting them takes far longer than the longest wait.
		expect(longest).toBeLessThan((performance.now() - start) / 4);
	});

	test("a tool with very many values and texts does not either", async () => {
		const values = Array.from({ length: 250_000 }, () => "a");
		const tools = [{ parameters: { properties: { a: { enum: values } } } }];
		await tokens("warm up", OTHER);
		const start = performance.now();
		const longest = await longestWait(async () => {
			const counted = await tokens(toolTexts(tools), OPENAI);
			expect(counted).toBe(250_001);
		});
		expect(longest).toBeLessThan((performance.now() - start) / 4);
	});

	test.each([
		["numbers", Array.from({ length: 250_000 }, (_, index) => index)],
		["empty objects", Array.from({ length: 250_000 }, () => ({}))],
		[
			"keys",
			Object.fromEntries(
				Array.from({ length: 250_000 }, (_, index) => [`k${index}`, index]),
			),
		],
	])(
		"a tool with very many %s and no text does not either",
		async (_, value) => {
			let turns = 0;
			let running = true;
			const turn = () => {
				if (running) {
					turns++;
					setImmediate(turn);
				}
			};
			setImmediate(turn);
			// Without a text there is no worker to wait for.
			const counted = await tokens(
				toolTexts([{ parameters: { default: value } }]),
				OPENAI,
			);
			running = false;
			expect(counted).toBe(0);
			expect(turns).toBeGreaterThan(2);
		},
	);

	describe("without an answer from the worker", () => {
		afterEach(() => {
			vi.restoreAllMocks();
			vi.useRealTimers();
		});

		const text = ` ${SAMPLES.English.text}`.repeat(100);
		const atMost = 33 * 100;
		const low = Math.floor(text.length / 6);

		test("a crash gives a low estimate, and the next count works", async () => {
			vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(
				function (this: Worker) {
					void this.terminate();
				},
			);
			const [first, second] = await Promise.all([
				tokens(text, OPENAI),
				tokens(text, OPENAI),
			]);
			for (const estimate of [first, second]) {
				expect(estimate).toBeGreaterThan(atMost * 0.8);
				expect(estimate).toBeLessThan(atMost);
			}
			expect(await tokens(text, OPENAI)).toBe(atMost);
		});

		const fakeTime = () =>
			vi.useFakeTimers({
				toFake: ["setTimeout", "clearTimeout", "performance"],
			});

		test("a worker that hangs gives a low estimate and is replaced", async () => {
			fakeTime();
			const exits: Promise<unknown>[] = [];
			vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(
				function (this: Worker) {
					exits.push(once(this, "exit"));
				},
			);
			const counting = tokens(text, OPENAI);
			await vi.waitFor(() => expect(exits).toHaveLength(1));
			await vi.advanceTimersByTimeAsync(10_000);
			expect(await counting).toBe(low);
			await Promise.all(exits);
			expect(await tokens(text, OPENAI)).toBe(atMost);
		});

		test("a count that takes too long does not stop the others", async () => {
			fakeTime();
			const workers: Worker[] = [];
			vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(
				function (this: Worker) {
					workers.push(this);
				},
			);
			const terminate = vi.spyOn(Worker.prototype, "terminate");
			const slow = tokens(text, OPENAI);
			await vi.waitFor(() => expect(workers).toHaveLength(1));
			await vi.advanceTimersByTimeAsync(6_000);
			expect(await tokens(text, OPENAI)).toBe(atMost);
			await vi.advanceTimersByTimeAsync(4_000);
			expect(await slow).toBe(low);
			expect(await tokens(text, OPENAI)).toBe(atMost);
			expect(terminate).not.toHaveBeenCalled();
			await workers[0].terminate();
		});

		test("a worker that hangs is replaced, however short the wait was", async () => {
			fakeTime();
			const exits: Promise<unknown>[] = [];
			const post = Worker.prototype.postMessage;
			const posted = vi
				.spyOn(Worker.prototype, "postMessage")
				.mockImplementationOnce(function (this: Worker, request) {
					// Answers after six of the ten seconds, then never again.
					setTimeout(() => post.call(this, request), 6_000);
				})
				.mockImplementationOnce(function (this: Worker) {
					exits.push(once(this, "exit"));
				});
			const counting = countTokens([[text], [text]], OPENAI, createPause());
			await vi.waitFor(() => expect(posted).toHaveBeenCalledTimes(1));
			await vi.advanceTimersByTimeAsync(6_000);
			await vi.waitFor(() => expect(exits).toHaveLength(1));
			await vi.advanceTimersByTimeAsync(4_000);
			// What was counted before does not mix with what was not.
			const estimate = { least: low, most: text.length };
			expect(await counting).toEqual([estimate, estimate]);
			await vi.advanceTimersByTimeAsync(5_000);
			await Promise.all(exits);
		});

		test("texts that can not all be read are estimated from the others", async () => {
			function* broken() {
				yield text;
				throw new TypeError("unreadable");
			}
			expect(await count(broken(), OPENAI)).toEqual({
				least: low,
				most: text.length,
			});
		});

		test("nothing of the prompt is logged", async () => {
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(
				function (this: Worker, request: CountRequest) {
					// Fails while it reads the text.
					this.postMessage({ ...request, ends: { entries: text } });
				},
			);
			expect(await tokens(text, OPENAI)).toBe(low);
			expect(warn).toHaveBeenCalledTimes(1);
			const logged = inspect(warn.mock.calls, { depth: null });
			expect(logged).toContain("Counting failed with TypeError");
			expect(logged).not.toContain("human");
		});

		test("more counts than it can keep up with do not wait for it", async () => {
			const posted = vi.spyOn(Worker.prototype, "postMessage");
			const counts = await Promise.all(
				Array.from({ length: 30 }, () => tokens(text, OPENAI)),
			);
			expect(posted).toHaveBeenCalledTimes(8);
			expect(counts.filter((count) => count === atMost)).toHaveLength(8);
			expect(counts.filter((count) => count === low)).toHaveLength(22);
			expect(await tokens(text, OPENAI)).toBe(atMost);
		});
	});

	test("the most is never below a public tokenizer", async () => {
		for (const { text, counts } of Object.values(SAMPLES)) {
			for (const model of [OPENAI, ANTHROPIC, OTHER] as const) {
				const { most } = await count(text, model);
				expect(most).toBeGreaterThanOrEqual(counts[model]);
			}
		}
	});

	test("the most stays closer where the tokenizer is known", async () => {
		const { most, least } = await count(
			SAMPLES.English.text.repeat(10),
			OPENAI,
		);
		expect(most).toBe(Math.ceil(least * 1.5));
	});

	test("many long words are not counted above their tokens", async () => {
		const words = Array.from({ length: 40_000 }, () => "internationalization");
		const each = await tokens("internationalization", OPENAI);
		const counted = await tokens(words, OPENAI);
		expect(counted).toBeLessThanOrEqual(each * words.length);
	});

	describe("a long prompt of very different parts is not counted above its tokens", () => {
		const { Chinese, English } = SAMPLES;
		const dense = Chinese.text.repeat(200);
		const sparse = `${"-".repeat(127)}\n`.repeat(200);
		/** Adding the counts of the parts is exact, up to a token for each. */
		async function check(parts: { text: string; is: string }[]) {
			let real = 0;
			for (const { is, text } of parts) {
				real += (await perChar[is]) * text.length;
			}
			const counted = await tokens(
				parts.map(({ text }) => text).join(""),
				OPENAI,
			);
			expect(counted).toBeLessThanOrEqual(real);
			expect(counted).toBeGreaterThan(0);
		}
		const ratio = async (text: string) =>
			(await tokens(text, OPENAI)) / text.length;
		const perChar: Record<string, Promise<number>> = {};
		beforeAll(() => {
			perChar.dense = ratio(dense);
			perChar.sparse = ratio(sparse);
			perChar.English = ratio(` ${English.text}`.repeat(200));
		});

		test("in a fixed rhythm", async () => {
			// 512 characters of each kind of text, as often as pieces are taken.
			await check(
				Array.from({ length: 512 }, () => [
					{ is: "dense", text: dense.slice(0, 512) },
					{ is: "sparse", text: sparse.slice(0, 1536) },
				]).flat(),
			);
		});

		test("in long and short texts", async () => {
			const long = Array.from({ length: 10 }, () => dense.slice(0, 20_000));
			for (const short of [English.text, "-".repeat(80)]) {
				const messages = Array.from({ length: 2500 }, () => short);
				const shortTokens = await tokens(short, OPENAI);
				let real = await tokens(long, OPENAI);
				real += shortTokens * messages.length;
				const counted = await tokens([...long, ...messages], OPENAI);
				expect(counted).toBeLessThanOrEqual(real);
				expect(counted).toBeGreaterThan(real * 0.5);
			}
		});

		test("with long gaps between words", async () => {
			const row = `word${" ".repeat(396)}`;
			const real = (await tokens(row.repeat(100), OPENAI)) / 100;
			const counted = await tokens(row.repeat(2000), OPENAI);
			expect(counted).toBeLessThanOrEqual(real * 2000);
			expect(counted).toBeGreaterThan(real * 2000 * 0.5);
		});

		test("in parts of any length", async () => {
			let seed = 7;
			const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
			for (let round = 0; round < 12; round++) {
				const kinds = [
					{ is: "dense", text: dense },
					{ is: "sparse", text: sparse },
					{ is: "English", text: ` ${English.text}`.repeat(200) },
				];
				await check(
					Array.from({ length: 150 }, () => {
						const { is, text } = kinds[Math.floor(random() * 3)];
						return { is, text: text.slice(0, 8000 * random()) };
					}),
				);
			}
		});
	});

	test("tools count with what each provider has to write", () => {
		expect(
			Array.from(
				toolTexts([
					{
						type: "function",
						function: {
							name: "read",
							description: "Reads a file",
							parameters: {
								$schema: "https://json-schema.org/draft-07/schema",
								type: "object",
								required: ["description"],
								properties: {
									description: { type: "string", description: "Why" },
									mode: { enum: ["text", 1] },
								},
							},
						},
					},
				]),
			).filter(Boolean),
		).toEqual([
			"read",
			"Reads a file",
			"description",
			"Why",
			"mode",
			"text",
			"1",
		]);
		expect(Array.from(toolTexts(undefined))).toEqual([]);
	});

	test("allowed values can be anything JSON holds", () => {
		const allowed = ["a", 1, null, { toString: "x" }, [{ valueOf: 2 }]];
		expect(
			Array.from(toolTexts([{ parameters: { enum: allowed } }])).filter(
				Boolean,
			),
		).toEqual(["a", "1", "null", '{"toString":"x"}', '[{"valueOf":2}]']);
	});

	test.each([
		["lists", (inner: unknown) => [inner]],
		["objects", (inner: unknown) => ({ items: inner })],
	])("a tool of deeply nested %s is counted", async (_, wrap) => {
		let schema: unknown = { description: "deep" };
		for (let depth = 0; depth < 20_000; depth++) {
			schema = wrap(schema);
		}
		expect(await tokens(toolTexts([{ parameters: schema }]), OPENAI)).toBe(1);
	});
});
