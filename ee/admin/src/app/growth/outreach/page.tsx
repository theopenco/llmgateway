import { Suspense } from "react";

import { GrowthOutreachView } from "@/components/growth/growth-outreach";
import { requireSession } from "@/lib/require-session";

export default async function GrowthOutreachPage() {
	await requireSession();
	return (
		<Suspense>
			<GrowthOutreachView />
		</Suspense>
	);
}
