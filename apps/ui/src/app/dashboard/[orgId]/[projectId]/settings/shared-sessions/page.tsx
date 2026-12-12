import { SharedSessions } from "@/components/shared-sessions/shared-sessions";

export default async function SharedSessionsPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { projectId } = await params;
	return <SharedSessions projectId={projectId} />;
}
