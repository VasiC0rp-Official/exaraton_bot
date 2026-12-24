# exaroton Telegram Bot

Telegram bot for managing one exaroton Minecraft server.

## Commands

- `/status` — server status and players
- `/server_start` — start the server
- `/server_restart` — restart the server
- `/delayed_restart <seconds>` — announce a countdown in Minecraft, then restart the server; `/delayed_restart 0` cancels it
- `/delayed_stop <seconds>` — announce a countdown in Minecraft, then stop the server; `/delayed_stop 0` cancels it
- `/server_stop` — stop the server
- `/players` — show online players
- `/credits` — check the remaining exaroton credits
- `/logs` — show the latest server log lines
- `/chat` — show the latest player and server messages
- `/chat_on` — enable live player and server message delivery
- `/chat_off` — disable live player and server message delivery
- `/<minecraft command> [arguments]` — send a Minecraft command, for example `/say hello`
- `/command <minecraft command>` — legacy command format
- `/help` — show the command list

In private chats, IDs in `ALLOWED_TELEGRAM_IDS` can use all bot commands. Other private users are denied access. In groups and supergroups, every participant can use only `/status`, `/credits`, `/chat`, `/chat_on`, and `/chat_off`; administrative commands and Minecraft console commands are denied there, even for the owner.

Groups listed in `TELEGRAM_GROUP_CHAT_IDS` start with regular live chat enabled after every process start. `/chat_on` and `/chat_off` toggle regular player and `[Server] ...` messages for the current process. Join and leave notices are always sent to configured and currently discovered groups, including while `/chat_off` is active. `/chat` reads player messages, server messages, and join/leave notices from the server log; other system messages remain available through `/logs`. A `/chat_off` choice is not persistent across a Render restart: configured groups are enabled again on the next start.

`/delayed_restart <seconds>` and `/delayed_stop <seconds>` are available only to allowed owners in private chats. Each announces selected milestones in Minecraft, then announces every remaining second from 10 to 1 before requesting an exaroton restart or stop. Only one delayed server action can be pending at a time; cancel it with the matching command and `0`. Bot countdown announcements carry an internal marker and are filtered from `/chat` and `/chat_on`, so they do not flood Telegram. Timers are held in process memory, so a Render process restart cancels them.

`ALLOWED_TELEGRAM_IDS` is a comma-separated list of Telegram user IDs allowed to use the bot in private chats. For example, `1534687734,987654321` allows both users; spaces around commas are ignored. The value must contain at least one ID.

`TELEGRAM_GROUP_CHAT_IDS` is an optional comma-separated list of group or supergroup chat IDs that should receive server-start notifications, always-on join/leave notices, and regular live chat enabled at process startup. When the bot is added to a group, it logs that group's chat ID and immediately includes it for notifications and console subscription in memory. Add the ID to this variable in Render to keep these behaviors after service restarts; Render's free service does not provide persistent local storage.

## Server status notifications

When exaroton reports a transition from a non-online status to online, the bot sends the same message once to every owner in `ALLOWED_TELEGRAM_IDS` and every group in `TELEGRAM_GROUP_CHAT_IDS` (plus groups detected during the current process), regardless of how the server was started. Repeated online status updates do not send more messages. If the bot starts while the server is already online, that initial status does not trigger a notification:

- `Сервер запущен.`

Stopping the server does not trigger a notification. Restarting it triggers `Сервер запущен.` when it returns online.

## Local setup

Requires Node.js 22 or later.

```bash
npm install
cp .env.example .env
npm start
```

Set `PUBLIC_URL` to the public HTTPS URL of the running service. On Render it is usually the service URL ending in `.onrender.com`.

## Render setup

Create a **Web Service** connected to this repository:

- Build Command: `npm install`
- Start Command: `npm start`
- Runtime: Node

Add the variables from `.env.example` in Render's Environment settings, except `PORT` (Render sets it automatically). Do not commit `.env` or either bot/API token.

The application registers the Telegram webhook automatically at:

```text
PUBLIC_URL + WEBHOOK_PATH
```

The `/health` endpoint can be used as a health check.
