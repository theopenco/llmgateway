import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { queryClient } from "@/api/client";
import { createUuid } from "@/lib/uuid";

interface Filed<T> {
	id: string;
	value: T;
}

/** The result on screen in a studio, filed in history once it is complete. */
export function useGeneration<T>(
	/** The history list to refresh after a save. */
	path: string,
	store: (value: T, id: string) => Promise<unknown>,
) {
	const [shown, setShown] = useState<{ id?: string; value: T }>();
	const [unsaved, setUnsaved] = useState<Filed<T>>();
	const save = useMutation({
		// A change waits until the result it belongs to is in history.
		scope: { id: path },
		mutationFn: async (entry: Filed<T>) => {
			await store(entry.value, entry.id);
			await queryClient.invalidateQueries({ queryKey: ["get", path] });
		},
		onSuccess: (_, entry) =>
			setUnsaved((waiting) => (waiting === entry ? undefined : waiting)),
	});
	const file = (entry: Filed<T>) => {
		setUnsaved(entry);
		save.mutate(entry);
	};
	return {
		current: shown?.value,
		/** What the finished result is called in history. */
		id: shown?.id,
		/** Shows work in progress, or nothing, and lets go of an unsaved result. */
		show: (value: T | undefined) => {
			save.reset();
			setUnsaved(undefined);
			setShown(value === undefined ? undefined : { value });
		},
		finish: (value: T) => {
			const entry = { id: createUuid(), value };
			setShown(entry);
			file(entry);
			return entry.id;
		},
		/** Files more of a finished result, which may have left the screen. */
		extend: (id: string, value: T) => {
			setShown((now) => (now?.id === id ? { id, value } : now));
			file({ id, value });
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
