# Privacy Policy — Kick Companion

Last updated: 8 December 2026

Kick Companion is a browser extension that improves watching streams on
kick.com. It has no account, no developer server, no analytics, no tracking
and no ads. This policy explains what data the extension handles and where
it goes.

## Data stored on your device only

Your settings (filters, highlights, chat tools, saved options) and the last
chat summary for each channel you visited (up to 5 channels) are stored in
your browser's extension storage. They stay on your device and are never
sent to the developer. Exporting your settings leaves out secrets (see
below).

## Data sent elsewhere — only when you use those features

**Chat summary (AI).** If you turn on the chat summary and enter your own
Google Gemini API key, the visible chat messages from the last 5 minutes
(up to 250 messages) are sent to Google's Gemini API
(`generativelanguage.googleapis.com`) so it can write a 2–3 sentence summary
of the mood and topics. Without a key, the summary is written locally on
your device and nothing is sent anywhere. Your API key is stored only in
your browser profile and is never included in exported settings or in
diagnostic reports.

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

## What is never collected

The extension does not collect, sell or share personal information. It
does not track what you watch, does not fingerprint your browser, and sends
nothing to the developer — there is no developer server to send it to.

## Changes

If this policy changes, the updated version will ship with the extension.
Questions can be sent to the developer through the support link on the
Firefox Add-ons listing.
