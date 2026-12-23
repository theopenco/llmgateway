import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Alert, Text, View } from "react-native";

import { api, queryClient } from "@/api/client";
import { authorizeConnector } from "@/api/connectors";
import { toast } from "@/components/Toast";
import {
	Avatar,
	Button,
	Card,
	EmptyState,
	ErrorNotice,
	Field,
	Loading,
	Screen,
	SearchField,
	styles,
	Toggle,
} from "@/components/ui";

import type { LoungeConnectorId } from "@llmgateway/shared/lounge-connectors";

export function Connectors() {
	const list = api.useQuery("get", "/connectors", {});
	const [search, setSearch] = useState("");
	const [shop, setShop] = useState("");
	const controllerRef = useRef<AbortController | null>(null);
	useEffect(() => () => controllerRef.current?.abort(), []);
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: ["get", "/connectors"] });
	const connect = useMutation({
		mutationFn: async ({ id }: { id: LoungeConnectorId; name: string }) => {
			controllerRef.current?.abort();
			const operation = new AbortController();
			controllerRef.current = operation;
			try {
				return await authorizeConnector(
					id,
					id === "shopify" ? shop : undefined,
					operation.signal,
				);
			} finally {
				if (controllerRef.current === operation) {
					controllerRef.current = null;
				}
			}
		},
		onSuccess: async (status, { name }) => {
			if (status === "connected") {
				toast(`Connected to ${name}`);
			} else {
				toast("Sign-in cancelled", "info", "selection");
			}
			await refresh();
		},
	});
	const update = api.useMutation("patch", "/connectors/{connectorId}", {
		onSuccess: refresh,
	});
	const remove = api.useMutation("delete", "/connectors/{connectorId}", {
		onSuccess: refresh,
	});
	const busy = connect.isPending || update.isPending || remove.isPending;
	const entries = list.data?.connectors
		.filter(
			(entry) =>
				(entry.available || entry.connected) &&
				`${entry.name} ${entry.description}`
					.toLowerCase()
					.includes(search.trim().toLowerCase()),
		)
		.sort((a, b) => Number(b.connected) - Number(a.connected));
	const clear = () => {
		connect.reset();
		update.reset();
		remove.reset();
	};
	return (
		<Screen>
			<Text style={styles.muted}>
				Connect an account, then ask about it in a chat. You approve every
				request before it runs, and connections stay private to you.
			</Text>
			<SearchField
				label="Search connectors"
				placeholder="Find an app"
				value={search}
				onChangeText={setSearch}
			/>
			<ErrorNotice
				error={list.error ?? connect.error ?? update.error ?? remove.error}
				onRetry={list.isError ? () => void list.refetch() : undefined}
				retryLabel="Reload connectors"
			/>
			{list.isPending && <Loading />}
			{entries?.map((entry) => (
				<Card key={entry.id} style={{ gap: 12 }}>
					<View style={[styles.row, { alignItems: "flex-start" }]}>
						<Avatar name={entry.name} size={40} />
						<View style={{ flex: 1, gap: 2 }}>
							<Text style={styles.label}>{entry.name}</Text>
							<Text style={styles.muted}>{entry.description}</Text>
							<Text style={[styles.eyebrow, { marginTop: 4 }]}>
								{!entry.connected
									? "Not connected"
									: entry.enabled && entry.available
										? "Connected"
										: "Paused"}
							</Text>
						</View>
						{entry.connected && (
							<Toggle
								accessibilityLabel={`Enable ${entry.name}`}
								value={entry.enabled}
								disabled={busy || !entry.available}
								onValueChange={(enabled) => {
									clear();
									update.mutate({
										params: { path: { connectorId: entry.id } },
										body: { enabled },
									});
								}}
							/>
						)}
					</View>
					{entry.id === "shopify" && entry.available && (
						<Field
							label="Shopify store"
							placeholder="your-store.myshopify.com"
							value={shop}
							onChangeText={setShop}
							autoCapitalize="none"
							autoCorrect={false}
							keyboardType="url"
						/>
					)}
					{(entry.available || entry.connected) && (
						<View style={styles.wrap}>
							{entry.available && (
								<Button
									title={entry.connected ? "Reconnect" : "Connect"}
									accessibilityLabel={`${entry.connected ? "Reconnect" : "Connect"} ${entry.name}`}
									compact
									secondary={entry.connected}
									busy={connect.isPending && connect.variables?.id === entry.id}
									disabled={
										busy ||
										(entry.id === "shopify" && !entry.connected && !shop.trim())
									}
									onPress={() => {
										clear();
										connect.mutate({ id: entry.id, name: entry.name });
									}}
								/>
							)}
							{entry.connected && (
								<Button
									title="Disconnect"
									accessibilityLabel={`Disconnect ${entry.name}`}
									compact
									quiet
									disabled={busy}
									onPress={() =>
										Alert.alert(
											`Disconnect ${entry.name}?`,
											"This removes the saved connection and pending sign-ins. Earlier results stay in your conversations.",
											[
												{ text: "Cancel", style: "cancel" },
												{
													text: "Disconnect",
													style: "destructive",
													onPress: () => {
														clear();
														remove.mutate({
															params: { path: { connectorId: entry.id } },
														});
													},
												},
											],
										)
									}
								/>
							)}
						</View>
					)}
				</Card>
			))}
			{entries?.length === 0 && (
				<EmptyState
					icon={search.trim() ? "search" : "connectors"}
					title={search.trim() ? "No apps match" : "No apps available"}
					message={
						search.trim()
							? "Try another name."
							: "Apps you can connect will appear here."
					}
				/>
			)}
		</Screen>
	);
}
