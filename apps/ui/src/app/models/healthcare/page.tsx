import {
	buildCategoryMetadata,
	ModelCategoryPage,
} from "@/components/models/category-page";

export const metadata = buildCategoryMetadata("healthcare");

export default function HealthcareModelsPage() {
	return <ModelCategoryPage slug="healthcare" />;
}
