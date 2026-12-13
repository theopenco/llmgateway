import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Airside: Guides & tools for providers";

export default function Image() {
	return socialCard({
		brand: "airside",
		eyebrow: "Provider resources",
		title: "Guides & tools",
		accent: "for providers",
	});
}
