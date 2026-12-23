import { FlatList, Text, View } from "react-native";

import { api } from "@/api/client";
import {
	Button,
	ErrorNotice,
	ListRow,
	ListSection,
	ModelMark,
	styles,
} from "@/components/ui";
import { isLive, mappingId } from "@/lib/models";

import type { CatalogModel } from "@/lib/models";

export function ProviderOptions({
	model,
	value,
	onChoose,
	onBack,
}: {
	model: CatalogModel;
	value?: string;
	onChoose: (id: string) => void;
	onBack: () => void;
}) {
	const providers = api.useQuery(
		"get",
		"/internal/providers",
		{},
		{ staleTime: 300_000 },
	);
	const mappings = [
		...new Map(
			model.mappings
				.filter(isLive)
				.map((mapping) => [mappingId(model, mapping), mapping]),
		).entries(),
	];
	return (
		<FlatList
			ListHeaderComponent={
				<View style={{ gap: 14, paddingBottom: 6 }}>
					<View style={{ alignItems: "flex-start" }}>
						<Button
							title="Back to models"
							icon="chevron-left"
							secondary
							compact
							onPress={onBack}
						/>
					</View>
					<View style={[styles.row, { alignItems: "center" }]}>
						<ModelMark family={model.family} size={40} />
						<View style={{ flex: 1 }}>
							<Text style={styles.heading}>{model.name ?? model.id}</Text>
							<Text selectable style={styles.caption}>
								{model.id}
							</Text>
						</View>
					</View>
					{!!model.description && (
						<Text style={styles.body}>{model.description}</Text>
					)}
					<Text style={styles.muted}>
						Choose a provider to pin this model. Requests will not fall back to
						another provider.
					</Text>
					<ErrorNotice error={providers.error} />
				</View>
			}
			data={mappings}
			keyExtractor={([id]) => id}
			contentContainerStyle={{
				paddingHorizontal: 20,
				paddingBottom: 24,
				gap: 10,
			}}
			ListEmptyComponent={
				<Text style={styles.muted}>
					No active providers are available for this model.
				</Text>
			}
			renderItem={({ item: [id, mapping] }) => {
				const provider = providers.data?.providers.find(
					(item) => item.id === mapping.providerId,
				);
				const name = `${provider?.name ?? mapping.providerId}${mapping.region ? ` · ${mapping.region}` : ""}`;
				const capabilities = [
					mapping.vision && "Images",
					mapping.reasoning && "Reasoning",
					mapping.webSearch && "Web search",
					mapping.tools && "Tools",
				]
					.filter(Boolean)
					.join(" · ");
				return (
					<ListSection>
						<ListRow
							title={name}
							accessibilityLabel={`Use ${name}`}
							subtitle={capabilities}
							leading={<ModelMark provider={mapping.providerId} />}
							value={value === id ? "In use" : undefined}
							onPress={() => onChoose(id)}
						/>
					</ListSection>
				);
			}}
		/>
	);
}
