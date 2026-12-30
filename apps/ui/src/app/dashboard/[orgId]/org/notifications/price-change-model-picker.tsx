"use client";

import { useMemo } from "react";

import { isLiveMapping, models, providers } from "@llmgateway/models";
import { MultiModelSelector } from "@llmgateway/shared/components";

export default function PriceChangeModelPicker({
	selectedModels,
	onModelsChange,
}: {
	selectedModels: string[];
	onModelsChange: (models: string[]) => void;
}) {
	const liveModels = useMemo(() => {
		const now = new Date();
		return models.filter((model) =>
			model.providers.some((mapping) => isLiveMapping(mapping, now)),
		);
	}, []);

	return (
		<MultiModelSelector
			models={liveModels}
			providers={providers}
			selectedModels={selectedModels}
			onModelsChange={onModelsChange}
			placeholder="Select models..."
		/>
	);
}
