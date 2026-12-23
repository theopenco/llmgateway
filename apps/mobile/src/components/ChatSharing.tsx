import Clipboard from "@react-native-clipboard/clipboard";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, Share, Text, View } from "react-native";

import { refreshChatHistory } from "@/api/chat-history";
import { api, client, queryClient } from "@/api/client";
import {
	Button,
	Card,
	ChoiceChip,
	ErrorNotice,
	ListSection,
	Segmented,
	Sheet,
	styles,
	SwitchRow,
} from "@/components/ui";
import { shareUrl } from "@/lib/share-url";

export interface SharingProps {
	chatId: string;
	organizationId: string;
	publicShareId?: string | null;
	orgShares: { id: string; organizationId: string }[];
}

function SharingForm({
	chatId,
	organizationId,
	publicShareId,
	orgShares,
}: SharingProps) {
	const [visibility, setVisibility] = useState<"public" | "organization">(
		"public",
	);
	const [allowForking, setAllowForking] = useState(false);
	const [allowDiscovery, setAllowDiscovery] = useState(false);
	const [copied, setCopied] = useState(false);
	const [chosen, setChosen] = useState(organizationId);
	const organizations = api.useQuery("get", "/orgs", {});
	const workspaces = organizations.data?.organizations ?? [];
	const workspace =
		workspaces.find((item) => item.id === chosen) ?? workspaces[0];
	const shareId =
		visibility === "public"
			? publicShareId
			: orgShares.find((share) => share.organizationId === workspace?.id)?.id;
	const snapshot = api.useQuery(
		"get",
		"/public/chats/share/{shareId}",
		{ params: { path: { shareId: publicShareId ?? "" } } },
		{ enabled: !!publicShareId && visibility === "public" },
	);
	const orgSnapshot = api.useQuery(
		"get",
		"/chats/org-share/{shareId}",
		{ params: { path: { shareId: shareId ?? "" } } },
		{ enabled: !!shareId && visibility === "organization" },
	);
	const existing =
		visibility === "public" ? snapshot.data?.share : orgSnapshot.data?.share;
	const url = shareUrl(
		shareId ?? "",
		visibility === "public" ? undefined : workspace?.id,
	);
	const refresh = async () => {
		await queryClient.invalidateQueries({ queryKey: ["native-share"] });
		await queryClient.invalidateQueries({ queryKey: ["get", "/chats/{id}"] });
		await refreshChatHistory();
		await queryClient.invalidateQueries({
			queryKey: ["get", "/chats/org/{organizationId}/shares"],
		});
		setCopied(false);
	};
	const create = useMutation({
		mutationFn: async () => {
			await client.POST("/chats/{id}/share", {
				params: { path: { id: chatId } },
				body: {
					visibility,
					allowForking,
					allowDiscovery: visibility === "public" && allowDiscovery,
					...(visibility === "organization" && {
						organizationId: workspace?.id,
					}),
				},
			});
		},
		onSuccess: refresh,
	});
	const revoke = useMutation({
		mutationFn: async () => {
			if (!shareId) {
				return;
			}
			if (visibility === "public") {
				await client.DELETE("/chats/{id}/share", {
					params: { path: { id: chatId } },
				});
			} else {
				await client.DELETE("/chats/org-share/{shareId}", {
					params: { path: { shareId } },
				});
			}
		},
		onSuccess: refresh,
	});
	const sendLink = useMutation({
		mutationFn: async () => {
			await Share.share({ url });
		},
	});
	const busy = create.isPending || revoke.isPending;
	return (
		<>
			<Text style={styles.muted}>
				Sharing creates a snapshot of the current messages. Later edits and
				replies stay in your conversation.
			</Text>
			<Segmented
				label="Audience"
				value={visibility}
				options={[
					{ value: "public", label: "Anyone with the link" },
					{ value: "organization", label: "A workspace" },
				]}
				disabled={busy}
				onChange={(value) => {
					setVisibility(value);
					setCopied(false);
				}}
			/>
			{visibility === "organization" && workspaces.length > 1 && (
				<View style={styles.wrap}>
					<ChoiceChip
						label="Workspace"
						icon="building"
						value={workspace.id}
						options={workspaces.map((item) => item.id)}
						format={(id) =>
							workspaces.find((item) => item.id === id)?.name ?? id
						}
						describe={(id) =>
							orgShares.some((share) => share.organizationId === id)
								? "Shared"
								: undefined
						}
						disabled={busy}
						onChange={(id) => {
							setChosen(id);
							setCopied(false);
						}}
					/>
				</View>
			)}
			{visibility === "organization" && !workspace ? (
				organizations.data && (
					<Text style={styles.body}>You are not in a workspace yet.</Text>
				)
			) : shareId ? (
				<>
					<Card>
						<Text style={styles.heading}>Snapshot is shared</Text>
						<Text testID="share-link" selectable style={styles.muted}>
							{url}
						</Text>
						<Text style={styles.muted}>
							{visibility === "public"
								? "Anyone with this link can read the snapshot."
								: `Members of ${workspace.name} can read the snapshot.`}
							{existing &&
								(existing.allowForking
									? " Readers can fork this conversation."
									: " Forking is disabled.")}
							{visibility === "public" &&
								snapshot.data &&
								(snapshot.data.share.allowDiscovery
									? " Listed in public discovery."
									: " Unlisted.")}
						</Text>
						<Button
							title="Send share link"
							icon="share"
							busy={sendLink.isPending}
							onPress={() => sendLink.mutate()}
						/>
						<Button
							title={copied ? "Link copied" : "Copy share link"}
							icon={copied ? "check" : "link"}
							secondary
							onPress={() => {
								Clipboard.setString(url);
								setCopied(true);
							}}
						/>
					</Card>
					<Text style={styles.muted}>
						To update the snapshot or its permissions, revoke this link and
						create a new one.
					</Text>
					<Button
						title="Revoke share link"
						destructive
						busy={revoke.isPending}
						onPress={() =>
							Alert.alert(
								"Revoke this link?",
								"Readers will lose access to this snapshot.",
								[
									{ text: "Cancel", style: "cancel" },
									{
										text: "Revoke link",
										style: "destructive",
										onPress: () => revoke.mutate(),
									},
								],
							)
						}
					/>
				</>
			) : (
				<>
					<Text style={styles.body}>
						{visibility === "public"
							? "Anyone with the link will be able to read these messages and attachments."
							: `Members of ${workspace.name} will be able to read these messages and attachments.`}
					</Text>
					<ListSection>
						<SwitchRow
							title="Allow readers to fork"
							subtitle="They continue in their own copy."
							testID="share-fork-switch"
							value={allowForking}
							onValueChange={setAllowForking}
						/>
						{visibility === "public" && (
							<SwitchRow
								title="List in public discovery"
								subtitle="Search engines can find it."
								testID="share-discovery-switch"
								value={allowDiscovery}
								onValueChange={setAllowDiscovery}
							/>
						)}
					</ListSection>
					<Button
						title="Create share link"
						icon="link"
						busy={create.isPending}
						onPress={() => create.mutate()}
					/>
				</>
			)}
			<ErrorNotice
				error={
					create.error ??
					revoke.error ??
					sendLink.error ??
					(visibility === "public"
						? snapshot.error
						: (organizations.error ?? orgSnapshot.error))
				}
			/>
		</>
	);
}

export function ChatSharing({
	visible,
	onClose,
	...props
}: SharingProps & { visible: boolean; onClose: () => void }) {
	return (
		<Sheet
			visible={visible}
			title="Share conversation"
			closeLabel="Done"
			onClose={onClose}
		>
			<SharingForm {...props} />
		</Sheet>
	);
}
