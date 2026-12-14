# AWC deployment — architecture report & automation plan (2026-12-13)

Goal: GitHub → build/test → production → https://aw-creatives.com, no manual
ChatGPT Sites publishing, no downtime, CREW_VOICE_ENABLED=false stays.

## Milestone 1 findings (verified from repo + live checks)

- Production today: ChatGPT Sites project appgprj_6abf204484b881919358d57a2d56bd08
  (aw-creates-ventures.thesml.chatgpt.site), custom domain aw-creatives.com,
  IONOS registrar/DNS pointing at Cloudflare IPs (Sites-managed). The Worker,
  D1 database, and R2 media bucket live inside the Sites-managed account —
  NOT in the owner's inspected Cloudflare account (no Workers/Pages, no domain).
  Those bindings/data are therefore not directly portable; they must be
  recreated in an owner-controlled account.
- Canonical code is already in GitHub AW-Creates/AWC:
  - Root index.html = standalone redesign (presentational forms only).
  - website-receptionist/ = the real app: Cloudflare Worker (src/worker.mjs,
    web-standard fetch handler), 8 API routes (/api/session, /api/chat,
    /api/inquiry, /api/estimate, /api/crew-select, /api/crew-handoff,
    /api/voice-session, /api/callback), D1 via Drizzle (db/schema.ts,
    drizzle/ migrations), R2 CREW_MEDIA for /crew-media/* clips,
    build script injecting roster/offer/role placeholders into
    public/index.html, 55 node tests.
  - Verified 2026-12-13: approved redesign ported into
    website-receptionist/public/index.html → npm test 55/55 pass,
    npm run build succeeds.
- Env/secrets required by name (values only in provider secret stores):
  OPENAI_API_KEY, SESSION_SECRET, OWNER_EMAIL, INQUIRY_TO, RESEND_API_KEY,
  MAIL_FROM, AI_ENABLED, RETELL_API_KEY, CREW_VOICE_ENABLED=false,
  CREW_VOICE_REVIEWED, CREW_RETELL_AGENT_ID, CREW_RETELL_AGENT_VERSION,
  CREW_VOICE_ALLOWANCE_ID, CREW_VOICE_SESSION_CAP,
  CREW_BUSINESS_CALLBACK_CONFIG, CREW_VOICE_BUSINESS_ID,
  CREW_VOICE_SPECIALIST_ID, CREW_VOICE_EXPIRES_AT,
  CREW_PUBLIC_DAILY_SESSION_CAP, CREW_MEDIA_REVISIONS.
- Vercel project awcreatives (prj_0bZMbpVKLlz84kRKmqQRPV1FOmnU) is connected
  to the repo, main = production, domain assigned but DNS not routed
  (misconfigured). Vercel cannot run D1/R2 bindings: choosing Vercel means
  porting the DB layer (Drizzle schema → Postgres/Turso), media → Blob,
  and the Worker handler → Vercel Functions. Doable, but a rewrite of the
  data layer with new failure modes.
- Cloudflare Workers in the owner's own account runs this codebase as-is:
  wrangler deploy, D1 + R2 recreated, GitHub Actions on merge to main,
  preview via wrangler versions/PR deploys. Least-change path; keeps
  Worker/D1/R2 semantics, tests, and rollback (previous Worker version).

## Recommendation

Owner-controlled Cloudflare (Workers + D1 + R2) + GitHub Actions.
Vercel project can stay connected for previews of the static root page or be
disconnected later; do not point DNS at it until/unless the data-layer port
is done and validated.

## Remaining steps (need owner account access, in order)

1. Owner: Cloudflare account access (API token via secure entry, scoped
   Workers/D1/R2/DNS for this zone only) OR run the wrangler commands locally.
2. Create D1 database + R2 bucket; apply drizzle migrations; re-upload
   crew-media clips (14 accepted media files; hashes in docs/crew/).
3. Set env vars/secrets in Cloudflare (names above; CREW_VOICE_ENABLED=false).
4. Deploy Worker to *.workers.dev; validate full checklist (pages, forms →
   Resend delivery, chat, estimate, media ranges, mobile, console).
5. GitHub Actions: PR → test + preview version; merge to main → test +
   wrangler deploy + smoke check. Failed deploy leaves last good version live.
6. Record current IONOS DNS for rollback; only then repoint aw-creatives.com
   (+ www redirect) to the Worker route; verify SSL.
7. Rollback: repoint DNS to recorded Sites records, or wrangler rollback to
   previous Worker version. Sites project stays untouched as fallback until
   the new pipeline has served production cleanly.

## Boundaries

No new ChatGPT Site, no manual Sites publish as the long-term path, no DNS
change before validation, no voice enablement, no secrets in Git.
