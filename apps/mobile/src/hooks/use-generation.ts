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
	const [shown, setShown] = useState<Filed<T>>();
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
	const clear = () => {
		// A save under way can still fail, and then needs its result.
		if (!save.isPending) {
			save.reset();
			setUnsaved(undefined);
		}
		setShown(undefined);
	};
	const update = (id: string, value: T) =>
		setShown((now) => (now?.id === id ? { id, value } : now));
	return {
		current: shown?.value,
		/** What the result on screen is, or will be, called in history. */
		id: shown?.id,
		/** Takes the result off the screen, and lets go of one that was not saved. */
		clear,
		/** Shows new work and names it. */
		show: (value: T) => {
			clear();
			const id = createUuid();
			setShown({ id, value });
			return id;
		},
		/** Shows more of the work, unless it has left the screen. */
		update,
		/** Files the work in history, and again when there is more of it. */
		finish: (id: string, value: T) => {
			const entry = { id, value };
			update(id, value);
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
