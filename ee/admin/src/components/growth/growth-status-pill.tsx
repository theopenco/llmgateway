import { type GrowthStatus, statusMeta } from "@/lib/growth";
import { cn } from "@/lib/utils";

export function StatusPill({ status }: { status: GrowthStatus }) {
	const meta = statusMeta(status);
	return (
		<span
			className={cn(
				"inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium",
				meta.tone,
			)}
		>
			{meta.label}
		</span>
	);
}
