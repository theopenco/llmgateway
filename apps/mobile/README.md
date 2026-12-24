# The Lounge for iOS

Bare React Native app for Lounge by LLM Gateway. Payments remain on the web, and
the app neither sells nor links to them (App Store rule 3.1.1).

The app opens to chat, with conversations and studios in the sidebar. The look
follows the web Lounge: Fraunces headings, warm neutrals and gold, in light and
dark. Menus, symbols, glass and haptics are native views in `ios/Lounge`, wrapped
by `src/components/ui`. `pnpm --filter mobile marks` redraws the model marks from
the shared web icons.

Before anything reaches a model, `AIConsentGate` names what is shared and with
whom, and asks. People can report any reply, picture, video, recording, call,
canvas, decision, Escape run, skill draft, shared conversation or public profile,
hide it, and block profiles; reports go to the public abuse endpoint. Models changed
to stop declining requests are left to the web app.

`starters` in `src/lib/models.ts` names the model each screen begins with. The
catalogue lists the newest model first, and that one can be there before its company
lets us use it. When a starter retires, `models.test.ts` fails: choose another one
that answers.

From the repository root:

```sh
pnpm install
pnpm exec turbo run build --filter=mobile
pnpm --filter mobile pods
pnpm --filter mobile start
pnpm --filter mobile ios
```

## Local verification

Use an isolated stack from the root `AGENTS.md`. Set `LOUNGE_API_URL`,
`LOUNGE_GATEWAY_URL` (including `/v1`), `LOUNGE_WEB_URL`, and
`LOUNGE_ACCOUNT_URL` (the main account website) when building the simulator app
to use that stack. Without overrides, builds use production URLs.
Restart Metro with `--reset-cache` after changing these values.

```sh
pnpm --filter mobile test
maestro test apps/mobile/e2e/account-and-workspaces.yaml
```

Run suites sequentially. The Maestro flow needs an app built for the seeded
local API and clears the simulator's Keychain. Use a dedicated test simulator.

`e2e/redesign.yaml` covers the chat layout, long drafts, dictation, sidebar, and
appearance using the mock upstream and gateway described below. With the video
worker also running, `e2e/video-microphone.yaml` checks video refresh and replay,
dictation, live transcription, and a Gemini voice call without restarting the app.

`e2e/decisions.yaml` (Decision Studio presets, answers, API request, history) and
`e2e/image-svg.yaml` (SVG output from GPT Image 2.6) use the same mock upstream
and gateway.

For chat and dictation flows, build the stack and start the local API, then run
these in separate terminals with the same isolated environment loaded:

```sh
pnpm --filter mobile test:upstream
pnpm --filter mobile test:gateway
```

The launcher replaces environment provider credentials with OpenAI, xAI, Gemini and
Mistral mocks at `GATEWAY_PORT + 8`. The flows select the seeded test organization. Stop both
processes after testing.

For `e2e/connectors.yaml`, start the API with `pnpm --filter mobile test:api`
and the same isolated environment. This launcher replaces connector OAuth and
mailbox requests with the local upstream fixture. The flow uses the system
sign-in browser and the API's real session checks and encrypted credential store.

For `e2e/accounts.yaml`, run `pnpm --filter mobile test:account-api` in place of
the normal API launcher, alongside the mock upstream and the main UI. Build the
app with `LOUNGE_ACCOUNT_URL` pointing to that UI. This enables hosted account
verification, captures mail for disposable `native-account-<timestamp>@example.test`
accounts, and disables external mail/contact notifications. The flow verifies an
email, resets the password in Safari, and deletes only the account it created.

For `e2e/browser-sign-in.yaml`, run the API and main UI with the same isolated
stack and build with the matching `LOUNGE_ACCOUNT_URL`. It uses the real device
authorization endpoints and system browser; the seeded account approves a new
session, then tests restoration, sign-out, denial, and cancellation. Browser
sign-in requires the native client allowlist in the API and the device approval
page to be deployed together.

The browser signup return-path suite uses the account-mail fixture above:
`PW_BASE_URL=<main-ui-url> LOUNGE_ACCOUNT_FIXTURE_URL=<mock-upstream-url> pnpm --filter ui test:e2e e2e/signup-return.pw.ts`.
To include mocked social signup, start only the UI with dummy `GITHUB_CLIENT_ID`
and `GOOGLE_CLIENT_ID` values and run with `PW_SOCIAL_AUTH_FIXTURE=true`.
Provider requests are intercepted; the email test verifies and deletes its own
disposable account using the real API.

`e2e/ipad-browser-signup.yaml` uses a fresh iPad simulator and the same account
fixture. It verifies signup in the app's browser, email verification and approval
in Safari, returning to the app, session restoration, and account deletion.

After signing in on the iPad, set its text size with
`xcrun simctl ui <device-id> content_size accessibility-extra-extra-extra-large`
and run `e2e/ipad-large-text.yaml`. It checks model/provider selection, draft
preservation, rotation, and keyboard controls. Restore the size with
`xcrun simctl ui <device-id> content_size large` before other flows.

For video flows, export a temporary `LOUNGE_TEST_VIDEO_SIGNING_KEY` and set
`LLM_VIDEO_CONTENT_JWT_SECRET` to the same value before starting the API.
Run `pnpm --filter mobile test:video-worker` alongside the mock and gateway.
This worker only polls video jobs. The fixture is a four-second synthetic MP4.

The iOS Podfile builds React Native core from source because the prebuilt
0.87 JSI headers conflict with Nitro video imports. The first build takes longer.

Canvas bundles the shared web component registry into an offline WebView. Run
`pnpm --filter mobile canvas:bundle` after editing its renderer; the mobile build
also regenerates it. Generation, model selection, editing, and exports use native
controls.

Audio playback uses Audio API with FFmpeg for the studio's encoded formats.
Its controls import Reanimated and Gesture Handler. The Audio API patch updates
two C++ calls to Worklets 0.12's `runSync` API.

## Redesign validation (1.1 build 19)

- Jest: 81 suites, 516 tests. ESLint, Prettier and TypeScript are clean.
- Maestro, on iOS 26 simulators (iPhone 17 Pro, iPhone 17 Pro Max, iPad mini)
  against the isolated stack and its mocks: the 50 flows without sound or a
  microphone pass on build 19. The other 13 play sound or record, and passed on
  build 16. Six of them (audio, videos and reporting) also passed on build 19 with
  the steps left out that play or record.

The flows cover:

- **Account:** sign-up, email confirmation, password reset, revoked sessions,
  browser sign-in, consent, sign-out and deletion, on iPhone and iPad.
- **Workspaces:** switching, restoring after a restart, an unreachable API and a
  project that is gone.
- **Chat:** streaming, stopping, retrying, editing, forking, settings, temporary
  chats, attachments, sources, search, archive, sharing, pinned providers,
  favorites, dictation, and touches on the left edge that open the sidebar or not.
- **Projects and skills:** files, memories, generated and edited skills, and what
  reaches the model after each change.
- **Connected apps:** sign-in, pausing, approving, declining, never repeating a
  request that was interrupted, in chats and comparisons, and chats with a skill.
- **Studios:** pictures, vector pictures, video, speech in every format, canvas,
  decisions, comparing models, history, and saving and sharing.
- **Voice:** calls with OpenAI and Gemini models, live transcription, dictation, a
  denied microphone, and the personal workspace, whose calls run in a regular one.
- **Group discussion** and **Sandbox Escape**, with replays, links and rankings.
- **Reporting:** a group reply, a call reply and a workspace conversation reach
  the abuse queue with the right reference, and only that item is hidden.
- **Profile and appearance:** the public leaderboard, light, dark and system, and
  the largest text on iPad in both orientations.

By hand, on builds 9 to 13: live models in every studio, a stack that answered the
first tries of each call with a plain 503, the on-screen keyboard from iPhone SE to
iPad, a small iPad window, and TestFlight on a Mac with Apple silicon.

The call and transcription code of build 15 also ran from a script against
production, with OpenAI and Gemini voices and recorded speech. Connected chats of
build 16 ran against a stack that replaced the gateway key before every request, as a
second device signing in would.

With live models, builds 17 and 18 made a video, speech, a decision, canvases, a
group discussion, a comparison, a project with a file, a skill and an Escape run.

Not checked: iPhone and iPad hardware, iOS versions before 26, and whether music from
another app resumes after a call or a recording.

## Running the flows

Simulators hide the on-screen keyboard once a test types. Bring it back first, then
relaunch the app:

```sh
xcrun simctl spawn <device-id> defaults write com.apple.Preferences AutomaticMinimizationEnabled -bool NO
```

Turn password AutoFill off while the simulator is shut down. Otherwise iOS starts a
Safari service at each sign-in, and Maestro's driver can hang or stop with it:

```sh
cd ~/Library/Developer/CoreSimulator/Devices/<device-id>/data
for file in \
  Containers/Shared/SystemGroup/systemgroup.com.apple.configurationprofiles/Library/ConfigurationProfiles/UserSettings.plist \
  Library/UserConfigurationProfiles/EffectiveUserSettings.plist \
  Library/UserConfigurationProfiles/PublicInfo/PublicEffectiveUserSettings.plist
do
  plutil -replace restrictedBool.allowPasswordAutoFill.value -bool NO "$file"
done
```

Signing in renews the seeded member's gateway key, which ends a call or a
transcription on another simulator. Run `voice*`, `transcription*`, `personal-voice`,
`reporting`, `redesign` and `video-microphone` on one simulator at a time.

`reporting.yaml` reads the abuse queue, so it needs `test:account-api`. The API takes
five reports an hour from one address; between runs, delete
`abuse_report_rate_limit:unknown` from the isolated Redis. For the same reason, delete
`signup_rate_limit*` before repeating `accounts.yaml` or `ipad-browser-signup.yaml`.

For `e2e/projects.yaml`, place the sample document in the simulator's Files first:

```sh
pnpm exec tsx apps/mobile/e2e/prepare-projects.ts <simulator-device-id>
```

Before and after `e2e/profile.yaml`, run
`pnpm exec tsx apps/mobile/e2e/prepare-profile.ts` with `LOUNGE_API_URL` set to the
isolated API to reset the seeded member's public username. Run the flow after
`e2e/escape.yaml`, so there are points to rank, and delete
`public-response:v1:lounge-leaderboard:top100:v3` from the isolated Redis first: the
public ranking is cached for five minutes.

Run appearance flows sequentially with the simulator's system appearance set
using `xcrun simctl ui <device-id> appearance light` or `dark`:

1. Light: `appearance.yaml`; then dark: `appearance-system.yaml`.
2. Light: `appearance-chat-light.yaml`; then dark: `appearance-chat-dark.yaml`.
3. Light: `appearance-canvas-light.yaml`; then dark: `appearance-canvas-dark.yaml`.

Do not relaunch between each pair: the second flow checks live state preservation.

Escape flows use `POST /mock/escape` on the isolated upstream with a JSON
`mode`: `win` for `escape.yaml`, `slow` for `escape-controls.yaml`, `wait` for
`escape-loss.yaml`, and `error` for `escape-errors.yaml`. Switch back to `win`
before running `escape-recovery.yaml` without resetting the app. Run
`escape-links.yaml` with `-e REPLAY_URL=<saved-winning-run-url>` after a winning
run; it verifies shared-link input and rejects links from other websites.

Additional chat flows cover controls, streaming, sources, and sharing in
`e2e/chat-*.yaml`. Run `e2e/images.yaml` right before `e2e/chat-attachments.yaml`,
which takes the first file in Files, and
`e2e/video-comparison.yaml` before `e2e/video-history.yaml`, which renames and
deletes its videos.

Run `workspace-offline.yaml` after `workspace-persistence.yaml` with the isolated
API stopped; restart it before `workspace-retry.yaml`. For
`workspace-unavailable.yaml`, mark the selected seeded project inactive and
restore its original status afterward, including when the flow fails.

The Markdown renderer patch supplies accessibility bounds alongside its
VoiceOver outlines so iOS automation can inspect rendered text.

The audio patch adapts iOS voice processing from upstream
[react-native-audio-api #1210](https://github.com/software-mansion/react-native-audio-api/pull/1210)
for 0.13.3. Voice calls enable echo cancellation before resolving the microphone
format. It also keeps the existing Worklets compatibility fix.

## Release metadata

`ios/Lounge/PrivacyInfo.xcprivacy` covers the app, its account API, and the
first-party web sign-in flow:

| Data                                    | Collection path                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------- |
| Name, email, user ID                    | Account creation/sign-in, profile, session, and account communications          |
| Browser device ID                       | PostHog browser identifier in web sign-in, linked when the account signs in     |
| Coarse location                         | IP-derived country in signup notifications and web sign-in analytics            |
| Email/message content                   | Approved connector results saved with conversations                             |
| Photos/video, audio, other user content | Attachments, prompts, documents, generated media, and saved conversations/calls |
| Gameplay content                        | Saved Escape runs and replays                                                   |
| Product interaction                     | Model usage, activity points, and usage analytics                               |
| Other data                              | Session IP address, user agent, and security metadata                           |
| Performance and diagnostics             | Request duration, time to first token, and error details                        |

These entries are linked to the account and are not used for tracking. Account
names/emails cover marketing and analytics; identifiers, country, product
interactions, and request diagnostics also cover analytics. Browser sign-in uses
`ASWebAuthenticationSession`; PostHog runs on the website, with no native PostHog
SDK. Signup-country collection also occurs through the account API.

The app has no billing screens or links. The App Store privacy labels list the same
data types as `ios/Lounge/PrivacyInfo.xcprivacy`; only the website collects billing data.
Review the
[privacy policy](https://llmgateway.io/legal/privacy) and Apple's
[data-use definitions](https://developer.apple.com/documentation/bundleresources/describing-data-use-in-privacy-manifests)
when changing collection or completing App Store Connect disclosures.

`Info.plist` sets `ITSAppUsesNonExemptEncryption` to `NO`: all traffic uses the TLS
in iOS. The audio dependency also links OpenSSL, which the app never calls. Using it
would need a French encryption declaration, because the listing includes France.

## Delivery checklist

A checkbox requires observed behavior, not just a screen or passing type check.
Checked items were seen working in the redesign, 1.1 builds 16 to 19.

- [x] Sign-in, secure session restoration, sign-out, signup/reset, account deletion
- [x] Chat: streaming, model selection/favorites, search, reasoning, attachments, web search, stop/retry/edit/fork, settings
- [x] History: synchronization, search, pin, archive, delete, public and organization sharing
- [x] Model comparison and group conversations
- [x] Projects: instructions, files, retrieval, memory, associated chats
- [x] Skills: create, edit, generate, enable, delete, apply in chat
- [x] Connectors: connect, authorize, use in conversations, disconnect
- [x] Image creation/editing, settings, multi-model comparison, history, save/share
- [x] Video creation, input frames, polling, playback, history, save/share
- [x] Speech generation/transcription, playback, history
- [x] Realtime voice calls and call history
- [x] Canvas generation and interactive rendering
- [x] Escape gameplay and saved runs
- [x] Profile, points, levels, streaks, leaderboard
- [x] Organization switching, membership/usage, web-only payments
- [x] Accessibility, keyboard/safe-area handling, light/dark appearance
- [x] Component/unit tests, isolated backend tests, complete iOS e2e flows
- [x] Production JavaScript bundle and signed simulator build
- [x] Signed device archive
- [x] Recorded simulator demo
- [x] TestFlight upload, processing and export compliance: 1.1 build 19, confirmed in App Store Connect
- [x] Beta App Review: 1.1 build 19, approved for the public link

Production configuration lives in `src/config.ts`. Do not publish credentials or
local test recordings containing personal accounts. Test against seeded local data.
