# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

`maildebug` is a self-contained SMTP debugging server (Mailcatcher/Mailhog-style). A Go binary runs both an SMTP server (default `:1025`) that captures inbound mail and an HTTP API (default `:8100`) that serves a React UI for browsing the captured messages. The compiled UI is embedded into the Go binary at build time via `//go:embed ui/dist`, so production is a single static binary.

## Common commands

Tasks are driven by [Taskfile](https://taskfile.dev) (`task <name>`) plus per-component Bun/Go tooling. `Taskfile.yml` auto-loads `maildebug.env` and `.env`.

- Data (bolt DB + raw messages in `messages/`) lives in `MAILDEBUG_DATA` (default `./data`); the launchd service (`task services:install -- maildebug` in the brainz root) reads it from `maildebug.env`, which points at `~/Library/Application Support/maildebug`.
- `task dev` — **preferred.** `scripts/dev.ts` supervises the Go server (SMTP + HTTP API) and the Vite UI dev server (:5173) in one process, and exposes a control socket so a restart can be requested without killing Vite or asking the user: `bun run dev:restart` / `dev:status` / `dev:stop`. See "Dev supervisor (agent-restartable)" below — **agents should use `bun run dev:restart` instead of asking the user to restart anything.**
- `task server` — run the Go server with hot reload via `air` (config in `.air.toml`, builds to `tmp/main`). Still works standalone; `task dev` is the agent-friendly alternative (no file watcher, explicit restarts only).
- `task client` — run the Vite dev server for the React UI (in `ui/`, default port 5173). The UI fetches from the Go API on `:8100`.
- `task client:build` — build the UI into `ui/dist/` (must exist before `go build`, since main.go embeds it).
- `task format` — run `oxfmt` across JS/TS/JSON.
- `task test -- <recipient>` — send a sample email through the local SMTP server using `email-test/send.tsx` (passes `--email <recipient>`; templates live in `email-test/emails/`).
- `bun run test` — vitest over `scripts/**/__tests__/*.test.ts` (the dev-control protocol/server unit tests). Not part of `task test`, which is the email-sending helper above.
- `task docker:build` / `task docker:push` — build (or buildx-push multi-arch) the Docker image. `task docker:buildx` ensures the builder exists.

Lower-level commands when not using Task:

- Go: `go build ./...`, `go vet ./...`, `gofmt -l <files>`. Run `task client:build` first or builds will fail to embed `ui/dist`.
- UI: from `ui/`, `bun dev`, `bun run build` (runs `tsc -b && vite build`), `bunx tsc -b --noEmit` for type-checking only.
- Scripts (`scripts/`, the dev supervisor): `bunx tsc -p tsconfig.scripts.json --noEmit` for type-checking.
- Lint/format JS/TS: `bun run lint` (oxlint), `bun run format` (oxfmt).

Git hooks are managed by `lefthook` (installed via the `postinstall` script). `pre-commit` runs oxfmt/oxlint, `tsc --noEmit` in `ui/`, `gofmt`, `go vet`, and `go build`. `pre-push` re-runs tsc and `go build`. Don't bypass these without reason — `go build` here is what catches missing `ui/dist`.

### Dev supervisor (agent-restartable)

`scripts/dev.ts` (what `task dev` runs) owns a Unix control socket — a per-process socket file plus a
symlink at a stable shared path under `/tmp/maildebug-dev-<uid>/`, the same `dev-control` pattern
brain-core and StorePilot use, so a stopping instance never deletes its successor's socket.
`bun run dev:restart` always `go build`s the Go server into the gitignored `.maildebug-devbuild/`
dir first; a failed build leaves the currently running server (and Vite) untouched and reports the
last ~40 log lines and a non-zero exit code — no downtime from a typo. Readiness is polled against
`GET /messages?maxPerPage=1` (the cheapest existing route that proves the HTTP API, and the bbolt
storage it opens before serving anything, are actually up — there's no dedicated health endpoint).
Exit codes match `brain dev:restart`: `0` ready · `1` boot failed · `2` usage · `3` not running ·
`4` timed out. Protocol/socket code: `scripts/dev-control/` (ported from StorePilot's, not
imported — maildebug has no dependency on either brainz or storepilot); tests in
`scripts/dev-control/__tests__/*.test.ts` (`bun run test`, vitest).

The Go binary has no subcommands or data-dir flag — it always reads/writes `data/` relative to its
working directory and only `os.Getenv` / the `maildebug.env*`/`.env*` dotenv files it loads itself.
The supervisor spawns it with `cwd` at the repo root, so a `task dev` restart uses the **same**
`data/mail.bolt` and ports as `task server` would — restarting is a drop-in replacement for
Ctrl-C-and-rerun, not a second isolated instance. `MAILDEBUG_API_PORT`/`MAILDEBUG_SMTP_PORT` (from
`maildebug.env` when run through `task dev`, or the shell environment otherwise) tell the supervisor
which port to poll; `MAILDEBUG_DEV_SOCKET` overrides the control socket path (mainly for running a
second, fully isolated instance from a separate checkout — see `scripts/dev.ts`'s own comments).

## Architecture

Top-level `main.go` wires everything together:

1. **Config** — `loadConfig()` reads env vars prefixed `MAILDEBUG_` from a layered set of dotenv files (`maildebug.env.<env>.local` → `maildebug.env.local` → `maildebug.env.<env>` → `maildebug.env`, then `.env*` equivalents). godotenv does _not_ overwrite existing vars, so the order in `envFiles` is significant — earlier files have higher priority. All config lands in `types.Config`.
2. **Storage** (`storage/`) — `storm` ORM over `bbolt` (`go.etcd.io/bbolt`). The DB file lives at `data/<DB_NAME>` (default `data/mail.bolt`). `MailData` is the only registered model; `Date` is indexed. Raw RFC 822 message bytes are written separately to `data/messages/<id>` so they can be re-served if needed. Every listing sorts on `storage.orderField` = **`Id`** (capture order — `<UnixNano>-<hex>`, so lexicographic == chronological), never on `Date`: storm's `OrderBy` has no time.Time case and compares the marshalled RFC 3339 *text*, which ranks clock faces and ignores the zone offset, interleaving UTC-stamped mail (nodemailer always stamps UTC) with locally-stamped mail by exactly the offset. `session.Data` also stores `Date` as UTC so serialized timestamps have one shape. Pinned by `storage/ordering_test.go`.
3. **SMTP server** (`session/`) — built on `github.com/emersion/go-smtp`. `session.Backend` authenticates via `AuthPlain` against the configured username/password and parses incoming mail in `session.Data`:
    - `MAILDEBUG_RETENTION_DAYS` (default `0` = keep all) runs `storage.PruneOlderThan` at start and hourly (`pruneLoop` in `main.go`). It decides from the bucket keys alone — the Id's `<UnixNano>` prefix is the capture time — and never decodes a record, because the mailbox that needs pruning is the one too big to load. Pinned by `storage/prune_test.go`.
    - `s.MaxLineLength` is set from `MAILDEBUG_MAX_LINE_LENGTH` (default 1 MiB, `0` = unlimited). go-smtp's own default is 2000 chars, and it answers a longer line with `500 5.4.0 Too long line, closing connection` (or `554 … too long a line in input stream` inside `DATA`/`BDAT`) and drops the connection — senders often surface that as a hang until their socket timeout. HTML renderers such as React Email emit the body unwrapped, so a single line of tens of thousands of chars is normal; the default must stay generous. Covered by the long-line tests in `email-test/send.test.tsx`.
    - Headers are decoded via `mime.WordDecoder` (handles RFC 2047 encoded subjects/from).
    - Multipart bodies are walked recursively in `parseParts`; non-multipart bodies go through `parseSinglePart`.
    - Each part is either a `PartData` (rendered in the UI) or an `Attachment`. The split is by media type, not disposition: **anything that isn't `text/*` becomes an `Attachment`**, because `PartData.Data` is a `string` and storm's JSON encoding rewrites every invalid UTF-8 byte as U+FFFD — storing binary there silently destroys it. `Attachment.Data` is `[]byte` and round-trips as base64. `decodePart` handles `base64` and `quoted-printable` transfer encodings.
    - Inline images (`Content-Disposition: inline` + `Content-ID`, referenced from the HTML as `src="cid:<id>"`) are `Attachment`s with `ContentID` set and `Inline: true`. The UI resolves each `cid:` to the attachment endpoint (see below); they're excluded from the downloadable-attachment list.
    - The `id` stored in Storm is generated by `generateID()` as `<UnixNano>-<random hex>` — filename-safe, sortable, collision-resistant, and deliberately _not_ derived from untrusted header content (it doubles as the on-disk filename). The API's attachment route looks messages up by this id.
    - If `mail.ReadMessage` fails, the raw bytes are still persisted (with `Date = now`) so nothing is lost — only parsing is skipped.
    - On success the `dataCallback` (defined in `main.go`) writes the raw bytes to disk and persists the parsed `MailData`.
4. **HTTP API** (`api/`) — `bunrouter` with `reqlog` middleware. Endpoints:
    - `GET /messages?page=&maxPerPage=` — paginated list (default 50/page, computes `pagesCount`, includes `unread` count). Also accepts `search=`/`to=`/`from=`/`subject=`/`body=` filter params; when any is set the whole mailbox is filtered (via `storage.SearchMessages`, sharing `storage.Matches` with the MCP tools) and the result paginated.
    - Messages are served as `types.MailDataResponse`, which embeds `*MailData` and shadows `Attachments` with a byte-less `AttachmentSummary` — `Attachment.Data`'s json tag exists for storm persistence, so serving `MailData` raw would base64 every attachment into every response. New `MailData` fields are promoted automatically; only attachment-shaped changes need touching here.
    - `GET /messages/:id` — one message (full parts/headers, attachment bytes omitted).
    - `GET /messages/:id/raw?download=` — streams the true on-disk RFC 822 bytes (`data/messages/<id>`); `?download=1` sets an attachment disposition for `.eml` save.
    - `GET /messages/:id/checks` — no-network QA checks (List-Unsubscribe validation + heuristic HTML-compatibility scan) from `check.Run`.
    - `GET /messages/:id/link-check` — extracts and probes every http(s) link/image (on-demand; makes outbound requests).
    - `GET /messages/:id/spam-check` — scores the message via the configured SpamAssassin `spamd` (`check.SpamCheck`); `409` when `MAILDEBUG_SPAMASSASSIN` is unset.
    - `GET /messages/:id/attachments/:index` — base64-decodes the attachment from the stored `MailData` and streams it with the original filename/media type. It streams past `createResponse`, so it sets `Access-Control-Allow-Origin: *` itself — the screenshot capture has to _read_ these bytes (not just display them) and does so from the Vite origin in development.
    - `POST /messages/:id/read` — marks one message read (`storage.MarkRead`).
    - `DELETE /messages/:id` — delete one (record + on-disk raw). `DELETE /messages` — wipe all.
    - `GET /events` — Server-Sent Events stream (`text/event-stream`); the SMTP `dataCallback` publishes a new-message event to `events.Hub`, which the UI consumes for live updates + browser notifications. Relies on `http.Flusher` (preserved through `reqlog`'s `httpsnoop` wrapper).
    - All responses go through `createResponse`/`createErrorResponse` which set permissive CORS (`*`).
    - `OPTIONS /*p` returns `200` with `Access-Control-Allow-*: *` for CORS preflight.
5. **MCP server** (`mcpserver/`) — a Model Context Protocol server (official `github.com/modelcontextprotocol/go-sdk`) so LLMs/agents can verify captured email. Built once via `mcpserver.New(storage)` and mounted on the same HTTP server over **Streamable HTTP** at `/mcp` (GET/POST/DELETE all routed to one `mcp.NewStreamableHTTPHandler`). Tools: `list_emails`, `read_email` (decoded html/text + headers), `search_emails` (case-insensitive substring AND over to/from/subject/body), `wait_for_email` (polls until a match or timeout — for async flows), `clear_emails`. Tool I/O is typed structs with `jsonschema` tags; handlers call straight into `storage`. Connect with `claude mcp add maildebug --transport http http://localhost:8100/mcp`.
6. **Static UI** — `embed.FS` over `ui/dist`. The router serves `/` and `/assets/*` from the embedded FS. There is no SPA fallback; new top-level UI routes need explicit handlers.
7. **Lifecycle** — SMTP runs in a goroutine (`listenSmtp`), HTTP runs on the main goroutine. There's no graceful shutdown; both are blocking calls.

### UI

`ui/` is a Vite + React 19 + TanStack Query + Tailwind v4 app. The `@/` alias points to `ui/src`. The paginator is a hand-rolled prev/next control in `app.tsx`. HTML message bodies render via `email-viewport.tsx`, which sanitizes with `lettersanitizer` (the engine `react-letter` wraps) and writes the result into a width-controlled sandboxed `<iframe>` so the email's own `@media` breakpoints fire. `lettersanitizer` only allows `http`/`https`/`mailto` and strips any other `src` outright, so inline images are restored via a `rewriteExternalResources` hook mapping `cid:<id>` → the attachment URL — that hook bypasses the library's own scheme check, so it reapplies the allowlist by hand — the preview pane has Desktop/Tablet/Mobile + custom-width controls (Mailtrap-style), an expand button that lifts the same viewport into a fullscreen overlay (Esc exits), and a Screenshot menu that rasterizes the rendered email to PNG for the clipboard or a file. `screenshot.ts` does that without a dependency: canvas can't draw a DOM, so it clones the iframe's document into an `<svg><foreignObject>` and draws _that_ into a canvas. Two constraints shape it — the SVG comes from a `data:` URL, so every image/background URL is fetched and inlined as base64 first (a remote URL would also taint the canvas), and media queries inside a `foreignObject` resolve against the browser window rather than the chosen preview width, so the email's `<style>` blocks are dropped and each element instead carries the computed style the live iframe already resolved (diffed against per-tag UA defaults measured in a blank frame, or the declarations alone would blow past what a `data:` URL can carry). Pseudo-elements, webfonts, and images served without CORS headers don't survive the trip. Components are flat under `ui/src/` (`app.tsx`, `message-preview.tsx`, `checks-panel.tsx`, etc.). The list search box hits the server-side search API (debounced); an `EventSource` on `/events` drives live inbox updates + optional browser notifications and a "Live" indicator; rows show read/unread state and an inbox unread badge. `message-preview.tsx` tabs are HTML / Plain text / Headers / Raw source (fetched from `/raw`) / Checks (`checks-panel.tsx`: List-Unsubscribe, HTML compatibility, on-demand link and spam checks). User preferences live in `settings.tsx` (`SettingsProvider` / `useSettings`, persisted to `localStorage` under `maildebug:locale`) and are edited in the `settings-dialog.tsx` modal opened from the sidebar gear; the date locale defaults to `VITE_LOCALE` (then `sk-SK`) and is passed explicitly into `formatDate`/`formatTime` so a change re-renders every timestamp. When developing, run the Go server on `:8100` and Vite on `:5173` — the UI calls the Go API directly with permissive CORS.

### email-test harness

`email-test/` is an isolated Bun workspace (not part of the root workspaces) using `react-email` templates. `templates.tsx` is the shared module (`emailData` map, `renderTemplate`, `sendEmail`, `smtpConfigFromEnv`); `send.tsx` is the CLI that renders a template (`notion`/`plaid`/`stripe`/`vercel`/`responsive`) and sends it to the local SMTP via `nodemailer`. Connection settings come from `MAILDEBUG_*` env vars validated by zod; defaults match `maildebug.env.example`. `send.test.tsx` is a `bun test` integration suite (`task test:e2e`) that builds + spawns the real binary on isolated ports in a temp dir, sends every template, and asserts capture via the API — including that the `responsive` fixture's `@media` rules survive end-to-end.

## Conventions worth knowing

- Go module path is bare `maildebug` (not a domain). All internal packages import as `maildebug/<pkg>`.
- The Docker build is two-stage (bun → golang → scratch) and runs `upx` on the binary; the final image is `FROM scratch` and only contains `./maildebug` — no shell, no certs.
- `tmp/`, `data/`, `node_modules/`, `ui/dist/` are build/runtime artifacts. `air` watches everything except those plus `email-test/`, `.github/`, `.vscode/`.
