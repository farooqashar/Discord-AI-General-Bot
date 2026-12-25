// Slash command definitions. The Worker registers these with Discord
// automatically whenever you save the Interactions Endpoint URL.
// Option types: 3 = text, 4 = whole number, 6 = user, 7 = channel.

const DEFINITIONS = [
  {
    name: "ask",
    description: "Ask anything",
    options: [
      {
        type: 3,
        name: "question",
        description: "What do you want to know?",
        required: true,
        max_length: 1500,
      },
      {
        type: 7,
        name: "channel",
        description: "Use this channel's recent chat as context (defaults to this one)",
        channel_types: [0, 5, 11],
      },
    ],
  },
  {
    name: "tldr",
    description: "Summarize a channel's recent chat, or what one person has been saying",
    options: [
      {
        type: 6,
        name: "user",
        description: "Only summarize this person's messages",
      },
      {
        type: 4,
        name: "messages",
        description: "How many messages to summarize (2–100, default 50)",
        min_value: 2,
        max_value: 100,
      },
      {
        type: 7,
        name: "channel",
        description: "Which channel to summarize (defaults to this one)",
        channel_types: [0, 5, 11],
      },
    ],
  },
  {
    name: "event",
    description: "Create a server event from a plain-English description",
    default_member_permissions: String(1n << 44n), // create events (Discord requires every bit listed, so just this one)
    options: [
      {
        type: 3,
        name: "details",
        description: 'e.g. "board game night Saturday 8pm at my place"',
        required: true,
        max_length: 500,
      },
    ],
  },
  {
    name: "remind",
    description: "Post a reminder in this channel later",
    options: [
      {
        type: 3,
        name: "reminder",
        description: 'e.g. "tomorrow at 6pm to book the restaurant"',
        required: true,
        max_length: 500,
      },
    ],
  },
  {
    name: "research",
    description: "Research a question on the web and post a report in a thread",
    options: [
      {
        type: 3,
        name: "question",
        description: "What should I research?",
        required: true,
        max_length: 500,
      },
    ],
  },
  {
    name: "eli5",
    description: "Explain anything like I'm five",
    options: [
      { type: 3, name: "topic", description: "What should I explain?", required: true, max_length: 500 },
    ],
  },
  {
    name: "decide",
    description: "Can't choose? Let the bot pick for you",
    options: [
      {
        type: 3,
        name: "options",
        description: 'Separated by commas, e.g. "pizza, sushi, tacos"',
        required: true,
        max_length: 500,
      },
    ],
  },
  {
    name: "trivia",
    description: "Get a multiple-choice trivia question",
    options: [
      { type: 3, name: "topic", description: "Optional topic, e.g. movies, NYC, space", max_length: 100 },
    ],
  },
  {
    name: "food",
    description: "Get restaurant ideas for what you're craving",
    options: [
      { type: 3, name: "craving", description: 'e.g. "late-night ramen", "brunch"', required: true, max_length: 200 },
      { type: 3, name: "area", description: "Where? Leave blank to use the place in your craving, or New York City", max_length: 100 },
    ],
  },
  {
    name: "summarize",
    description: "Get a quick TL;DR of a web page or article",
    options: [
      { type: 3, name: "link", description: "The URL to summarize", required: true, max_length: 250 },
    ],
  },
  {
    name: "vibe-check",
    description: "Read the mood and personality of a channel from its history",
    options: [
      {
        type: 7,
        name: "channel",
        description: "Which channel? Defaults to this one",
        channel_types: [0, 5, 11],
      },
      {
        type: 4,
        name: "messages",
        description: "How many recent messages to read (10–500, default 200)",
        min_value: 10,
        max_value: 500,
      },
    ],
  },
  {
    name: "weather",
    description: "Current weather and the next few days",
    options: [
      { type: 3, name: "place", description: 'A city, like "Boston" or "Huntington, NY" (defaults to New York)', max_length: 100 },
    ],
  },
  {
    name: "stats",
    description: "Who talks most, when, and about what, server-wide or in one channel",
    options: [
      {
        type: 7,
        name: "channel",
        description: "Just this channel (leave blank for the whole server)",
        channel_types: [0, 5, 11],
      },
      { type: 4, name: "days", description: "How far back to look (1–30, default 7)", min_value: 1, max_value: 30 },
    ],
  },
  {
    name: "digest",
    description: "A short daily digest posted to a channel",
    options: [
      {
        type: 1,
        name: "setup",
        description: "Post a daily digest in a channel (needs Manage Channels)",
        options: [
          { type: 3, name: "topics", description: 'What to cover, e.g. "NYC events, AI news, weather"', required: true, max_length: 200 },
          { type: 7, name: "channel", description: "Where to post it (defaults to this one)", channel_types: [0, 5] },
          { type: 3, name: "time", description: 'When, e.g. "8am" (Eastern; default 8am)', max_length: 10 },
        ],
      },
      {
        type: 1,
        name: "now",
        description: "Preview a digest here right now",
        options: [{ type: 3, name: "topics", description: "Topics (defaults to this channel's digest)", max_length: 200 }],
      },
      {
        type: 1,
        name: "off",
        description: "Stop a channel's daily digest (needs Manage Channels)",
        options: [{ type: 7, name: "channel", description: "Which channel (defaults to this one)", channel_types: [0, 5] }],
      },
      { type: 1, name: "list", description: "Show the daily digests in this server" },
    ],
  },
  {
    name: "wrapped",
    description: "A scheduled weekly or monthly recap of the server or a channel",
    options: [
      {
        type: 1,
        name: "setup",
        description: "Schedule a recap (needs Manage Channels)",
        options: [
          { type: 7, name: "channel", description: "Where to post it (defaults to this one)", channel_types: [0, 5] },
          { type: 7, name: "about", description: "Recap just this channel (leave blank for the whole server)", channel_types: [0, 5] },
          {
            type: 3,
            name: "frequency",
            description: "Weekly or monthly (default weekly)",
            choices: [
              { name: "weekly", value: "weekly" },
              { name: "monthly (1st of the month)", value: "monthly" },
            ],
          },
          {
            type: 3,
            name: "day",
            description: "Day for weekly recaps (default Sunday)",
            choices: ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"].map((d) => ({
              name: d[0].toUpperCase() + d.slice(1),
              value: d,
            })),
          },
          { type: 3, name: "time", description: 'When, e.g. "6pm" (Eastern; default 6pm)', max_length: 10 },
        ],
      },
      {
        type: 1,
        name: "now",
        description: "Preview a recap here right now",
        options: [
          { type: 7, name: "about", description: "Recap just this channel (leave blank for the whole server)", channel_types: [0, 5] },
          {
            type: 3,
            name: "frequency",
            description: "Last week or last month (default week)",
            choices: [
              { name: "last week", value: "weekly" },
              { name: "last month", value: "monthly" },
            ],
          },
        ],
      },
      {
        type: 1,
        name: "off",
        description: "Stop a channel's scheduled recap (needs Manage Channels)",
        options: [{ type: 7, name: "channel", description: "Which channel (defaults to this one)", channel_types: [0, 5] }],
      },
      { type: 1, name: "list", description: "Show the scheduled recaps in this server" },
    ],
  },
  {
    name: "yearly-wrapped",
    description: "Post a yearly recap of the server's public channels",
    options: [
      { type: 7, name: "channel", description: "Where to post it (defaults to this one)", channel_types: [0, 5] },
      { type: 4, name: "year", description: "Calendar year in UTC (defaults to the last 365 days)", min_value: 2015, max_value: 2100 },
      { type: 3, name: "when", description: 'Schedule it for later, e.g. "Dec 31 at 6pm" or "Jan 1 12pm" (Eastern)', max_length: 100 },
    ],
  },
  {
    name: "auto-pin",
    description: "Each day, pin messages in a channel that match a description",
    options: [
      {
        type: 1,
        name: "setup",
        description: "Pin matching messages daily (needs Manage Channels)",
        options: [
          { type: 7, name: "channel", description: "Which channel to pin in", required: true, channel_types: [0, 5] },
          { type: 3, name: "rule", description: 'What to pin, e.g. "restaurant recs and confirmed plans"', required: true, max_length: 200 },
          { type: 3, name: "time", description: 'When to check each day (Eastern; default 11pm)', max_length: 10 },
          { type: 7, name: "report", description: "Optional: post links to what got pinned here", channel_types: [0, 5] },
          { type: 4, name: "max", description: "Most messages to pin per day (1–50, default 5)", min_value: 1, max_value: 50 },
        ],
      },
      {
        type: 1,
        name: "now",
        description: "Preview what would be pinned from the last 24 hours (pins nothing)",
        options: [
          { type: 7, name: "channel", description: "Which channel (defaults to this one)", channel_types: [0, 5] },
          { type: 3, name: "rule", description: "What to look for (defaults to the saved rule)", max_length: 200 },
          { type: 4, name: "max", description: "Most to pick (1–50, defaults to the saved limit)", min_value: 1, max_value: 50 },
        ],
      },
      {
        type: 1,
        name: "off",
        description: "Stop auto-pin in a channel (needs Manage Channels)",
        options: [{ type: 7, name: "channel", description: "Which channel (defaults to this one)", channel_types: [0, 5] }],
      },
      { type: 1, name: "list", description: "Show where auto-pin is set up" },
    ],
  },
  {
    name: "catchup",
    description: "What you missed in a channel since your last message",
    options: [
      { type: 7, name: "channel", description: "Which channel (defaults to this one)", channel_types: [0, 5, 11] },
      { type: 5, name: "public", description: "Post it for everyone here (default: only you see it)" },
    ],
  },
  {
    name: "countdown",
    description: "Count down the days to something, with an alert when it arrives",
    options: [
      {
        type: 1,
        name: "add",
        description: "Start a countdown; I'll post in this channel when it hits zero",
        options: [
          { type: 3, name: "name", description: 'e.g. "Japan trip"', required: true, max_length: 100 },
          { type: 3, name: "when", description: 'e.g. "March 14", "Friday at 6pm", "Dec 31 11:59pm"', required: true, max_length: 100 },
        ],
      },
      {
        type: 1,
        name: "list",
        description: "See how long is left",
        options: [{ type: 3, name: "name", description: "Just one countdown", max_length: 100 }],
      },
      {
        type: 1,
        name: "remove",
        description: "Delete a countdown",
        options: [{ type: 3, name: "name", description: "Which countdown", required: true, max_length: 100 }],
      },
    ],
  },
  {
    name: "reminders",
    description: "See or cancel your pending reminders (only you see the reply)",
    options: [
      { type: 1, name: "list", description: "Your pending reminders, soonest first" },
      {
        type: 1,
        name: "cancel",
        description: "Cancel one of your reminders",
        options: [{ type: 4, name: "id", description: "The reminder's number from /reminders list", required: true, min_value: 1 }],
      },
    ],
  },
  {
    name: "birthday",
    description: "Save birthdays and get a happy-birthday post on the day",
    options: [
      {
        type: 1,
        name: "set",
        description: "Save your birthday (month and day, no year)",
        options: [
          { type: 3, name: "date", description: 'e.g. "9/27" or "Sep 27"', required: true, max_length: 20 },
          { type: 6, name: "user", description: "Someone else (needs Manage Channels)" },
        ],
      },
      {
        type: 1,
        name: "remove",
        description: "Delete your saved birthday",
        options: [{ type: 6, name: "user", description: "Someone else (needs Manage Channels)" }],
      },
      { type: 1, name: "list", description: "Show upcoming birthdays" },
      {
        type: 1,
        name: "channel",
        description: "Choose where birthday wishes go (needs Manage Channels)",
        options: [
          { type: 7, name: "channel", description: "Where to post wishes (defaults to this one)", channel_types: [0, 5] },
          { type: 3, name: "time", description: 'When on the day (Eastern; default 9am)', max_length: 10 },
        ],
      },
    ],
  },
  {
    name: "quotes",
    description: "The Quote Book: every quote from the quotes channel, plus a members-only website",
    options: [
      {
        type: 1,
        name: "random",
        description: "A random saved quote",
        options: [
          { type: 3, name: "from", description: "Only quotes from this person (name)", max_length: 60 },
          { type: 3, name: "search", description: "Only quotes containing these words", max_length: 100 },
        ],
      },
      { type: 1, name: "site", description: "Get the link to the Quote Book website" },
      {
        type: 1,
        name: "setup",
        description: "Start saving quotes from a channel (needs Manage Channels)",
        options: [{ type: 7, name: "channel", description: "Your quotes channel (defaults to this one)", channel_types: [0, 5] }],
      },
      { type: 1, name: "off", description: "Stop saving new quotes (needs Manage Channels)" },
    ],
  },
  {
    name: "listen",
    description: "Answer @mentions in this channel (replies within about a minute)",
    options: [
      {
        type: 3,
        name: "action",
        description: "Turn it on or off here, or see where it's on (default: status)",
        choices: [
          { name: "on", value: "on" },
          { name: "off", value: "off" },
          { name: "status", value: "status" },
        ],
      },
    ],
  },
  {
    name: "roast",
    description: "Roast someone, based on their recent messages",
    options: [
      { type: 6, name: "user", description: "Who should get roasted?", required: true },
      {
        type: 3,
        name: "heat",
        description: "How hard? Defaults to spicy",
        choices: [
          { name: "🔥 mild", value: "mild" },
          { name: "🔥🔥 spicy", value: "spicy" },
          { name: "🔥🔥🔥 savage", value: "savage" },
        ],
      },
      {
        type: 7,
        name: "channel",
        description: "Where to look at their messages (defaults to this one)",
        channel_types: [0, 5, 11],
      },
    ],
  },
  {
    name: "request-feature",
    description: "File a GitHub feature request for the bot (owner only)",
    options: [
      { type: 3, name: "request", description: "What feature or change do you want?", required: true, max_length: 1500 },
      { type: 3, name: "title", description: "Optional short issue title (otherwise derived from your request)", max_length: 120 },
    ],
  },
];

// Installed to servers only (not personal DMs), usable in server channels.
export const COMMANDS = DEFINITIONS.map((command) => ({
  ...command,
  integration_types: [0],
  contexts: [0],
}));
