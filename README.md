# Jenny Dashboard

Discord bot & web dashboard built with Node.js (`express`, `mongoose`, `discord.js` v14).

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure `.env` with:
   - `DISCORD_BOT_TOKEN`
   - `DISCORD_CLIENT_ID`
   - `DISCORD_CLIENT_SECRET`
   - `DISCORD_REDIRECT_URI` (e.g. `http://localhost:3000/auth/callback`)
   - `MONGODB_URL`
   - `SESSION_SECRET`
   - Optional: `ENABLE_PRESENCE_INTENT=true` (only if **Presence Intent** is enabled in the Discord Developer Portal for AutoRole status verification)
3. Start the server:
   ```bash
   npm start
   ```
4. Run tests:
   ```bash
   node --test tests/dashboard.test.js
   ```

## Required Discord Intents & Permissions

- **Gateway Intents:** `Guilds`, `GuildMembers`, `GuildMessages`, `MessageContent`, `GuildModeration`, `GuildInvites` (and `GuildPresences` if `ENABLE_PRESENCE_INTENT=true`).
- **Bot Permissions:**
  - `ViewChannel`, `SendMessages`, `EmbedLinks` (Welcomer, Embed Builder, Logging)
  - `ManageMessages` (AutoMod link filter)
  - `ManageRoles` (AutoRole — Jenny's highest role must be above any assigned role)
  - `ViewAuditLog` (Moderation & Role audit-log actor detection)
  - `ManageGuild` (Best-effort invite tracking)

## Known Discord API Limitations

- **Invite Tracking:** Discord does not include which invite was used in `GuildMemberAdd`. Jenny caches invites best-effort; vanity URLs or expired invites may show `Unknown`.
- **Audit Logs:** Audit log entries can be delayed or unavailable; missing entries fall back to `Unknown` without crashing.
- **AutoRole Boosts & Server Tags:** Boost milestone counts are based on distinct boost notification messages observed while Jenny is online. Server-tag verification is best-effort depending on Discord's API payload.
