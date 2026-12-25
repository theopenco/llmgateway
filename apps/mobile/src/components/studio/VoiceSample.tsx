import { useEffect, useState } from "react";
import { Audio, AudioContext } from "react-native-audio-api";

import { toast } from "@/components/Toast";
import { Chip } from "@/components/ui";

function Sample({ url, onDone }: { url: string; onDone: () => void }) {
	const [context, setContext] = useState<AudioContext>();
	useEffect(() => {
		const audioContext = new AudioContext();
		setContext(audioContext);
		return () => {
			void audioContext.close().catch((cause: unknown) => {
				// eslint-disable-next-line no-console -- Cleanup finishes after the screen unmounts.
				console.warn("Could not close a voice sample", cause);
			});
		};
	}, []);
	return context ? (
		<Audio
			context={context}
			source={url}
			forceDownload
			autoPlay
			controls={false}
			onEnded={onDone}
			onError={() => {
				toast("This voice sample is unavailable", "warning", "warning");
				onDone();
			}}
		/>
	) : null;
}

/** Plays a few words in the chosen voice. */
export function VoiceSample({ name, url }: { name: string; url: string }) {
	const [playing, setPlaying] = useState(false);
	return (
		<>
			<Chip
				icon={playing ? "stop" : "play"}
				title={playing ? "Stop" : "Sample"}
				accessibilityLabel={`${playing ? "Stop" : "Play"} ${name} sample`}
				selected={playing}
				onPress={() => setPlaying(!playing)}
			/>
			{playing && <Sample url={url} onDone={() => setPlaying(false)} />}
		</>
	);
}
