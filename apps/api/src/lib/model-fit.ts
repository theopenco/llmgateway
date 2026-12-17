import { Decimal } from "decimal.js";
import { z } from "zod";

import { isRoutedRequestedModel } from "@llmgateway/actions";
import { models } from "@llmgateway/models";
import { parseUsedModel } from "@llmgateway/shared";
import {
	assignSmartRoutingBands,
	getModelAveragePrice,
	isSmartRoutingSelectableModel,
	SMART_ROUTING_DIFFICULTIES,
	SMART_ROUTING_TASK_TYPES,
	type SmartRoutingDifficulty,
	type SmartRoutingTaskType,
} from "@llmgateway/shared/smart-routing";

import type { tables } from "@llmgateway/db";
import type { ModelDefinition } from "@llmgateway/models";

const taskSchema = z.enum(SMART_ROUTING_TASK_TYPES);
const bandSchema = z.enum(SMART_ROUTING_DIFFICULTIES);
const requestSchema = z.object({
	logId: z.string(),
	model: z.string(),
	selection: z.enum(["explicit", "routed"]),
	task: taskSchema,
	difficulty: bandSchema,
	reason: z.string(),
	modelBand: bandSchema,
	fit: z.enum(["overpowered", "appropriate", "underpowered"]),
	costUsd: z.string(),
});
const totalsSchema = z.object({
	requestCount: z.number(),
	explicitCount: z.number(),
	overpowered: z.number(),
	appropriate: z.number(),
	underpowered: z.number(),
	costUsd: z.string(),
});

export const modelFitReportSchema = z.object({
	sample: z.object({
		from: z.string().datetime(),
		to: z.string().datetime(),
		limit: z.number(),
		scanned: z.number(),
		skipped: z.number(),
		truncated: z.boolean(),
	}),
	criteria: z.object({
		task: z.string(),
		difficulty: z.string(),
		modelBand: z.string(),
		fit: z.string(),
	}),
	totals: totalsSchema,
	byModelAndTask: z.array(
		totalsSchema.extend({ model: z.string(), task: taskSchema }),
	),
	requests: z.array(requestSchema),
});

type Assessment = z.infer<typeof requestSchema>;
type Traffic = Pick<
	typeof tables.log.$inferSelect,
	| "id"
	| "requestedModel"
	| "usedModel"
	| "usedProvider"
	| "messages"
	| "promptTokens"
	| "unifiedFinishReason"
	| "cost"
	| "billingCost"
>;

const taskRules: [SmartRoutingTaskType, RegExp][] = [
	["translation", /\b(translate|translation)\b/i],
	["summarization", /\b(summari[sz]e|summary|condense|tl;dr)\b/i],
	["extraction", /\b(extract|classify|categorize|reformat|convert to json)\b/i],
	[
		"coding",
		/\b(code|debug|refactor|implement|function|typescript|python|sql|algorithm|unit tests?|race conditions?)\b|```/i,
	],
	[
		"math",
		/\b(calculate|solve|equation|proofs?|prove|theorem|integral|derivative)\b/i,
	],
	[
		"analysis",
		/\b(analy[sz]e|compare|evaluate|assess|trade-?offs?|architecture|recommend)\b/i,
	],
	["writing", /\b(write|draft|rewrite|compose|proofread|edit)\b/i],
	["conversation", /^(hi|hey|hello|thanks|thank you|good morning)[!.?, ]*$/i],
];
const deepReasoning =
	/\b(prove|proofs?|theorem|multi[- ](file|step)|architecture|race conditions?|distributed systems?|root cause|time complexity)\b/i;
const longPrompt = 2048;
const messageList = z.array(
	z.object({ role: z.string(), content: z.unknown().optional() }),
);
const textParts = z.array(
	z.object({ type: z.enum(["text", "input_text"]), text: z.string() }),
);

function classifyTask(row: Traffic) {
	const messages = messageList.safeParse(row.messages);
	if (!messages.success) {
		return null;
	}
	const content = messages.data
		.reverse()
		.find((message) => message.role === "user")?.content;
	const text =
		typeof content === "string"
			? content
			: textParts
					.safeParse(content)
					.data?.map((part) => part.text)
					.join(" ");
	const prompt = text?.trim().slice(0, 4096) ?? "";
	const toolCall = row.unifiedFinishReason === "tool_calls";
	if (!prompt && !toolCall) {
		return null;
	}
	const task = toolCall
		? "agentic"
		: taskRules.find(([, pattern]) => pattern.test(prompt))?.[0];
	if (!task) {
		return null;
	}
	let difficulty: SmartRoutingDifficulty;
	let reason: string;
	if (deepReasoning.test(prompt)) {
		difficulty = "high";
		reason = "Deep reasoning keyword";
	} else if (new Decimal(row.promptTokens ?? 0).gte(longPrompt)) {
		difficulty = "medium";
		reason = `At least ${longPrompt} input tokens`;
	} else if (
		["translation", "summarization", "extraction", "conversation"].includes(
			task,
		)
	) {
		difficulty = "low";
		reason = "Short transformation or greeting";
	} else {
		difficulty = "medium";
		reason = toolCall ? "Tool call" : "Substantive task";
	}
	return { task, difficulty, reason };
}

function priceBands() {
	const prices = new Map<string, number>();
	for (const entry of models) {
		const model = entry as ModelDefinition;
		if (model.free || !isSmartRoutingSelectableModel(model)) {
			continue;
		}
		const price = getModelAveragePrice(model);
		if (price !== undefined && price > 0) {
			for (const mapping of model.providers) {
				prices.set(`${mapping.providerId}/${model.id}`, price);
			}
		}
	}
	const sorted = [...new Set(prices.values())].sort((a, b) =>
		new Decimal(a).cmp(b),
	);
	const bands = assignSmartRoutingBands(sorted.length);
	const byPrice = new Map(sorted.map((price, index) => [price, bands[index]]));
	return new Map(
		[...prices].map(([model, price]) => [model, byPrice.get(price)]),
	);
}

function totals(rows: Assessment[]) {
	return {
		requestCount: rows.length,
		explicitCount: rows.filter((row) => row.selection === "explicit").length,
		overpowered: rows.filter((row) => row.fit === "overpowered").length,
		appropriate: rows.filter((row) => row.fit === "appropriate").length,
		underpowered: rows.filter((row) => row.fit === "underpowered").length,
		costUsd: rows
			.reduce((sum, row) => sum.plus(row.costUsd), new Decimal(0))
			.toFixed(),
	};
}

export function analyzeModelFit(rows: Traffic[]) {
	const bands = priceBands();
	const requests: Assessment[] = [];
	const groups = new Map<string, Assessment[]>();
	for (const row of rows) {
		const { modelId } = parseUsedModel(row.usedModel, row.usedProvider);
		const modelBand = bands.get(`${row.usedProvider}/${modelId}`);
		const cost = new Decimal(row.billingCost ?? row.cost ?? NaN);
		if (!modelBand || !cost.isFinite() || cost.isNegative()) {
			continue;
		}
		const classification = classifyTask(row);
		if (!classification) {
			continue;
		}
		const difference =
			SMART_ROUTING_DIFFICULTIES.indexOf(modelBand) -
			SMART_ROUTING_DIFFICULTIES.indexOf(classification.difficulty);
		const assessment: Assessment = {
			logId: row.id,
			model: modelId,
			selection: isRoutedRequestedModel(row.requestedModel)
				? "routed"
				: "explicit",
			...classification,
			modelBand,
			fit:
				difference > 0
					? "overpowered"
					: difference < 0
						? "underpowered"
						: "appropriate",
			costUsd: cost.toFixed(),
		};
		requests.push(assessment);
		const key = `${modelId}:${assessment.task}`;
		const group = groups.get(key) ?? [];
		group.push(assessment);
		groups.set(key, group);
	}
	return {
		criteria: {
			task: "Tool calls are agentic. Otherwise, match English keywords in the first 4096 characters of the last user message. Skip unknown tasks.",
			difficulty: `Proofs, multi-step or multi-file work, architecture, race conditions, distributed systems, root cause and time complexity score high. Otherwise, below ${longPrompt} prompt tokens, translation, summarization, extraction and greetings score low. Other matches score medium.`,
			modelBand:
				"Low, medium and high are thirds of distinct positive smart-routing prices across the current text catalogue. Price is a proxy, not a quality measurement.",
			fit: "A model band above, equal to or below task difficulty is overpowered, appropriate or underpowered, respectively.",
		},
		totals: totals(requests),
		byModelAndTask: [...groups.values()].map((group) => ({
			model: group[0].model,
			task: group[0].task,
			...totals(group),
		})),
		requests,
	};
}
