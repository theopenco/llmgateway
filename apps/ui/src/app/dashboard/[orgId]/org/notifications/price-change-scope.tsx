"use client";

import dynamic from "next/dynamic";
import { useState } from "react";

import { Button } from "@/lib/components/button";

const PriceChangeModelPicker = dynamic(
	() =>
		import("./price-change-model-picker").catch((error: unknown) => {
			console.error("Could not load the price change model picker", error);
			return function PriceChangeModelPickerLoadError() {
				return (
					<p role="alert" className="text-xs text-red-600 dark:text-red-400">
						Could not load the model picker. Reload this page to retry, or
						select a different scope.
					</p>
				);
			};
		}),
	{ ssr: false },
);

type Scope = "all" | "selected" | "used";

const SCOPES: { value: Scope; label: string }[] = [
	{ value: "used", label: "Models I used in the last 30 days (over $1)" },
	{ value: "all", label: "All models" },
	{ value: "selected", label: "Only models I choose" },
];

interface PriceChangeScopeProps {
	scope: Scope;
	modelIds: string[];
	disabled?: boolean;
	onSave: (value: { modelScope: Scope; modelIds: string[] }) => void;
}

export function PriceChangeScope({
	scope,
	modelIds,
	disabled = false,
	onSave,
}: PriceChangeScopeProps) {
	const [selected, setSelected] = useState(modelIds);
	const dirty =
		selected.length !== modelIds.length ||
		selected.some((id) => !modelIds.includes(id));

	return (
		<div className="space-y-2 pt-2">
			<label className="flex flex-wrap items-center gap-2 text-xs">
				Notify me about
				<select
					aria-label="Models covered by price change alerts"
					className="bg-background max-w-full min-w-0 rounded-md border px-2 py-1"
					value={scope}
					disabled={disabled}
					onChange={(e) =>
						onSave({ modelScope: e.target.value as Scope, modelIds })
					}
				>
					{SCOPES.map((option) => (
						<option key={option.value} value={option.value}>
							{option.label}
						</option>
					))}
				</select>
			</label>
			{scope === "selected" && (
				<div className="flex flex-col gap-2 sm:flex-row sm:items-end">
					<div className="flex-1">
						<PriceChangeModelPicker
							selectedModels={selected}
							onModelsChange={setSelected}
						/>
					</div>
					<Button
						size="sm"
						disabled={disabled || !dirty}
						onClick={() => onSave({ modelScope: scope, modelIds: selected })}
					>
						Save models
					</Button>
				</div>
			)}
			{scope === "selected" && !modelIds.length && !dirty && (
				<p className="text-muted-foreground text-xs">No models selected yet.</p>
			)}
		</div>
	);
}
