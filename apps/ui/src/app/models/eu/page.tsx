import {
	buildCategoryMetadata,
	ModelCategoryPage,
} from "@/components/models/category-page";

export const metadata = buildCategoryMetadata("eu");

export default function EuModelsPage() {
	return <ModelCategoryPage slug="eu" />;
}
