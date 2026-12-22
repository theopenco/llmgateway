import { useMemo } from "react";

import { api } from "@/api/client";
import { createLocalSetting, parseJson } from "@/lib/local-setting";
import { eligibleModels, modelId } from "@/lib/models";

import type { ModelOutput } from "@/lib/models";

type StudioOutput = Exclude<ModelOutput, "text" | "writing">;

function savedModels(output: StudioOutput) {
	return createLocalSetting<string[]>(`loungeModels.${output}`, (value) => {
		const saved = parseJson(value);
		return Array.isArray(saved)
			? saved.filter((entry) => typeof entry === "string")
			: [];
	});
}

const preferences: Record<
	StudioOutput,
	ReturnType<typeof createLocalSetting<string[]>>
> = {
	image: savedModels("image"),
	video: savedModels("video"),
	audio: savedModels("audio"),
	decision: savedModels("decision"),
};

/** The models a studio used last, or the first one it can offer. */
export function useStudioModels(output: StudioOutput) {
	const saved = preferences[output].use();
	const catalogue = api.useQuery(
		"get",
		"/internal/models",
		{},
		{ staleTime: 300_000 },
	);
	const all = catalogue.data?.models;
	const models = useMemo(() => {
		const offered = eligibleModels(all ?? [], output);
		const known = saved.filter(
			(selection) =>
				(selection === "auto" && output === "image") ||
				!all ||
				offered.some((model) => model.id === modelId(selection)),
		);
		if (known.length) {
			return known;
		}
		return output === "image" ? ["auto"] : offered.slice(0, 1).map((m) => m.id);
	}, [all, output, saved]);
	return {
		models,
		setModels: preferences[output].set,
		catalogue: all ?? [],
		error: catalogue.error,
		retry: () => void catalogue.refetch(),
	};
}
