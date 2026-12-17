# Kick Companion — Kick and Twitch chat in one feed

Merge Kick chat and Twitch chat into one feed on kick.com, with 7TV, BTTV and FFZ emotes, chat summaries (AI optional), tap-to-translate, mention sounds and a cleaner Kick player. Free, no account required.

A browser extension for [Kick](https://kick.com). If a streamer is live on both Kick and Twitch, both chats show up together in one feed.

## Get it

- **Chrome:** [Chrome Web Store](https://chromewebstore.google.com/detail/kick-companion/faoedjbbfalfepcdpiljcgimkkhohfna)
- **Firefox:** [Firefox Addons](https://addons.mozilla.org/en-US/firefox/addon/kick-companion/)

**Supported browsers**
- Firefox desktop 140+
- Firefox Android 142+
- Chrome 109+

Edge, Opera and Brave are Chromium-based and may work with the Chrome version, but they haven't been tested.

## What it does

- **Combined chat.** Both chats appear in a single feed, ordered by true message time, with a latency indicator and a combined viewer count. Each row is marked with a small logo only — a Twitch logo on Twitch rows and a small green K on Kick rows.
- **Unified emotes.** 7TV, BTTV, and FFZ emotes work across both chats, capped to a sensible size — including Kick's own built-in emotes. One limit: a Kick emote in a Twitch row only shows as an image once it has been seen in Kick chat this session.
- **Chat summary. (off by default)** A pinned 3–6 sentence recap of the mood, topics, and repeated questions. It refreshes every 2 minutes, during chat spikes, and on demand, with a Copy button. It is AI-powered with a free Gemini key, or local with no setup. Usernames are stripped before chat is sent to Gemini. If Gemini is temporarily unavailable, it shows a local summary without replacing the last saved recap. It identifies real topics, displays the top emote as an actual emote, highlights the question chat keeps repeating, and varies the wording between summaries. The last session's recap remains visible while the stream is offline.
- **Tap-to-translate.** Tap any message to translate it to English; tap again to show the original. Only messages you tap are sent for translation. Translation uses the free MyMemory service, which has a daily limit.
- **Compact chat and hard pause.** Compact mode shrinks the feed for fast chat. Scrolling up freezes the feed where you are — new messages are held back instead of pushing you around — and a "Paused — ↓ Resume (N new)" pill takes you back to the latest messages. Scrolling to the bottom does not resume on its own; use the pill, the L key, or the Live button in the K panel.
- **Built for fast chat.** The feed is designed to keep working when chat is moving quickly. If something goes wrong, it attempts to recover instead of going blank.
- **Moderation log.** Timeouts, bans, and deleted messages have their own log — open it with the ⚖ button in the feed — so they don't clutter regular chat. Entries show deleted messages with their emotes; timeouts include the user's recent messages for context. You can search by username or filter by deletes, timeouts, and bans. It keeps the last 150 entries for the current session. It is on by default and can be turned off in Settings. Messages that were already deleted before the feed loaded may stay in chat with a deleted mark instead of moving to the log.
- **First-time chatter highlights** on Twitch, plus event rows for subscriptions, gifts, and raids. Hype trains, polls, and predictions are not available through anonymous Twitch chat, so they don't appear.
- **Emote combos (experimental, off by default).** When 10 people send the same emote within 2 seconds, a combo badge appears. When it ends, the result stays in the feed as one row.
- **Repeated messages fold into one row.** When lots of people paste the same emote or copypasta, it appears once with a count (for example, `KEKW × 400`) instead of filling the feed with hundreds of rows. It is on by default and can be turned off in Settings.
- **Mention highlights and sounds.** Messages that mention you are highlighted, with a mention history of the last 100 mentions, kept for 7 days on your device. Mention sounds are off by default; turn them on to choose from six built-in notification sounds or upload your own (up to 1 MB), with a volume control and mute. Keywords match whole words only, and sounds stay quiet while you're viewing chat unless you turn that on.
- **A cleaner player** with Live catch-up (stays near live and restarts a frozen stream), clutter hiding and font scaling.
- **Built-in diagnostics.** Use the ⓘ button in the feed to see what's working and what isn't.
- **Safer backups and resets.** Exports include the extension version, date and your uploaded mention sounds. Older backups can still be imported; you see a preview of the actual values before applying, and you can undo an import. Resets ask first and can be undone. Your Gemini key is never included in a backup and is never reset.

## Setup

1. Install the extension in Firefox or Chrome.
2. Open any Kick channel.
3. Click the **K** button in the top navigation to open the settings panel.
4. Combined chat is off by default. Turn it on in the K panel or in Options.

**Optional AI chat summary:** Get a free Gemini API key from [Google AI Studio](https://aistudio.google.com/) (no payment card needed) and paste it into Options. Without a key, the summary is generated locally on your device.

## FAQ

### Can I see Twitch chat while watching Kick?

Yes — that's the point. Turn on combined chat in the K panel, and Twitch chat appears in the same feed as Kick chat, ordered by true message time.

### Does it work with 7TV, BTTV, and FFZ?

Yes. All three emote services work in both chats, alongside Kick's built-in emotes. A Kick emote in a Twitch row only shows as an image once it has been seen in Kick chat this session.

### Do I need a Twitch account?

No. Kick Companion connects to Twitch chat anonymously, so you don't need to log in.

### Does it work for any streamer?

Yes, for any Kick channel. If the streamer uses the same name on Twitch, it should be detected automatically. If they use different names — for example, Kick `asmongold` and Twitch `zackrawrr` you can configure that mapping in Options.

### Is the AI summary optional?

Yes. It is off by default. Add a free Gemini API key to use AI summaries; without one, summaries are generated locally on your device. Usernames are stripped before chat is sent to Gemini.

### Does it work on mobile?

Firefox for Android is supported. Chrome on Android does not support desktop-style extensions, and Safari on iPhone is not supported.

### Does Kick Companion work on Edge, Brave or Opera?

They are Chromium-based and may work with the Chrome version, but keep in mind that they haven't been tested.

### Does it work with Kick's own emotes?

Yes. Kick's built-in emotes show alongside 7TV, BTTV and FFZ emotes in the combined feed.

## Reporting a bug

A diagnostics report is the fastest way to help track down a problem:

1. Go to the Kick channel where it happened.
2. Click the **ⓘ** button in the status line under the combined chat feed.
3. Click **Copy** in the diagnostics panel.
4. [Open a new GitHub issue](https://github.com/Cedricweb/kick-companion/issues/new), paste the report, and add one sentence describing what you were doing — for example: “I scrolled up in the chat and the feed went blank.”

Nothing is sent automatically; you choose what to paste. The report includes your browser version, the channel, and which parts of the extension are working. Your Gemini API key is never included; it is only represented as “(set, hidden)”.

## Screenshots

![Kick and Twitch chat combined in one feed](screenshots/combined_chat.png)

![Live chat summary](screenshots/summary.png)

![Tap-to-translate a chat message](screenshots/translate.png)

![Settings panel](screenshots/settings.png)

## Privacy

Your chats stay yours. Chat text is sent to Google (for Gemini summaries, with usernames stripped, and only if you configure a key) or to MyMemory (for translation, and only for messages you tap). The extension connects to Twitch chat anonymously for the combined feed — no Twitch account is needed.

Mention history (the last 100 mentions, kept for 7 days) and your settings are stored on your device. Mention-sound preferences sync through your browser's own sync (Firefox Sync or Chrome sync) if you use it, and uploaded mention sounds are included in backups you export yourself.

There are no analytics, tracking, ads, or accounts. See [PRIVACY.md](PRIVACY.md) for the full policy.

Kick Companion is not affiliated with, endorsed by, or sponsored by Kick or Twitch.

## License

MIT — see [LICENSE](LICENSE).
