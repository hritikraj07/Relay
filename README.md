# Relay

A full-stack media downloader and URL inspection web application built with React, Vite, TypeScript, and Express.

## Features

- **Universal URL Resolution & Inspection**: Resolves and normalizes media URLs across supported providers, inspects available metadata and video/audio formats, and caches metadata responses.
- **Provider Adapters**: Includes adapters for YouTube, Vimeo, SoundCloud, Reddit, Archive.org, Instagram (with optional OAuth 2.0 login for Business/Creator accounts), and direct media URLs, alongside capability reporting for restricted platforms.
- **Download Queue & Job Store**: Server-side download manager with progress tracking, SSE/API job updates, and automatic temporary file cleanup.
- **Library & Export/Import**: Browse downloaded items, play media inline, and import/export library metadata.
- **Security & Hardening**: SSRF protection (`server/security/ssrf.ts`), Helmet headers, rate limiting, and Zod validation.

## Tech Stack

- **Frontend**: React 19, TypeScript, Vite, Tailwind CSS v4, Radix UI, React Router, Sonner
- **Backend**: Node.js, Express, TypeScript (`tsx`), Multer, Zod
- **Testing & Linting**: Vitest, Supertest, ESLint

## Getting Started

### Prerequisites

- Node.js (v20+ recommended)
- npm

### Installation

```bash
npm install
```

### Environment Variables

Copy `.env.example` to `.env` and adjust values as needed:

```bash
cp .env.example .env
```

Key variables in `.env.example`:

- `PORT` (default: `3001`)
- `NODE_ENV` (`development` / `production`)
- `TEMP_DIR` / `DATA_DIR` (default: `./.tmp-media` and `./.data`)
- `TEMP_CLEANUP_TTL_MINUTES`, `MAX_FILE_SIZE_MB`, `MAX_DURATION_SECONDS`
- Optional provider credentials: `YOUTUBE_API_KEY`, `VIMEO_ACCESS_TOKEN`, `SOUNDCLOUD_CLIENT_ID`
- Optional Instagram OAuth: `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET`, `INSTAGRAM_REDIRECT_URI`, `AUTH_ENCRYPTION_KEY`

### Development

Runs both the Express API server (`tsx watch`) and the Vite dev server concurrently:

```bash
npm run dev
```

Or run them separately:

```bash
npm run dev:server
npm run dev:client
```

### Build & Production

```bash
npm run build
npm start
```

### Typecheck, Lint & Test

```bash
npm run typecheck
npm run lint
npm test
```

## Project Structure

```text
├── server/          # Express API, providers, download manager, SSRF security
├── shared/          # Shared TypeScript types
├── src/             # React frontend (pages, features, components, context)
├── tests/           # Vitest + Supertest test suites
└── public/          # Static assets
```
