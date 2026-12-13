# Per Capita Maps Studio

Private tool behind the YouTube channel **Per Capita Maps** (@PerCapitaMaps). It finds a
surprising fact in open data, writes and voices a Short about it, renders the map or chart,
checks it, and sends it to Telegram for approval. The policy pages for Google's OAuth screen
(`index.md`, `privacy.md`, `terms.md`) are served from this repo by GitHub Pages.

## How it fits together

```
n8n (schedules, YouTube credentials)          render-worker (this repo, worker/)
  WF1 Discover  05:00 UTC  ───────────────►  POST /discover      trend signals → angles → topics
  WF2 Produce   07:00, 15:00 UTC ─────────►  POST /produce       facts → script → voice → video → QA → Telegram
  WF3 Approved upload (after API audit) ◄──  you tap Approve in Telegram
  WF4 Instagram hourly ───────────────────►  POST /instagram/run
  WF5 Analyze   every 6 h, Sun 18:00 ─────►  /analytics/due, /analytics/snapshot, /report/weekly
  WF6 Comments  hourly at :40 ────────────►  POST /comments/youtube   new comments → checked reply → Telegram
  WF7 Delete replaced video, WF8 Reschedule moved Shorts  every 5 min, WF9 Link Shorts to long-form  every 10 min (auto-installed from n8n/workflows/auto/)
  WF0 Errors    any failure → Telegram
```

- **Numbers never come from the language model.** `worker/src/facts.ts` computes every
  figure from the World Bank or Our World in Data; the script, hooks and title may only use
  numbers that appear in those facts (`worker/src/validate.ts`), and a critic pass checks
  framing.
- **Voice:** Kokoro (Apache 2.0). **Check:** faster-whisper. **Video:** Remotion templates in
  `worker/remotion/` for the five formats (Map Reveal, Top 10 Countdown, Then vs Now,
  If the World Were 100 People, Guess the Country).
- **Datasets:** `worker/src/data/catalog.ts`. `migrate` verifies each one live (source exists,
  enough countries, license CC BY or more open) and disables any that fail.

## Server commands (run in `/opt/percapita`)

| What | Command |
| --- | --- |
| Start or update everything | `cd app && git pull && cd .. && docker compose up -d --build` |
| Self-update after each merge (once) | `sudo bash /opt/percapita/app/tools/autodeploy/install.sh`: every 5 min it pulls main, rebuilds when the worker is idle, and says so in Telegram. Workflows in `n8n/workflows/auto/` (WF7) install themselves too: imported with the live workflows' credentials, published, n8n restarted. Off: `sudo systemctl disable --now percapita-autodeploy.timer` |
| Create tables, load and check datasets | `docker compose run --rm migrate` |
| Queue the 10 launch concepts | `docker compose exec -T postgres psql -U percapita -d percapita < app/sql/seed_launch_concepts.sql` |
| One test video | `docker compose exec render-worker npm run test-render -- --concept cattle` |
| Voice samples | `docker compose exec render-worker npm run voice-test` |
| Long-form script only (no render) | `docker compose exec render-worker npm run longform -- --plan --theme money` (the map quiz; add `--classic` for the classic one) |
| Long-form thumbnail again | `docker compose exec render-worker npm run thumb -- --longform 1` |
| Re-check datasets | `docker compose exec render-worker npm run check-datasets` |
| Import n8n workflows | `docker compose exec n8n n8n import:workflow --separate --input=/import/workflows` |
| Worker logs | `docker compose logs -f render-worker` |

Settings live in `app/.env` on the server (never in git). See the launch checklist for every key.

## Argue-about slot and winner scan (from 28 Nov 2026)

Every other Short is an "argue-about" topic (`topics.source = 'hot'`, `worker/src/hot.ts`): a
question viewers already feel something about (their money, things they buy, their country against
a rival), with a statement-with-a-twist title and a last line asking where the viewer's country lands.
The other half are made as before and are the control; the Map Reveal opening test runs across both.
The first topics are in `worker/src/data/hot.ts`; the daily idea finder adds more, borrowing the
topics of map Shorts that are winning right now. Those come from a weekly scan (`worker/src/scan.ts`)
that ranks the last 14 days of map and country Shorts by views over their channel's usual views. The
scan needs a free YouTube Data API key from its own Google Cloud project (public search only, so the
audited upload project keeps only its approved calls): send `/ytkey KEY` in Telegram, or set
`YT_RESEARCH_KEY` in `app/.env`. Countdown is retired (`COUNTDOWN_ON=on` brings it back).

## Language model

Scripts, hooks, titles, the critic and the idea finder use a hosted model when a key is set, and
the VPS model (Ollama) only as the last resort. Add to `app/.env`:

```
GEMINI_API_KEY=your-key-from-aistudio.google.com
GROQ_API_KEY=your-key-from-console.groq.com   # optional backup
```

Order: `LLM_PROVIDERS` (default `gemini,groq,ollama`); a provider without a key is skipped, and
one that is down or out of quota passes to the next. When a model answers "busy" (503) or "too
many requests" (429) the worker asks once more after 3 s; a model still busy, or one that gives no
answer within 90 s, rests for 10 minutes and the next one is asked. Models: `GEMINI_MODEL` (a comma list, default
`gemini-3.8-flash,gemini-3.6-flash,gemini-3.5-flash-lite`, tried in order), `GROQ_MODEL` (default `openai/gpt-oss-120b`). The Telegram preview says which
model wrote each video. Embeddings (the duplicate-topic check) stay on Ollama. Only public data,
our own scripts and trend headlines go to these models, never YouTube API data.

## Studio page

An office you can open in the browser: a wall TV with the road to YPP and the qualifying date at
the current pace, a whiteboard of the next videos and why each was picked, an office floor
where the crew (Scout, Writer, Narrator, Editor, Checker, Publisher, Analyst) are small robots:
they walk to their desk when their step starts, carry the script, voice and video to the next
desk, wait at your inbox for your OK, and go for coffee when free, and monitors for video performance, earnings (locked until YPP) and the
experiment lab. It is served by the render worker at `/studio/` (no extra container, about one
database read every 30 seconds) and is read-only. Add `?demo` to the address to see it with
example numbers and a video moving through the office. The robots and furniture are three.js
models in `tools/office-art`, rendered to PNGs in `worker/studio/office/art` (see its README).

Setup on the server, once:

1. Add `STUDIO_DOMAIN=studio.percapitamaps.duckdns.org` to `/opt/percapita/.env`.
2. `docker compose exec caddy caddy hash-password` and type a password; copy the hash it prints.
3. Add this block to `/opt/percapita/Caddyfile`, with the hash pasted in:

   ```
   {$STUDIO_DOMAIN} {
     basic_auth {
       niko PASTE_THE_HASH_HERE
     }
     redir / /studio/
     handle /studio* {
       reverse_proxy render-worker:8080
     }
     handle {
       respond 404
     }
   }
   ```

   Only `/studio` is passed through, so the worker's other endpoints stay private.
4. Pull, rebuild and restart: `cd app && git pull && cd .. && docker compose up -d --build`, then
   re-import the workflows (WF5 now also fetches the channel totals for the wall TV).

## Per Capita Nation

`worker/src/nation/`: a country made of viewers. On the passport page (`worker/nation-site`, served
at `/nation/` and published at `NATION_DOMAIN`) a viewer types a name, picks a home country and gets
a citizen number. Every day at `NATION_SLOT` minus `NATION_LEAD_HOURS` (16:00 and 2 hours: 14:00 US
Eastern) the census counts the citizens and averages the World Bank figures of their home countries
(income per person on odd days, life expectancy on even days), ranks the nation among real
countries, and finds the smallest real country it hasn't passed yet. The script is written in code
from those numbers (no language model), voiced, captioned word by word from Whisper's timings, drawn
as a living island in the channel's map style (`remotion/nation/Nation.tsx`) and checked by QA. The
preview comes to Telegram and approves itself `NATION_AUTO_APPROVE_MINUTES` (60) before the slot
unless you press Reject; then WF3 uploads it like any Short (playlist `PLAYLIST_NATION`) and WF4
posts the Reel as soon as it is live (`NATION_IG_DELAY_HOURS`, default 0). The page also runs
votes, one question at a time in a fixed order (flag, capital, motto, animal, dish, sport;
`VOTES` in `census.ts`). Voting waits for villagers: it opens at `NATION_VOTE_FROM` (50) citizens,
and a question is decided at the first census where it has `NATION_VOTE_MIN` (20) votes, so it can
stay open for days. Until voting opens, the Short says "At 50 citizens, you vote on our flag". A
result is announced in that day's episode, and the flag colours appear on the island and the
passports. Episodes are jobs with format `NATION`, so
scorecards and analytics work as usual; they are left out of the format bandit and auto-tuning.

Citizens come from our own page, not from YouTube comments: the YouTube API policies don't allow
showing comment data publicly. Only the name and country are stored (privacy.md).

Setup on the server, once (all in one go, as root in `/opt/percapita`):

```
echo 'NATION_DOMAIN=nation.percapitamaps.duckdns.org' >> .env
echo 'NATION_START=2026-11-16' >> app/.env
cat >> Caddyfile <<'CADDY'

{$NATION_DOMAIN} {
  redir / /nation/
  handle /nation* {
    reverse_proxy render-worker:8080
  }
  handle {
    respond 404
  }
}
CADDY
cd app && git pull && cd .. && docker compose up -d --build
```

DuckDNS answers for every name under `percapitamaps.duckdns.org`, so the new address needs no DNS
change, and Caddy gets its certificate by itself. Only `/nation` is passed through. `NATION_START`
is Day 1; before it, the page already takes citizens (they join as founders) and the first vote.
YouTube and Instagram don't let a Short's text carry a clickable link, so the page goes in the
channel's links (YouTube Studio → Customisation → Basic info → Links) and the Instagram bio, once.

Telegram: `/nation` (citizens, vote, times), `/nation test` (a preview from the citizens so far,
never uploaded), `/nation make` (make today's episode again), `/nation remove <number>` (delete a
citizen; today's episode is made again without them).

## Telegram

Buttons on each preview: Approve, Reject, Hook 1–5. Commands: `/status`, `/produce [n]`,
`/link <job> <url>`, `/followup <job or url>`, `/tune [on|off|reset]`, `/opening`, `/longform [theme] [game|classic]`, `/nation`, `/help`.

## Weekly long-form video

`worker/src/longform/`: one 16:9 video a week on one theme (money, health, food, work, people,
energy, tech, nature; `themes.ts`). The theme is the one whose datasets earned the Shorts the most
views, skipping the last four themes used. Every line is written by code from the facts builder, so
no number can be made up. It comes in two styles:

- **Map quiz** (the default since Nov 2026; `game.ts`, `game-time.ts`, `remotion/Game.tsx`): about 9
  rounds of 35 to 45 seconds, one map each. A cold open teases the biggest surprises without naming an
  answer (America not in the top 5, "in 1960, 74 countries were under 50 years"), says how many
  countries are in the top ten on most maps, and gives the rules. Each round asks a question the
  viewer answers before a 4-second timer runs out: pick the #1 of three, then and now (how many
  countries are under a line today), how many are above a line, or higher or lower than a famous
  country. Then the answer lands with a "+1" for the viewer's score, the top five, the viewer's own
  country (US, UK, Canada, Australia, India, Germany), and one closing comparison. It ends on the
  country in the top ten on the most maps and "comment your score". Sound effects (tick, timer
  clock, riser and hit on each answer) are placed on the same frames as the picture. A map whose top
  value several countries share (100%) is left out: it has no #1 to guess.
- **Classic** (`plan.ts`, `remotion/Longform.tsx`): 8 to 10 maps, each counted down from #10 to the
  #1 in amber, with extra facts and an "every #1" recap.

If the map quiz fails, the same run makes the classic one instead and says so in Telegram, so the
weekly video still comes. `/longform [theme] [game|classic]` makes one now (the style word picks the
style for that one video); `LONGFORM_ROUNDS` sets the quiz's rounds (7 to 12, default 9) and
`LONGFORM_STYLE=classic` the default style. Both have chapters and a thumbnail (`Thumb.tsx`: the quiz
one asks "GET 9/9?" and shows no answer).

It runs by itself on Saturday from 21:00 (LOCAL_TZ) in the same work lane as the Shorts, takes about
an hour, and arrives in Telegram with the thumbnail, a link to watch it, and Approve/Reject. With
`YOUTUBE_API_UPLOADS=on`, Approve hands it to WF3 (job id `L<n>`), which uploads it scheduled for Sunday
11:00 US Eastern with title, description and chapters, tags, comment and thumbnail (`thumbnails.set`;
if YouTube refuses the thumbnail, Telegram says how to add it by hand), adds it to `PLAYLIST_LONGFORM`
if set, and reports back, which links it. When it goes public, WF9 (auto-installed) puts a line on top of
the description of each Short made from the same datasets: `▶ Longer video: "<title>" on @PerCapitaMaps
(Videos tab)`. The @mention is clickable on Shorts (plain URLs are not); a later long-form replaces the
line. Studio's "Related video" can't be used: it isn't in the YouTube Data API, and automating Studio
breaks YouTube's Terms. Telegram only speaks up if a Short couldn't be changed (`longform/links.ts`). With uploads off, Approve sends the steps to upload by
hand and `/link L1 <url>` records it. `LONGFORM_AUTO=off` in `app/.env` stops the weekly run. Files: `renders/longform-N.mp4`, a
download copy under `public/longform/` (deleted after 14 days; renders after 30).

**Its own scorecard** (`longform/score.ts`): WF5 measures each long-form as job `L<n>` at 72 hours,
7 days and 28 days after it goes public (the due list puts them first; n8n passes the id through
unchanged). Once a window has settled (3 days after it, as Analytics lags), it is scored silently:
still watching at 0:30 (target 60%), how much of the video an average view covers (target 30%), watch
hours, and the chapter that loses viewers fastest. Nothing goes to Telegram per video. No single video changes
anything: the Sunday report has a "Weekly long video" section, and once 3 quiz videos have 7-day
numbers it compares them with the classic ones. Only if the classic kept viewers clearly better (5
points on both numbers) does it offer a button, "Use the classic long-form", which switches the style.
Rows are in `longform_metrics`; the analysis export lists them under `longforms`.

## Automatic analysis

At 24 h, 72 h and 7 days after each upload, WF5 pulls the YouTube numbers and the retention curve,
the worker adds the Instagram Reel's insights, and `worker/src/scorecard.ts` scores the video:

- **Stages:** stayed (engaged ÷ views, the API's stand-in for "viewed vs swiped away"), watched
  (average % viewed), shares and subs per 1,000 engaged views; on Instagram skip rate, watch time
  and share rate. Bands follow the per-video metric targets doc until 10 videos have the same
  snapshot, then the channel's own bottom 20% / median / top 20%.
- **No Telegram message per snapshot** (since 19 Nov 2026): every scorecard said "nothing for you
  to do", so the verdict (Above our usual / Our usual / Below our usual / Too early), the drop point
  and the reasons are only saved: on the Studio wall, in `/videos` and in the weekly export that
  Claude's Sunday review reads. One video never changes the recipe, and nothing touches what a running
  test measures. Winners still get 2 follow-ups queued automatically (once per video); their previews
  come to Telegram as usual.
- **Sunday report** goes to Telegram only when there is a **Your move** (exact /link lines or a tap);
  a week with nothing to do stays silent. It holds **Your move**,
  **Done for you** and **Waiting on data**, then a channel call: the first funnel stage most
  measured videos fail (5+ videos with 300+ views), which either waits on the running test or says
  to forward the report to Claude for the code change.
- **Sunday auto-tuning** (`worker/src/tune.ts`): HOOK_TEST and LENGTH_TEST options that earn more
  engaged views get picked more often, at most 20 points a week, never under 10%. `/tune off`
  goes back to the plain rotation, `/tune reset` to even weights.
- **Map Reveal opening test** (from 2 Nov 2026, `worker/src/opening.ts`): every other Map Reveal
  opens on a famous country ranked 2nd to 15th ("America? Only 6th richest."), whose rank flies into
  a strip of slots #1 to #5 where #1 stays "?" until the reveal; the rest keep the classic opening.
  Topics without such a country, and rank strip videos moved to another hook, sit the test out.
  `/opening`, the weekly report and the Studio lab compare stayed at 72 h, and say "too early" until
  each opening has 5 measured videos; then a lead of 10 points decides, or, without one, whichever
  is ahead at 10 videos each. With a verdict the message carries a "Use … only" button that applies
  it (settings key `mr_opening`, no restart). `MR_OPENING=rank_strip` or `classic` in `.env` also
  gives every Map Reveal one opening. Try it with
  `docker compose exec render-worker npm run test-render -- --concept cattle --opening rank_strip`.
- **Weekly export for Claude** (`ANALYSIS_EXPORT=on`, `ANALYSIS_EXPORT_TOKEN` of 24+ random
  characters): writes `public/analysis/<token>.json`. Keep it off until the YouTube API audit is
  approved and `privacy.md` allows it.

Instagram insights need the `instagram_business_manage_insights` permission on the token; without
it the message says so and only YouTube is scored.

## Comment replies

Every hour WF6 reads the newest 100 comment threads on the channel (and all replies in busy
threads, such as the pinned comment) and hands them to the worker. For each comment nobody from
the channel has answered yet, Telegram gets one message: the comment, the one thing to do, and
the reply text to paste (tap the grey text to copy it, then "Open the comment"). At most 8 per
run (`COMMENTS_PER_RUN`), newest first; the rest come an hour later. Instagram comments come the
same way, from every Reel on the account in the last 30 days (also ones posted by hand). The token
needs `instagram_business_manage_comments`; while Instagram can't be read, Telegram says why and
gives the exact fix once a day, and one broken or deleted Reel never hides the others.

**Instagram token.** A token sent in Telegram with `/igtoken <token>` (or just pasted, it starts
with `IG`) is checked against the account, saved in Postgres settings `instagram_token` (it wins
over `INSTAGRAM_ACCESS_TOKEN` in app/.env and renews itself every 20 days) and the bot deletes the
message. When Meta kills the token (password change, security check: code 190), Reels are not
marked failed: they wait, Telegram gets the steps once a day, and once a working token is seen,
every Reel that failed in the last 7 days is retried. A Reel whose caption is already on the
account is marked posted instead of being posted twice.

- **Numbers only from the video's own data.** A comment that names countries ("what about
  Vietnam?", "as a German…", "I guessed Qatar") gets their rank and value from the same ranking
  the video showed, in Niko's format: opener, `Same World Bank data (2024): …`, highest first,
  then the US (or the world median) to compare, no final full stop. A country missing from the
  data gets "isn't in this 2024 data", never a guess. Try it on the server:
  `docker compose exec render-worker npm run comments-try -- wb_100_dollars "What about Vietnam?"`
- **Never volunteer the answer, never dodge it.** Every format except SCALE is a quiz, so a reply
  never names a top-3 country the viewer didn't name. A country the viewer names is always
  answered plainly with its real rank and value, even the winner: "China" under the wheat video
  gets "Spot on! Same Our World in Data data (2024): China is #1 of 120 at 140.1 million tonnes a
  year…". The model never sees the hidden top 3, and a model reply that names them or talks about
  "highest" is thrown away.
- **Slang and confusion.** Short forms are written out before anything reads the comment (fym,
  wdym = "what do you mean", idk, ngl, tbh…), so they are never taken for a name. "What do you
  mean by index points", "what is HDI" or "I'm so confused" get a plain explanation of what the
  number measures (fixed text per dataset in `MEANING`, or built from its title and unit).
- **Every question gets an answer.** A comment with two questions ("is it per capita or per
  country? and what does ONLY rank 10 mean?") gets one line for each, in the order asked: "per
  person, not per country or per area", what the rank strip opening ("America? Only 10th") was
  about with that country's real rank and value, and any named country's numbers. A question no
  rule can answer uses the model's checked reply, which is told to answer every question.
- **Replies to our replies are a conversation.** A comment posted under one of our replies (YouTube
  thread or Instagram reply) is marked "reply to our reply" in Telegram, and the model sees our
  earlier reply. It answers their actual point in a sentence or two ("ok, thanks, but 10th is still
  top of the pips!" gets "Very true! At 14.5 tonnes a person, the US is still more than 5 times the
  world median of 2.7 tonnes"), never "Thanks for watching!", the "Same ... data" line or five words
  in a row from our earlier reply. A plain "ok thanks" gets a heart. A new question or a country we
  didn't cover goes through the normal rules.
- **Critical or political comments** get "Fair point." and one neutral line on what the map
  counts, no rebuttal. Praise: "Heart it. No reply needed." Spam: remove it.
- **The model only sorts.** Gemini (Groq if Gemini is down; `COMMENT_LLM_PROVIDERS`, never the
  VPS model) labels each comment and may word a reply to a general question; a reply with any number
  that is not in the video's facts, an emoji or a promise of a future video is thrown away for a fixed
  one. Only the comment text (plus the video's own opening line and, for a follow-up, our earlier reply and their first comment) goes out, with @handles, links and emails masked, never the commenter's
  name or id (privacy.md). Both down: sorted by fixed rules. Rows in `comments` are deleted after 30 days.
- **Nothing is posted.** Replies stay manual until the YouTube API audit is approved.

## Licenses of what it uses

Remotion (free for individuals and teams up to 3), Kokoro-82M (Apache 2.0), faster-whisper (MIT),
Natural Earth via world-atlas (public domain), country-flag-icons (MIT), Inter (OFL).
Data: World Bank WDI (CC BY 4.0), Our World in Data (CC BY 4.0), with sources named in every video.
