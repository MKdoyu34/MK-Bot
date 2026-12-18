# MK-Bot

A small Discord bot using discord.js v14. It answers DMs and messages that
mention it, keeps the last 20 messages per channel in memory, reads common
text/code files and basic PDF/ZIP contents, generates images, and can call
`web-scrape` and (for configured owners) `run-code`.

## Requirements

- Node.js 24.17.0 or newer
- Docker, for the isolated `run-code` tool
- ffmpeg, for video frame and audio extraction
- A Discord application and a Puter account
- An image API key for the OpenAI-compatible image service

## Discord Developer Portal setup

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications).
2. Open **Bot**, create the bot if needed, and copy its token into `DISCORD_TOKEN` in `.env`.
3. In **Bot > Privileged Gateway Intents**, turn on **Message Content Intent**.
4. Copy the application ID from **General Information** into `CLIENT_ID`.
5. Under **OAuth2 > URL Generator**, select the `bot` and `applications.commands` scopes. Grant the bot permissions to view channels, send messages, read message history, attach files, and use slash commands. Open the generated URL to invite it.

## Install and configure

```sh
npm install
cp .env.example .env
```

Set `DISCORD_TOKEN`, `CLIENT_ID`, and `IMAGE_API_KEY` in `.env`. Chat uses your
Puter account; no chat API key is needed. `CHAT_MODEL` defaults to
`qwen/qwen4-35b-a3b`. `IMAGE_BASE_URL` and `IMAGE_MODEL` default to
`https://api.openai.com/v1` and `gpt-image-1`.

To allow code execution, set `BOT_OWNER_IDS` to a comma-separated list of
trusted Discord user IDs. The code tool runs only for those users and starts a
fresh Docker container with no network, a read-only filesystem, limited CPU,
memory, process count, output, and a 10-second timeout. Docker must be
installed and running. Pull the images once before first use so the 10-second
execution limit is not consumed by image downloads:

```sh
docker pull node:24-alpine
docker pull python:3.13-alpine
```

Do not add untrusted users to `BOT_OWNER_IDS`.

## Sign in to Puter

The bot calls Puter.js directly and does not use a chat API key. Start the bot
normally and Puter.js will open its browser sign-in flow:

```sh
npm start
```

For a headless or container deployment, set `PUTER_AUTH_TOKEN` in `.env` or the
process environment with the token returned by the Puter.js Node authentication
flow. Keep this token secret and out of Git. See the
[Puter.js documentation](https://docs.puter.com/) for its Node.js auth flow.

## Deploy and start

Register global slash commands once (they may take a little while to appear):

```sh
npm run deploy-commands
npm start
```

Use `/ask` or `/image`, mention the bot in a channel, or DM it. Type
`!image <prompt>` to generate an image. Image generation requires an
OpenAI-compatible image endpoint and `IMAGE_API_KEY`.

## Notes

- Attachments are downloaded with a 10 MB limit. Text/code, basic PDF text,
  ZIP/TAR/GZIP text files, image OCR, and audio transcription are included in
  the prompt. Video is sampled for up to three frames and up to two minutes of
  audio using ffmpeg, then processed with Puter OCR/transcription. Other binary
  formats are linked but not decoded.
- Tool calls use a short JSON protocol in the chat prompt and are capped at
  five steps per response. Web scraping is limited to public HTTP(S), rejects
  private/reserved IP addresses, and does not follow more than three redirects.
- Channel history is in memory only and is lost when the process restarts.
