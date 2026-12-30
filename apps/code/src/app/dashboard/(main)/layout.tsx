import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import DashboardShell from "@/app/dashboard/DashboardShell";
import { getDevPlanStatus, getUserMe } from "@/lib/server-api";

import {
	MODEL_VIEW_COOKIE_NAME,
	parseModelView,
} from "@llmgateway/shared/model-view";
import { ModelViewProvider } from "@llmgateway/shared/model-view-client";

export default async function DashboardLayout({
	children,
}: {
	children: React.ReactNode;
}) {
	const [userData, devPlanStatus, cookieStore] = await Promise.all([
		getUserMe(),
		getDevPlanStatus(),
		cookies(),
	]);

	if (!userData?.user) {
		redirect("/login?returnUrl=/dashboard");
	}

	return (
		<DashboardShell initialUser={userData} initialDevPlanStatus={devPlanStatus}>
			<ModelViewProvider
				initialView={parseModelView(
					cookieStore.get(MODEL_VIEW_COOKIE_NAME)?.value,
				)}
			>
				{children}
			</ModelViewProvider>
		</DashboardShell>
	);
}
