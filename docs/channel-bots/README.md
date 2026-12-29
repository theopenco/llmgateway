# Channel app setup

The HTTP endpoints run on the **dashboard API**, not the inference gateway. Replace `https://api.example.com` below and in the manifest with its public HTTPS origin. Configure `API_URL` on the API and worker, `UI_URL` on the API, and `GATEWAY_BACKEND_URL` or the public HTTPS `GATEWAY_URL` on the worker. The gateway needs its usual MCP API and gateway URLs. The services must share the existing API key encryption keyring, database and Redis. Run the normal database migration first.

## Slack

1. Create an app from [the manifest](./slack-manifest.yaml). The manifest requests slash commands, a channel-specific incoming webhook, file uploads and direct messages to the member who ran a command. Slack cannot attach audio or video to an ephemeral reply, so files go to that direct message. The app does not subscribe to messages. The bot token is stored encrypted with the channel webhook.
2. Set `SLACK_BOT_APP_ID`, `SLACK_BOT_CLIENT_ID`, `SLACK_BOT_CLIENT_SECRET` and `SLACK_BOT_SIGNING_SECRET` in the API's secret store. Do not check them in.
3. Test the OAuth installation in the development workspace. Enable Slack distribution before offering it to other workspaces. A channel connected before the file scopes were added keeps working with links until someone adds it again.

## Discord

1. Create an application with Guild Install enabled. Set `DISCORD_BOT_CLIENT_ID` to the application ID, `DISCORD_BOT_CLIENT_SECRET` to its OAuth secret and `DISCORD_BOT_PUBLIC_KEY` to its Ed25519 public key on the API. Deploy before saving the interactions URL: Discord sends a signed verification ping.
2. Register `https://api.example.com/bots/callback/discord` as a redirect URI and `https://api.example.com/public/bots/discord` as the Interactions Endpoint URL. The install flow requests `applications.commands` and `webhook.incoming`. It needs neither a persistent connection nor the Message Content intent.
3. Register [the guild-only command](./discord-command.json) with Discord's [Create Global Application Command](https://docs.discord.com/developers/interactions/application-commands#create-global-application-command) endpoint. Use a deployment credential with `applications.commands.update`; the runtime does not require it. Enable public installs before release.

## Acceptance and removal

Open `/bots` on the UI as a verified user. Install in a test channel, link a dedicated limited key and run `usage`. Check that another member and an unconnected channel cannot use that link. Try a model with an explicit ID and verify billing on that key. Test `image`, `audio` and `video`. In Discord, each file must open in the private reply. In Slack, the image must show in the private reply and all three must play in the member's messages with the app. Then run `status` with the job ID. If an image or audio file arrives as a link, check that the link fails in a signed-out browser. Give the worker at least 512 MB of memory, because it holds one file at a time while it uploads. Verify warnings in a private channel for an actively claimed provider. Remove the installation on `/bots` and revoke the platform grant and webhook in the platform settings.

The commands queue is at-most-once to avoid duplicate charges. Never replay a generation automatically after an ambiguous timeout. Keep command bodies, OAuth codes, webhook URLs and reply tokens out of access logs. After decommissioning, disconnect channels and remove platform grants before disabling app configuration.
