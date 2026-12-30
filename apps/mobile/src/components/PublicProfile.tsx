import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";

import { api } from "@/api/client";
import {
	Button,
	Card,
	ErrorNotice,
	Field,
	ListSection,
	styles,
	SwitchRow,
} from "@/components/ui";

export function PublicProfile() {
	const queryClient = useQueryClient();
	const user = api.useQuery("get", "/user/me", {});
	const [username, setUsername] = useState("");
	const [validation, setValidation] = useState<string>();
	const update = api.useMutation("patch", "/user/me", {
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: ["get", "/user/me"] }),
				queryClient.invalidateQueries({
					queryKey: ["get", "/lounge/points/me"],
				}),
				queryClient.invalidateQueries({
					queryKey: ["get", "/public/lounge-leaderboard"],
				}),
			]);
		},
	});
	const member = user.data?.user;
	if (!member) {
		return null;
	}
	const isPublic = Boolean(member.profilePublic && member.username);
	const join = () => {
		const normalized = (member.username ?? username).trim().toLowerCase();
		if (!/^[a-z0-9_-]{3,30}$/.test(normalized)) {
			update.reset();
			setValidation("Use 3–30 letters, numbers, hyphens, or underscores.");
			return;
		}
		setValidation(undefined);
		update.mutate({
			body: member.username
				? { profilePublic: true }
				: { username: normalized, profilePublic: true },
		});
	};
	return (
		<View style={{ gap: 12 }}>
			<ErrorNotice
				error={update.error ?? (validation ? new Error(validation) : undefined)}
			/>
			{isPublic ? (
				<>
					<ListSection
						title="Public profile"
						footer="Your username, name, picture, level, and points are public. Your chats stay private."
					>
						<SwitchRow
							icon="visible"
							title={`Public as @${member.username}`}
							accessibilityLabel="Public profile"
							testID="profile-public-switch"
							value
							disabled={update.isPending}
							onValueChange={() =>
								update.mutate({ body: { profilePublic: false } })
							}
						/>
						<SwitchRow
							icon="hidden"
							title="Hide my profile picture"
							testID="profile-picture-switch"
							value={member.profileHidePicture}
							disabled={update.isPending}
							onValueChange={(profileHidePicture) =>
								update.mutate({ body: { profileHidePicture } })
							}
						/>
					</ListSection>
				</>
			) : (
				<Card>
					<Text style={styles.heading}>Join the leaderboard</Text>
					<Text style={styles.muted}>
						Joining makes your username, name, picture, level, and points
						public. Your chats stay private.
					</Text>
					{member.username ? (
						<Text style={styles.muted}>Username: @{member.username}</Text>
					) : (
						<Field
							label="Public username"
							value={username}
							onChangeText={(value) => {
								setUsername(value);
								setValidation(undefined);
							}}
							autoCapitalize="none"
							autoCorrect={false}
							maxLength={30}
							editable={!update.isPending}
							placeholder="pick-a-username"
						/>
					)}
					<Button
						title="Join the leaderboard"
						busy={update.isPending}
						onPress={join}
					/>
				</Card>
			)}
		</View>
	);
}
