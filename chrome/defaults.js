/* Shared by the content script and the options page. */
const KVX_DEFAULTS = {
  filters: {
    enabled: true,
    mutedWords: [],
    mutedUsers: [],
    hideCommands: false,
    hideBots: false,
    botNames: ['nightbot', 'botrix', 'kickbot', 'moobot', 'streamelements', 'sery_bot'],
    hideLinks: false
  },
  highlights: {
    enabled: true,
    myName: '',
    mentions: true,
    mods: true,
    vips: true,
    subs: false,
    streamer: true,
    keywords: [],
    sound: false, // (1.2.7) mention sound off by default: no surprise audio for new users; turn on in Options or the K panel
    soundId: 'spark',
    soundVolume: 50,
    soundWhileActive: false,
    users: [],
    newChatters: false
  },
  chat: {
    fontScale: 100,
    compact: false,
    userLog: true,
    combinedTwitchChat: false,
    twitchChannels: [],
    twitchEvents: true,
    twitchColorblind: false,
    collapseRepeats: true, // (1.2.1) collapse identical messages (5+ in 10s) into one row with a count
    moderationLog: true // (1.2.3) deletes/timeouts/bans leave the feed and are logged in the moderation modal
  },
  combo: {
    enabled: false // (1.2.5) off by default: the combo badge is the heaviest feature in very fast chat; turn on in Options
  },
  deletedMessages: {
    enabled: true,
    showAI: true,
    showModerators: true,
    showUnknown: true
  },
  clutter: {
    hideRecommended: true,
    customSelectors: []
  },
  ui: {
    showButton: true,
    showStats: false,
    hotkeys: true,
    toasts: true
  },
  diagnostics: {
    advanced: false
  },
  summary: {
    enabled: false,
    geminiKey: '',
    model: 'fast' // (1.2.0) Fast = gemini-3.5-flash-lite (default); Smart = gemini-3.8-flash
  },
  translate: {
    enabled: true,
    target: 'en'
  },
  player: {
    catchup: true, // (1.2.6) 'Live catch-up' also covers restarting a frozen stream (the old stallRecovery setting was merged into it)
    maxBuffer: 6,
    hardSeek: 20,
    toolbar: true
  }
};

function kvxMerge(base, over) {
  if (Array.isArray(base)) return Array.isArray(over) ? over.slice() : base.slice();
  if (base && typeof base === 'object') {
    const out = {};
    for (const k of Object.keys(base)) {
      out[k] = kvxMerge(base[k], over && typeof over === 'object' ? over[k] : undefined);
    }
    return out;
  }
  return typeof over === typeof base ? over : base;
}
