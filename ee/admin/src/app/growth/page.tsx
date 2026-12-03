import { GrowthOverviewView } from "@/components/growth/growth-overview";
import { requireSession } from "@/lib/require-session";

export default async function GrowthPage() {
	await requireSession();
	return <GrowthOverviewView />;
}
