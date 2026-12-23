import { Image } from "react-native";

import { getSessionToken } from "@/api/client";
import { colors } from "@/components/ui";
import { config } from "@/config";

/** A small copy of a saved picture, loaded with the member's session. */
export function HistoryThumbnail({
	id,
	size = 46,
	radius = 10,
}: {
	id: string;
	size?: number | "100%";
	radius?: number;
}) {
	return (
		<Image
			accessible={false}
			source={{
				uri: `${config.apiUrl}/playground/image-history/${encodeURIComponent(id)}/thumbnail`,
				headers: { Authorization: `Bearer ${getSessionToken() ?? ""}` },
			}}
			resizeMode="cover"
			style={{
				width: size,
				aspectRatio: 1,
				borderRadius: radius,
				backgroundColor: colors.surface,
			}}
		/>
	);
}
