import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Linking, Pressable, Text } from "react-native";

import {
	colors,
	ErrorNotice,
	Icon,
	ListRow,
	ListSection,
	Sheet,
	styles,
} from "@/components/ui";
import { radius } from "@/lib/theme";

import type { Source } from "@/api/sources";

function hostname(url: string) {
	return url.match(/^https?:\/\/(?:www\.)?([^/]+)/i)?.[1] ?? url;
}

export function Sources({ sources }: { sources: Source[] }) {
	const [open, setOpen] = useState(false);
	const visit = useMutation({
		mutationFn: async (url: string) => {
			if (!/^https?:\/\//i.test(url)) {
				throw new Error("This source link cannot be opened.");
			}
			await Linking.openURL(url);
		},
	});
	if (!sources.length) {
		return null;
	}
	const count = `${sources.length} ${sources.length === 1 ? "source" : "sources"}`;
	return (
		<>
			<Pressable
				role="button"
				aria-label={`Show ${count}`}
				onPress={() => setOpen(true)}
				style={({ pressed }) => ({
					alignSelf: "flex-start",
					flexDirection: "row",
					alignItems: "center",
					gap: 7,
					minHeight: 36,
					paddingHorizontal: 12,
					borderRadius: radius.pill,
					backgroundColor: colors.surface,
					opacity: pressed ? 0.6 : 1,
				})}
			>
				<Icon name="globe" size={15} color="gold" weight="medium" />
				<Text style={{ fontSize: 14, fontWeight: "600", color: colors.text }}>
					{count}
				</Text>
				<Text numberOfLines={1} style={[styles.caption, { maxWidth: 160 }]}>
					{[...new Set(sources.map((source) => hostname(source.url)))]
						.slice(0, 2)
						.join(", ")}
				</Text>
			</Pressable>
			<Sheet visible={open} title="Sources" onClose={() => setOpen(false)}>
				<ErrorNotice error={visit.error} />
				<ListSection>
					{sources.map((source, index) => (
						<ListRow
							key={source.url}
							title={`${index + 1}. ${source.title || hostname(source.url)}`}
							subtitle={hostname(source.url)}
							onPress={() => visit.mutate(source.url)}
						/>
					))}
				</ListSection>
			</Sheet>
		</>
	);
}
