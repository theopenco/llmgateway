import { Image, View } from "react-native";
import { WebView } from "react-native-webview";

import { colors } from "@/components/ui";
import { isSvg } from "@/lib/export-image";
import { radius } from "@/lib/theme";

import type { GeneratedImage } from "@/api/images";
import type { StyleProp, ViewStyle } from "react-native";

/** A generated picture. Vector output needs a web view to draw. */
export function GeneratedImageView({
	image,
	label,
	aspectRatio = 1,
	style,
}: {
	image: GeneratedImage;
	label: string;
	aspectRatio?: number;
	style?: StyleProp<ViewStyle>;
}) {
	const uri = `data:${image.mediaType};base64,${image.base64}`;
	return (
		<View
			accessible
			accessibilityRole="image"
			accessibilityLabel={isSvg(image) ? `${label}, SVG` : label}
			style={[
				{
					width: "100%",
					aspectRatio,
					borderRadius: radius.medium,
					borderCurve: "continuous",
					overflow: "hidden",
					backgroundColor: colors.surface,
				},
				style,
			]}
		>
			{isSvg(image) ? (
				<WebView
					source={{
						html: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>html,body{margin:0;height:100%;background:transparent}img{width:100%;height:100%;object-fit:contain}</style></head><body><img alt="" src="${uri}"></body></html>`,
					}}
					originWhitelist={["about:*"]}
					javaScriptEnabled={false}
					scrollEnabled={false}
					pointerEvents="none"
					onShouldStartLoadWithRequest={(request) =>
						request.url.startsWith("about:")
					}
					style={{ backgroundColor: "transparent" }}
				/>
			) : (
				<Image
					source={{ uri }}
					resizeMode="contain"
					style={{ width: "100%", height: "100%" }}
				/>
			)}
		</View>
	);
}
