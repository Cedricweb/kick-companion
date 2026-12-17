# Privacy Policy — Kick Companion

Last updated: 14 December 2026

Kick Companion is a browser extension that improves watching streams on
kick.com. It has no account, no developer server, no analytics, no tracking
and no ads. This policy explains what data the extension handles and where
it goes.

Kick Companion is not affiliated with, endorsed by, or sponsored by Kick or Twitch.

## Data stored on your device only

Your settings (filters, highlights, chat tools, saved options), the last
chat summary for each channel you visited (up to 5 channels), and your mention
history are stored in your browser's extension storage. Mention history can
contain chat message text and is limited to the latest 100 entries from the
last 7 days. It is shared across channels so it survives reloads and channel
changes. You can clear it from the Mentions tab. This data stays on your device
and is never sent to the developer. Exporting your settings leaves out secrets (see
below).

Your mention sound preferences (chosen sound, volume, mute, play-while-viewing)
are also saved to Chrome sync, if you use it, so they follow your Chrome
profile to your other devices. Uploaded sound files are stored
only on your device and in backup files you export.

## Data sent elsewhere — only when you use those features

**Chat summary (AI).** If you turn on the chat summary and enter your own
Google Gemini API key, the visible chat messages from the last 2 minutes
(up to 250 messages) are sent to Google's Gemini API
(`generativelanguage.googleapis.com`) so it can write a 4–5 sentence summary
of the mood and topics. The model is the one you pick in settings: Fast is
`gemini-3.5-flash-lite` (the default) and Smart is `gemini-3.8-flash`. The
chat text sent to Gemini is processed by Google under Google's API terms.
Without a key, the summary is written locally on
your device and nothing is sent anywhere. Your API key is stored only in
your browser profile and is never included in exported settings or in
diagnostic reports.

**Your Kick account.** To show your own Kick name for @mention highlights,
the extension reads your signed-in Kick account (`GET /api/v1/user` on
kick.com) using the Kick login you already have in your browser. To show
the channel you are watching, it also reads that channel's public info
(`GET /api/v2/channels/<channel>` on kick.com), such as whether it is live,
its title and its category. Both requests go to kick.com only, use your
existing Kick login, and send nothing to the developer.

**Diagnostics report.** The in-extension diagnostics panel can show a report
(chat and connection counts, latency, emote counts and a settings summary)
with a Copy button. That report is only made when you open the panel and ask
for it — it is never sent anywhere automatically — and your Gemini key, if
set, is shown in it only as "(set, hidden)", never in full.

**Translation.** If you tap a message to translate it, that message's text
is sent to MyMemory (`api.mymemory.translated.net`), a free translation
service, which returns the English translation. No key or account is used,
and only the messages you tap are sent — nothing is translated
automatically.

**Twitch chat, badges and emotes.** To show Twitch chat next to Kick chat,
the extension connects anonymously to Twitch chat
(`irc-ws.chat.twitch.tv`) and fetches public badges and emotes from Twitch,
7TV, BTTV and FFZ. No Twitch account or login is used, and no personal
information is sent.

**Combined viewer count.** While combined chat is on and you are on a channel
page, the extension asks Twitch (`gql.twitch.tv`) about every 30 seconds how
many people are watching the matching Twitch channel, and reads Kick's public
channel info from kick.com. No Twitch account or login is used.

**Welcome page.** The example chat on the welcome page loads a few public
emotes from 7TV, BTTV and FFZ when the page is open. No account or personal
information is sent; those services see an ordinary web request.

## What is never collected

The extension does not collect, sell or share personal information. It
does not track what you watch, does not fingerprint your browser, and sends
nothing to the developer — there is no developer server to send it to.

## Changes

If this policy changes, the updated version will ship with the extension.
Questions can be sent to the developer through the support link on the
Chrome Web Store listing.
