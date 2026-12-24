import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, Text } from "react-native";

import { api, client } from "@/api/client";
import { clearSession } from "@/auth/session";
import {
	Button,
	ErrorNotice,
	Field,
	ListRow,
	ListSection,
	Loading,
	Screen,
	styles,
} from "@/components/ui";

export function DeleteAccount({
	onDeleted,
	onCancel,
}: {
	onDeleted: () => void;
	/** Given where there is no navigation bar to go back with. */
	onCancel?: () => void;
}) {
	const preview = api.useQuery("get", "/user/me/deletion-preview", {});
	const [confirmation, setConfirmation] = useState("");
	const remove = useMutation({
		mutationFn: async () => {
			await client.DELETE("/user/me", {});
			await clearSession();
		},
		onSuccess: onDeleted,
	});
	const subscriptions = preview.data?.activeSubscriptions ?? 0;
	return (
		<Screen fullScreen={!!onCancel}>
			{!!onCancel && (
				<Text role="heading" style={styles.display}>
					Delete account
				</Text>
			)}
			<Text style={styles.body}>
				This permanently deletes your LLM Gateway account across all its
				products, including The Lounge. It cannot be undone.
			</Text>
			<ErrorNotice
				error={preview.error ?? remove.error}
				onRetry={preview.error ? () => void preview.refetch() : undefined}
			/>
			{preview.isPending && <Loading />}
			{preview.data && (
				<>
					{preview.data.organizations.length > 0 && (
						<ListSection
							title="Workspaces that will close"
							footer={`${subscriptions ? `${subscriptions} ${subscriptions === 1 ? "subscription" : "subscriptions"} will be cancelled. ` : ""}Any allowance left in these workspaces is forfeited.`}
						>
							{preview.data.organizations.map((organization) => (
								<ListRow
									key={organization.id}
									icon="building"
									title={organization.name}
								/>
							))}
						</ListSection>
					)}
					<Field
						label="Type DELETE to confirm"
						autoCapitalize="characters"
						autoCorrect={false}
						value={confirmation}
						onChangeText={setConfirmation}
					/>
					<Button
						title="Permanently delete account"
						destructive
						disabled={confirmation !== "DELETE"}
						busy={remove.isPending}
						onPress={() =>
							Alert.alert(
								"Delete your account permanently?",
								"Your account and its personal data cannot be recovered.",
								[
									{ text: "Keep account", style: "cancel" },
									{
										text: "Delete account",
										style: "destructive",
										onPress: () => remove.mutate(),
									},
								],
							)
						}
					/>
				</>
			)}
			{!!onCancel && (
				<Button
					title="Keep my account"
					quiet
					disabled={remove.isPending}
					onPress={onCancel}
				/>
			)}
		</Screen>
	);
}
