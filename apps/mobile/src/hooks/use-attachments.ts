import { useMutation } from "@tanstack/react-query";

import { pickAttachments } from "@/lib/chat-files";

import type { Attachment } from "@/api/chat-messages";
import type { MenuAction } from "@/components/ui";
import type { AttachmentKinds, AttachmentSource } from "@/lib/chat-files";

const sources: { source: AttachmentSource; action: MenuAction }[] = [
	{
		source: "camera",
		action: { title: "Take photo", icon: "camera", onPress: () => undefined },
	},
	{
		source: "photos",
		action: {
			title: "Photo library",
			icon: "photos",
			onPress: () => undefined,
		},
	},
	{
		source: "files",
		action: {
			title: "Choose file",
			icon: "document",
			onPress: () => undefined,
		},
	},
];

/** Camera, photo library, and Files, as actions for a composer's menu. */
export function useAttachments({
	room,
	takes = { pictures: true },
	maxEdge,
	onAdd,
}: {
	/** How many more items fit. */
	room: number;
	takes?: AttachmentKinds;
	/** Scales photos down to fit. */
	maxEdge?: number;
	onAdd: (items: Attachment[]) => void;
}) {
	const pick = useMutation({
		mutationFn: async (source: AttachmentSource) => {
			const items = await pickAttachments(source, room, takes, maxEdge);
			if (items.length) {
				onAdd(items.slice(0, room));
			}
		},
	});
	return {
		busy: pick.isPending,
		error: pick.error,
		actions: sources
			.filter(
				({ source }) =>
					takes.pictures ||
					(source === "files" && (takes.audio || takes.documents)),
			)
			.map(({ source, action }) => ({
				...action,
				section: "attach",
				disabled: room < 1 || pick.isPending,
				onPress: () => pick.mutate(source),
			})),
	};
}
