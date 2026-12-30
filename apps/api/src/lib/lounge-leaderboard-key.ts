import { createHash } from "node:crypto";

export function loungeLeaderboardKey(userId: string, username: string) {
	return createHash("sha256")
		.update(JSON.stringify(["lounge-leaderboard", userId, username]))
		.digest("base64url");
}
