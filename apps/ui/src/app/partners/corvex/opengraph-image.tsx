import { CorvexMark } from "@/components/partners/corvex-logo";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Corvex on LLM Gateway";

export default function Image() {
	return socialCard({
		eyebrow: "Open-weight models on US GPUs",
		title: "Corvex on",
		accent: "LLM Gateway",
		art: "chip",
		mark: (
			<div style={{ display: "flex", padding: "46px 26px 0 0" }}>
				<CorvexMark width={170} height={100} />
			</div>
		),
	});
}
