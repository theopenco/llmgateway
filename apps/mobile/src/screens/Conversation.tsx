import { useState } from "react";

import { api } from "@/api/client";
import { ErrorNotice, Loading, Screen } from "@/components/ui";
import { Chat } from "@/screens/Chat";
import { Comparison } from "@/screens/Comparison";

import type { ActiveSkill } from "@/api/chat-context";

export function Conversation(props: {
	chatId?: string;
	organizationId: string;
	projectId: string;
	knowledgeProjectId?: string;
	skill?: ActiveSkill;
	single?: boolean;
	onVoice?: () => void;
	onNewChat?: () => void;
	onCompare?: () => void;
	onManageSkills?: () => void;
	onPicture?: (prompt: string) => void;
	onOpenChat: (id: string, exit?: boolean) => void;
}) {
	const [hasDraft, setHasDraft] = useState(false);
	const snapshot = api.useQuery(
		"get",
		"/chats/{id}",
		{
			params: { path: { id: props.chatId ?? "" } },
		},
		{ enabled: !!props.chatId && !props.single, refetchOnMount: "always" },
	);
	if (props.chatId && !props.single) {
		if (
			snapshot.isPending ||
			(!snapshot.isFetchedAfterMount && snapshot.isFetching)
		) {
			return <Loading />;
		}
		if (snapshot.error && !hasDraft) {
			return (
				<Screen>
					<ErrorNotice
						error={snapshot.error}
						onRetry={() => void snapshot.refetch()}
					/>
				</Screen>
			);
		}
		if (hasDraft || snapshot.data?.chat.comparisonEnabled) {
			return <Comparison {...props} onDraftChange={setHasDraft} />;
		}
	}
	return <Chat {...props} />;
}
