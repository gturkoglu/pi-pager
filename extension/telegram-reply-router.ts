import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";

const ROUTER_BASE = process.env.PI_TG_ROUTER || "http://127.0.0.1:8711";
const NOTIFY_DELAY_MS = Number(process.env.PI_TG_NOTIFY_DELAY_MS || "120000");

interface InboundPayload {
	text?: string;
	telegram?: {
		chatId?: number;
		messageId?: number;
		replyToMessageId?: number | null;
	};
}

function sha1(value: string): string {
	return crypto.createHash("sha1").update(value).digest("hex");
}

function extractTextFromAgentEnd(event: unknown): string {
	if (!event || typeof event !== "object") return "";
	const record = event as { messages?: Array<{ content?: Array<{ type?: string; text?: string }> }> };
	const messages = record.messages ?? [];
	const parts: string[] = [];
	for (const msg of messages) {
		for (const chunk of msg.content ?? []) {
			if (chunk.type === "text" && typeof chunk.text === "string") {
				parts.push(chunk.text);
			}
		}
	}
	return parts.join("\n").trim();
}

async function postJson(url: string, payload: unknown): Promise<void> {
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(payload),
	});
	if (!res.ok) {
		throw new Error(`POST ${url} failed: ${res.status}`);
	}
}

export default function (pi: ExtensionAPI) {
	let sessionKey = "unknown";
	let sessionLabel = "session";
	let lastPrompt = "";
	let lastPromptSource: "interactive" | "rpc" | "extension" = "interactive";
	let lastInputText = "";
	let lastInputSource: "interactive" | "rpc" | "extension" = "interactive";
	let server: http.Server | null = null;
	let lastTerminalInputAt = 0;
	let pendingNotifyTimer: NodeJS.Timeout | null = null;

	// Status bar state
	let currentCtx: { ui: { setStatus: (key: string, text: string | undefined) => void; notify: (message: string, type: "info" | "warning" | "error") => void; theme: { fg: (color: string, text: string) => string } }; hasUI: boolean } | null = null;
	let isConnected = false;
	let lastErrorNotifyAt = 0;
	let isEnabled = true;

	function updateStatus(status: "connected" | "disconnected" | "error" | "receiving" | "disabled", showNotify = false) {
		if (!currentCtx?.hasUI) return;
		const { ui } = currentCtx;
		const theme = ui.theme;

		switch (status) {
			case "connected":
				isConnected = true;
				ui.setStatus("telegram", theme.fg("success", "📱 Telegram"));
				break;
			case "disconnected":
				isConnected = false;
				ui.setStatus("telegram", theme.fg("dim", "📱 Telegram (offline)"));
				break;
			case "error":
				isConnected = false;
				ui.setStatus("telegram", theme.fg("error", "📱 Telegram (error)"));
				// Rate-limit error notifications (max once per 30 seconds)
				if (showNotify && Date.now() - lastErrorNotifyAt > 30000) {
					lastErrorNotifyAt = Date.now();
					ui.notify("Telegram router unreachable", "warning");
				}
				break;
			case "receiving":
				ui.setStatus("telegram", theme.fg("accent", "📱 Telegram ←"));
				// Reset to connected after a short delay
				setTimeout(() => {
					if (isConnected && currentCtx?.hasUI) {
						ui.setStatus("telegram", theme.fg("success", "📱 Telegram"));
					}
				}, 1000);
				break;
			case "disabled":
				ui.setStatus("telegram", theme.fg("dim", "📱 Telegram (disabled)"));
				break;
		}
	}

	async function checkHealth(): Promise<{ ok: boolean; sessions?: number; uptime?: number }> {
		try {
			const res = await fetch(`${ROUTER_BASE}/health`);
			if (!res.ok) return { ok: false };
			return await res.json() as { ok: boolean; sessions?: number; uptime?: number };
		} catch {
			return { ok: false };
		}
	}

	async function sendTestMessage(): Promise<boolean> {
		try {
			await postJson(`${ROUTER_BASE}/notify`, {
				sessionKey,
				label: sessionLabel,
				prompt: "",
				text: "🧪 Test message from pi-pager",
			});
			return true;
		} catch {
			return false;
		}
	}

	async function sendTypingIndicator(): Promise<void> {
		if (!isEnabled) return;
		try {
			await fetch(`${ROUTER_BASE}/typing`, { method: "POST" });
		} catch {
			// ignore - typing indicator is best-effort
		}
	}

	// Commands
	pi.registerCommand("tg-status", {
		description: "Show Telegram router status",
		handler: async (_args, ctx) => {
			const health = await checkHealth();
			if (health.ok) {
				const uptime = health.uptime ? `${Math.floor(health.uptime / 60)}m` : "?";
				ctx.ui.notify(`Router: online | Sessions: ${health.sessions ?? 0} | Uptime: ${uptime} | Enabled: ${isEnabled}`, "info");
				updateStatus("connected");
			} else {
				ctx.ui.notify("Router: offline", "error");
				updateStatus("error");
			}
		},
	});

	pi.registerCommand("tg-test", {
		description: "Send a test message to Telegram",
		handler: async (_args, ctx) => {
			if (!isEnabled) {
				ctx.ui.notify("Telegram is disabled. Use /tg-enable first.", "warning");
				return;
			}
			const ok = await sendTestMessage();
			if (ok) {
				ctx.ui.notify("Test message sent to Telegram", "info");
			} else {
				ctx.ui.notify("Failed to send test message", "error");
				updateStatus("error", true);
			}
		},
	});

	pi.registerCommand("tg-enable", {
		description: "Enable Telegram notifications",
		handler: async (_args, ctx) => {
			isEnabled = true;
			const health = await checkHealth();
			if (health.ok) {
				updateStatus("connected");
				ctx.ui.notify("Telegram enabled", "info");
			} else {
				updateStatus("error", true);
			}
		},
	});

	pi.registerCommand("tg-disable", {
		description: "Disable Telegram notifications",
		handler: async (_args, ctx) => {
			isEnabled = false;
			updateStatus("disabled");
			ctx.ui.notify("Telegram disabled", "info");
		},
	});

	pi.on("input", async (event) => {
		const e = event as { text?: unknown; source?: unknown };
		lastInputText = typeof e.text === "string" ? e.text : "";
		lastInputSource =
			e.source === "rpc" || e.source === "extension" || e.source === "interactive" ? e.source : "interactive";

		// Only treat *terminal* input as activity that should suppress delayed Telegram notifications.
		if (lastInputSource === "interactive") {
			lastTerminalInputAt = Date.now();
			if (pendingNotifyTimer) {
				clearTimeout(pendingNotifyTimer);
				pendingNotifyTimer = null;
			}
		}
	});

	pi.on("session_start", async (_event, ctx) => {
		// Store context for status updates
		currentCtx = ctx;

		const sessionFile = ctx.sessionManager.getSessionFile() ?? `ephemeral:${process.pid}`;
		sessionKey = sha1(sessionFile);

		const envLabel = (process.env.PI_TG_LABEL || "").trim();
		const fromSessionManager = (ctx.sessionManager.getSessionName() || "").trim();
		const fromPi = (pi.getSessionName() || "").trim();
		const cwdBase = path.basename(ctx.cwd || "").trim();

		sessionLabel = (envLabel || fromSessionManager || fromPi || cwdBase || "session").replace(/\s+/g, " ").trim();
		if (sessionLabel.length > 40) sessionLabel = sessionLabel.slice(0, 40);

		const label = sessionLabel;

		server = http.createServer(async (req, res) => {
			if (req.method !== "POST" || req.url !== "/inbound") {
				res.writeHead(404);
				res.end();
				return;
			}
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk as Buffer);
			const body = Buffer.concat(chunks).toString("utf8");
			const payload = (body ? JSON.parse(body) : {}) as InboundPayload;
			const rawText = (payload.text ?? "").trim();
			if (!rawText) {
				res.writeHead(400, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: false, error: "empty text" }));
				return;
			}

			// Show receiving indicator
			updateStatus("receiving");

			let deliverAs: "followUp" | "steer" = "followUp";
			let text = rawText;
			if (rawText.startsWith("!")) {
				deliverAs = "steer";
				text = rawText.slice(1).trim();
			}
			pi.sendUserMessage(text, { deliverAs });

			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
		});

		await new Promise<void>((resolve) => {
			server?.listen(0, "127.0.0.1", () => resolve());
		});

		const addr = server.address();
		if (!addr || typeof addr === "string") {
			throw new Error("bad server address");
		}
		const callbackUrl = `http://127.0.0.1:${addr.port}`;

		try {
			await postJson(`${ROUTER_BASE}/register`, { sessionKey, callbackUrl, label });
			updateStatus("connected");
		} catch {
			updateStatus("error", true);
		}
	});

	pi.on("before_agent_start", async (event) => {
		// Remember the prompt for Telegram notification formatting.
		const e = event as { prompt?: unknown };
		lastPrompt = typeof e.prompt === "string" ? e.prompt : "";

		// Best-effort: associate prompt with last input source.
		lastPromptSource = lastInputText.trim() === lastPrompt.trim() ? lastInputSource : lastPromptSource;

		// Send typing indicator if input came from Telegram
		if (lastInputSource === "extension") {
			await sendTypingIndicator();
		}
	});

	pi.on("session_shutdown", async () => {
		if (pendingNotifyTimer) {
			clearTimeout(pendingNotifyTimer);
			pendingNotifyTimer = null;
		}
		try {
			server?.close();
		} catch {
			// ignore
		}
		server = null;
		currentCtx = null;
	});

	pi.on("agent_end", async (event) => {
		if (!isEnabled) return;

		const text = extractTextFromAgentEnd(event);
		if (!text) return;

		if (pendingNotifyTimer) {
			clearTimeout(pendingNotifyTimer);
		}

		const delay = Number.isNaN(NOTIFY_DELAY_MS) ? 0 : NOTIFY_DELAY_MS;
		pendingNotifyTimer = setTimeout(async () => {
			if (!isEnabled) return;
			if (Date.now() - lastTerminalInputAt < delay) return;
			const payload = {
				sessionKey,
				label: sessionLabel,
				prompt: lastPrompt,
				text,
			};
			try {
				await postJson(`${ROUTER_BASE}/notify`, payload);
				// Keep connected status (notification sent successfully)
			} catch {
				updateStatus("error", true);
			}
		}, delay);
	});
}
