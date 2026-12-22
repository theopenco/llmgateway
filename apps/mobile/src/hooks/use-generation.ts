import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { queryClient } from "@/api/client";
import { createUuid } from "@/lib/uuid";

/** The result on screen in a studio, filed in history once it is complete. */
export function useGeneration<T>(
	/** The history list to refresh after a save. */
	path: string,
	store: (value: T, id: string) => Promise<unknown>,
) {
	const [current, setCurrent] = useState<T>();
	const [id, setId] = useState<string>();
	const [unsaved, setUnsaved] = useState<{ id: string; value: T }>();
	const save = useMutation({
		mutationFn: async (entry: { id: string; value: T }) => {
			await store(entry.value, entry.id);
			await queryClient.invalidateQueries({ queryKey: ["get", path] });
		},
		onSuccess: () => setUnsaved(undefined),
	});
	return {
		current,
		/** What the finished result is called in history. */
		id,
		/** Shows work in progress, or nothing, and lets go of an unsaved result. */
		show: (value: T | undefined) => {
			save.reset();
			setUnsaved(undefined);
			setId(undefined);
			setCurrent(value);
		},
		finish: (value: T) => {
			const entry = { id: createUuid(), value };
			setCurrent(value);
			setId(entry.id);
			setUnsaved(entry);
			save.mutate(entry);
		},
		unsaved: !!unsaved,
		saving: save.isPending,
		error: save.error,
		retry: () => {
			if (unsaved) {
				save.mutate(unsaved);
			}
		},
	};
}
