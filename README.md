<img src="./photo_2026-12-14_09-51-39.jpg" width="110" alt="Zek" />

# Zek

Personal Telegram AI agent built with Next.js, Gemini, GramJS, and Neon Postgres.

## Features

- **Owner Assistant:** Answers when mentioned (`zek`), remembers chat context & memories, handles photos/voice notes, and searches the web (`Tavily` / `Exa`) with sources.
- **Email & DMs:** Reads/searches Gmail and drafts emails for explicit `zek yes` approval; reads personal DMs read-only.
- **Guest Filtering & Urgent Call:** Screens stranger DMs for urgency, forwards urgent/client messages, and rings your Telegram/phone.
- **Channel Support:** Answers comments in your channel group and posts directly only when told (`tell us here` / `send it here`).

## Setup

1. Install dependencies and configure `.env` from `.env.example`.
2. Initialize database tables: `npm run db:init`
3. Log Telegram sessions in: `npm run tg:login` (and optionally `npm run tg:personal`)
4. Run `npm run worker` on a single persistent host (recommended, avoids daily `SESSION_REVOKED` from serverless IP rotation) or use `Dockerfile`; for Vercel serverless dev/fallback, poll `/api/poll?key=<CRON_SECRET>` and set `ENABLE_POLLING=false` when the worker is active.
