import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Linking, Text, View } from "react-native";

import { api, ApiError } from "@/api/client";
import {
	Button,
	ErrorNotice,
	ListRow,
	ListSection,
	Loading,
	LoungeMark,
	ModelMark,
	Screen,
	Sheet,
	styles,
} from "@/components/ui";
import { config } from "@/config";
import { allowAISharing, useAISharing } from "@/lib/ai-consent";
import { DeleteAccount } from "@/screens/DeleteAccount";

import type { PropsWithChildren } from "react";

export function ProviderList() {
	const providers = api.useQuery(
		"get",
		"/internal/providers",
		{},
		{ staleTime: 300_000 },
	);
	return (
		<>
			<Text style={styles.muted}>
				A request goes only to the company that runs the model you pick. With
				Auto, The Lounge picks one of these for you.
			</Text>
			<ErrorNotice
				error={providers.error}
				onRetry={() => void providers.refetch()}
			/>
			{providers.isPending && <Loading />}
			{!!providers.data && (
				<ListSection>
					{providers.data.providers.map((provider) => (
						<ListRow
							key={provider.id}
							title={provider.name ?? provider.id}
							leading={<ModelMark provider={provider.id} />}
						/>
					))}
				</ListSection>
			)}
		</>
	);
}

/** What leaves the device, who receives it, and why. */
export function AIDisclosure() {
	const [listOpen, setListOpen] = useState(false);
	const open = useMutation({
		mutationFn: (page: "privacy" | "providers") =>
			Linking.openURL(`${config.accountUrl}/legal/${page}`),
	});
	return (
		<>
			<ListSection>
				<ListRow
					icon="text"
					title="What is sent"
					subtitle="Your messages, attachments, prompts, and voice, plus the project files, memories, and app results you add to a chat."
				/>
				<ListRow
					icon="building"
					title="Who receives it"
					subtitle="LLM Gateway, then the AI company behind the model you use, such as OpenAI, Anthropic, or Google. Your name and email are not sent to them."
				/>
				<ListRow
					icon="shield"
					title="What it is for"
					subtitle="To answer your request and screen for abuse. We do not sell it or train AI models on it. Each AI company follows its own policy."
				/>
			</ListSection>
			<ListSection>
				<ListRow
					icon="stack"
					title="See every AI provider"
					onPress={() => setListOpen(true)}
				/>
				<ListRow
					icon="document"
					title="How each provider handles data"
					onPress={() => open.mutate("providers")}
				/>
				<ListRow
					icon="lock"
					title="Privacy Policy"
					onPress={() => open.mutate("privacy")}
				/>
			</ListSection>
			<ErrorNotice error={open.error} />
			<Sheet
				visible={listOpen}
				title="AI providers"
				onClose={() => setListOpen(false)}
			>
				<ProviderList />
			</Sheet>
		</>
	);
}

/** Asks before anything is shared with an AI company. */
export function AIConsentGate({
	onDecline,
	onExpired,
	children,
}: PropsWithChildren<{
	onDecline: () => void;
	/** The saved session no longer works, or its account is gone. */
	onExpired: () => void;
}>) {
	const [deleting, setDeleting] = useState(false);
	const user = api.useQuery("get", "/user/me", {});
	const userId = user.data?.user.id;
	const allowed = useAISharing(userId);
	const failure: unknown = user.error;
	const expired = failure instanceof ApiError && failure.status === 401;
	const onExpiredRef = useRef(onExpired);
	onExpiredRef.current = onExpired;
	useEffect(() => {
		if (expired) {
			onExpiredRef.current();
		}
	}, [expired]);
	if (allowed) {
		return children;
	}
	if (user.isPending || expired) {
		return (
			<Screen fullScreen>
				<Loading />
			</Screen>
		);
	}
	if (!userId) {
		return (
			<Screen fullScreen>
				<ErrorNotice error={user.error} onRetry={() => void user.refetch()} />
				<Button title="Sign out" secondary onPress={onDecline} />
			</Screen>
		);
	}
	if (deleting) {
		return (
			<DeleteAccount
				onDeleted={onExpired}
				onCancel={() => setDeleting(false)}
			/>
		);
	}
	return (
		<Screen
			fullScreen
			contentStyle={{ paddingTop: 20 }}
			footer={
				<>
					<Button
						title="Allow and continue"
						onPress={() => allowAISharing(userId)}
					/>
					<Button title="Not now, sign out" quiet onPress={onDecline} />
					<Text style={[styles.caption, { textAlign: "center" }]}>
						You can change this later in Settings, under Privacy.
					</Text>
				</>
			}
		>
			<View style={{ gap: 12 }}>
				<LoungeMark size={44} />
				<Text role="heading" style={styles.display}>
					Before you start
				</Text>
				<Text style={[styles.body, { fontSize: 17 }]}>
					The Lounge uses AI models run by other companies. To answer you, it
					sends them what you share here.
				</Text>
			</View>
			<AIDisclosure />
			<ListSection>
				<ListRow
					icon="trash"
					title="Delete account"
					tint="error"
					onPress={() => setDeleting(true)}
				/>
			</ListSection>
		</Screen>
	);
}
