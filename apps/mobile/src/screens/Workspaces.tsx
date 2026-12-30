import { useMutation } from "@tanstack/react-query";
import { useRef } from "react";
import { Text } from "react-native";

import { api } from "@/api/client";
import {
	Button,
	ErrorNotice,
	Icon,
	ListRow,
	ListSection,
	Loading,
	Screen,
	styles,
} from "@/components/ui";
import { selectWorkspace } from "@/lib/workspace";

export function Workspaces({
	currentId,
	onSelect,
	onCancel,
	fullScreen,
}: {
	currentId?: string;
	onSelect: () => void;
	onCancel?: () => void;
	fullScreen?: boolean;
}) {
	const switchingRef = useRef(false);
	const organizations = api.useQuery("get", "/orgs", {
		params: { query: { includeChat: "true" } },
	});
	const select = useMutation({
		mutationFn: selectWorkspace,
		onSuccess: onSelect,
		onSettled: () => {
			switchingRef.current = false;
		},
	});
	return (
		<Screen fullScreen={fullScreen}>
			<Text role="heading" style={styles.title}>
				Your workspaces
			</Text>
			<Text style={styles.muted}>
				Conversations, creations, and usage belong to the workspace you choose.
				Your skills and connected apps follow you everywhere.
			</Text>
			<ErrorNotice
				error={organizations.error ?? select.error}
				onRetry={
					organizations.isError ? () => void organizations.refetch() : undefined
				}
			/>
			{organizations.isPending && <Loading />}
			{!!organizations.data && (
				<ListSection>
					{organizations.data.organizations.map((organization) => {
						const personal = organization.kind === "chat";
						const name = personal ? "Personal Lounge" : organization.name;
						const current = organization.id === currentId;
						return (
							<ListRow
								key={organization.id}
								icon={personal ? "user" : "building"}
								title={name}
								accessibilityLabel={`Use ${name}`}
								subtitle={
									current
										? "Current workspace"
										: personal
											? "Your personal membership"
											: "Organization workspace"
								}
								chevron={false}
								trailing={
									current ? (
										<Icon name="check" size={18} color="gold" weight="bold" />
									) : select.isPending &&
									  select.variables === organization.id ? (
										<Loading />
									) : undefined
								}
								disabled={current || select.isPending}
								onPress={() => {
									if (switchingRef.current) {
										return;
									}
									switchingRef.current = true;
									select.mutate(organization.id);
								}}
							/>
						);
					})}
				</ListSection>
			)}
			{onCancel && <Button title="Back" secondary onPress={onCancel} />}
		</Screen>
	);
}
