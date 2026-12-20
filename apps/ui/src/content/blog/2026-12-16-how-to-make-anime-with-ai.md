---
id: "blog-how-to-make-anime-with-ai"
slug: "how-to-make-anime-with-ai"
date: "2026-12-16"
title: "How to Make Anime With AI: A Fight Scene"
summary: "Plan an anime fight that climbs from the street to the clouds. Download 18 timed prompts and try one 12-second scene in Video Studio, a coding agent or the LLM Gateway API."
categories: ["Guides", "Engineering"]
model: "kling-v4-5-preview"
image:
  src: "/blog/how-to-make-anime-with-ai.png"
  alt: "Two illustrated fighters meet in midair as a ring of vapor expands above the city"
  width: 1536
  height: 1024
faqs:
  - question: "Can Kling 4.5 Preview generate five minutes at once?"
    answer: "No. Each request covers 3 to 45 seconds. This five-minute plan uses 18 sequences. Make them separately, then join the approved takes in an editor."
  - question: "How do I keep a character consistent between shots?"
    answer: "Choose a reference frame with a clear face and silhouette. Reuse an approved frame at the next cut, repeat the character details, and change only the action or camera movement. Check the result before finishing the draft."
  - question: "Can I make an anime short without writing code?"
    answer: "Yes. Use Video Studio to make and finish individual shots. Download the takes you like and assemble them in a video editor."
  - question: "Do I pay twice when finishing a draft?"
    answer: "The 480p draft and the 1080p completion are separate renders. Completing a draft charges the full 1080p rate for its duration. You can also generate a 1080p clip directly."
---

A fist stops an inch from someone’s face. The camera stays put. A second later, every window behind them bows inward.

If you’re learning how to make anime with AI, try directing that delay before asking for a bigger explosion. It gives the audience time to see who moved, who didn’t and how much force passed between them.

Here’s how to plan a fight, test the hardest 12 seconds with [Kling 4.5 Preview](/models/kling-v4-5-preview) on **LLM Gateway** and keep the shots in order when you edit. You can use Video Studio, a coding agent or the API.

[Download all 18 prompts](/blog/how-to-make-anime-with-ai/shots.json) · [Get just the 12-second example](/blog/how-to-make-anime-with-ai/10.json)

## How to make anime with AI, one exchange at a time

Start with a short direction you could give another person:

> Start at street level, already in the fight. Lift the empty intersection into the sky. Let one fighter change shape in complete stillness. Have the other transform on the rebound. Take them above the clouds, then stop moving the camera when one of them finally gets serious.

That gives you a beginning, two turning points and a reason for the close-up. The [shot plan](/blog/how-to-make-anime-with-ai/shots.json) expands that direction into five minutes. Each numbered sequence is one potential generation, with several camera beats inside it. The times are an edit plan, not a guarantee of how a model will cut.

| Time      | Sequences | Direction                                                                                     |
| --------- | --------- | --------------------------------------------------------------------------------------------- |
| 0:00–0:56 | 01–04     | Block the first hit. Show the shock through a window. End with a metal washer falling upward. |
| 0:56–1:52 | 05–07     | Lift the intersection. Give the first transformation a still profile and a hard silhouette.   |
| 1:52–2:26 | 08–09     | Let the second fighter bend the falling road, transform and spring through the clouds.        |
| 2:26–2:38 | 10        | Start wide, rush in, then hold the face for three seconds.                                    |
| 2:38–3:49 | 11–14     | Follow the washer back down. Both rivals realize where the fallen street is headed.           |
| 3:49–5:00 | 15–18     | Reverse the fall. Return to the opening composition. This time the two touch knuckles.        |

## Give the camera a reason to stop

Try sequence 10 first. It’s a good stress test because the camera has to cross a long distance, land on the right face and stay there. If that works, the surrounding shots have a clear target.

![A 12-second shot timeline: three seconds wide, four on the rising district, two pushing in and three holding the face](/blog/how-to-make-anime-with-ai/timing.png)

Pick artwork you have permission to use. For the first frame, leave a strip of sky between two small silhouettes. For the last, choose a close-up where the eyebrows and mouth already read as serious. Keep the key light on the same side of the face in both images.

For a transformation, draw the same pose twice, before and after the change. Keep the horizon, lighting and framing fixed. Ask for one visible change per beat. [VidGuy’s Kling 4.5 tests](https://www.vidguy.ai/blog/how-to-make-ai-anime-with-kling-4-5) show why starting a fight with both characters in the same frame can help keep their designs consistent.

With Kling 4.5 Preview, you can start with text, a first frame, a last frame alone or both. A frame determines the aspect ratio. Use JPEG or PNG up to 30 MB each, at least 300 pixels per side, with a width-to-height ratio between 2:5 and 5:2.

## Stage the shot in Video Studio

1. Open [Video Studio](https://lounge.llmgateway.io/video?model=kling-v4-5-preview). Choose **Kling 4.5 Preview** in a funded project with access to Atlas Cloud. Coding-plan credits don’t cover video jobs. Projects with zero data retention can’t run them.
2. Select **480p draft** and **12s**. If you want to explore camera moves first, open **Anime** in the **Shot library** and choose **Use prompt**. This only fills in the editor.
3. Put the visual style first, then describe who moves, what the camera follows and what we hear. Paste this direction. Add the wide shot under **First frame** and the expression under **Last frame**, or skip the images to try it from text.

```text
Hand-drawn anime fight, sharp ink shadows, expressive faces, clear screen direction. Keep the same two rivals throughout. No captions, logos, dialogue or music.
0–3s: Above the clouds, keep both fighters tiny. They collide once. A white ring races outward. 3–7s: Hold the horizon. A broken district rises into the sky behind them. 7–9s: Rush toward the fighter on the right as the smile fades. 9–12s: Hold on the serious face. No cut, no zoom. Only wind in the fabric. Drop the impact sounds.
```

4. Check the estimate and choose **Generate draft**. Watch it once without sound. Can you follow the same fighter from the wide shot into the close-up? Does the camera actually stop? If it drifts, shorten the push and try another draft. Change one thing at a time.
5. For a take you like, choose **Finish draft at 1080p** from the same project within 14 days of creation. Check the separate charge before choosing **Render at 1080p**. Finishing preserves timing, framing and audio. It won’t fix a bad pose.
6. Download the finished clip as `10.mp4`. Keep your screen recording separate. That way you can share a clean cut and show your process without leaving controls over the action.

The [Video Studio knowledge base](https://docs.llmgateway.io/learn/playground-video) covers the controls and history. The [Kling draft guide](https://docs.llmgateway.io/features/video-generation#kling-45-preview-generate-and-finish-a-draft) covers project access, frame limits and completion.

## Give your coding agent the repetitive work

[Save the complete shots.json file](/blog/how-to-make-anime-with-ai/shots.json) in an empty project folder. Open it in Claude Code, Codex, OpenCode or Empryo. You can give the agent this task without giving it any API key:

```text
Read shots.json. Each entry has an id, a start time, an end time and a request.
Check that each duration matches the timeline, is 3 to 45 whole seconds, and
that the 18 shots add up to 300 seconds without gaps. Report any mismatch.
Write one draft JSON body per shot, plus an edit list in numeric order.
Do not send requests, read credentials, install tools or overwrite any files.
For shot 10, show me the request and its estimated draft and completion costs.
After I put approved clips in finals/, check every file with ffprobe.
Report any missing audio, wrong duration or changed frame size before joining.
```

The file is an array. The agent should extract only the `request` object for each API call, keeping the shot number and timing local. A two-digit ID keeps the edit in order even when renders finish out of sequence. Here’s the [record for shot 10](/blog/how-to-make-anime-with-ai/10.json):

```json
{
  "id": "10",
  "title": "Hold the stare",
  "start": "02:26",
  "end": "02:38",
  "request": {
    "model": "atlascloud/kling-v4-5-preview",
    "seconds": 12,
    "prompt": "Hand-drawn anime fight, sharp ink shadows, expressive faces, clear screen direction. Keep the same two rivals throughout. No captions, logos, dialogue or music.\n0–3s: Above the clouds, keep both fighters tiny. They collide once. A white ring races outward. 3–7s: Hold the horizon. A broken district rises into the sky behind them. 7–9s: Rush toward the fighter on the right as the smile fades. 9–12s: Hold on the serious face. No cut, no zoom. Only wind in the fabric. Drop the impact sounds.",
    "draft": true,
    "size": "848x480"
  }
}
```

Review each request before you authorize a render. Save the returned job ID alongside its shot number. After a restart, poll that ID instead of resubmitting. Only finish the ID of the draft you watched, even if another take has the same duration and price.

## Render the same shot with the API

Use a [project API key](https://docs.llmgateway.io/learn/api-keys). Set `LLM_GATEWAY_API_KEY` in your shell without putting the value in a prompt, screen recording or source file. Run the blocks in order in the same Bash session. You’ll need curl, jq and, for the two frames, base64.

### 1. Prepare one draft

Save [10.json](/blog/how-to-make-anime-with-ai/10.json) in a new working directory. Start with the text-only request. Nothing is sent yet.

```bash
set -euo pipefail
base='https://api.llmgateway.io/v1/videos'
jq -e '.request' 10.json > 10-draft.json
```

**Optional: use both frames.** Save your wide shot as `first.jpg` and your close-up as `last.jpg` beside `10.json`. These commands add the JPEGs to the request as data URLs. You don’t need to host them anywhere. Skip this block for text-to-video.

```bash
base64 < first.jpg | tr -d '\r\n' > first.b64
base64 < last.jpg | tr -d '\r\n' > last.b64
jq -e --rawfile first first.b64 --rawfile last last.b64 '
  .request + {
    image: {image_url: ("data:image/jpeg;base64," + $first)},
    last_frame: {image_url: ("data:image/jpeg;base64," + $last)}
  }' 10.json > 10-draft.json
```

If you already host the images, you can supply public HTTPS URLs in the two `image_url` fields instead. Never put a project key in a media URL.

**Submit once.** This POST starts a paid 12-second draft. The command skips submission if an ID file already exists. If that file is empty, check your job history before doing anything else.

```bash
: "${LLM_GATEWAY_API_KEY:?Set your project API key first}"
if [[ ! -e 10-draft.id ]]; then
  curl -fsS "$base" \
    -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
    -H 'Content-Type: application/json' \
    --data-binary @10-draft.json | jq -er '.id' > 10-draft.id
fi
```

### 2. Wait for the result and download it

A successful submission gives you an ID. The following helper checks it up to 120 times, five seconds apart. If you reach that limit, run the helper again with the same ID. It never submits a new job.

```bash
get_clip() {
  local name="$1" id status i
  id=$(cat "$name.id") || return 1
  [[ "$id" =~ ^[a-zA-Z0-9_-]+$ ]] || return 1
  for ((i=0; i<120; i++)); do
    status=$(curl -fsS "$base/$id" \
      -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" |
      jq -er --arg id "$id" 'select(.id == $id) | .status') || return 1
    case "$status" in
      completed)
        curl -fsS "$base/$id/content" \
          -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
          --output "$name.mp4" || return 1
        printf '%s\n' "$id" > "$name.completed"
        return ;;
      queued|in_progress) sleep 5 ;;
      *) printf 'Stopped: %s\n' "$status" >&2; return 1 ;;
    esac
  done
  printf 'Still processing. Keep the job ID.\n' >&2
  return 1
}
get_clip 10-draft
```

### 3. Finish only the take you approve

Watch `10-draft.mp4` first. If you like it, send the same model and the **gateway draft ID** from the original project. Do not send the prompt, frames, duration or size again. This is a new, separately billed render.

```bash
jq -ne --arg id "$(cat 10-draft.id)" --arg ready "$(cat 10-draft.completed)" \
  'select($id != "" and $id == $ready) |
   {model:"atlascloud/kling-v4-5-preview",draft_id:$id}' > 10-finish.json
if [[ ! -e 10.id ]]; then
  curl -fsS "$base" \
    -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
    -H 'Content-Type: application/json' \
    --data-binary @10-finish.json | jq -er '.id' > 10.id
fi
get_clip 10
```

If a POST loses its response, check the job history before retrying. A second POST can create a second bill. The [video API reference](https://docs.llmgateway.io/features/video-generation) covers job states, downloads, callbacks and input limits.

## Join the shots and check the sound

Watch 09, 10 and 11 together. The fighters should leave the city in the same direction they enter the cloud layer. On the close-up, drop the impact sounds and leave a little wind. Bring back the metallic ping from the opening just before the next cut. A recurring sound can connect two shots even when the scenery changes completely. Use original or licensed audio.

For a first assembly, put the 18 approved MP4s in `finals/`. If their codecs, stream layouts, dimensions, time bases and frame rates match, you can join them without re-encoding:

```bash
for ((i = 1; i <= 18; i++)); do
  n=$(printf '%02d' "$i")
  test -s "finals/$n.mp4" || exit 1
  printf "file 'finals/%s.mp4'\n" "$n"
done > edit.ffconcat
ffmpeg -n -f concat -safe 1 -i edit.ffconcat -c copy -movflags +faststart film.mp4
ffprobe -v error -show_entries format=duration -of csv=p=0 film.mp4
```

If the clips don't match, normalize them to the same timeline in an editor before exporting. Review the joins with headphones. Check the final duration rather than assuming it equals the planned 300 seconds.

## Budget before you press Generate

[Atlas Cloud's draft rate](https://www.atlascloud.ai/models/kwaivgi/kling-v4.5-preview/image-to-video) is $0.06006 per second. [Finishing](https://www.atlascloud.ai/models/kwaivgi/kling-v4.5-preview/draft-complete) costs another $0.22386 per second. The direct 1080p rate is also $0.22386 per second.

| Planned footage          | 480p drafts | 1080p completions | Both passes |
| ------------------------ | ----------: | ----------------: | ----------: |
| 12-second transformation |       $0.72 |             $2.69 |       $3.41 |
| Five-minute film         |      $18.02 |            $67.16 |      $85.18 |

These are estimates at the published rates, rounded to cents. They assume one draft and one completion per second of finished footage, with no retakes. Drafting every shot costs more than going straight to 1080p if the first take always works. Drafts help when you need to try several versions of a tricky move.

- **[Open Video Studio](https://lounge.llmgateway.io/video?model=kling-v4-5-preview)**
- [Create an LLM Gateway account](/signup) and [read the API guide](https://docs.llmgateway.io/features/video-generation)
- Related: [How to generate AI videos with an API](/blog/generate-videos-api)
