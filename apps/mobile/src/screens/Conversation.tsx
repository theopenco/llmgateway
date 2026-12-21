import { api } from "@/api/client";
import { Button, ErrorNotice, Loading, Screen } from "@/components/ui";
import { Chat } from "@/screens/Chat";
import { Comparison } from "@/screens/Comparison";

export function Conversation(props: {
	chatId?: string;
	organizationId: string;
	projectId: string;
	knowledgeProjectId?: string;
	single?: boolean;
	onVoice?: () => void;
	onNewChat?: () => void;
	onOpenChat: (id: string, exit?: boolean) => void;
}) {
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
		if (snapshot.error) {
			return (
				<Screen>
					<ErrorNotice error={snapshot.error} />
					<Button title="Try again" onPress={() => void snapshot.refetch()} />
				</Screen>
			);
		}
		if (snapshot.data?.chat.comparisonEnabled) {
			return <Comparison {...props} />;
		}
	}
	return <Chat {...props} />;
}
