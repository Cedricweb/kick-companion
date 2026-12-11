# Kick Companion — Kick and Twitch chat in one feed

Kick chat and Twitch chat in one feed — unified 7TV, BTTV and FFZ emotes,
live AI chat summaries, tap-to-translate, and a cleaner Kick player. Free.

A browser extension for [kick.com](https://kick.com). If a streamer is live
on both Kick and Twitch, both chats show up together in one feed.

## Get it

- **Chrome:** [Chrome Web Store](https://chromewebstore.google.com/detail/kick-companion/faoedjbbfalfepcdpiljcgimkkhohfna)

- **Firefox:** awaiting review on Mozilla Add-ons — the listing isn't live yet.

Works on Firefox desktop (140+), Firefox Android (142+), and Chrome (109+).
It does not currently run on Edge, Opera or Brave.

## What it does

- **Combined Kick + Twitch chat.** Both chats in a single feed, ordered by
  true message time, with a latency indicator. Each row is marked with a
  small logo only — a Twitch logo on Twitch rows, a small green K on Kick
  rows.
- **Unified emotes.** 7TV, BTTV and FFZ emotes work across both chats, capped
  to a sane size — including Kick's own built-in emotes.
- **Chat summary.** A pinned 3–6 sentence recap of the mood, topics and
  repeated questions, refreshed every 2 minutes, on chat spikes, and on
  demand, with a Copy button. AI-powered with a free Gemini key, or local
  with no setup. If Gemini is temporarily unavailable, it shows a local
  summary without replacing the last saved recap. It picks out real topics,
  shows the top emote as an actual emote, bolds the question chat keeps
  repeating, and reads the mood better — and each summary reads a bit
  differently. It still shows
  the last session's recap while the stream is offline.
- **Tap-to-translate.** Tap any message to translate it to English, tap
  again for the original. Only the messages you tap are sent.
- **Compact chat and scroll-up pause.** Compact mode shrinks the feed for
  fast chat; scrolling up pauses the feed and the pill takes you back to
  the latest messages.
- **Built for fast chat.** The feed is made to keep working when chat is
  really fast — if something goes wrong, it recovers on its own instead
  of going blank.
- **Moderation log.** Timeouts, bans and deleted messages now live in
  their own log — tap the ⚖ button in the feed — instead of cluttering
  the chat, so the feed stays clean chat only. Each entry shows the
  deleted message with its emotes, timeouts show the user's recent
  messages for context, and you can search by username or filter by
  deletes, timeouts and bans. On by default — turn it off in Settings.
- **First-time chatter highlights** on Twitch, plus event rows for subs,
  gifts and raids.
- **Emote combos.** When 10 people send the same emote in 2 seconds, a combo
  badge pops up — and when it ends, the result stays in the feed as one row.
- **Repeated messages fold into one row.** When lots of people paste the
  same emote or copypasta, it shows once with a count (like KEKW × 400)
  instead of hundreds of rows. On by default — turn it off in Settings.
- **A cleaner player** with stall recovery, catch-up, clutter hiding and
  font scaling.
- **Built-in diagnostics** (the ⓘ button in the feed), so you can see
  exactly what's working and what isn't.
- **Safer backups.** Exports are stamped with the version and date, old
  backups still import, you see a preview before applying, and you can
  undo an import. Your Gemini key is never in a backup.

## Setup

Install the extension on firefox or chrome, open any Kick channel, and click the **K** button in
the top navigation to open the settings panel. Combined chat is off by
default — turn it on in the panel or in Options.

**AI chat summary (optional):** get a free Gemini API key from
[Google AI Studio](https://aistudio.google.com/) (no card needed) and paste
it in Options. Without a key, the summary is written locally on your
device.


## FAQ

**Can I see Twitch chat while watching Kick?**

Yes — that's the whole point. Turn it on in the K panel and Twitch chat
shows up in the same feed as Kick chat, in true message-time order.

**Does it work with 7TV, BTTV and FFZ?**

Yes, all three. Their emotes work in both chats, including Kick's own
built-in ones.

**Do I need a Twitch account?**

No. It connects to Twitch chat anonymously, so there's nothing to log
into.

**Does it work for any streamer?**

Yes, any Kick channel. Same name on Twitch and it just works. Different
name — like Kick asmongold and Twitch zackrawrr — and you can set that
mapping in Options.

**Is the AI summary optional?**

Yes, it's off by default. Add a free Gemini key and it uses AI; without
one, the summary is written locally on your device and nothing leaves it.

**Does it work on mobile?**

On Firefox for Android, yes. Chrome on Android doesn't support extensions,
and neither does Safari on iPhone.

## Reporting a bug

Found something broken? A diagnostics report is the fastest way to get
it fixed:

1. **Go to the channel** where it happened.
2. **Click the ⓘ button** in the status line under the combined chat feed.
3. **Click Copy** in the diagnostics panel.
4. **Open a [new issue](https://github.com/Cedricweb/kick-companion/issues/new)**,
   paste the report, and add one sentence about what you were doing —
   for example: "scrolled up in xqc's chat and the feed went blank".

Nothing is sent automatically — you choose what to paste. The report
includes your browser version, the channel, and which parts of the
extension are working. Your Gemini API key is never included; it only
ever shows as "(set, hidden)".

## Screenshots

![Combined Kick and Twitch chat](screenshots/combined_chat.png)
![Live chat summary](screenshots/summary.png)
![Tap-to-translate](screenshots/translate.png)
![Settings](screenshots/settings.png)



## Privacy

Your chats stay yours. Chat text only goes to Google (Gemini summary, and
only with a key you set) or to MyMemory (translation, and only for messages
you tap). The extension connects to Twitch chat anonymously for the combined
feed — no Twitch account needed. No analytics, no tracking, no ads, no
account. See [PRIVACY.md](PRIVACY.md) for the full policy.

Kick Companion is not affiliated with, endorsed by, or sponsored by Kick
or Twitch.


## License

MIT — see [LICENSE](LICENSE).
