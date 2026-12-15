import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Nano Banana Pro";
export const dynamicParams = false;

export function generateStaticParams() {
	return Array.from({ length: 99 }, (_, index) => ({
		discount: String(index + 1),
	}));
}

function parseDiscount(value: string): number {
	const parsed = Number(value);
	if (isNaN(parsed) || parsed < 1 || parsed > 99) {
		return 20;
	}
	return Math.round(parsed);
}

export default async function NanoBananaSimulatorOgImage({
	params,
}: {
	params: Promise<{ discount: string }>;
}) {
	const { discount: raw } = await params;
	const discount = parseDiscount(raw);

	return await socialCard({
		title: `${discount}% off`,
		accent: "Nano Banana Pro",
		art: "create",
		eyebrow: "Price simulator",
	});
}
