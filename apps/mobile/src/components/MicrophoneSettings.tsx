import { useMutation } from "@tanstack/react-query";
import { Linking } from "react-native";

import { Button, ErrorNotice } from "@/components/ui";

/** Shows a session's problem, with a way to fix a refused microphone. */
export function MicrophoneNotice({ message }: { message?: string | null }) {
	const open = useMutation({ mutationFn: () => Linking.openSettings() });
	if (!message) {
		return null;
	}
	return (
		<>
			<ErrorNotice error={new Error(message)} />
			{message.includes("iOS Settings") && (
				<Button
					title="Open microphone settings"
					icon="settings"
					secondary
					onPress={() => open.mutate()}
				/>
			)}
			<ErrorNotice error={open.error} />
		</>
	);
}
