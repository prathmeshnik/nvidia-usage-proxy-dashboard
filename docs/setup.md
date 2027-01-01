# NVIDIA API Usage Proxy + Dashboard

```
OpenCode ──(your proxy key)──► Cloudflare Worker ──(real NVIDIA key)──► integrate.api.nvidia.com
                                  │ logs token usage per request
                                  ▼
                                 D1 ──► Next.js dashboard (Cloudflare Pages)
```

- `worker/` — proxy + usage logging + dashboard API (Cloudflare Worker + D1)
- `web/` — Next.js dashboard (static export, talks to the Worker's `/api/dashboard`)

All commands below are for you to run. Nothing connects to NVIDIA, Cloudflare, or
Firebase until you run them.

## 1. Worker: install, log in, create the database

```bash
cd worker
npm install
npx wrangler login
npx wrangler d1 create nvidia-usage
```

Copy the `database_id` printed by the last command into `wrangler.jsonc`
(replacing `REPLACE_WITH_D1_DATABASE_ID`), then apply the schema:

```bash
npm run db:migrate:remote
```

## 2. Worker: set secrets, then deploy

Generate two secrets yourself first (don't reuse either anywhere else):

```bash
openssl rand -hex 24   # use for the proxy key, prefix it with sk-proxy-
openssl rand -hex 32   # use for the dashboard token
```

```bash
npx wrangler secret put NVIDIA_API_KEY     # your real nvapi-... key
npx wrangler secret put DASHBOARD_TOKEN    # paste the second random value
```

For the proxy key you can name keys per client — usage in the dashboard is
split by label. Format: `label:key,label2:key2`. Example:

```bash
npx wrangler secret put PROXY_API_KEY
# paste: opencode:sk-proxy-<first-random-value>
```

```bash
npm run deploy
```

It prints your URL, e.g. `https://nvidia-usage-proxy.<subdomain>.workers.dev`.
That URL + `/v1` is your OpenAI-compatible base URL from now on.

## 3. Smoke-test the proxy

```bash
curl https://<your-worker>/health
curl https://<your-worker>/v1/models -H "Authorization: Bearer sk-proxy-<first-random-value>"
```

Non-streaming chat request (pick any model ID from the `/v1/models` output):

```bash
curl https://<your-worker>/v1/chat/completions \
  -H "Authorization: Bearer sk-proxy-<first-random-value>" \
  -H "Content-Type: application/json" \
  -d '{"model":"<model-id>","messages":[{"role":"user","content":"Say hi"}]}'
```

Streaming request (OpenCode uses this; watch for a final chunk with `usage`):

```bash
curl -N https://<your-worker>/v1/chat/completions \
  -H "Authorization: Bearer sk-proxy-<first-random-value>" \
  -H "Content-Type: application/json" \
  -d '{"model":"<model-id>","stream":true,"messages":[{"role":"user","content":"Count to 3"}]}'
```

## 4. Point OpenCode at the proxy

Two ready-made configs live in this repo root:

- **`opencode.json`** — working config for this machine/project. Uses your
  deployed Worker URL and pins **no** model: `discovery` reads NVIDIA's whole
  catalog from the proxy's `/v1/models`, so every model appears in OpenCode's
  `/models` picker and each person/session selects their own. Nothing to edit
  when NVIDIA adds models.
- **`opencode.example.json`** — template. Copy it and replace
  `<your-worker-subdomain>` (model IDs are listed on the dashboard's Models
  page, and auto-discovered in OpenCode either way).

The proxy key is **not** in either file — it's read from the
`NVIDIA_PROXY_KEY` environment variable (`{env:NVIDIA_PROXY_KEY}`), so the
files are safe to commit/share:

```bash
export NVIDIA_PROXY_KEY=sk-proxy-<value from Settings or wrangler secret>  # your shell profile, not this repo
opencode   # run inside this directory; config applies live, no restart needed
```

Placement: this repo's `opencode.json` applies to sessions started in this
directory tree. For every project, merge `opencode.example.json`'s
`providers` block into `~/.config/opencode/opencode.json` instead.

Notes:

- The real NVIDIA key never appears in OpenCode config — the Worker swaps it
  in server-side. Requests made this way are exactly what the dashboard logs.
- On a pre-V2 OpenCode build the v1 spelling (`"provider"` + `"npm":
  "@ai-sdk/openai-compatible"` + `"options": {baseURL, apiKey}`) is the
  equivalent shape; if your build ignores `providers`, say so with
  `opencode --version` output and the file will be converted.
- No `NVIDIA_PROXY_KEY` set → OpenCode sends an empty key and the proxy
  correctly answers 401 (you'll see those as failed rows, with no token usage).

### Also: Claude Code

Claude Code can use the same proxy as an LLM gateway. It speaks the Anthropic
Messages API (`POST /v1/messages`), sends its credential as
`Authorization: Bearer …` when set via `ANTHROPIC_AUTH_TOKEN`, and can discover
the gateway's models into its `/model` picker. The Worker forwards any
`/v1/*` path upstream and (since the Anthropic-usage parser) logs
`input_tokens`/`output_tokens` too, so Claude Code traffic shows up in the
dashboard like any other client. Redeploy the Worker after pulling this
change (`cd worker && npm run deploy`) so the parser is live.

**1. Verify the upstream speaks Anthropic format through your proxy** (some
NVIDIA deployments only serve the OpenAI format — this one curl tells you):

```bash
curl -s https://<your-worker>/v1/messages \
  -H "Authorization: Bearer sk-proxy-<your-proxy-key>" \
  -H "anthropic-version: 2023-06-01" -H "Content-Type: application/json" \
  -d '{"model":"<model-id>","max_tokens":1,"messages":[{"role":"user","content":"."}]}'
# Expect: {"id":"msg_…","content":[…],"usage":{"input_tokens":…,"output_tokens":…}}
```

**2. Point Claude Code at the proxy** (note: base URL has **no** `/v1` suffix —
Claude Code appends `/v1/messages` itself. The Worker accepts the proxy key
from either `Authorization: Bearer …` (`ANTHROPIC_AUTH_TOKEN`, recommended — it
replaces a Claude login immediately) or `x-api-key` (`ANTHROPIC_API_KEY`, which
Claude Code may ask you to approve once interactively), and strips both headers
before forwarding with the real NVIDIA key):

```bash
export ANTHROPIC_BASE_URL=https://<your-worker>
export ANTHROPIC_AUTH_TOKEN=sk-proxy-<your-proxy-key>
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1   # adds gateway models to /model
export ANTHROPIC_MODEL=<model-id-you-want-by-default>
# Pin every role to that same model so background/small-model calls don't
# aim at a nonexistent Claude model name:
export ANTHROPIC_DEFAULT_OPUS_MODEL=<model-id>
export ANTHROPIC_DEFAULT_SONNET_MODEL=<model-id>
export ANTHROPIC_DEFAULT_HAIKU_MODEL=<model-id>
claude   # then /status should show the base URL + Auth token; pick models with /model
```

Persist by putting the same `env` block in `~/.claude/settings.json` — never
in a project's committed `.claude/settings.json` (it would leak the key).

**Fallback if step 1 returns 404 `model not found`** (verified with
`qwen/qwen4-35b-a3b` and `nvidia/nemotron-3.5-super-vl-120b-a12b`): the NVIDIA
gateway does not expose these catalog models on its Anthropic endpoint, even
though they work via `/v1/chat/completions`. Translate with LiteLLM instead —
it speaks Anthropic to Claude Code and OpenAI to this proxy, so traffic is
still logged by the dashboard. A ready-made config is in
`litellm.claude.yaml` (alias `qwen-nvidia`; change `litellm_params.model` for
other models). In one terminal (with `ANTHROPIC_AUTH_TOKEN` set to your proxy
key):

```bash
litellm --config litellm.claude.yaml --host 127.0.0.1 --port 4000
# if litellm is not installed: pip install litellm
```

In a second terminal:

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:4000
export ANTHROPIC_AUTH_TOKEN=dummy-local
export ANTHROPIC_MODEL=qwen-nvidia
export ANTHROPIC_DEFAULT_OPUS_MODEL=qwen-nvidia
export ANTHROPIC_DEFAULT_SONNET_MODEL=qwen-nvidia
export ANTHROPIC_DEFAULT_HAIKU_MODEL=qwen-nvidia
claude
```

Either way, only the proxy key ever reaches a client machine; the real
NVIDIA key stays in the Worker.

## 5. Dashboard: run locally

```bash
cd ../web
npm install
cp .env.local.example .env.local
# edit .env.local: NEXT_PUBLIC_API_URL=https://<your-worker>
npm run dev        # http://localhost:3000 — enter your DASHBOARD_TOKEN
```

## 6. Dashboard: deploy to Cloudflare Pages

`NEXT_PUBLIC_API_URL` is baked in at build time, so set it before building:

```bash
cd web
NEXT_PUBLIC_API_URL=https://<your-worker> npm run build
npx wrangler pages deploy out --project-name nvidia-usage-dashboard --branch main
```

Always pass `--branch main` (or run `npm run deploy`) — direct uploads default to the current git branch, and any branch other than the Pages project's production branch (`main`) becomes a preview deployment instead of updating the main `nvidia-usage-dashboard.pages.dev` site.

(Follow the prompt the first time to create the Pages project. Or connect this
repo in the Cloudflare dashboard → Pages, with build command `npm run build`,
output directory `out`, and `NEXT_PUBLIC_API_URL` set as an environment
variable.)

## 7. Settings page (key management)

The dashboard's **Settings** page creates, reveals, copies, disables, and
deletes proxy keys and admin (dashboard login) tokens. Generated keys are
stored in D1 both as a SHA-256 hash (used for authentication) and as a value
readable only by an authenticated Settings request. Keys created before
`0005_key_value.sql` cannot be recovered; delete and recreate them to reveal
them. The upstream NVIDIA key can also be added or rotated from Settings; it is
stored server-side in D1 (`settings` table) and takes precedence over the
`NVIDIA_API_KEY` Worker secret, which remains supported as a fallback and for
initial setup. The expected `PROXY_API_KEY` / `DASHBOARD_TOKEN` env values stay
in Worker secrets (Cloudflare cannot return secret values), so Settings
displays them as status only. Apply `0007_settings.sql` (or run `./deploy.sh`)
before saving an NVIDIA key from the browser.

Apply pending migrations and redeploy with the repo-root script:

```bash
./deploy.sh
```

Your existing `PROXY_API_KEY` / `DASHBOARD_TOKEN` secrets keep working
unchanged; keys created in Settings are checked in addition to them.

## Notes / known limits

- **Streaming token counts** depend on NVIDIA returning `usage` in the final
  stream chunk. The Worker requests it via `stream_options.include_usage`.
  Requests where a model doesn't return usage show as `—` and are counted in
  the dashboard's "without reported usage" note.
- **Prompt/response text is never stored** — only token counts, model, timing,
  status, and which proxy key was used.
- **Realtime feed:** the Overview page holds a WebSocket to the Worker's
  `/api/live` endpoint (a single Durable Object broadcasts `started` /
  `progress` / `completed` events). Open the dashboard, then send a request —
  it appears instantly with elapsed time, first-token time, and chunk count,
  then its token totals on completion (which also refreshes the stats). The
  15s polling remains as a fallback. Requires the `LIVE_FEED` Durable Object
  binding in `wrangler.jsonc`; just redeploy (`npm run deploy` in `worker/`)
  after pulling this change — no new secrets or tables.
- **Concurrency** in aggregate stats is requests-per-range; the live feed
  above is the in-flight view while a dashboard is open.
- The dashboard token is kept in `sessionStorage` only — it is not sent
  anywhere except your own Worker. Treat the proxy key like a real API key:
  anyone holding it can spend your NVIDIA quota.
- Local iteration without deploying: `cd worker && cp .dev.vars.example .dev.vars`,
  fill it in, `npm run db:migrate:local`, `npm run dev` (Worker on
  `http://localhost:8787` — point `NEXT_PUBLIC_API_URL` there).
