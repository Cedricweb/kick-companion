# Kick Companion — Kick and Twitch chat in one feed

Kick chat and Twitch chat in one feed — unified 7TV, BTTV and FFZ emotes,
live AI chat summaries, tap-to-translate, and a cleaner Kick player. Free.

A Firefox extension for [kick.com](https://kick.com). Get it from
Firefox Add-ons (link coming soon — the listing is being prepared).

It works for any channel. If a streamer is live on both Kick and Twitch,
both chats show up together in one feed.

## What it does

- **Combined Kick + Twitch chat.** Both chats in a single feed, ordered by
  true message time, with a latency indicator. A small Twitch logo is the
  only thing marking Twitch rows.
- **Unified emotes.** 7TV, BTTV and FFZ emotes work across both chats, capped
  to a sane size — including Kick's own built-in emotes.
- **Chat summary.** A pinned 2–3 sentence recap of the mood and topics
  every 5 minutes. AI-powered with a free Gemini key, or local with no
  setup. It still shows the last session's recap while the stream is
  offline.
- **Tap-to-translate.** Tap any message to translate it to English, tap
  again for the original. Only the messages you tap are sent.
- **First-time chatter highlights** on Twitch, plus moderation and event
  rows for timeouts, bans, deletions, subs, gifts and raids.
- **Emote combos.** When 10 people send the same emote in 2 seconds, a combo
  badge pops up — and when it ends, the result stays in the feed as one row.
- **A cleaner player** with stall recovery, clutter hiding,
  font scaling and combo detection.
- **Built-in diagnostics**, so you can see exactly what's working and
  what isn't.

## Setup

Install the extension, open any Kick channel, and click the **K** button to
open the settings panel. Combined chat is off by default — turn it on in
the panel or in Options.

**AI chat summary (optional):** get a free Gemini API key from
[Google AI Studio](https://aistudio.google.com/) (no card needed) and paste
it in Options. Without a key, the summary is written locally on your
device.

## Privacy

Your chats stay yours. Chat text only goes to Google (Gemini summary, and
only with a key you set) or to MyMemory (translation, and only for messages
you tap). The extension connects to Twitch chat anonymously for the combined
feed — no Twitch account needed. No analytics, no tracking, no ads, no
account. See [PRIVACY.md](PRIVACY.md) for the full policy.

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

## Screenshots

*(Add 5–6 screenshots here before sharing: the combined feed, the summary
bar, a translation, the diagnostics panel, the K panel.)*

## License

MIT — see [LICENSE](LICENSE).
