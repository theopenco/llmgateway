"use client";

import { useEffect } from "react";

export function ReloadPage() {
	useEffect(() => window.location.reload(), []);
	return null;
}
