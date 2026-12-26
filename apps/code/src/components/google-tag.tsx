"use client";

import { usePathname } from "next/navigation";
import Script from "next/script";
import { useEffect } from "react";

import { startGoogleTag, updateGoogleTagPage } from "@/lib/google-tag";

interface GoogleTagProps {
	googleTagId?: string;
	googleAdsSignupConversion?: string;
	googleAdsPurchaseConversion?: string;
}

export function GoogleTag({
	googleTagId,
	googleAdsSignupConversion,
	googleAdsPurchaseConversion,
}: GoogleTagProps) {
	const pathname = usePathname();
	const signupAdsTagId = googleAdsSignupConversion?.split("/")[0];
	const purchaseAdsTagId = googleAdsPurchaseConversion?.split("/")[0];
	const tagIds = [googleTagId, signupAdsTagId, purchaseAdsTagId]
		.filter(
			(id, index, ids): id is string =>
				Boolean(id) && ids.indexOf(id) === index,
		)
		.join(",");

	useEffect(() => {
		if (tagIds) {
			startGoogleTag(tagIds.split(","));
		}
	}, [tagIds]);

	useEffect(() => {
		updateGoogleTagPage();
	}, [pathname]);

	if (!tagIds) {
		return null;
	}

	return (
		<Script
			src={`https://www.googletagmanager.com/gtag/js?id=${tagIds.split(",")[0]}`}
			strategy="afterInteractive"
		/>
	);
}
