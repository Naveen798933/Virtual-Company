# Virtual Company V3.3 — Production Architecture & Deployment Guide

## 1. Hybrid Cloud Architecture

```mermaid
flowchart LR
  User["User Browser"] -->|"HTTPS"| Vercel["Vercel (Frontend / Previews)"]
  User -->|"REST / SSE / WebSocket"| Backend["Render / Railway (Node.js Control Center)"]
  Backend -->|"TLS + RLS"| Supabase["Supabase (PostgreSQL 16)"]
  Backend -->|"BullMQ"| Redis["Managed Redis (Upstash / Render Redis)"]
  Backend -->|"REST API"| GitHub["GitHub Auto-PR"]
  Backend -->|"REST API"| Gemini["Gemini / Multi-Model Gateway"]
```

## 2. Persistent Backend Hosting Comparison (Free-Tier Friendly)
| Platform | Free Tier | WebSockets / SSE | Background Workers | Best For |
| :--- | :--- | :--- | :--- | :--- |
| **Render** (`render.yaml`) | 750 hrs/mo free | Supported | Supported (in-process) | Easiest zero-config `render.yaml` deploy |
| **Railway** | \$5/mo trial credit | Supported | Supported | Fast Docker + Redis + Node.js |
| **Fly.io** | Free shared-cpu-1x | Supported | Supported | Low-latency edge containers |

## 3. Required Environment Variables
- **Database**: `DATABASE_ADAPTER=postgres`, `DATABASE_URL`, `POSTGRES_SSL=true`
- **AI**: `GEMINI_API_KEY` (optional: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`)
- **GitHub Auto-PR**: `GITHUB_TOKEN` (`Contents: Read & Write`, `Pull requests: Read & Write`)
- **Vercel Deploy**: `VERCEL_TOKEN`
- **Redis (Optional for horizontal scaling)**: `REDIS_URL` (falls back to `EmbeddedRedisServer` if unset)
