# Claude Ghost Auto Publisher v2

Research-assisted article drafting for Ghost CMS. Claude searches the web for current information, writes an SEO-oriented article, and creates a **Ghost draft** with source links. Public publishing is intentionally not implemented in this version.

## Features
- Anthropic Claude Messages API with server-side web search tool
- Live source research before writing; source links attached to the article draft
- Ghost Admin API post creation in `draft` status only
- SEO title, meta description, excerpt, slug, HTML and tags
- SQLite topic queue and activity log
- Configurable daily draft cap, hard-capped at 10
- Cron scheduler with timezone support (default `Asia/Kolkata`)
- Basic-auth protected dashboard and API
- Duplicate slug check

## Requirements
- Node.js 22 or later
- Ghost Admin API custom integration key
- Anthropic API key and API billing; account/model availability applies

## Install
```bash
unzip claude-ghost-auto-publisher-v2.zip
cd claude-ghost-auto-publisher-v2
cp .env.example .env
nano .env
npm install
npm run check
npm start
```
Open `http://localhost:3030`. For a server, put it behind HTTPS and a reverse proxy.

## Configure Ghost
In Ghost Admin, go to **Settings → Integrations → Add custom integration**. Copy the Admin API key, usually `id:secret`, into `GHOST_ADMIN_API_KEY`. Set `GHOST_URL` to the canonical site URL, e.g. `https://example.com`.

## Configure Anthropic
Create an API key in the Anthropic Console and set `ANTHROPIC_API_KEY`. The default model is `claude-sonnet-5-5`; change `CLAUDE_MODEL` to a model enabled for your account. The application calls Anthropic's web search tool, which may incur additional API usage/costs.

## Ten drafts per day
`DAILY_DRAFT_LIMIT=10` is the default and server-side cap; values above 10 are clamped to 10. The scheduler processes up to the remaining daily quota from enabled topics. Make sure you provide at least ten enabled topics if you expect ten distinct daily drafts. A topic is consumed once per daily run position; maintain a topic queue sized for your intended cadence.

Default cron is `0 8 * * *` (08:00 Asia/Kolkata). Adjust `PUBLISH_CRON` and `TIMEZONE` as needed. Manual dashboard generation also uses the same daily limit.

## Important limitations and editorial review
- Claude web search citations and source links are retained where provided by the API; source extraction can be incomplete. Verify each source and fact manually.
- Live web search does not guarantee exhaustive research or truth. Confirm dates, official notices, numbers and claims before publication.
- Draft-only: posts are always created with `status: draft`; there is no public publish control in this build.
- Featured image generation/upload is not included yet.
- Ten articles/day can generate substantial API use. Monitor Anthropic usage and Ghost performance.
- The dashboard uses HTTP Basic Auth. Deploy only behind HTTPS; use a strong password, restrict inbound access, keep `.env` private, and back up `publisher.sqlite`.

## Environment variables
See `.env.example`. Never commit `.env`, API keys, SQLite data, logs, or production credentials.
