# pi-pager

Telegram integration for [pi coding agent](https://github.com/badlogic/pi-mono). Send Pi sessions to Telegram, route replies back.

## How it works

```
[Pi Session] ←→ [Extension] ←HTTP→ [Router] ←Telegram API→ [Telegram Bot] ←→ [You]
```

1. **Extension** - Runs inside pi, registers the session with the router, sends notifications when agent finishes
2. **Router** - Standalone service that bridges Telegram and pi sessions, handles message routing

## Setup

### 1. Create a Telegram Bot

1. Message [@BotFather](https://t.me/BotFather) on Telegram
2. Send `/newbot` and follow the prompts
3. Copy the bot token

### 2. Get your Chat ID

1. Message your new bot
2. Visit `https://api.telegram.org/bot<TOKEN>/getUpdates`
3. Find `"chat":{"id":123456789}` in the response

### 3. Configure and run the router

```bash
cd router

# Create .env file
cp .env.example .env
# Edit .env with your values

# Run the router
bun run telegram-router.ts
```

The router listens on `http://127.0.0.1:8711` by default.

### 4. Install the extension

```bash
pi install git:github.com/gturkoglu/pi-pager
```

Or for development:

```bash
pi -e /path/to/pi-pager/extension/telegram-reply-router.ts
```

## Usage

Once both router and extension are running:

- **Agent notifications** → When pi finishes a task, you get a Telegram message with the prompt and response
- **Reply to messages** → Reply to any bot message to send input to that session
- **Steering** → Prefix with `!` to send a steering message (interrupts current work)
- **Follow-up** → Normal replies queue as follow-up messages

## Environment Variables

### Router

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `TG_BOT_TOKEN` | Yes | - | Telegram bot token |
| `TG_CHAT_ID` | Yes | - | Telegram chat ID to use |
| `TG_ALLOWED_USER_IDS` | No | - | Comma-separated user IDs allowed to send messages |
| `TG_ROUTER_HOST` | No | `127.0.0.1` | Router bind address |
| `TG_ROUTER_PORT` | No | `8711` | Router port |
| `TG_PROMPT_MAX_LINES` | No | `12` | Max lines to show from prompt |
| `TG_PROMPT_MAX_CHARS` | No | `800` | Max chars to show from prompt |
| `TG_MSGMAP_TTL_DAYS` | No | `30` | Days to keep message routing map |

### Extension

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PI_TG_ROUTER` | No | `http://127.0.0.1:8711` | Router URL |
| `PI_TG_NOTIFY_DELAY_MS` | No | `120000` | Delay before sending notification (ms) |
| `PI_TG_LABEL` | No | session name | Custom label for this session |

## Multiple Sessions

The router tracks which Telegram message came from which pi session. When you reply to a message, it routes to the correct session automatically.

If you send a message without replying, it goes to the last active session. If no session is active, the bot asks you to reply to a specific message.

## License

MIT
