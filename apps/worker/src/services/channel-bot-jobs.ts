import { redisClient } from "@llmgateway/cache";
import { botJob, type BotJob } from "@llmgateway/shared/channel-bots";
import {
	decryptProviderKey,
	encryptProviderKey,
} from "@llmgateway/shared/provider-key-crypto";

const context = "channel-bot:job";

export function botJobKey(id: string) {
	return context + ":" + id;
}

export async function readBotJob(id: string) {
	const data = await redisClient.get(botJobKey(id));
	return data
		? botJob.parse(JSON.parse(decryptProviderKey(data, id, context)))
		: undefined;
}

export async function saveBotJob(id: string, job: BotJob) {
	return await redisClient.set(
		botJobKey(id),
		encryptProviderKey(JSON.stringify(job), id, context),
		"KEEPTTL",
		"XX",
	);
}
