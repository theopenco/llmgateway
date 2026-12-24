import { z } from "zod";

import { createLocalSetting, parseJson } from "@/lib/local-setting";

const schema = z.object({
	/** Usernames whose public content stays hidden on this device. */
	people: z.array(z.string()),
	/** Shared conversations and replies hidden after a report. */
	items: z.array(z.string()),
});
type Safety = z.infer<typeof schema>;

const empty: Safety = { people: [], items: [] };
const setting = createLocalSetting<Safety>("loungeSafety", (value) => {
	const saved = schema.safeParse(parseJson(value));
	return saved.success ? saved.data : empty;
});

export const useSafety = setting.use;
export const isHidden = (id: string) => setting.get().items.includes(id);

export function blockPerson(username: string) {
	const current = setting.get();
	if (!current.people.includes(username)) {
		setting.set({ ...current, people: [...current.people, username] });
	}
}

export function unblockPerson(username: string) {
	const current = setting.get();
	setting.set({
		...current,
		people: current.people.filter((entry) => entry !== username),
	});
}

export function hideItem(id: string) {
	const current = setting.get();
	if (!current.items.includes(id)) {
		setting.set({ ...current, items: [...current.items, id] });
	}
}

export function showHiddenItems() {
	setting.set({ ...setting.get(), items: [] });
}
