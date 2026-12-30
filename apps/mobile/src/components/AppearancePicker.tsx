import { useMutation } from "@tanstack/react-query";

import { ErrorNotice, Segmented } from "@/components/ui";
import {
	setAppearancePreference,
	useAppearancePreference,
} from "@/lib/appearance";

import type { AppearancePreference } from "@/lib/appearance";

export function AppearancePicker() {
	const preference = useAppearancePreference();
	const change = useMutation({
		mutationFn: async (value: AppearancePreference) =>
			setAppearancePreference(value),
	});
	return (
		<>
			<Segmented
				label="Appearance"
				value={preference}
				options={[
					{
						value: "system",
						label: "System",
						icon: "appearance",
						accessibilityLabel: "System appearance",
						testID: "appearance-system",
					},
					{
						value: "light",
						label: "Light",
						icon: "sun",
						accessibilityLabel: "Light appearance",
						testID: "appearance-light",
					},
					{
						value: "dark",
						label: "Dark",
						icon: "moon",
						accessibilityLabel: "Dark appearance",
						testID: "appearance-dark",
					},
				]}
				onChange={(value) => change.mutate(value)}
			/>
			<ErrorNotice error={change.error} />
		</>
	);
}
