import { NO_MENTIONS, UserFacingError, editOriginal, getOption, invokingUser } from "../discord.js";

const DEFAULT_REPO = "farooqashar/Discord-AI-General-Bot";
const REPO_FORMAT = /^[a-z\d](?:[a-z\d-]*[a-z\d])?\/(?!\.{1,2}$)[a-z\d_.-]+$/i;
const GITHUB_TIMEOUT_MS = 8000;

function deriveTitle(request) {
  const firstLine = request.split("\n", 1)[0].trim();
  const firstSentence = firstLine.split(/(?<=[.!?])\s+/, 1)[0];
  const chars = Array.from(firstSentence);
  return chars.length > 80 ? `${chars.slice(0, 79).join("")}…` : firstSentence;
}

export async function requestFeature(interaction, env) {
  const owners = String(env.BOT_OWNER_DISCORD_ID ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  if (!owners.length) throw new UserFacingError("Feature requests aren't available: BOT_OWNER_DISCORD_ID is not configured.");
  const user = invokingUser(interaction);
  if (!owners.includes(user?.id)) throw new UserFacingError("🔒 Only the bot owner can file feature requests.");

  if (!env.GITHUB_TOKEN) throw new UserFacingError("Feature requests aren't available: GITHUB_TOKEN is not configured.");
  const repo = (env.GITHUB_REPO || DEFAULT_REPO).trim();
  if (!REPO_FORMAT.test(repo)) throw new UserFacingError("GITHUB_REPO must use the owner/repo format.");

  const request = getOption(interaction, "request")?.trim();
  if (!request) throw new UserFacingError("Describe the feature or change you want before filing the request.");
  const title = getOption(interaction, "title")?.trim() || deriveTitle(request);
  const body = `${request}\n\n---\nRequested by ${user.username ?? user.id} on Discord\nServer ID: ${interaction.guild_id}\nChannel ID: ${interaction.channel_id}`;

  let res;
  try {
    res = await fetch(`https://api.github.com/repos/${repo}/issues`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "discord-ai-general-bot",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({ title, body }),
      redirect: "manual",
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
  } catch {
    throw new UserFacingError("Couldn't reach GitHub to confirm the request. Check the issue list before trying again.");
  }
  if (!res.ok) throw new UserFacingError(`GitHub returned HTTP ${res.status} when filing the feature request.`);

  const issue = await res.json().catch(() => null);
  if (!issue?.number || !issue.html_url || !issue.title) {
    throw new UserFacingError("GitHub didn't return an issue link. Check the issue list before trying again.");
  }
  await editOriginal(env, interaction, {
    content: `✅ Filed [#${issue.number}](<${issue.html_url}>): **${issue.title}**`,
    allowed_mentions: NO_MENTIONS,
  });
}
