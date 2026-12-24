import { useMutation } from "@tanstack/react-query";
import { Linking, View } from "react-native";
import { EnrichedMarkdownText } from "react-native-enriched-markdown";

import { ErrorNotice } from "@/components/ui";
import { palettes, usePalette } from "@/lib/colors";
import { fonts } from "@/lib/theme";

import type { Palette } from "@/lib/colors";
import type { MarkdownStyle } from "react-native-enriched-markdown";

function createMarkdownStyle(colors: Palette): MarkdownStyle {
	const dark = colors === palettes.dark;
	const blue = dark ? "#8CC8FF" : "#0B5C8F";
	const violet = dark ? "#D2B4FF" : "#623E99";
	const heading = (fontSize: number) => ({
		color: colors.text,
		fontFamily: fonts.display,
		fontWeight: "normal",
		fontSize,
		lineHeight: Math.round(fontSize * 1.28),
	});
	return {
		paragraph: { color: colors.text, fontSize: 16.5, lineHeight: 25 },
		h1: heading(27),
		h2: heading(23),
		h3: heading(20),
		h4: { color: colors.text, fontSize: 18, fontWeight: "600" },
		h5: { color: colors.text, fontSize: 17, fontWeight: "600" },
		h6: { color: colors.muted, fontSize: 16, fontWeight: "600" },
		link: { color: colors.gold, underline: true },
		strong: { color: colors.text },
		em: { color: colors.text },
		list: {
			color: colors.text,
			bulletColor: colors.gold,
			markerColor: colors.gold,
			fontSize: 16.5,
			lineHeight: 25,
			itemSpacing: 3,
		},
		blockquote: {
			color: colors.muted,
			borderColor: colors.goldFill,
			borderWidth: 3,
			fontSize: 16.5,
			lineHeight: 25,
		},
		code: {
			color: colors.text,
			backgroundColor: colors.surface,
			borderColor: colors.subtle,
			fontFamily: fonts.mono,
			fontSize: 14.5,
		},
		codeBlock: {
			color: colors.text,
			backgroundColor: colors.panel,
			borderColor: colors.subtle,
			borderWidth: 1,
			borderRadius: 14,
			fontFamily: fonts.mono,
			fontSize: 13,
			padding: 14,
			syntaxColors: {
				keyword: dark ? "#FFB08A" : "#A63A14",
				string: colors.gold,
				number: blue,
				constant: blue,
				comment: colors.muted,
				function: violet,
				type: dark ? "#8FD19E" : "#2E6B3F",
				property: blue,
				tag: colors.gold,
				attribute: blue,
			},
		},
		table: {
			color: colors.text,
			borderColor: colors.subtle,
			borderRadius: 12,
			headerBackgroundColor: colors.surface,
			headerTextColor: colors.text,
			rowEvenBackgroundColor: colors.panel,
			rowOddBackgroundColor: colors.background,
			fontSize: 14.5,
		},
		image: { maxHeight: 320, borderRadius: 14, resizeMode: "contain" },
		math: { color: colors.text },
		inlineMath: { color: colors.text },
		strikethrough: { color: colors.muted },
		underline: { color: colors.text },
		thematicBreak: { color: colors.subtle },
		taskList: {
			checkedColor: colors.goldFill,
			checkmarkColor: colors.onGold,
			borderColor: colors.border,
			checkedTextColor: colors.muted,
		},
		highlight: {
			color: palettes.light.text,
			backgroundColor: palettes.light.goldFill,
		},
	};
}
const lightStyle = createMarkdownStyle(palettes.light);
const darkStyle = createMarkdownStyle(palettes.dark);

/**
 * Shows an image as a link after its exclamation mark. Without `![` the
 * renderer finds no image, whatever else the text holds.
 */
function linkImages(markdown: string) {
	return markdown.replaceAll("![", "!\u200B[");
}

export function Markdown({
	children,
	isPublic,
}: {
	children: string;
	/**
	 * Anyone may have published it and picked the addresses of its images.
	 * Loading one tells its server who is reading.
	 */
	isPublic?: boolean;
}) {
	const palette = usePalette();
	const open = useMutation({
		mutationFn: async (url: string) => {
			if (!/^https?:\/\//i.test(url)) {
				throw new Error("Only web links can be opened from a response.");
			}
			await Linking.openURL(url);
		},
	});
	return (
		<View style={{ gap: 8 }}>
			<EnrichedMarkdownText
				markdown={isPublic ? linkImages(children) : children}
				flavor="github"
				markdownStyle={palette === palettes.dark ? darkStyle : lightStyle}
				onLinkPress={({ url }) => open.mutate(url)}
			/>
			<ErrorNotice error={open.error} />
		</View>
	);
}
