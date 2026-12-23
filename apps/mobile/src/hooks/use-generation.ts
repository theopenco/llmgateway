import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { queryClient } from "@/api/client";
import { useLeaveGuard } from "@/hooks/use-leave-guard";
import { askFirst } from "@/lib/ask-first";
import { createUuid } from "@/lib/uuid";

interface Filed<T> {
	id: string;
	value: T;
}

const losing = {
	title: "This is not in your history yet",
	message: "Retry saving it, or save a copy first, to keep it.",
};

/** The result on screen in a studio, filed in history once it is complete. */
export function useGeneration<T>(
	/** The history list to refresh after a save. */
	path: string,
	/** Saves it. An id it answers with is the one history chose instead. */
	store: (value: T, id: string) => Promise<unknown>,
) {
	const [{ shown, unsaved }, setWork] = useState<{
		shown?: Filed<T>;
		unsaved?: Filed<T>;
	}>({});
	const hiddenRef = useRef(new Set<string>());
	const save = useMutation({
		// A change waits until the result it belongs to is in history.
		scope: { id: path },
		mutationFn: async (entry: Filed<T>) => {
			const id = await store(entry.value, entry.id);
			await queryClient.invalidateQueries({ queryKey: ["get", path] });
			return typeof id === "string" ? id : entry.id;
		},
		onSuccess: (id, entry) =>
			setWork((now) => ({
				shown: now.shown?.id === entry.id ? { ...now.shown, id } : now.shown,
				unsaved: now.unsaved === entry ? undefined : now.unsaved,
			})),
		// It may have left the screen while it was being saved.
		onError: (_, entry) =>
			setWork((now) =>
				now.unsaved === entry ? { ...now, shown: now.shown ?? entry } : now,
			),
	});
	const atRisk = !!unsaved && !save.isPending;
	useLeaveGuard(atRisk, { ...losing, agree: "Leave" });
	const clear = () => {
		if (!save.isPending) {
			save.reset();
		}
		setWork((now) => (save.isPending ? { unsaved: now.unsaved } : {}));
	};
	const update = (id: string, value: T) =>
		setWork((now) =>
			now.shown?.id === id ? { ...now, shown: { id, value } } : now,
		);
	return {
		current: shown?.value,
		/** What the result on screen is, or will be, called in history. */
		id: shown?.id,
		/** Takes the result off the screen, and asks when that would lose it. */
		startOver: (go: () => void) =>
			askFirst(atRisk, { ...losing, agree: "Start over" }, () => {
				clear();
				go();
			}),
		clear,
		/** Keeps a result away for good, also when it cannot be saved. */
		hide: (id: string | undefined) => {
			if (id) {
				hiddenRef.current.add(id);
				setWork((now) => (now.shown?.id === id ? {} : now));
			}
		},
		/** Shows new work and names it. */
		show: (value: T) => {
			const id = createUuid();
			save.reset();
			setWork({ shown: { id, value } });
			return id;
		},
		/** Shows more of the work, unless it has left the screen. */
		update,
		/** Files the work in history, and again when there is more of it. */
		finish: (id: string, value: T) => {
			const entry = { id, value };
			update(id, value);
			if (!hiddenRef.current.has(id)) {
				setWork((now) => ({ ...now, unsaved: entry }));
			}
			save.mutate(entry);
		},
		unsaved: !!unsaved,
		/** Whether leaving now would lose the result. */
		atRisk,
		saving: save.isPending,
		error: unsaved ? save.error : null,
		retry: () => {
			if (unsaved) {
				save.mutate(unsaved);
			}
		},
	};
}
