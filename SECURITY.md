# Security Policy

## Supported Versions

Only the latest release is supported with security fixes.

| Version | Supported          |
| ------- | ------------------ |
| 1.1.x   | :white_check_mark: |
| < 1.1.0 | :x:                |

If you are on an older version, please update to the latest release first and check whether the issue still exists.

## Reporting a Vulnerability

**Please do not open a public GitHub issue for a security vulnerability.** Public issues can be seen by anyone, including people who could exploit the problem before it is fixed.

Report it privately instead, using GitHub's private vulnerability reporting:

1. Go to the **Security** tab of this repository.
2. Click **Report a vulnerability**.
3. Fill in the form with as much detail as you can. That creates a private Security Advisory that only you and the maintainers can see.

If private vulnerability reporting is not available for some reason, open a normal issue with no details and just say you have a security report to share privately, and you will be told how to send it.

**Do not include secrets in your report.** Do not paste your Gemini API key, or anyone else's, in the report, an issue, or a screenshot. If a key was exposed as part of reproducing an issue, revoke it first.

## What to Include

- The Kick Companion version and browser (for example, 1.1.0 on Firefox 140 / Chrome 159)
- What you did, step by step, to reproduce the issue
- What you expected to happen, and what actually happened
- The impact: what an attacker could do with it (for example, run code in the Kick page, read another user's data, or exfiltrate a stored API key)
- A proof of concept, screenshot, or console output, if you have one — with any keys or personal data removed

## Scope

In scope for this project:

- The extension code in this repository: `content.js`, `background.js`, `options.js`, `defaults.js`, and `twitch-merged.js` (Chrome)
- Cross-site scripting or code execution through chat messages, usernames, emote names/URLs, or badge data rendered by the extension
- Leakage of a user's Gemini API key, or of chat text, to a third party other than the service the user explicitly asked for (Gemini for summaries, MyMemory for tapped translations)
- Abuse of the extension's permissions (`storage`, host permissions for Kick, Twitch, 7TV, BTTV, FFZ, Gemini, and MyMemory)
- Bypass of the extension's own safeguards, for example the masking of the API key in diagnostics reports

Out of scope:

- Vulnerabilities in Kick, Twitch, 7TV, BTTV, FFZ, Google Gemini, or MyMemory themselves — please report those to the relevant service
- Social engineering, phishing, or physical access to a user's computer
- Issues that require the user to install a malicious extension or paste malicious code themselves
- Missing best practices with no demonstrable impact

## What Happens Next

- Your report will be acknowledged as soon as possible, usually within a few days.
- The issue will be investigated, and a fix will be prepared in private.
- You will be told when a fixed version is released. Please do not disclose the vulnerability publicly until then, so users have time to update.

## No Bug Bounty

There is no paid bug bounty for this project. This is a small, free, open-source extension maintained by one person. Reports are appreciated and will be taken seriously, but there is no monetary reward.
