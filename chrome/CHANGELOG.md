# Kick Companion 1.1.0

- **Chrome build.** Same 1.1.0 features rebuilt for Manifest V3 (Chrome / Edge / Opera / Brave): the Twitch IRC connection now runs in the Kick tab instead of the background, so it survives the service worker sleeping.

- **Emote combo.** A combo now needs 10 different people sending the same emote within 2 seconds (was 7), and when it ends, one row stays in the combined feed with the emote, its name and the final count.
- **Removed:** Focus chat and message timestamps — they didn't work reliably.

# Kick Companion 1.0.0

First public release.

- **Combined Twitch + Kick chat.** One shared feed for both chats, in true message-time order, with a latency indicator. Twitch rows are marked with a Twitch logo only. 7TV, BTTV and FFZ emotes are unified across both chats at a capped size, including Kick's own built-in emotes, and Kick emotes seen this session also resolve in Twitch rows.
- **Chat summary.** A pinned 2–3 sentence recap of the mood and topics every 5 minutes — AI with a free Gemini key, or written locally with no setup. The last summary per channel is saved, so it still shows a recap while the stream is offline.
- **Tap to translate.** Tap a message in the combined feed to translate it to English, tap again for the original. Only messages you tap are sent (to MyMemory, free, no key needed).
- **First-time chatter highlights (Twitch only)** with a green edge, plus moderation and event rows for timeouts, bans, deletions, subs, gifts and raids.
- **Diagnostics.** A built-in diagnostics panel and self-check report, so problems can be located and fixed.
- **This release:** Discord notifications removed (the feature was unused); chat filters no longer hide bot commands or bot messages by default, so new users see the whole chat; a first-run welcome page explains the K button, combined chat, summary and translation; the quick-settings (K) panel uses a Kick-green theme instead of the old orange one. The data-collection declaration now lists the optional transmissions (chat messages for the summary/translation, and the Gemini API key) instead of claiming none; the translate hint also fires on common Latin-script words (Spanish, French, German, Dutch, Portuguese, Italian) so unaccented messages get a hint too; stale developer notes removed.
