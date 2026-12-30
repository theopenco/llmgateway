import { streamCompletion } from "@/api/completion";
import { mergeSources } from "@/api/sources";
import { createUuid } from "@/lib/uuid";

import { councilInstruction } from "@llmgateway/shared/council";

import type { Message } from "@/api/completion";
import type { Source } from "@/api/sources";
import type { ChatSettings } from "@/lib/preferences";

/** Turns in one round; a finished round can be followed by another. */
export const DEBATE_TURNS = 5;
export interface DebateTurn {
	/** Unique to this turn, and the name of its request in the gateway's log. */
	id: string;
	createdAt: string;
	model: string;
	content: string;
	reasoning: string;
	sources: Source[];
	finished: boolean;
	interrupted?: boolean;
	error?: string;
}

export async function runDebate({
	projectId,
	models,
	topic,
	turns,
	settings,
	signal,
	onTurn,
}: {
	projectId: string;
	models: string[];
	topic: string;
	turns: DebateTurn[];
	settings: ChatSettings;
	signal: AbortSignal;
	onTurn: (index: number, turn: DebateTurn) => void;
}): Promise<void> {
	if (
		!topic.trim() ||
		models.length < 2 ||
		models.length > 5 ||
		new Set(models).size !== models.length
	) {
		throw new Error("Enter a topic and choose two to five different models.");
	}
	const history: Message[] = [];
	let previous = "";
	const remember = (turn: DebateTurn) => {
		if (turn.content) {
			history.push(
				{
					role: "user",
					content: councilInstruction(turn.model, topic, previous),
				},
				{ role: "assistant", content: turn.content },
			);
			previous = turn.content;
		}
	};
	turns.forEach(remember);
	const roundEnd = (Math.floor(turns.length / DEBATE_TURNS) + 1) * DEBATE_TURNS;
	for (let index = turns.length; index < roundEnd && !signal.aborted; index++) {
		let turn: DebateTurn = {
			id: createUuid(),
			createdAt: new Date().toISOString(),
			model: models[index % models.length],
			content: "",
			reasoning: "",
			sources: [],
			finished: false,
		};
		onTurn(index, turn);
		try {
			await streamCompletion({
				projectId,
				requestId: turn.id,
				model: turn.model,
				settings,
				signal,
				messages: [
					...(settings.systemPrompt
						? [{ role: "system" as const, content: settings.systemPrompt }]
						: []),
					...history,
					{
						role: "user",
						content: councilInstruction(turn.model, topic, previous),
					},
				],
				onDelta: (delta) => {
					turn = {
						...turn,
						content: turn.content + delta.content,
						reasoning: turn.reasoning + delta.reasoning,
						sources: mergeSources(turn.sources, delta.sources ?? []),
					};
					onTurn(index, turn);
				},
			});
			turn = { ...turn, finished: true };
			onTurn(index, turn);
			remember(turn);
		} catch (error) {
			if (signal.aborted) {
				onTurn(index, { ...turn, finished: true, interrupted: true });
				return;
			}
			const message =
				error instanceof Error
					? error.message
					: "This model could not respond.";
			onTurn(index, { ...turn, finished: true, error: message });
			throw new Error(message, { cause: error });
		}
	}
}
