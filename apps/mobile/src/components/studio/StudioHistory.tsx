import { useState } from "react";
import { Alert, Pressable, Text, View } from "react-native";

import {
	Button,
	colors,
	EmptyState,
	ErrorNotice,
	Icon,
	ListSection,
	Loading,
	Menu,
	SearchField,
	SectionTitle,
	Sheet,
	styles,
} from "@/components/ui";
import { relativeDate } from "@/lib/chat-dates";
import { haptic } from "@/lib/haptics";

import type { ReactNode } from "react";

export interface HistoryEntry {
	id: string;
	title: string;
	createdAt: string;
	detail?: string;
	leading?: ReactNode;
}

interface HistoryProps {
	/** Singular, for example "picture". */
	noun: string;
	entries: HistoryEntry[] | undefined;
	loading: boolean;
	error: unknown;
	onRetry: () => void;
	onOpen: (id: string) => void;
	onRename: (id: string, title: string) => void;
	onDelete: (id: string) => void;
	/** What deleting does not undo. */
	deleteNote?: string;
}

function HistoryRow({
	entry,
	noun,
	deleteNote,
	onOpen,
	onRename,
	onDelete,
}: Pick<
	HistoryProps,
	"noun" | "deleteNote" | "onOpen" | "onRename" | "onDelete"
> & { entry: HistoryEntry }) {
	return (
		<View style={{ flexDirection: "row", alignItems: "center" }}>
			<Pressable
				role="button"
				aria-label={`Open ${entry.title}`}
				onPress={() => onOpen(entry.id)}
				style={({ pressed }) => ({
					flex: 1,
					flexDirection: "row",
					alignItems: "center",
					gap: 12,
					minHeight: 62,
					paddingLeft: 14,
					paddingVertical: 9,
					backgroundColor: pressed ? colors.surface : "transparent",
				})}
			>
				{entry.leading}
				<View style={{ flex: 1, gap: 2 }}>
					<Text
						numberOfLines={2}
						style={[styles.body, { fontSize: 15.5, lineHeight: 20 }]}
					>
						{entry.title}
					</Text>
					<Text numberOfLines={1} style={styles.caption}>
						{[relativeDate(entry.createdAt), entry.detail]
							.filter(Boolean)
							.join(" · ")}
					</Text>
				</View>
			</Pressable>
			<Menu
				label={`Options for ${entry.title}`}
				actions={[
					{
						title: "Rename",
						icon: "edit",
						onPress: () =>
							Alert.prompt(
								`Rename ${noun}`,
								undefined,
								(title) => {
									if (title.trim()) {
										onRename(entry.id, title.trim());
									}
								},
								"plain-text",
								entry.title,
							),
					},
					{
						title: "Delete",
						icon: "trash",
						destructive: true,
						onPress: () =>
							Alert.alert(`Delete this ${noun}?`, deleteNote, [
								{ text: "Cancel", style: "cancel" },
								{
									text: `Delete ${noun}`,
									style: "destructive",
									onPress: () => {
										haptic("warning");
										onDelete(entry.id);
									},
								},
							]),
					},
				]}
			>
				<View
					style={{
						width: 46,
						height: 56,
						alignItems: "center",
						justifyContent: "center",
					}}
				>
					<Icon name="more" size={17} color="muted" />
				</View>
			</Menu>
		</View>
	);
}

/** The last few results, for the bottom of an empty studio. */
export function RecentHistory({
	limit = 4,
	onShowAll,
	...props
}: HistoryProps & { limit?: number; onShowAll: () => void }) {
	const { entries, loading, error, onRetry } = props;
	if (error) {
		return <ErrorNotice error={error} onRetry={onRetry} />;
	}
	if (loading) {
		return <Loading />;
	}
	if (!entries?.length) {
		return null;
	}
	return (
		<View style={{ gap: 10 }}>
			<SectionTitle
				title="Recent"
				action={
					entries.length > limit ? (
						<Button title="See all" quiet compact onPress={onShowAll} />
					) : undefined
				}
			/>
			<ListSection>
				{entries.slice(0, limit).map((entry) => (
					<HistoryRow key={entry.id} entry={entry} {...props} />
				))}
			</ListSection>
		</View>
	);
}

/** Everything a studio has made, searchable. */
export function HistorySheet({
	visible,
	title,
	onClose,
	...props
}: HistoryProps & { visible: boolean; title: string; onClose: () => void }) {
	const { entries, loading, error, onRetry, noun } = props;
	const [search, setSearch] = useState("");
	const close = () => {
		setSearch("");
		onClose();
	};
	const query = search.trim().toLowerCase();
	const found = (entries ?? []).filter((entry) =>
		entry.title.toLowerCase().includes(query),
	);
	return (
		<Sheet visible={visible} title={title} onClose={close}>
			<SearchField
				label={`Search ${title.toLowerCase()}`}
				value={search}
				onChangeText={setSearch}
			/>
			<ErrorNotice error={error} onRetry={onRetry} />
			{loading && <Loading />}
			{found.length > 0 ? (
				<ListSection>
					{found.map((entry) => (
						<HistoryRow
							key={entry.id}
							entry={entry}
							{...props}
							onOpen={(id) => {
								close();
								props.onOpen(id);
							}}
						/>
					))}
				</ListSection>
			) : (
				!loading &&
				!error && (
					<EmptyState
						icon={query ? "search" : "history"}
						title={query ? "Nothing matches" : "Nothing here yet"}
						message={
							query
								? "Try fewer or different words."
								: `Every ${noun} you make is kept here.`
						}
					/>
				)
			)}
		</Sheet>
	);
}
