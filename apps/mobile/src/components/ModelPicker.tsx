import { useMemo, useState } from "react";
import {
	FlatList,
	Pressable,
	ScrollView,
	StyleSheet,
	Text,
	View,
} from "react-native";

import { api, queryClient } from "@/api/client";
import { ProviderOptions } from "@/components/ProviderOptions";
import {
	Chip,
	colors,
	EmptyState,
	ErrorNotice,
	Icon,
	IconButton,
	Loading,
	ModelMark,
	SearchField,
	Sheet,
	styles,
} from "@/components/ui";
import { useModels } from "@/hooks/use-models";
import { usePalette } from "@/lib/colors";
import { haptic } from "@/lib/haptics";
import {
	eligibleModels,
	findModel,
	mappingId,
	matchesFilter,
	modelAbilities,
	modelFilters,
	modelName,
} from "@/lib/models";
import { radius } from "@/lib/theme";

import type {
	CatalogModel,
	ModelCapability,
	ModelFilter,
	ModelOutput,
} from "@/lib/models";

interface PickerProps {
	value: string;
	onChange: (model: string) => void;
	output?: ModelOutput;
	capability?: ModelCapability;
	label?: string;
}

function ModelRow({
	model,
	selected,
	favorite,
	busy,
	onChoose,
	onFavorite,
	onProviders,
}: {
	model: CatalogModel;
	selected: boolean;
	favorite: boolean;
	busy: boolean;
	onChoose: () => void;
	onFavorite: () => void;
	onProviders: () => void;
}) {
	const palette = usePalette();
	const name = model.name ?? model.id;
	const abilities = modelAbilities(model);
	return (
		<View
			style={{
				flexDirection: "row",
				alignItems: "center",
				borderRadius: radius.medium,
				borderCurve: "continuous",
				backgroundColor: selected ? colors.goldSoft : "transparent",
				borderWidth: StyleSheet.hairlineWidth,
				borderColor: selected ? palette.goldFill : "transparent",
			}}
		>
			<Pressable
				role="button"
				aria-label={`Choose ${name}`}
				aria-selected={selected}
				onPress={onChoose}
				style={({ pressed }) => ({
					flex: 1,
					flexDirection: "row",
					alignItems: "center",
					gap: 12,
					minHeight: 60,
					paddingLeft: 10,
					paddingVertical: 8,
					opacity: pressed ? 0.6 : 1,
				})}
			>
				<ModelMark family={model.family} size={36} />
				<View style={{ flex: 1, gap: 3 }}>
					<View style={[styles.row, { gap: 6 }]}>
						<Text numberOfLines={1} style={[styles.label, { flexShrink: 1 }]}>
							{name}
						</Text>
						{model.free && (
							<Text
								style={{
									fontSize: 11,
									fontWeight: "700",
									color: colors.gold,
									paddingHorizontal: 6,
									paddingVertical: 2,
									borderRadius: 6,
									overflow: "hidden",
									backgroundColor: colors.goldSoft,
								}}
							>
								Free
							</Text>
						)}
					</View>
					<View style={[styles.row, { gap: 6 }]}>
						<Text numberOfLines={1} style={[styles.caption, { flexShrink: 1 }]}>
							{model.id}
						</Text>
						{abilities.map((ability) => (
							<Icon
								key={ability.icon}
								name={ability.icon}
								size={13}
								color="muted"
							/>
						))}
					</View>
				</View>
			</Pressable>
			<IconButton
				name={favorite ? "star-filled" : "star"}
				color={favorite ? "gold" : "muted"}
				iconSize={18}
				accessibilityLabel={`${favorite ? "Unfavorite" : "Favorite"} ${name}`}
				busy={busy}
				onPress={onFavorite}
			/>
			<IconButton
				name="chevron-right"
				color="muted"
				iconSize={14}
				size={40}
				accessibilityLabel={`Providers for ${name}`}
				onPress={onProviders}
			/>
		</View>
	);
}

function ModelList({
	value,
	output = "text",
	capability,
	startWith = "all",
	onChoose,
}: Omit<PickerProps, "onChange" | "label"> & {
	/** The filter to open on. */
	startWith?: ModelFilter;
	onChoose: (id: string) => void;
}) {
	const [search, setSearch] = useState("");
	const [filter, setFilter] = useState(startWith);
	const [providerModel, setProviderModel] = useState<CatalogModel>();
	const models = useModels();
	const favorites = api.useQuery("get", "/user/favorites", {});
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: ["get", "/user/favorites"] });
	const add = api.useMutation("post", "/user/favorites", {
		onSuccess: refresh,
	});
	const remove = api.useMutation("delete", "/user/favorites", {
		onSuccess: refresh,
	});
	const starred = useMemo(
		() => favorites.data?.favorites ?? [],
		[favorites.data],
	);
	const choices = useMemo(() => {
		const query = search.trim().toLowerCase();
		return eligibleModels(models.data?.models ?? [], output, capability)
			.filter(
				(model) =>
					`${model.name} ${model.id} ${model.family}`
						.toLowerCase()
						.includes(query) && matchesFilter(model, filter, starred),
			)
			.sort(
				(a, b) =>
					Number(starred.includes(b.id)) - Number(starred.includes(a.id)),
			);
	}, [models.data, output, capability, search, filter, starred]);
	const hasFree = eligibleModels(
		models.data?.models ?? [],
		output,
		capability,
	).some((model) => model.free);
	const toggling = add.isPending
		? add.variables.body?.modelId
		: remove.isPending
			? remove.variables.params.query.modelId
			: undefined;
	const canRoute = !capability && ["text", "writing", "image"].includes(output);
	if (providerModel) {
		return (
			<ProviderOptions
				model={providerModel}
				value={value}
				onChoose={onChoose}
				onBack={() => setProviderModel(undefined)}
			/>
		);
	}
	return (
		<FlatList
			keyboardShouldPersistTaps="handled"
			keyboardDismissMode="on-drag"
			contentInsetAdjustmentBehavior="automatic"
			automaticallyAdjustKeyboardInsets
			data={choices}
			keyExtractor={(model) => model.id}
			initialNumToRender={14}
			contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 24 }}
			ListHeaderComponent={
				<View style={{ gap: 12, paddingHorizontal: 8, paddingBottom: 10 }}>
					<SearchField
						label="Search models"
						placeholder="Search by name or maker"
						value={search}
						onChangeText={setSearch}
					/>
					<ScrollView
						horizontal
						showsHorizontalScrollIndicator={false}
						keyboardShouldPersistTaps="handled"
						style={{ marginHorizontal: -20 }}
						contentContainerStyle={{ gap: 8, paddingHorizontal: 20 }}
					>
						{modelFilters
							.filter(
								({ id }) =>
									(output === "text" ||
										output === "writing" ||
										["all", "favorites", "free"].includes(id)) &&
									(id !== "free" || hasFree),
							)
							.map(({ id, label }) => (
								<Chip
									key={id}
									title={label}
									selected={filter === id}
									onPress={() => setFilter(id)}
								/>
							))}
					</ScrollView>
					{canRoute && filter === "all" && !search && (
						<Pressable
							role="button"
							aria-label="Auto route"
							aria-selected={value === "auto"}
							onPress={() => onChoose("auto")}
							style={({ pressed }) => [
								styles.card,
								styles.row,
								{
									backgroundColor: colors.goldSoft,
									borderColor: colors.goldFill,
									opacity: pressed ? 0.7 : 1,
								},
							]}
						>
							<ModelMark auto size={36} />
							<View style={{ flex: 1 }}>
								<Text style={styles.label}>Auto</Text>
								<Text style={styles.muted}>
									Picks a good model for each message
								</Text>
							</View>
							{value === "auto" && (
								<Icon name="check" size={18} color="gold" weight="bold" />
							)}
						</Pressable>
					)}
					<ErrorNotice
						error={models.error ?? favorites.error ?? add.error ?? remove.error}
						onRetry={models.isError ? () => void models.refetch() : undefined}
					/>
					{models.isPending && <Loading />}
				</View>
			}
			ListEmptyComponent={
				!models.isPending && !models.error ? (
					<EmptyState
						icon="search"
						title="No models here"
						message={
							filter === "favorites" && !search
								? "Tap the star beside a model to keep it close."
								: "Try another name or filter."
						}
					/>
				) : undefined
			}
			renderItem={({ item }) => {
				const favorite = starred.includes(item.id);
				return (
					<ModelRow
						model={item}
						selected={
							value === item.id ||
							(value.includes("/") && findModel([item], value) !== undefined)
						}
						favorite={favorite}
						busy={toggling === item.id}
						onChoose={() =>
							onChoose(capability ? mappingId(item, item.mappings[0]) : item.id)
						}
						onFavorite={() =>
							favorite
								? remove.mutate({ params: { query: { modelId: item.id } } })
								: add.mutate({ body: { modelId: item.id } })
						}
						onProviders={() => setProviderModel(item)}
					/>
				);
			}}
		/>
	);
}

export function ModelSheet({
	visible,
	onClose,
	onChange,
	...props
}: PickerProps & {
	visible: boolean;
	startWith?: ModelFilter;
	onClose: () => void;
}) {
	return (
		<Sheet
			visible={visible}
			title="Choose your model"
			onClose={onClose}
			closeLabel="Done"
			scroll={false}
		>
			<ModelList
				{...props}
				onChoose={(id) => {
					haptic("selection");
					onChange(id);
					onClose();
				}}
			/>
		</Sheet>
	);
}

/** Shows the current model and opens the catalogue. */
export function ModelPicker({
	value,
	onChange,
	output = "text",
	label = "Model",
	disabled = false,
	variant = "row",
	capability,
	leading,
	onRemove,
}: PickerProps & {
	disabled?: boolean;
	variant?: "row" | "chip" | "header";
	leading?: string;
	onRemove?: () => void;
}) {
	const palette = usePalette();
	const [open, setOpen] = useState(false);
	const models = useModels();
	const selected = findModel(models.data?.models, value);
	const name = modelName(models.data?.models, value);
	const provider = value.includes("/") ? value.split("/")[0] : undefined;
	const mark = (size: number) => (
		<ModelMark
			auto={value === "auto"}
			family={selected?.family}
			provider={provider}
			size={size}
		/>
	);
	const accessibility = {
		role: "button",
		"aria-label": `${label}: ${value ? name : "Choose"}${variant === "header" && provider ? `, pinned to ${provider}` : ""}`,
		"aria-disabled": disabled,
		"aria-expanded": open,
		disabled,
		onPress: () => setOpen(true),
	} as const;
	return (
		<>
			{variant === "header" ? (
				<Pressable
					{...accessibility}
					style={({ pressed }) => ({
						flexDirection: "row",
						alignItems: "center",
						gap: 7,
						minHeight: 44,
						paddingHorizontal: 6,
						opacity: disabled ? 0.4 : pressed ? 0.6 : 1,
					})}
				>
					{mark(24)}
					<Text
						numberOfLines={1}
						maxFontSizeMultiplier={1.3}
						style={{
							color: colors.text,
							fontSize: 16,
							fontWeight: "600",
							flexShrink: 1,
						}}
					>
						{name}
					</Text>
					<Icon name="chevron-down" size={12} color="muted" weight="semibold" />
				</Pressable>
			) : variant === "chip" ? (
				<Pressable
					{...accessibility}
					style={({ pressed }) => ({
						flexDirection: "row",
						alignItems: "center",
						gap: 7,
						minHeight: 36,
						paddingLeft: 6,
						paddingRight: 11,
						borderRadius: radius.pill,
						backgroundColor: colors.surface,
						borderWidth: StyleSheet.hairlineWidth,
						borderColor: palette.subtle,
						opacity: disabled ? 0.45 : pressed ? 0.6 : 1,
					})}
				>
					{mark(24)}
					<Text
						numberOfLines={1}
						style={{
							color: colors.text,
							fontSize: 14,
							fontWeight: "600",
							maxWidth: 170,
						}}
					>
						{name}
					</Text>
					<Icon
						name="chevron-up-down"
						size={11}
						color="muted"
						weight="semibold"
					/>
				</Pressable>
			) : (
				<View
					style={{
						flexDirection: "row",
						alignItems: "center",
						borderRadius: radius.large,
						borderCurve: "continuous",
						backgroundColor: colors.panel,
						borderWidth: StyleSheet.hairlineWidth,
						borderColor: palette.subtle,
					}}
				>
					<Pressable
						{...accessibility}
						style={({ pressed }) => ({
							flex: 1,
							flexDirection: "row",
							alignItems: "center",
							gap: 12,
							minHeight: 62,
							paddingHorizontal: 14,
							paddingVertical: 10,
							opacity: disabled ? 0.45 : pressed ? 0.6 : 1,
						})}
					>
						{mark(36)}
						<View style={{ flex: 1, gap: 1 }}>
							<Text style={styles.caption}>{leading ?? label}</Text>
							<Text numberOfLines={1} style={styles.label}>
								{name}
							</Text>
						</View>
						<Icon
							name="chevron-up-down"
							size={13}
							color="muted"
							weight="semibold"
						/>
					</Pressable>
					{onRemove && (
						<IconButton
							name="close"
							iconSize={14}
							color="muted"
							disabled={disabled}
							accessibilityLabel={`Remove ${label.toLowerCase()}`}
							onPress={onRemove}
						/>
					)}
				</View>
			)}
			<ModelSheet
				{...{ value, onChange, output, capability }}
				visible={open}
				onClose={() => setOpen(false)}
			/>
		</>
	);
}
