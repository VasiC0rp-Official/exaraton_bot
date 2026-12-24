import "dotenv/config";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { Client } from "exaroton";

const {
  TELEGRAM_BOT_TOKEN,
  EXAROTON_API_TOKEN,
  EXAROTON_SERVER_ID,
  PUBLIC_URL,
  WEBHOOK_PATH = "/telegram/webhook",
  TELEGRAM_WEBHOOK_SECRET,
  PORT = "10000",
  ALLOWED_TELEGRAM_IDS = "",
  TELEGRAM_GROUP_CHAT_IDS = ""
} = process.env;
const processInstanceId = randomUUID().slice(0, 8);

const requiredVariables = [
  "TELEGRAM_BOT_TOKEN",
  "EXAROTON_API_TOKEN",
  "EXAROTON_SERVER_ID"
];

for (const variable of requiredVariables) {
  if (!process.env[variable]) {
    throw new Error(`Missing required environment variable: ${variable}`);
  }
}

const allowedTelegramIds = new Set(
  ALLOWED_TELEGRAM_IDS
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
);
const configuredGroupChatIds = new Set(
  TELEGRAM_GROUP_CHAT_IDS
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
);
const discoveredGroupChatIds = new Set();
const groupCommands = new Set([
  "/status",
  "/credits",
  "/chat",
  "/chat_on",
  "/chat_off"
]);

if (allowedTelegramIds.size === 0) {
  throw new Error("ALLOWED_TELEGRAM_IDS must contain at least one Telegram user ID");
}

const telegramApiUrl = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}`;
const exarotonApiUrl = "https://api.exaroton.com/v1";
const exarotonClient = new Client(EXAROTON_API_TOKEN);
const minecraftServer = exarotonClient.server(EXAROTON_SERVER_ID);

const statusNames = {
  0: "выключен",
  1: "онлайн",
  2: "запускается",
  3: "останавливается",
  4: "перезапускается",
  5: "сохраняется",
  6: "загружается",
  7: "аварийно остановлен",
  8: "ожидает запуска",
  9: "переносится",
  10: "подготавливается"
};

const ONLINE_STATUS = 1;
const OFFLINE_STATUS = 0;
const WAIT_FOR_ONLINE_STATUSES = new Set([2, 4, 5, 6, 8, 10]);
const STOP_POLL_INTERVAL_MS = 5000;
const STOP_WAIT_TIMEOUT_MS = 10 * 60 * 1000;
const START_REQUEST_GRACE_MS = 90 * 1000;
const MAX_DELAYED_ACTION_SECONDS = Math.floor(2_147_483_647 / 1000);
const SERVER_COUNTDOWN_MARKER = "[BOT-SERVER-COUNTDOWN]";
const SERVER_COUNTDOWN_MILESTONES = [3600, 1800, 600, 300, 120, 60, 30];

let serverActionQueue = Promise.resolve();
let pendingStop = null;
let stopPollTimer = null;
let stopRequestVersion = 0;
let lastStartRequestAt = 0;
let delayedServerActionSchedule = null;

// Groups listed in the environment start with the regular live chat enabled.
const liveChatSubscribers = new Set(configuredGroupChatIds);
let consoleSubscriptionNeedsRefresh = true;
const recentPlayerPresence = new Map();
let liveChatBuffer = [];
let liveChatFlushTimer = null;

const helpText = [
  "Доступные команды:",
  "/status — статус сервера и игроки",
  "/server_start — запустить сервер",
  "/server_restart — перезапустить сервер",
  "/delayed_restart <секунды> — перезапустить сервер с отсчётом (0 отменяет таймер)",
  "/delayed_stop <секунды> — остановить сервер с отсчётом (0 отменяет таймер)",
  "/server_stop — остановить сервер",
  "/players — показать игроков онлайн",
  "/credits — проверить баланс кредитов exaroton",
  "/logs — последние строки лога",
  "/chat — последние сообщения игроков и сервера",
  "/chat_on — включить поток сообщений игроков и сервера",
  "/chat_off — выключить обычный поток (входы/выходы игроков останутся)",
  "/<команда> [аргументы] — выполнить команду Minecraft, например /say hello",
  "/command <команда> — старый формат команды Minecraft",
  "/help — показать эту справку"
].join("\n");

const groupBotCommands = [
  { command: "status", description: "Статус сервера и игроки" },
  { command: "credits", description: "Баланс кредитов exaroton" },
  { command: "chat", description: "Последние сообщения игроков" },
  { command: "chat_on", description: "Включить поток чата" },
  { command: "chat_off", description: "Выключить поток чата" }
];

const ownerBotCommands = [
  ...groupBotCommands,
  { command: "server_start", description: "Запустить сервер" },
  { command: "server_restart", description: "Перезапустить сервер" },
  { command: "delayed_restart", description: "Перезапуск с обратным отсчётом" },
  { command: "delayed_stop", description: "Остановка с обратным отсчётом" },
  { command: "server_stop", description: "Остановить сервер" },
  { command: "players", description: "Игроки онлайн" },
  { command: "logs", description: "Последние строки лога" },
  { command: "command", description: "Команда Minecraft (старый формат)" },
  { command: "help", description: "Список команд" }
];

function normalizePath(path) {
  if (!path.startsWith("/")) return `/${path}`;
  return path;
}

function publicWebhookUrl() {
  if (!PUBLIC_URL) return null;
  return `${PUBLIC_URL.replace(/\/$/, "")}${normalizePath(WEBHOOK_PATH)}`;
}

async function telegram(method, body) {
  const response = await fetch(`${telegramApiUrl}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });

  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(`Telegram ${method} failed: ${result.description ?? response.statusText}`);
  }

  return result.result;
}

async function sendMessage(chatId, text) {
  const chunks = [];
  for (let offset = 0; offset < text.length; offset += 3900) {
    chunks.push(text.slice(offset, offset + 3900));
  }

  for (const chunk of chunks) {
    await telegram("sendMessage", { chat_id: chatId, text: chunk });
  }
}

async function creditsText() {
  const response = await fetch(`${exarotonApiUrl}/account/`, {
    headers: {
      Authorization: `Bearer ${EXAROTON_API_TOKEN}`
    }
  });
  const result = await response.json();

  if (!response.ok || !result.success || typeof result.data?.credits !== "number") {
    throw new Error(`Не удалось получить баланс кредитов: ${result.error ?? response.statusText}`);
  }

  return `На балансе exaroton осталось кредитов: ${result.data.credits}`;
}

function notificationChatIds() {
  return new Set([
    ...allowedTelegramIds,
    ...configuredGroupChatIds,
    ...discoveredGroupChatIds
  ]);
}

function groupChatIds() {
  return new Set([...configuredGroupChatIds, ...discoveredGroupChatIds]);
}

function consoleSubscriptionWanted() {
  return liveChatSubscribers.size > 0 || groupChatIds().size > 0;
}

function ensureConsoleSubscription(reason, force = false) {
  if (!consoleSubscriptionWanted() || (!consoleSubscriptionNeedsRefresh && !force)) return;

  try {
    minecraftServer.subscribe("console");
    consoleSubscriptionNeedsRefresh = false;
    console.log(`exaroton console subscription requested (${reason})`);
  } catch (error) {
    consoleSubscriptionNeedsRefresh = true;
    console.error(`exaroton console subscription failed (${reason}):`, error);
  }
}

function displayStatus(status) {
  return statusNames[status] ?? `неизвестный статус (${status})`;
}

function getPlayers(server) {
  const players = server.players ?? {};
  const list = Array.isArray(players.list) ? players.list : [];
  return { count: players.count ?? list.length, max: players.max ?? "?", list };
}

async function refreshServer() {
  const startedAt = Date.now();
  await minecraftServer.get();
  console.log(
    `exaroton server.get completed in ${Date.now() - startedAt} ms ` +
    `(configuredId: ${EXAROTON_SERVER_ID}, responseId: ${minecraftServer.id}, ` +
    `name: ${minecraftServer.name}, status: ${displayStatus(minecraftServer.status)})`
  );
  return minecraftServer;
}

async function serverStatusText() {
  const server = await refreshServer();
  const players = getPlayers(server);
  const playerNames = players.list
    .map((player) => typeof player === "string" ? player : player.name)
    .filter(Boolean);

  return [
    `Сервер: ${server.name ?? EXAROTON_SERVER_ID}`,
    `Статус: ${displayStatus(server.status)}`,
    `Игроки: ${players.count}/${players.max}`,
    playerNames.length > 0 ? `Сейчас онлайн: ${playerNames.join(", ")}` : "Сейчас онлайн: нихуя"
  ].join("\n");
}

async function playersText() {
  const server = await refreshServer();
  const players = getPlayers(server);
  const playerNames = players.list
    .map((player) => typeof player === "string" ? player : player.name)
    .filter(Boolean);

  return playerNames.length > 0
    ? `Игроки онлайн (${players.count}/${players.max}):\n${playerNames.join("\n")}`
    : `Сейчас никто не играет (${players.count}/${players.max})`;
}

async function logsText() {
  const logs = await minecraftServer.getLogs();
  const content = typeof logs === "string" ? logs : logs?.content ?? JSON.stringify(logs);
  const lines = content.split("\n").filter(Boolean).slice(-35);
  return lines.length > 0 ? `Последние строки лога:\n${lines.join("\n")}` : "В логе нихуя нет.";
}

function runServerAction(action) {
  const result = serverActionQueue.then(action, action);
  serverActionQueue = result.catch(() => undefined);
  return result;
}

async function broadcastToAllowedUsers(text) {
  await Promise.allSettled(
    [...notificationChatIds()].map((chatId) =>
      sendMessage(chatId, text).catch((error) => {
        console.error(`Status notification failed for ${chatId}:`, error);
      })
    )
  );
}

function attachStatusWatcher(initialStatus, initialPlayerNames = null) {
  let lastStatus = initialStatus;
  let hasStatusBaseline = Number.isInteger(initialStatus);
  let lastPlayerNames = new Set(Array.isArray(initialPlayerNames)
    ? initialPlayerNames.map((player) => typeof player === "string" ? player : player?.name).filter(Boolean)
    : []);
  let hasPlayerBaseline = Array.isArray(initialPlayerNames);

  minecraftServer.on("status", async (server) => {
    try {
      const currentStatus = server?.status;
      if (!Number.isInteger(currentStatus)) return;

      const justBecameOnline =
        hasStatusBaseline &&
        currentStatus === ONLINE_STATUS &&
        lastStatus !== ONLINE_STATUS;

      lastStatus = currentStatus;
      hasStatusBaseline = true;

      // A status event is also emitted as the websocket becomes active again.
      ensureConsoleSubscription("status event", justBecameOnline);

      const playerList = server?.players?.list;
      if (currentStatus === ONLINE_STATUS && Array.isArray(playerList)) {
        const currentPlayerNames = new Set(playerList
          .map((player) => typeof player === "string" ? player : player?.name)
          .filter(Boolean));

        if (hasPlayerBaseline) {
          for (const name of currentPlayerNames) {
            if (!lastPlayerNames.has(name)) notifyPlayerPresence(name, true);
          }
          for (const name of lastPlayerNames) {
            if (!currentPlayerNames.has(name)) notifyPlayerPresence(name, false);
          }
        }

        lastPlayerNames = currentPlayerNames;
        hasPlayerBaseline = true;
      } else if (currentStatus !== ONLINE_STATUS) {
        lastPlayerNames = new Set();
        hasPlayerBaseline = true;
      }

      if (justBecameOnline) {
        await broadcastToAllowedUsers("Сервер запущен.");
      }
    } catch (error) {
      console.error("Status watcher failed:", error);
    }
  });
}

function cancelPendingStop() {
  pendingStop = null;
  stopRequestVersion += 1;
  if (stopPollTimer) {
    clearTimeout(stopPollTimer);
    stopPollTimer = null;
  }
}

function clearDelayedServerAction(action = null) {
  if (!delayedServerActionSchedule) return false;
  if (action && delayedServerActionSchedule.action !== action) return false;
  for (const timer of delayedServerActionSchedule.timers) clearTimeout(timer);
  delayedServerActionSchedule = null;
  return true;
}

function countdownText(seconds) {
  if (seconds >= 60) {
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    return remainder === 0 ? `${minutes} мин.` : `${minutes} мин. ${remainder} сек.`;
  }
  return `${seconds} сек.`;
}

async function announceServerActionCountdown(action, seconds) {
  const actionText = action === "restart" ? "Перезапуск" : "Остановка";
  await minecraftServer.executeCommand(
    `say ${SERVER_COUNTDOWN_MARKER} ${actionText} сервера через ${countdownText(seconds)}.`
  );
}

async function delayedServerAction(action, seconds, chatId) {
  const actionObject = action === "restart" ? "перезапуск" : "остановку";
  const cancellationText = action === "restart"
    ? "Отложенный перезапуск отменён."
    : "Отложенная остановка отменена.";
  const commandName = action === "restart" ? "/delayed_restart" : "/delayed_stop";
  if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > MAX_DELAYED_ACTION_SECONDS) {
    return `Укажи целое число секунд от 0 до ${MAX_DELAYED_ACTION_SECONDS}.`;
  }

  if (seconds === 0) {
    if (clearDelayedServerAction(action)) return cancellationText;
    if (delayedServerActionSchedule) {
      const existingText = delayedServerActionSchedule.action === "restart"
        ? "запланирован перезапуск"
        : "запланирована остановка";
      return `Сейчас ${existingText}; команда отмены должна соответствовать действию.`;
    }
    return action === "restart" ? "Отложенного перезапуска нет." : "Отложенной остановки нет.";
  }

  return runServerAction(async () => {
    if (delayedServerActionSchedule && delayedServerActionSchedule.action !== action) {
      const existingText = delayedServerActionSchedule.action === "restart"
        ? "запланирован перезапуск"
        : "запланирована остановка";
      const existingCommand = delayedServerActionSchedule.action === "restart" ? "/delayed_restart 0" : "/delayed_stop 0";
      return `Уже ${existingText}. Сначала отмени её командой ${existingCommand}.`;
    }

    const server = await refreshServer();
    if (server.status !== ONLINE_STATUS) {
      return `Запланировать ${actionObject} нельзя: сервер сейчас ${displayStatus(server.status)}.`;
    }

    await announceServerActionCountdown(action, seconds);
    clearDelayedServerAction(action);
    const schedule = {
      timers: [],
      action,
      chatId,
      deadline: Date.now() + seconds * 1000,
      announcementChain: Promise.resolve()
    };
    delayedServerActionSchedule = schedule;

    const lastTenSeconds = Array.from(
      { length: Math.min(10, seconds - 1) },
      (_, index) => index + 1
    );
    const milestones = [...new Set([
      ...SERVER_COUNTDOWN_MILESTONES.filter((value) => value < seconds),
      ...lastTenSeconds
    ])].sort((a, b) => b - a);
    for (const milestone of milestones) {
      const timer = setTimeout(async () => {
        if (delayedServerActionSchedule !== schedule) return;
        schedule.announcementChain = schedule.announcementChain.then(
          () => announceServerActionCountdown(action, milestone)
        ).catch((error) => {
          console.error(`Delayed ${action} countdown announcement failed (${milestone}s):`, error);
        });
      }, (seconds - milestone) * 1000);
      schedule.timers.push(timer);
    }

    const finalTimer = setTimeout(() => {
      void runServerAction(async () => {
        if (delayedServerActionSchedule !== schedule) return;
        await schedule.announcementChain;
        if (delayedServerActionSchedule !== schedule) return;
        delayedServerActionSchedule = null;
        const current = await refreshServer();
        if (current.status !== ONLINE_STATUS) {
          await sendMessage(chatId, `${cancellationText.slice(0, -1)}: сервер стал ${displayStatus(current.status)}.`);
          return;
        }
        if (action === "restart") await minecraftServer.restart();
        else await minecraftServer.stop();
        sendMessage(chatId, `Отсчёт завершён: команда на ${actionObject} сервера отправлена.`)
          .catch((error) => console.error(`Server ${action} succeeded, but Telegram confirmation failed:`, error));
      }).catch((error) => {
        console.error(`Delayed server ${action} action failed:`, error);
        void sendMessage(chatId, `Не удалось отправить команду на ${actionObject} сервера: ${error.message}`)
          .catch((telegramError) => console.error(`Could not report delayed ${action} failure to Telegram:`, telegramError));
      });
    }, seconds * 1000);
    schedule.timers.push(finalTimer);

    const scheduledText = action === "restart"
      ? "Перезапуск сервера запланирован"
      : "Остановка сервера запланирована";
    return `${scheduledText} через ${countdownText(seconds)}. Отменить: ${commandName} 0.`;
  });
}

function scheduleDeferredStop() {
  if (stopPollTimer || !pendingStop) return;

  const requestVersion = stopRequestVersion;
  const deadline = pendingStop.deadline;

  const poll = async () => {
    stopPollTimer = null;
    if (!pendingStop || requestVersion !== stopRequestVersion) return;

    try {
      const server = await refreshServer();
      if (!pendingStop || requestVersion !== stopRequestVersion) return;

      if (server.status === ONLINE_STATUS) {
        const chatId = pendingStop.chatId;
        pendingStop = null;
        await minecraftServer.stop();
        await sendMessage(chatId, "Сервер запустился, поэтому я сразу отправил команду остановки.");
        return;
      }

      if (server.status === OFFLINE_STATUS || server.status === 7) {
        const startRequestAt = pendingStop.startRequestAt;
        const startIsStillPropagating = startRequestAt && Date.now() - startRequestAt < START_REQUEST_GRACE_MS;

        if (startIsStillPropagating) {
          stopPollTimer = setTimeout(() => void poll(), STOP_POLL_INTERVAL_MS);
          return;
        }

        const chatId = pendingStop.chatId;
        pendingStop = null;
        await sendMessage(chatId, "Сервер не вышел в онлайн-состояние и уже недоступен.");
        return;
      }

      if (Date.now() >= deadline) {
        const chatId = pendingStop.chatId;
        pendingStop = null;
        await sendMessage(chatId, "Не удалось дождаться запуска сервера за 10 минут; автоматическая остановка отменена.");
        return;
      }

      stopPollTimer = setTimeout(() => void poll(), STOP_POLL_INTERVAL_MS);
    } catch (error) {
      console.error("Deferred stop failed:", error);
      if (pendingStop && requestVersion === stopRequestVersion) {
        stopPollTimer = setTimeout(() => void poll(), STOP_POLL_INTERVAL_MS);
      }
    }
  };

  stopPollTimer = setTimeout(() => void poll(), STOP_POLL_INTERVAL_MS);
}

async function startServer() {
  return runServerAction(async () => {
    clearDelayedServerAction();
    cancelPendingStop();
    const server = await refreshServer();

    if (server.status === OFFLINE_STATUS || server.status === 7) {
      await minecraftServer.start();
      lastStartRequestAt = Date.now();
      return "Команда СТАРТУЕМ отправлена.";
    }

    return `Сервер уже не выключен: ${displayStatus(server.status)}.`;
  });
}

async function restartServer() {
  return runServerAction(async () => {
    clearDelayedServerAction();
    cancelPendingStop();
    const server = await refreshServer();

    if (server.status === ONLINE_STATUS) {
      await minecraftServer.restart();
      return "Команда РЕСТАРТУЕМ отправлена.";
    }

    return `Перезапустить сервер сейчас нельзя: ${displayStatus(server.status)}.`;
  });
}

async function stopServer(chatId) {
  return runServerAction(async () => {
    clearDelayedServerAction();
    const server = await refreshServer();

    if (server.status === ONLINE_STATUS) {
      await minecraftServer.stop();
      return "Команда СТОПЭ отправлена.";
    }

    const startIsStillPropagating =
      server.status === OFFLINE_STATUS &&
      lastStartRequestAt > 0 &&
      Date.now() - lastStartRequestAt < START_REQUEST_GRACE_MS;

    if (WAIT_FOR_ONLINE_STATUSES.has(server.status) || startIsStillPropagating) {
      pendingStop = {
        chatId,
        deadline: Date.now() + STOP_WAIT_TIMEOUT_MS,
        startRequestAt: lastStartRequestAt || null
      };
      scheduleDeferredStop();
      return "Сервер ещё запускается. Я остановлю его автоматически, когда он перейдёт в онлайн-состояние.";
    }

    if (server.status === 3) {
      return "Сервер уже останавливается.";
    }

    return `Остановить сервер сейчас нельзя: ${displayStatus(server.status)}.`;
  });
}

function cleanConsoleLine(line) {
  return String(line ?? "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u0000/g, "")
    .trim();
}

function formatChatLine(line) {
  const cleanLine = cleanConsoleLine(line);
  if (!cleanLine) return null;
  if (cleanLine.includes(SERVER_COUNTDOWN_MARKER)) return null;

  const presence = formatPlayerPresence(cleanLine);
  if (presence) return presence;

  // В логах Minecraft сообщения игроков имеют формат "<имя> текст".
  const playerMatch = cleanLine.match(/<([^<>]+)>\s+(.+)$/);
  if (playerMatch) {
    return `💬 ${playerMatch[1]}: ${playerMatch[2]}`;
  }

  // Серверные сообщения могут иметь префикс вроде "[Not Secure] ".
  const serverMatch = cleanLine.match(/\[Server\]\s*(.+)$/);
  return serverMatch ? `📢 Server: ${serverMatch[1]}` : null;
}

function formatPlayerPresence(line) {
  const presence = parsePlayerPresence(line);
  if (!presence) return null;
  return presence.joined
    ? `🚪 ${presence.name} присоединился к игре`
    : `🚪 ${presence.name} покинул игру`;
}

function parsePlayerPresence(line) {
  const cleanLine = cleanConsoleLine(line);
  const match = cleanLine.match(/(?:^|[^A-Za-z0-9_])([A-Za-z0-9_]{1,16})\s+(joined|left) the game\s*$/i);
  if (!match) return null;
  return { name: match[1], joined: match[2].toLowerCase() === "joined" };
}

function notifyPlayerPresence(name, joined) {
  const now = Date.now();
  for (const [key, timestamp] of recentPlayerPresence) {
    if (now - timestamp > 60_000) recentPlayerPresence.delete(key);
  }
  const key = `${name.toLowerCase()}:${joined ? "joined" : "left"}`;
  const lastSentAt = recentPlayerPresence.get(key) ?? 0;
  if (now - lastSentAt < 30_000) return;
  recentPlayerPresence.set(key, now);

  const message = joined
    ? `🚪 ${name} присоединился к игре`
    : `🚪 ${name} покинул игру`;
  const groupIds = [...groupChatIds()];
  console.log(`Player presence detected (${joined ? "joined" : "left"}: ${name}, groupTargets: ${groupIds.length})`);
  if (groupIds.length === 0) return;

  void Promise.allSettled(groupIds.map((chatId) => sendMessage(chatId, message)))
    .then((results) => {
      for (const result of results) {
        if (result.status === "rejected") {
          console.error(`Player presence notification failed for ${name}:`, result.reason);
        }
      }
    });
}

async function chatRecentText() {
  const logs = await minecraftServer.getLogs();
  const content = typeof logs === "string" ? logs : logs?.content ?? JSON.stringify(logs);
  const lines = content
    .split("\n")
    .map(formatChatLine)
    .filter(Boolean)
    .slice(-35);
  return lines.length > 0
    ? `Последние сообщения игроков и сервера:\n${lines.join("\n")}`
    : "Сообщений игроков или сервера в логе нет.";
}

async function flushLiveChat() {
  liveChatFlushTimer = null;
  if (liveChatBuffer.length === 0 || liveChatSubscribers.size === 0) return;

  const text = liveChatBuffer.splice(0).join("\n");
  await Promise.allSettled(
    [...liveChatSubscribers].map((chatId) => sendMessage(chatId, text))
  );
}

function queueLiveConsoleLine(data) {
  const line = data?.line ?? data?.rawLine;
  const presence = parsePlayerPresence(line);
  if (presence) {
    notifyPlayerPresence(presence.name, presence.joined);
    return;
  }

  if (liveChatSubscribers.size === 0) return;
  const formatted = formatChatLine(line);
  if (!formatted) return;

  liveChatBuffer.push(formatted);
  if (!liveChatFlushTimer) {
    liveChatFlushTimer = setTimeout(() => {
      void flushLiveChat().catch((error) => console.error("Live chat delivery failed:", error));
    }, 800);
  }
}

async function setLiveChat(chatId, enabled) {
  if (enabled) {
    const server = await refreshServer();
    if (server.status !== ONLINE_STATUS) {
      return `Живой чат можно включить только когда сервер онлайн. Сейчас: ${displayStatus(server.status)}.`;
    }

    liveChatSubscribers.add(chatId);
    ensureConsoleSubscription("/chat_on");
    return "Живой чат включён. Новые сообщения игроков и сервера будут приходить сюда. Выключить: /chat_off";
  }

  const wasSubscribed = liveChatSubscribers.delete(chatId);
  if (wasSubscribed && consoleSubscriptionWanted()) {
    return "Обычный поток чата выключен. Уведомления о входе и выходе игроков продолжают приходить в группу.";
  }
  if (wasSubscribed && !consoleSubscriptionWanted()) {
    await minecraftServer.unsubscribe("console");
    consoleSubscriptionNeedsRefresh = true;
  }
  return "Живой чат выключен.";
}

minecraftServer.on("console:line", queueLiveConsoleLine);

async function handleCommand(update) {
  const message = update.message;
  if (!message?.text) return;

  const chatId = String(message.chat.id);
  const chatType = message.chat.type;
  const isGroup = chatType === "group" || chatType === "supergroup";
  if (isGroup && !message.text.trim().startsWith("/")) return;

  const [command, ...args] = message.text.trim().split(/\s+/);
  const normalizedCommand = command.split("@")[0].toLowerCase();

  if (isGroup) {
    discoveredGroupChatIds.add(chatId);
    ensureConsoleSubscription("group chat discovered");
    console.log(`Telegram group message from chat ${chatId}`);

    if (!groupCommands.has(normalizedCommand)) {
      await sendMessage(
        chatId,
        "В группе доступны только /status, /credits, /chat, /chat_on и /chat_off. Остальные команды доступны владельцу в личке."
      );
      return;
    }
  } else if (
    chatType !== "private" ||
    !allowedTelegramIds.has(String(message.from?.id))
  ) {
    await sendMessage(message.chat.id, "А у тебя нет доступа к этому боту. Сосамба не плакамба!");
    return;
  }

  const commandStartedAt = Date.now();
  console.log(`Telegram command ${normalizedCommand} started`);

  try {
    switch (normalizedCommand) {
      case "/start":
      case "/help":
        await sendMessage(message.chat.id, helpText);
        break;
      case "/status":
        await sendMessage(message.chat.id, await serverStatusText());
        break;
      case "/players":
        await sendMessage(message.chat.id, await playersText());
        break;
      case "/credits":
        await sendMessage(message.chat.id, await creditsText());
        break;
      case "/server_start":
        await sendMessage(message.chat.id, await startServer());
        break;
      case "/server_restart":
        await sendMessage(message.chat.id, await restartServer());
        break;
      case "/delayed_restart": {
        if (args.length !== 1 || !/^\d+$/.test(args[0])) {
          await sendMessage(message.chat.id, "Использование: /delayed_restart <секунды>. Укажи целое число; 0 отменяет таймер.");
          break;
        }
        await sendMessage(message.chat.id, await delayedServerAction("restart", Number(args[0]), message.chat.id));
        break;
      }
      case "/delayed_stop": {
        if (args.length !== 1 || !/^\d+$/.test(args[0])) {
          await sendMessage(message.chat.id, "Использование: /delayed_stop <секунды>. Укажи целое число; 0 отменяет таймер.");
          break;
        }
        await sendMessage(message.chat.id, await delayedServerAction("stop", Number(args[0]), message.chat.id));
        break;
      }
      case "/server_stop":
        await sendMessage(message.chat.id, await stopServer(message.chat.id));
        break;
      case "/logs":
        await sendMessage(message.chat.id, await logsText());
        break;
      case "/chat":
        await sendMessage(message.chat.id, await chatRecentText());
        break;
      case "/chat_on":
        await sendMessage(message.chat.id, await setLiveChat(message.chat.id, true));
        break;
      case "/chat_off":
        await sendMessage(message.chat.id, await setLiveChat(message.chat.id, false));
        break;
      case "/command": {
        const minecraftCommand = args.join(" ").trim();
        if (!minecraftCommand) {
          await sendMessage(message.chat.id, "Использование: /command say Иди нахуй");
          break;
        }

        await minecraftServer.executeCommand(minecraftCommand);
        await sendMessage(message.chat.id, "Команда улетела в консоль.");
        break;
      }
      default:
        if (normalizedCommand.startsWith("/")) {
          const minecraftCommand = message.text.trim().slice(1).trim();
          if (!minecraftCommand) {
            await sendMessage(message.chat.id, "Напиши команду Minecraft после слеша, например: /say hello");
            break;
          }

          await minecraftServer.executeCommand(minecraftCommand);
          await sendMessage(message.chat.id, "Команда Minecraft улетела в консоль.");
          break;
        }

        await sendMessage(message.chat.id, "Неизвестная команда. Используй /help.");
    }
  } catch (error) {
    console.error("Command failed:", error);
    await sendMessage(message.chat.id, `Ашипка: ${error.message}`);
  } finally {
    console.log(`Telegram command ${normalizedCommand} finished in ${Date.now() - commandStartedAt} ms`);
  }
}

function handleMyChatMember(update) {
  const membership = update.my_chat_member;
  const chat = membership?.chat;
  if (chat?.type !== "group" && chat?.type !== "supergroup") return;

  const newMember = membership.new_chat_member;
  const isMember =
    newMember?.status === "member" ||
    newMember?.status === "administrator" ||
    (newMember?.status === "restricted" && newMember.is_member === true);

  const chatId = String(chat.id);
  if (isMember) {
    discoveredGroupChatIds.add(chatId);
    ensureConsoleSubscription("bot added to group");
    console.log(
      `Bot added to Telegram group ${chatId}; add this ID to TELEGRAM_GROUP_CHAT_IDS to keep notifications after restarts.`
    );
  } else {
    discoveredGroupChatIds.delete(chatId);
    if (!configuredGroupChatIds.has(chatId)) liveChatSubscribers.delete(chatId);
    if (!consoleSubscriptionWanted()) {
      try {
        minecraftServer.unsubscribe("console");
        consoleSubscriptionNeedsRefresh = true;
      } catch (error) {
        console.error("exaroton console unsubscribe failed after group removal:", error);
      }
    }
    console.log(`Bot removed from Telegram group ${chatId}; group notifications disabled.`);
  }
}

async function handleUpdate(update) {
  if (update.my_chat_member) {
    handleMyChatMember(update);
    return;
  }

  await handleCommand(update);
}

async function configureCommandMenu(commands, scope, label) {
  try {
    await telegram("setMyCommands", { commands, scope });
  } catch (error) {
    console.error(`Telegram command menu setup failed for ${label}:`, error.message);
  }
}

async function configureTelegram() {
  await configureCommandMenu(groupBotCommands, undefined, "default scope");
  await configureCommandMenu(
    groupBotCommands,
    { type: "all_group_chats" },
    "all groups"
  );
  for (const ownerId of allowedTelegramIds) {
    await configureCommandMenu(
      ownerBotCommands,
      { type: "chat", chat_id: Number(ownerId) },
      `private chat ${ownerId}`
    );
  }

  const webhookUrl = publicWebhookUrl();
  if (!webhookUrl) {
    console.warn("PUBLIC_URL is not set; Telegram webhook was not configured.");
    return;
  }

  const webhookOptions = {
    url: webhookUrl,
    allowed_updates: ["message", "my_chat_member"]
  };

  if (TELEGRAM_WEBHOOK_SECRET) {
    webhookOptions.secret_token = TELEGRAM_WEBHOOK_SECRET;
  }

  await telegram("setWebhook", webhookOptions);
  console.log(`Telegram webhook configured: ${webhookUrl}`);
}

function requestBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

const server = http.createServer(async (request, response) => {
  const requestStartedAt = Date.now();
  try {
    const requestPath = new URL(
      request.url ?? "/",
      `http://${request.headers.host ?? "localhost"}`
    ).pathname;

    if ((request.method === "GET" || request.method === "HEAD") && requestPath === "/health") {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end(request.method === "HEAD" ? undefined : "ok");
      console.log(`HTTP ${request.method} ${requestPath} -> 200 in ${Date.now() - requestStartedAt} ms`);
      return;
    }

    if (request.method === "POST" && request.url === normalizePath(WEBHOOK_PATH)) {
      if (
        TELEGRAM_WEBHOOK_SECRET &&
        request.headers["x-telegram-bot-api-secret-token"] !== TELEGRAM_WEBHOOK_SECRET
      ) {
        response.writeHead(403);
        response.end("forbidden");
        return;
      }

      const body = await requestBody(request);
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("ok");
      console.log(
        `Telegram webhook accepted in ${Date.now() - requestStartedAt} ms ` +
        `(process: ${processInstanceId}, configuredServerId: ${EXAROTON_SERVER_ID}, ` +
        `host: ${request.headers.host ?? "unknown"})`
      );

      if (body) {
        void handleUpdate(JSON.parse(body)).catch((error) => {
          console.error("Update failed:", error);
        });
      }
      return;
    }

    response.writeHead(404);
    response.end("not found");
  } catch (error) {
    console.error("HTTP request failed:", error);
    response.writeHead(500);
    response.end("internal server error");
  }
});

server.listen(Number(PORT), "0.0.0.0", async () => {
  console.log(
    `Bot server is listening on port ${PORT} ` +
    `(process: ${processInstanceId}, configuredServerId: ${EXAROTON_SERVER_ID}, ` +
    `publicUrl: ${PUBLIC_URL ?? "unset"})`
  );

  const exarotonWebsocket = minecraftServer.getWebsocketClient();
  exarotonWebsocket.reconnectTimeout = 15_000;
  exarotonWebsocket.on("error", (error) => {
    consoleSubscriptionNeedsRefresh = true;
    console.error("exaroton WebSocket error; automatic reconnect is enabled:", error.message);
  });

  try {
    await configureTelegram();
  } catch (error) {
    console.error("Telegram configuration failed:", error);
  }

  let initialServer;
  try {
    initialServer = await refreshServer();
  } catch (error) {
    console.error("Initial exaroton status request failed; continuing with the WebSocket watcher:", error);
  }

  const initialStatus = initialServer?.status;
  attachStatusWatcher(initialStatus, initialServer?.players?.list);
  try {
    minecraftServer.subscribe();
    ensureConsoleSubscription("process startup");
    const initialDescription = Number.isInteger(initialStatus)
      ? displayStatus(initialStatus)
      : "waiting for first status event";
    console.log(`Status watcher attached (initial: ${initialDescription})`);
  } catch (error) {
    console.error("Status WebSocket subscription failed:", error);
  }
});
