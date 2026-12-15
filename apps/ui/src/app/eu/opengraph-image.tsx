import { notFound } from "next/navigation";

import { isEuEndpointEnabled } from "@/lib/eu-endpoint";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "EU data residency";
export default function Image() {
	if (!isEuEndpointEnabled()) {
		notFound();
	}
	return socialCard({
		eyebrow: "EU data residency",
		title: "EU-hosted LLMs,",
		accent: "one API.",
	});
}
