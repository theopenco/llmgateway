import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState, useCallback } from "react";

export function useStudioModelUrl(models: string[], compare: boolean) {
	const router = useRouter();
	useEffect(() => {
		const url = new URL(window.location.href);
		const selected = compare ? models.join(",") : models[0];
		if (
			url.searchParams.get("model") === (selected || null) &&
			url.searchParams.get("compare") === (compare ? "1" : null)
		) {
			return;
		}
		const next = studioUrl(models, compare);
		router.replace(next.pathname + next.search, { scroll: false });
	}, [models, compare, router]);
}

export function replaceStudioItem(pathname: string, id: string) {
	const url = new URL(window.location.href);
	if (url.pathname !== pathname) {
		return;
	}
	url.searchParams.set("id", id);
	window.history.replaceState(null, "", url);
}

function studioSelection(ids: string[], compare: boolean) {
	return {
		comparisonMode: compare,
		selectedModels: compare ? ids : ids.slice(0, 1),
	};
}
export function useStudioSelection(
	initialModels: () => string[],
	available: readonly { id: string }[],
) {
	const search = useSearchParams();
	const [selection, setSelection] = useState(() =>
		studioSelection(initialModels(), search.get("compare") === "1"),
	);
	const { selectedModels, comparisonMode } = selection;
	useStudioModelUrl(selectedModels, comparisonMode);
	const resetComparison = useCallback(() => {
		const selection = studioSelection(selectedModels, false);
		setSelection(selection);
		const url = studioUrl(selection.selectedModels, false);
		url.searchParams.delete("id");
		window.history.replaceState(null, "", url);
	}, [selectedModels]);
	const restoreModels = useCallback(
		(models: string[], itemId?: string) => {
			const selection = studioSelection(
				models,
				comparisonMode && models.length > 1,
			);
			setSelection(selection);
			if (itemId) {
				const url = studioUrl(
					selection.selectedModels,
					selection.comparisonMode,
				);
				url.searchParams.set("id", itemId);
				window.history.pushState(null, "", url);
			}
			return selection.selectedModels;
		},
		[comparisonMode],
	);
	const handleComparisonModeChange = useCallback(
		(enabled: boolean) => {
			const second =
				available.find((model) => model.id !== selectedModels[0]) ??
				available[0];
			const selection = studioSelection(
				enabled && selectedModels.length === 1 && second
					? [...selectedModels, second.id]
					: selectedModels,
				enabled,
			);
			setSelection(selection);
			window.history.replaceState(
				null,
				"",
				studioUrl(selection.selectedModels, selection.comparisonMode),
			);
		},
		[available, selectedModels],
	);
	const handleModelChange = useCallback(
		(index: number, model: string) =>
			setSelection((current) => {
				if (
					index < 0 ||
					index > current.selectedModels.length ||
					index >= (current.comparisonMode ? 3 : 1)
				) {
					return current;
				}
				const ids = current.selectedModels.slice();
				ids[index] = model;
				return { ...current, selectedModels: ids };
			}),
		[],
	);
	const handleAddModel = useCallback(
		() =>
			setSelection((current) => {
				const model = available[0];
				if (
					!current.comparisonMode ||
					!model ||
					current.selectedModels.length >= 3
				) {
					return current;
				}
				return studioSelection([...current.selectedModels, model.id], true);
			}),
		[available],
	);
	const handleRemoveModel = useCallback(
		(index: number) =>
			setSelection((current) => ({
				...current,
				selectedModels: current.selectedModels.filter((_, i) => i !== index),
			})),
		[],
	);
	return {
		selectedModels,
		comparisonMode,
		handleModelChange,
		handleAddModel,
		handleRemoveModel,
		handleComparisonModeChange,
		restoreModels,
		resetComparison,
	};
}

function studioUrl(models: string[], compare: boolean) {
	const url = new URL(window.location.href);
	const selected = compare ? models.join(",") : models[0];
	if (selected) {
		url.searchParams.set("model", selected);
	} else {
		url.searchParams.delete("model");
	}
	if (compare) {
		url.searchParams.set("compare", "1");
	} else {
		url.searchParams.delete("compare");
	}
	return url;
}
