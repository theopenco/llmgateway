import { useId } from "react";

import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

export function ComparisonToggle({
	checked,
	disabled,
	onChange,
}: {
	checked: boolean;
	disabled?: boolean;
	onChange: (enabled: boolean) => void;
}) {
	const id = useId();
	return (
		<div
			className={
				checked
					? "flex items-center gap-2"
					: "hidden items-center gap-2 md:flex"
			}
		>
			<Label htmlFor={id} className="text-muted-foreground text-xs">
				<span className="hidden md:inline">Comparison mode</span>
				<span className="md:hidden">Compare</span>
			</Label>
			<Switch
				id={id}
				aria-label="Comparison mode"
				checked={checked}
				disabled={disabled}
				onCheckedChange={onChange}
			/>
		</div>
	);
}
