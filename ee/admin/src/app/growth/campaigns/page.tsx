import { GrowthCampaignsView } from "@/components/growth/growth-campaigns";
import { requireSession } from "@/lib/require-session";

export default async function GrowthCampaignsPage() {
	await requireSession();
	return <GrowthCampaignsView />;
}
