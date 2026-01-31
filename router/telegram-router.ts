import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const BOT_TOKEN = process.env.TG_BOT_TOKEN;
const CHAT_ID = Number(process.env.TG_CHAT_ID);
const ALLOWED_USER_IDS = (process.env.TG_ALLOWED_USER_IDS || "")
	.split(",")
	.filter(Boolean)
	.map((id) => Number(id));

const STATE_FILE = process.env.TG_ROUTER_STATE || "./tg-router-state.json";
const ROUTER_HOST = process.env.TG_ROUTER_HOST || "127.0.0.1";
const ROUTER_PORT = Number(process.env.TG_ROUTER_PORT || "8711");

// Telegram has a hard message limit (~4096 chars). We keep the quoted prompt short.
const PROMPT_MAX_LINES = Number(process.env.TG_PROMPT_MAX_LINES || "12");
const PROMPT_MAX_CHARS = Number(process.env.TG_PROMPT_MAX_CHARS || "800");
const TG_MESSAGE_MAX_CHARS = 4000; // Leave some margin from 4096 limit

// Reply-routing map TTL (keeps tg-router-state.json from growing forever)
const MSGMAP_TTL_DAYS = Number(process.env.TG_MSGMAP_TTL_DAYS || "30");
const MSGMAP_TTL_MS = (Number.isFinite(MSGMAP_TTL_DAYS) ? MSGMAP_TTL_DAYS : 30) * 24 * 60 * 60 * 1000;

if (!BOT_TOKEN || Number.isNaN(CHAT_ID)) {
	throw new Error("Set TG_BOT_TOKEN and TG_CHAT_ID env vars.");
}

interface MsgMapEntry {
	sessionKey: string;
	ts: number;
}

interface RouterState {
	offset: number;
	msgMap: Record<string, MsgMapEntry>;
	lastActiveByChat: Record<string, string>;
}

interface SessionInfo {
	callbackUrl: string;
	label?: string;
	lastSeen: number;
}

interface TelegramMessage {
	message_id: number;
	text?: string;
	chat?: { id?: number };
	from?: { id?: number };
	reply_to_message?: { message_id?: number };
}

interface TelegramUpdate {
	update_id: number;
	message?: TelegramMessage;
}

interface InboundPayload {
	text?: string;
	telegram?: {
		chatId?: number;
		messageId?: number;
		replyToMessageId?: number | null;
	};
}

interface RegisterPayload {
	sessionKey?: string;
	callbackUrl?: string;
	label?: string;
}

interface NotifyPayload {
	sessionKey?: string;
	label?: string;
	prompt?: string;
	text?: string;
}

interface TypingPayload {
	sessionKey?: string;
}

const sessions = new Map<string, SessionInfo>();

function msgKey(chatId: number, messageId: number): string {
	return `${chatId}:${messageId}`;
}

function parseMsgMap(raw: unknown): Record<string, MsgMapEntry> {
	// If the state file has an unexpected shape, we just drop msgMap.
	// (No migration/compat logic on purpose.)
	if (!raw || typeof raw !== "object") return {};

	const result: Record<string, MsgMapEntry> = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!value || typeof value !== "object") continue;
		const v = value as { sessionKey?: unknown; ts?: unknown };
		if (typeof v.sessionKey !== "string") continue;
		if (typeof v.ts !== "number" || !Number.isFinite(v.ts)) continue;
		result[key] = { sessionKey: v.sessionKey, ts: v.ts };
	}
	return result;
}

function isExpired(ts: number): boolean {
	// Allow disabling TTL by setting TG_MSGMAP_TTL_DAYS=0
	if (!Number.isFinite(MSGMAP_TTL_MS) || MSGMAP_TTL_MS <= 0) return false;
	return Date.now() - ts > MSGMAP_TTL_MS;
}

function pruneExpiredMsgMap(state: RouterState): void {
	for (const [key, entry] of Object.entries(state.msgMap)) {
		if (isExpired(entry.ts)) {
			delete state.msgMap[key];
		}
	}
}

async function loadState(): Promise<RouterState> {
	if (!existsSync(STATE_FILE)) {
		return { offset: 0, msgMap: {}, lastActiveByChat: {} };
	}
	const text = await readFile(STATE_FILE, "utf8");
	const parsed = JSON.parse(text) as { offset?: unknown; msgMap?: unknown; lastActiveByChat?: unknown };
	const state: RouterState = {
		offset: typeof parsed.offset === "number" && Number.isFinite(parsed.offset) ? parsed.offset : 0,
		msgMap: parseMsgMap(parsed.msgMap),
		lastActiveByChat:
			parsed.lastActiveByChat && typeof parsed.lastActiveByChat === "object"
				? (parsed.lastActiveByChat as Record<string, string>)
				: {},
	};
	pruneExpiredMsgMap(state);
	return state;
}

async function saveState(state: RouterState): Promise<void> {
	await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
}

async function tgCall<T>(method: string, payload: unknown): Promise<T> {
	const url = `https://api.telegram.org/bot${BOT_TOKEN}/${method}`;
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(payload),
	});
	const json = (await res.json()) as { ok: boolean; result?: T; description?: string; error_code?: number };
	if (!json.ok || !json.result) {
		throw new Error(`Telegram error ${json.error_code ?? "unknown"}: ${json.description ?? "unknown"}`);
	}
	return json.result;
}

function escapeMarkdownV2(text: string): string {
	// Telegram MarkdownV2 reserved characters: _ * [ ] ( ) ~ ` > # + - = | { } . ! \
	return text.replace(/([_\*\[\]\(\)~`>#+\-=|{}.!\\])/g, "\\$1");
}

function truncatePrompt(prompt: string): string {
	const maxLines = Number.isFinite(PROMPT_MAX_LINES) && PROMPT_MAX_LINES > 0 ? PROMPT_MAX_LINES : 12;
	const maxChars = Number.isFinite(PROMPT_MAX_CHARS) && PROMPT_MAX_CHARS > 0 ? PROMPT_MAX_CHARS : 800;

	let lines = prompt.split(/\r?\n/);
	let truncated = false;

	if (lines.length > maxLines) {
		lines = lines.slice(0, maxLines);
		truncated = true;
	}

	let text = lines.join("\n").trimEnd();
	if (text.length > maxChars) {
		text = text.slice(0, maxChars).trimEnd();
		truncated = true;
	}

	if (truncated) {
		text += "\n… (truncated)";
	}

	return text;
}

function quoteMarkdownV2(text: string): string {
	// Telegram renders lines starting with '>' as quotes.
	// Prefix every line so multi-line prompts are quoted nicely.
	return text
		.split(/\r?\n/)
		.map((line) => `> ${escapeMarkdownV2(line)}`)
		.join("\n");
}

function stripPromptEcho(assistantText: string, prompt: string): string {
	const p = prompt.trim();
	if (!p) return assistantText;

	const original = assistantText;
	const a = assistantText.trimStart();

	if (!a.startsWith(p)) return original;

	let rest = a.slice(p.length);
	// Drop immediate whitespace/newlines after the echoed prompt
	rest = rest.replace(/^\s*\n+/, "\n").trimStart();

	return rest.length > 0 ? rest : original;
}

function splitMessage(text: string, maxLen = TG_MESSAGE_MAX_CHARS): string[] {
	if (text.length <= maxLen) return [text];

	const chunks: string[] = [];
	let remaining = text;

	while (remaining.length > 0) {
		if (remaining.length <= maxLen) {
			chunks.push(remaining);
			break;
		}

		// Try to split at a newline
		let splitAt = remaining.lastIndexOf("\n", maxLen);
		if (splitAt < maxLen * 0.3) {
			// No good newline found, try space
			splitAt = remaining.lastIndexOf(" ", maxLen);
		}
		if (splitAt < maxLen * 0.3) {
			// No good split point, force split
			splitAt = maxLen;
		}

		chunks.push(remaining.slice(0, splitAt).trimEnd());
		remaining = remaining.slice(splitAt).trimStart();
	}

	return chunks;
}

async function sendToTelegramMarkdownV2(text: string): Promise<TelegramMessage> {
	return tgCall<TelegramMessage>("sendMessage", {
		chat_id: CHAT_ID,
		text,
		parse_mode: "MarkdownV2",
		disable_web_page_preview: true,
	});
}

async function deliverToSession(sessionKey: string, inbound: InboundPayload): Promise<boolean> {
	const session = sessions.get(sessionKey);
	if (!session) return false;
	try {
		const res = await fetch(`${session.callbackUrl}/inbound`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(inbound),
		});
		return res.ok;
	} catch {
		return false;
	}
}

const state = await loadState();

Bun.serve({
	host: ROUTER_HOST,
	port: ROUTER_PORT,
	async fetch(req) {
		const url = new URL(req.url);

		// Health check endpoint
		if (req.method === "GET" && url.pathname === "/health") {
			return new Response(JSON.stringify({ 
				ok: true, 
				sessions: sessions.size,
				uptime: Math.floor(process.uptime()),
			}), {
				headers: { "content-type": "application/json" },
			});
		}

		// List active sessions
		if (req.method === "GET" && url.pathname === "/sessions") {
			const list = [...sessions.entries()].map(([key, info]) => ({
				key,
				label: info.label,
				lastSeen: info.lastSeen,
				age: Math.floor((Date.now() - info.lastSeen) / 1000),
			}));
			return new Response(JSON.stringify({ ok: true, sessions: list }), {
				headers: { "content-type": "application/json" },
			});
		}

		// Send typing indicator
		if (req.method === "POST" && url.pathname === "/typing") {
			try {
				await tgCall("sendChatAction", { chat_id: CHAT_ID, action: "typing" });
				return new Response(JSON.stringify({ ok: true }), {
					headers: { "content-type": "application/json" },
				});
			} catch (err) {
				return new Response(JSON.stringify({ ok: false, error: String(err) }), {
					status: 500,
					headers: { "content-type": "application/json" },
				});
			}
		}

		if (req.method === "POST" && url.pathname === "/register") {
			const body = (await req.json()) as RegisterPayload;
			if (!body.sessionKey || !body.callbackUrl) {
				return new Response(JSON.stringify({ ok: false, error: "missing sessionKey/callbackUrl" }), {
					status: 400,
					headers: { "content-type": "application/json" },
				});
			}
			sessions.set(body.sessionKey, {
				callbackUrl: body.callbackUrl,
				label: body.label,
				lastSeen: Date.now(),
			});
			return new Response(JSON.stringify({ ok: true }), {
				headers: { "content-type": "application/json" },
			});
		}

		if (req.method === "POST" && url.pathname === "/notify") {
			const body = (await req.json()) as NotifyPayload;
			if (!body.sessionKey || !body.text) {
				return new Response(JSON.stringify({ ok: false, error: "missing sessionKey/text" }), {
					status: 400,
					headers: { "content-type": "application/json" },
				});
			}
			const label = (body.label || sessions.get(body.sessionKey)?.label || "session").trim();
			const header = `*${escapeMarkdownV2(label)}* — agent finished`;
			const promptRaw = (body.prompt || "").trim();
			const prompt = promptRaw ? truncatePrompt(promptRaw) : "";
			const quote = prompt ? `${quoteMarkdownV2(prompt)}\n\n` : "";

			const assistantText = stripPromptEcho(body.text, promptRaw);
			const escapedText = escapeMarkdownV2(assistantText);
			
			// Split long messages
			const chunks = splitMessage(escapedText);
			let firstMsgId: number | null = null;

			for (let i = 0; i < chunks.length; i++) {
				const isFirst = i === 0;
				const isLast = i === chunks.length - 1;
				const partIndicator = chunks.length > 1 ? `\n\n_\\(${i + 1}/${chunks.length}\\)_` : "";
				
				let msgText: string;
				if (isFirst) {
					msgText = `${header}\n\n${quote}${chunks[i]}${isLast ? "" : partIndicator}`;
				} else {
					msgText = `${chunks[i]}${isLast ? "" : partIndicator}`;
				}

				const msg = await sendToTelegramMarkdownV2(msgText);
				if (isFirst) {
					firstMsgId = msg.message_id;
				}
			}

			if (firstMsgId) {
				const key = msgKey(CHAT_ID, firstMsgId);
				state.msgMap[key] = { sessionKey: body.sessionKey, ts: Date.now() };
			}
			pruneExpiredMsgMap(state);
			await saveState(state);
			return new Response(JSON.stringify({ ok: true, telegramMessageId: firstMsgId }), {
				headers: { "content-type": "application/json" },
			});
		}

		return new Response(JSON.stringify({ ok: false, error: "not found" }), {
			status: 404,
			headers: { "content-type": "application/json" },
		});
	},
});

async function pollLoop(): Promise<void> {
	while (true) {
		try {
			const updates = await tgCall<TelegramUpdate[]>("getUpdates", {
				offset: state.offset || 0,
				timeout: 25,
				allowed_updates: ["message"],
			});

			for (const upd of updates) {
				state.offset = upd.update_id + 1;
				const msg = upd.message;
				if (!msg || msg.chat?.id !== CHAT_ID) continue;

				const fromId = msg.from?.id;
				if (ALLOWED_USER_IDS.length > 0 && (!fromId || !ALLOWED_USER_IDS.includes(fromId))) {
					continue;
				}

				const text = msg.text || "";
				let targetSessionKey: string | null = null;
				let routedViaReply = false;

				if (msg.reply_to_message?.message_id) {
					const key = msgKey(CHAT_ID, msg.reply_to_message.message_id);
					const entry = state.msgMap[key];
					if (entry && !isExpired(entry.ts)) {
						targetSessionKey = entry.sessionKey;
						routedViaReply = true;
					} else {
						// Expired or missing mapping
						if (entry) delete state.msgMap[key];
						targetSessionKey = null;
					}
				}

				if (!targetSessionKey) {
					targetSessionKey = state.lastActiveByChat[String(CHAT_ID)] || null;
				}

				if (!targetSessionKey) {
					await sendToTelegramMarkdownV2(
						escapeMarkdownV2("I couldn't figure out which session to route this to. Please reply to a bot message."),
					);
					continue;
				}

				const ok = await deliverToSession(targetSessionKey, {
					text,
					telegram: {
						chatId: CHAT_ID,
						messageId: msg.message_id,
						replyToMessageId: msg.reply_to_message?.message_id ?? null,
					},
				});

				if (ok) {
					state.lastActiveByChat[String(CHAT_ID)] = targetSessionKey;
					pruneExpiredMsgMap(state);
					await saveState(state);
				} else {
					if (routedViaReply) {
						await sendToTelegramMarkdownV2(
							escapeMarkdownV2("Couldn't deliver the message to the session (it may be offline)."),
						);
					} else {
						// We fell back to "last active" session but it didn't work. Clear it and ask user to reply.
						delete state.lastActiveByChat[String(CHAT_ID)];
						pruneExpiredMsgMap(state);
						await saveState(state);
						await sendToTelegramMarkdownV2(
							escapeMarkdownV2("No active session selected. Please reply to a bot message."),
						);
					}
				}
			}

			pruneExpiredMsgMap(state);
			await saveState(state);
		} catch (err) {
			console.error("pollLoop error", err);
			await sleep(1500);
		}
	}
}

console.log(`telegram-router listening on http://${ROUTER_HOST}:${ROUTER_PORT}`);
void pollLoop();
