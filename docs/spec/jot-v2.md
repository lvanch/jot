# Jot v2 and the Inbox: build spec

This spec turns the settled design into buildable detail. Vocabulary: [`CONTEXT.md`](../../CONTEXT.md). Rationale: [`docs/adr/`](../adr/). If this spec and an ADR disagree, the ADR wins; fix the spec.

Values marked **⚠ verify** are unconfirmed, because the vendors' docs were unreachable while this was written. The ticket that touches each one confirms it against the official docs or a live call.

## 1. Scope

**In**
- Jot v2: capture-only PWA (ADR-0004).
- Supabase backend in Sydney: schema, row-level security (RLS), lifecycle functions, the `transcribe` and `health` functions, and a Recordings bucket.
- Transcriber seam with an ElevenLabs Scribe v3 adapter.
- One-time import of the v1 list.
- Deploys through GitHub Actions; CSP in a meta tag.
- Keep-alive.
- `docs/inbox-contract.md` for Processors.

**Out (follow-ups)**
- The "Add to Vocabulary?" prompt on corrections.
- A Recording pre-roll buffer.
- A "claimed" state.
- Moving the backend to its own repo.
- Any Processor app.

**Deleted**
- `api/` (jot-api).
- Jot's sync/outbox code, and the list, tick, swipe and share UI.
- `app/_headers`.
- The v1 e2e test (`test/e2e.mjs`), which gets rewritten.

## 2. Architecture

```
Jot (lvanch.github.io/jot, GitHub Pages)
  ├─ supabase-js (vendored) ── Auth: email code sign-in, session in localStorage
  ├─ IndexedDB: Recordings of Queued and Failed Captures
  └─ HTTPS ─► Supabase project (ap-southeast-2, Free plan)
               ├─ Edge Function transcribe ─► Transcriber seam ─► ElevenLabs Scribe v3
               ├─ Edge Function health   ◄── cron-job.org every 2 days
               ├─ Postgres: members, items, vocabulary, transcription_log + lifecycle functions
               └─ Storage: private bucket "recordings"
Processors (future apps, agents) ─► Supabase directly, via supabase-js or REST, under RLS
```

Repo layout (ADR-0009):

```
app/                 Jot (static; published as-is by the workflow)
supabase/            config.toml, migrations/, functions/{transcribe,health,_shared}/, tests/
docs/                adr/, spec/, inbox-contract.md
test/                end-to-end tests (Playwright)
.github/workflows/   deploy.yml, ci.yml
```

## 3. Data model

All tables live in `public`. Times are `timestamptz`. "Perth day" means `(now() AT TIME ZONE 'Australia/Perth')::date`.

### `members`

Membership decides who may do what (ADR-0005, ADR-0011).

| column | type | notes |
|---|---|---|
| `user_id` | uuid PK → `auth.users` | |
| `role` | text | `'owner'` or `'processor'` |
| `name` | text, unique | Shown as `processed_by`, e.g. `owner` or `claude`. Must match `^[a-z0-9][a-z0-9_-]{0,31}$`; `jot-v1` is reserved. |

- At most one `owner` row: enforce it with a partial unique index.
- Helper functions, all `SECURITY DEFINER` and `STABLE`, with `search_path` set:
  - `is_member()`
  - `is_owner()`
  - `member_name()`

### `items`

| column | type | notes |
|---|---|---|
| `id` | text PK | Chosen by Jot for each Capture (a UUID). Must match `^[A-Za-z0-9_-]{1,64}$`; v1 ids pass too. |
| `transcript` | text not null | At most 10000 characters. Never updated: a trigger blocks changes to `id`, `transcript`, `captured_at`, `parked_at` and `source`. |
| `text` | text not null | 1–2000 characters, not blank. Starts equal to `transcript`. |
| `captured_at` | timestamptz not null | Phone clock |
| `parked_at` | timestamptz not null default now() | Server clock |
| `status` | text not null default `'inbox'` | `'inbox'`, `'processed'` or `'discarded'` |
| `status_at` | timestamptz not null default now() | |
| `processed_by` | text null | Set when the Item is processed: a member `name`, or `jot-v1` |
| `outcome` | jsonb null | Free-form note from the Processor, set when the Item is processed |
| `source` | text not null | `'jot'` or `'jot-v1'` |
| `device` | text null | e.g. `phone` |
| `transcriber` | text null | e.g. `elevenlabs/scribe_v3` |
| `language` | text null | |
| `duration_ms` | int null | |
| `recording_path` | text null | Path in the `recordings` bucket |
| `meta` | jsonb not null default `'{}'` | Transcriber extras (e.g. language probability); at most 16 KB |

- **Check constraint:** a processed Item must have `processed_by` set.
- **Index:** `(status, parked_at)`.
- **Realtime:** add `items` to the `supabase_realtime` publication.

### `vocabulary`

| column | type | notes |
|---|---|---|
| `id` | bigint identity PK | |
| `term` | text not null | Trimmed, inner spaces collapsed; 1–50 characters, at most 5 words, none of `< > { } [ ] \` (ElevenLabs' key-term rules) |
| `created_at` | timestamptz default now() | |

- `term` is unique on `lower(term)`.
- A trigger caps the table at 100 rows (ADR-0007).

### `transcription_log`

One row per call to the Transcriber. This drives the daily cap and gives cost visibility.

`id` bigint identity, `at` timestamptz default now(), `item_id` text, `duration_ms` int, `outcome` text (`'parked'`, `'empty'`, `'refused'` or `'unavailable'`).

### Storage

- A private bucket `recordings`, with objects at `{item_id}.{ext}`. The bucket itself caps files at 1 MB and accepts only `audio/webm`, `audio/ogg` and `audio/mp4`.
- Only server functions write to it.
- Members may read it (for example through signed URLs).

### RLS and grants

| table | owner | processor | anon |
|---|---|---|---|
| `items` | select | select | none |
| `vocabulary` | select, insert, delete | none | none |
| `transcription_log` | select | none | none |
| `members` | select own row | select own row | none |

- Nobody gets direct `insert`, `update` or `delete` on `items`. Every change goes through the functions in §4, or through the service role inside `transcribe`.
- **Grants are explicit** (migration `20261126000000_explicit_grants.sql`). `authenticated` gets the table privileges above, and RLS picks the rows; `service_role` gets select/insert/update/delete on the four tables for the functions. Nothing relies on Supabase's default privileges, which the local stack has and a new hosted project doesn't (found at the first deploy, #2). CI runs without those defaults.

## 4. Lifecycle functions (RPC)

These are callable from any client through `supabase.rpc(...)` and are the only way to change an Item.

- Each runs as `SECURITY DEFINER` and checks the caller's role first.
- Each returns the updated Item row.
- **Errors:** each raises a Postgres exception whose message is a stable code. The SQLSTATE picks the REST status:
  - `not_allowed`: `42501` (403)
  - `not_found`: `PT404` (404; PostgREST turns SQLSTATE `PTxyz` into HTTP `xyz`)
  - `wrong_state`: `P0001` (400)
  - `invalid_text`: `22023` (400)
  - `invalid_rows`: `22023` (400; `import_v1_items` only)
- **Repeats:** calling again when the Item is already in the target state returns it unchanged.

| function | who | transition |
|---|---|---|
| `process_item(item_id text, outcome jsonb default null)` | owner, processor | `inbox → processed`; sets `processed_by = member_name()`. Repeating it is a no-op only for the same `processed_by`; otherwise it raises `wrong_state`. |
| `discard_item(item_id text)` | owner | `inbox → discarded` |
| `restore_item(item_id text)` | owner | `discarded → inbox` |
| `edit_item_text(item_id text, new_text text)` | owner | Only while `inbox`. `new_text` is trimmed and must be 1–2000 characters. |
| `import_v1_items(rows jsonb)` | owner | See §7. Returns `{inserted, skipped}`. |

Every transition sets `status_at = now()`.

## 5. Edge Functions

### Transcriber seam (`supabase/functions/_shared/transcriber/`)

```ts
interface TranscribeInput { audio: Blob; mimeType: string; vocabulary: string[]; language: 'en' }
interface TranscribeResult { text: string; language: string | null; model: string; meta: Record<string, unknown> }
interface Transcriber { name: string; transcribe(input: TranscribeInput): Promise<TranscribeResult> }
class TranscriberUnavailable extends Error { status?: number }  // retry later: network, timeout, 429, 5xx, or our key/credit (401/402/403)
class TranscriberRefused extends Error { status?: number }      // never retry: the vendor rejected the Recording itself (400/413/415/422)
```

- Adapters: `elevenlabs.ts` and `fake.ts`.
- `getTranscriber()` picks one from the env var `TRANSCRIBER`, defaulting to `elevenlabs`.
- `fake` refuses to load unless `ALLOW_FAKE_TRANSCRIBER=1`; it's for tests only. Its output depends on the Recording's bytes:
  - under 1 KB → `''`;
  - starting with `FAKE:REFUSE` → Refused (422);
  - starting with `FAKE:UNAVAILABLE` → Unavailable (503);
  - anything else → `'fake transcript <bytes>'`.
  - `meta.vocabulary` echoes the terms it received.

**ElevenLabs adapter** (checked against the API reference and live calls on 2026-11-24; see ADR-0001)
- Request: `POST https://api.elevenlabs.io/v1/speech-to-text`, header `xi-api-key`, multipart body.
- Fields:
  - `model_id`: `ELEVENLABS_MODEL`, default `scribe_v3`.
  - `file`: named `recording.<ext>` to match the MIME type.
  - `language_code=en`. ISO-639-1 is accepted; the response reports `eng`.
  - `keyterms`: one repeated field per term, as the official SDK sends them, and omitted when the Vocabulary is empty. Terms ElevenLabs would reject are dropped first:
    - longer than 50 characters;
    - more than 5 words;
    - containing `< > { } [ ] \`;
    - duplicates (ignoring case);
    - anything past 100 terms.
  - `tag_audio_events=false`, so tags like "(laughs)" don't land in the text.
  - `diarize=false`, `timestamps_granularity=none`.
  - `no_verbatim=true`, so "um", "uh" and false starts are dropped. `ELEVENLABS_NO_VERBATIM=0` turns this off.
- Response: `text`, `language_code`, `language_probability`, `audio_duration_secs`, `transcription_id`. The last three go into `meta`, along with the number of key terms sent.
- Observed: corrupt audio gives `400 invalid_audio` (Refused). Silence and clips under 100 ms give `200` with empty text.
- Timeout: 30 s.
- Never log the audio, the text or the key.

### `transcribe`

`POST /functions/v1/transcribe` (`supabase/functions/transcribe/`)

**Auth.** Requires `Authorization: Bearer <user access token>`, and the caller must be the Owner. Two layers, as Supabase's current guide recommends (checked 2026-11-24):
- The platform's `verify_jwt` check stays on.
- The function also verifies the token itself with `@supabase/server`'s `createSupabaseContext(req, { auth: 'user' })`, which checks it against the project's JWKS. It then looks the caller up in `members`.

**Request.** `multipart/form-data` with these fields:
- `id`: the Item id.
- `captured_at`: ISO time, from 2020 up to a day ahead of the server clock.
- `duration_ms`: a whole number.
- `device`: optional, at most 64 characters.
- `audio`: a non-empty file with MIME type `audio/webm`, `audio/ogg` or `audio/mp4` (codec parameters allowed), at most 1 MB.

**Steps:**

1. **Auth and role.** No token, a bad token, a processor or a non-member gets `401 {error:'unauthorized'}`.
2. **Validate.** Bad fields get `400 {error:'bad_request', message}`. Audio over 1 MB, or a duration over 61 s, gets `413 {error:'too_large', message}`.
3. **Idempotency.** If an Item with this `id` exists, return `200 {item}` without transcribing again.
4. **Daily cap.** Count today's `transcription_log` rows for the Perth day, leaving out `unavailable` ones: those calls weren't billed, and counting them would let an outage use up the day. At `DAILY_CAP` (default 50) or more, return `429 {error:'daily_cap', retry_at:<next Perth midnight ISO>}`.
5. **Store the Recording.** Upload the audio to `recordings/{id}.{ext}` (upsert), with its base MIME type.
6. **Transcribe.** Load the Vocabulary and call `transcriber.transcribe(...)` with the MIME type as sent.
   - `TranscriberUnavailable`: log `unavailable` and return `502 {error:'transcriber_unavailable'}`. The Recording stays; a retry overwrites it.
   - `TranscriberRefused`: log `refused`, delete the stored Recording, and return `422 {error:'transcriber_refused'}`.
7. **Empty text** (after trimming): log `empty`, delete the stored Recording, and return `200 {item:null, empty:true}`.
8. **Park.**
   - Insert the Item with `transcript` = the trimmed text (at most 10000 characters), `text` = its first 2000 characters, `source='jot'`, `transcriber='<vendor>/<model>'` and the Transcriber's `meta`.
   - Use `ON CONFLICT (id) DO NOTHING`, then log `parked`.
   - Return `201 {item}`, or `200 {item}` if a concurrent retry parked it first.

**Other errors.**
- If the database or Storage fails, return `503 {error:'inbox_unavailable'}`.
- For any other method, return `405 {error:'method_not_allowed'}`.
- A bug returns `500 {error:'internal'}`.
- Jot treats all three 5xx answers as "retry later".

**CORS.** The function answers OPTIONS preflights itself. It sends `Access-Control-Allow-Origin` only to:
- the origins in `JOT_ORIGINS` (default `https://lvanch.github.io`);
- `http://localhost:*` and `http://127.0.0.1:*`, for development.

**Settings.** `DAILY_CAP` and `JOT_ORIGINS` are optional environment variables. The functions use `export default { fetch }`, so they run in the edge runtime or under plain Deno (see `supabase/tests/functions/serve_local.ts`).

### `health`

`GET /functions/v1/health` (`supabase/functions/health/`)
- Needs no auth (`verify_jwt = false`), and answers any origin (`Access-Control-Allow-Origin: *`) so Jot can tell "the Inbox is asleep" from the browser.
- Runs one count query on `members` with the secret key and returns `200 {ok:true}`, or `503 {ok:false}`.
- Exposes no data.
- Other methods get `405`.

### Secrets

These are set by hand with `supabase secrets set` and never committed:
- `ELEVENLABS_API_KEY`
- `TRANSCRIBER` (left unset in production)
- `ELEVENLABS_MODEL` and `ELEVENLABS_NO_VERBATIM` (optional)
- `DAILY_CAP` and `JOT_ORIGINS` (optional; the defaults are right for production)

## 6. Jot (client)

Jot is plain JavaScript split into ES modules (`<script type="module">`). It has no build step, and supabase-js is vendored at a pinned version in `app/vendor/`.

The modules that hold logic stay pure and get unit tests:
- `silence.js`: the stop decision.
- `queue.js`: retry and backoff.
- `v1import.js`: the v1-to-Item mapping.

**Config.** `app/config.js` holds `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY`. Neither is a secret. Until they're set (#2), they're placeholders, and the sign-in card says "Jot isn't connected to its Inbox yet."

**supabase-js** is the 2.119.0 UMD build in `app/vendor/supabase.js`. It's loaded as a classic script that defines `window.supabase`; see `app/vendor/README.md`. The session lives in localStorage under `jot.auth.v2`, so it never collides with v1's `jot.*` keys.

### Screens

- **Sign-in.** A card above the mic, shown whenever there's no session. The mic stays usable, and Captures made before sign-in still record and queue (#9).
  - **Step 1:** enter an email. That calls `signInWithOtp({ email, options: { shouldCreateUser: false } })`. A malformed address is caught before any request.
  - **Step 2:** type the code. That calls `verifyOtp({ email, token, type: 'email' })`. Codes are 6–10 digits, depending on the project's setting.
  - **Error messages:** set by `auth-errors.js`, a pure module with tests:
    - unknown email (`otp_disabled`, since sign-ups are off) → "That email isn't set up for Jot.";
    - wrong or expired code → "That code is wrong or has expired…";
    - rate limits → "Too many tries…";
    - offline → "No connection…".
  - The card also offers "Send a new code" and "Use a different email". The last email used is remembered (`jot.email.v2`).
  - **Email template:** `supabase/templates/magic_link.html` shows `{{ .Token }}`, wired up in `config.toml`. The hosted project needs the same template; that's part of owner setup.
- **Account menu.** A "⋯" button in the header, visible only when signed in, shows the email and **Sign out**. Sign-out uses `scope: 'local'`, so other devices stay signed in.
- **Capture** (the main screen), from top to bottom:
  - the mic button, plus the floating mic as in v1;
  - the status line;
  - a Vocabulary button, shown only when signed in;
  - the recent-Captures strip.
- **Vocabulary** (#11; `vocab-screen.js`, with the rules in `vocabulary.js`, a pure module with tests). A screen of its own in place of the mic, with a back button. Opening it pushes a history entry, so Android's back gesture (or Escape) returns to the mic, and a reload stays on it.
  - **The list:** every term A–Z, ignoring case, each with a remove button, and an `n/100` count. It's read from the `vocabulary` table each time the screen opens.
  - **Adding:** one field and an Add button (Enter works too). The term is trimmed and inner spaces collapsed, then checked before any request: 1–50 characters, at most 5 words, none of `< > { } [ ] \`, not already there in any case ("“Ngaio” is already in your Vocabulary."). The field clears for the next term.
  - **The cap:** at 100 the field and Add button are off, with "Full: remove a term to add another". The database enforces the cap and uniqueness too; when it refuses (another device got there first), the screen shows why and re-reads the list.
  - **Removing:** immediate, with "Removed “X” · Undo", which adds it back.
  - **The mic:** opening the screen stops a Recording in progress, keeping it only if speech was heard, and Jot doesn't auto-listen while the screen is up.
  - Signing out closes the screen. Reads and writes go straight to the table through supabase-js, under RLS (Owner only).
  - Not in v2: offering "Add to Vocabulary?" after a correction (ADR-0007).

### Recording (ADR-0003)

**Starting.** Jot auto-starts when it comes to the foreground on a coarse-pointer device, as v1 does. Otherwise you tap to start. A tap during recording stops it.

**Mic and format.**
- `getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })`.
- `MediaRecorder` at `audioBitsPerSecond: 32000`, using the first supported type from `audio/webm;codecs=opus`, `audio/ogg;codecs=opus`, `audio/mp4`.

**Silence detection** (`silence.js`, pure and unit-tested). An `AnalyserNode` measures the RMS level every 50 ms.
- **Thresholds follow the noise floor.** The floor is the quietest recent level. It drops at once, and rises at most 2 dB/s so it follows a car starting but not a voice.
  - Speech means at least −45 dBFS *and* 12 dB above the floor.
  - Quiet means below −52 dBFS *or* within 6 dB of the floor.
- **Start, stop, give up.**
  - Speech starts when the level stays at speech level for 150 ms, so clicks and bumps don't count.
  - After speech has started, 1500 ms of quiet stops the recording.
  - If no speech arrives within 8 s, the recording stops and is thrown away, and the status says "Didn't catch that". Nothing is uploaded.
- All the numbers are in `DEFAULTS` in `silence.js`.
- **No-meter fallback.** If the AudioContext can't run (autoplay rules), Jot records without metering. The status says "Listening… tap when you're done", it runs until a tap or the cap, and the Recording is kept.
- **Halo.** While listening, the mic's halo grows with the voice (`--level`).

**When the mic won't open** (#14). With permission already granted, if `getUserMedia` hasn't answered in 6 s (`MIC_TIMEOUT_MS` in `recorder.js`), Jot gives up and says "The microphone is busy — tap to retry". If the mic opens after all, Jot releases it straight away. While a permission prompt may be up, there's no limit. A tap while the mic is still opening gets "Still opening the mic…", never silence. Going to the background (`visibilitychange`, `pagehide`, `freeze`) releases the mic at once, not when the recorder's `onstop` gets round to it. That matters because the phone showed that a copy of Jot in a Chrome tab could otherwise keep the mic from the installed one.

**Start-up.** `main.js` wires up the mic before anything waits on sign-in. Sign-in state comes from `onAuthStateChange`, rendered after the callback returns. `boot.js`, a classic script loaded first, shows any start-up error, or a start that hasn't finished in 10 s, on the status line.

**Limits and interruptions** (`keepRecording()` in `silence.js`).
- **Hard cap:** 60 s, after which Jot stops. The Recording is kept if speech was detected.
- **A tap** stops the recording. It's kept if speech was detected or it ran for at least 1 s, because a deliberate tap is worth sending; an instant tap-tap is a cancel.
- **Going to the background mid-recording:** Jot stops. It keeps the Recording only if speech was detected.

**After stopping.** `capture.js` hands the Capture `{ id: crypto.randomUUID(), blob, mimeType, capturedAt, durationMs, device, stop }` to `onCapture`, which puts it in the queue (#9) to upload straight away. `main.js` also fires a `jot:capture` event on `window` with everything except the blob; the end-to-end tests watch for it.

**Device name.** `phone` on coarse-pointer devices, otherwise `desktop`.

### Queue and upload

Three modules handle this:
- `queue.js`: the rules. Pure and unit-tested.
- `store.js`: IndexedDB.
- `uploader.js`: the requests.

**Storage.**
- IndexedDB database `jot`, store `captures`, one record per Capture: `{ id, blob, mimeType, capturedAt, durationMs, device, state: 'queued'|'uploading'|'failed', attempts, lastError, nextAttemptAt }`.
- A record is deleted only when the server confirms it with `201`, `200 {item}` or `200 {empty:true}`.
- On boot, any record stuck at `uploading` (after a crash or reload mid-upload) goes back to `queued`.

**Sending.**
- One upload at a time, oldest Capture first, under a Web Lock (`jot-upload`) so tabs don't race.
- Each upload is `POST {functions}/transcribe` with the session's access token and the publishable key, and a 45 s timeout.
- `{functions}` is `SUPABASE_URL/functions/v1`, unless `config.js` sets `FUNCTIONS_URL` (local tests only).

| Response | Action |
|---|---|
| `201`, or `200` with an item | Remove from the queue; toast "Parked". Undo arrives with the strip (#10). Fires `jot:parked`. |
| `200 {empty:true}` | Remove from the queue; status "Didn't catch that — tap to speak" |
| No answer, `5xx`, or any other unexpected status (e.g. `404` mid-deploy, a bare `429`) | Stays queued. Backoff is 2 s × 2ⁿ (max 5 min, ±25 % jitter) and holds the whole queue, so a struggling server isn't hammered. A new Capture, coming online, foregrounding or signing in skips the backoff. |
| `429 daily_cap` | Stays queued, and the whole queue waits until `retry_at`; status "Daily limit reached · N queued" |
| `401` | Stays queued. Jot signs out on this device, so the sign-in card shows, and signing in sends the queue. |
| `400`, `413`, `422` | Marked `failed`, with the Recording kept; toast "Couldn't transcribe that one". Retry and Throw away arrive with the strip (#10). |

**Status line.** While recording, the mic speaks. Otherwise the queue does (`queueStatus()`, most urgent first). Otherwise the mic's last message shows.

| When | Status text |
|---|---|
| Recording | `Listening…` |
| Uploading | `Transcribing…` |
| Offline (`navigator.onLine === false`) with Captures queued | `Offline · N queued` |
| Signed out with Captures queued | `Sign in to send · N queued` |
| Waiting on the daily cap | `Daily limit reached · N queued` |
| The upload failed with no answer or a `5xx`, *and* `GET {functions}/health` fails too | `Inbox asleep · N queued` |
| Otherwise, Captures waiting on a backoff | `Waiting to send · N queued` |
| Nothing in progress | the mic's message, e.g. `Tap to speak`, `Tap to add another` |

`health` answers any origin (`Access-Control-Allow-Origin: *`), so the browser can make this check. **⚠ verify** what a paused Supabase project actually returns. Today, "no answer or `5xx` from both" covers it.

### Recent-Captures strip

Two modules handle this: `recent.js` (pure, unit-tested) and `strip.js` (the UI).

**Contents.**
- Up to 10 Captures from this device in the last 24 h, newest first, under a "Recent" heading. The strip is hidden when it's empty.
- Queued and failed Captures come from IndexedDB.
- Parked Items come from a cache in localStorage, `jot.recent.v2`, as `{id, text, status, at}`. A Capture that just parked shows once, as its Item.
- Jot refreshes the cached Items' `text` and `status` from `items` on boot, on sign-in and on foreground.

**Row actions.**

| Row | Shows | Actions |
|---|---|---|
| Item in the Inbox | Text, time | Tap the Text to edit it in place: Enter or blur saves through `edit_item_text`, Escape cancels, and blank Text is refused. The 5 s "Parked · Undo" toast calls `discard_item`. |
| Discarded Item | Struck-through Text, "Discarded" | Restore, which calls `restore_item` |
| Processed Item | Muted Text, "Processed" | None; tapping shows "Already processed" |
| Queued Capture | "Queued" or "Transcribing…" | None |
| Failed Capture | "Couldn't transcribe" | Retry (back in the queue, sent now). Throw away needs a second tap ("Sure?") within 3 s, then deletes the Recording from the phone. |

**When an action fails** (`actionErrorMessage()`), the Item isn't changed:
- Offline, or a failed request → "Needs a connection". Nothing is queued.
- `wrong_state` → "Already processed", and the row refreshes.
- `not_found` → "That one's gone from the Inbox".
- `invalid_text` → "Text can't be empty".
- `not_allowed` → "Sign in first".

**Removed:** the v1 list, Done section, tick, swipe-to-delete, Copy all and Share. So is v1's live-transcript line under the mic, since v2 shows no text while you speak.

### Hosting and offline

**CSP meta tag** (ADR-0013), first thing in `index.html`'s `<head>` (#6):

```
default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:;
connect-src 'self' https://<ref>.supabase.co wss://<ref>.supabase.co; manifest-src 'self';
worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'
```

- The project host appears in two places: `SUPABASE_URL` in `app/config.js`, and `connect-src` here (as `https://` and `wss://`). Change them together. `test/unit/csp.test.mjs` fails if they differ, if the tag isn't ahead of every script and stylesheet, or if it drifts from the policy above.
- The end-to-end harness serves `index.html` as written, swapping only the `connect-src` host for the local stack, so every e2e test runs under the real policy. `test/e2e/csp.test.mjs` checks that it blocks an inline script and a connection to another host.
- A meta-tag CSP can't set `frame-ancestors`; that protection is dropped (ADR-0013).

**Service worker.** Precache the shell, including the module files and the vendored supabase-js. Bump `CACHE`. Never cache Supabase requests. Offline, only navigations to pages in Jot's own directory get the cached shell. Anything in a subdirectory, such as v1's old address `app/`, goes to the network, because the shell's relative URLs would break there (#14).

**Manifest.** Keep the relative `start_url` and `scope`, so the app works under `/jot/`. Update `description`, which still says Jot "stays on your phone".

## 7. v1 import (ADR-0004)

`v1import.js` (#12). It takes the storage and the Inbox client as arguments, so the whole flow is unit-tested.

**When.** On every sign-in and every return to the foreground while signed in, if localStorage `jot.tasks.v1` exists and `jot.import.v1` isn't set. In practice that means the first successful sign-in, plus retries.

**Mapping.** v1 stored `[{ id, text, createdAt, done, doneAt, deletedAt? }]`, with times in ms.
- Tasks with `deletedAt` set are skipped, and so are tasks with no text after cleaning.
- Text is cleaned the way v1 did: whitespace collapsed, at most 2000 characters.
- Open tasks become `{ id, text, created_at, status: 'inbox' }`.
- Done tasks become `{ id, text, created_at, status: 'processed', status_at: doneAt }`.
- `created_at` and `status_at` are milliseconds since the epoch, as v1 stored them. `status_at` may be null. A missing or impossible `createdAt` falls back to `doneAt`, then to now.
- An id that fails the id regex gets a replacement id derived from the task (`v1-` plus a 64-bit hash of its id, `createdAt` and text), not a random one. That way a retried import (for example, the answer was lost after the server saved the rows) skips the task instead of duplicating it.
- Unreadable storage counts as an empty list.

**Server side.**
- Jot sends the rows in `import_v1_items` calls of at most 5000; in practice that's one call.
- The server inserts with `source='jot-v1'`, `transcript = text`, `processed_by='jot-v1'` for done tasks, and no Recording.
- Ids that already exist are skipped, so a repeated import is safe.

**After.**
- Set `jot.import.v1 = <ms>`, and show "Imported N items from Jot v1", where N counts only Items the Inbox didn't have yet. A second device with the same v1 list imports nothing new and shows no message.
- A failed import leaves the flag unset and is tried again on the next sign-in or foreground.
- On every launch, once the flag is 30 days old, delete `jot.tasks.v1`, `jot.sync.v1` and `jot.outbox.v1`. The flag itself stays.

## 8. Deploy, CI and operations

**`.github/workflows/deploy.yml`** (#6), on a push to `v2` or `main`. One deploy runs at a time, in order, and is never cancelled.
- **`backend` job:** `supabase link --project-ref $SUPABASE_PROJECT_REF`, `supabase db push --remote --yes`, then `supabase functions deploy --yes` (CLI 3.x: `db push` targets the local database unless told `--remote`). It uses the repo secrets `SUPABASE_ACCESS_TOKEN` and `SUPABASE_DB_PASSWORD` and the repo variable `SUPABASE_PROJECT_REF`. Until owner setup sets that variable, the job is skipped on `v2`; on `main` it fails instead. `verify_jwt` per function comes from `config.toml`; function secrets are set in the dashboard.
- **`pages` job:** on `main` only, after `backend`. It refuses to publish while `app/config.js` or the CSP still holds the placeholder project, then runs `actions/upload-pages-artifact` from `app/` and `actions/deploy-pages`. The repo's Pages source is set to "GitHub Actions".

**`.github/workflows/ci.yml`** (#6) runs on every push, so a pull request shows the checks of its head commit; a pull request from a fork gets its own run. It runs:
- `node --test` for the client's pure modules, including the CSP checks;
- `supabase start` followed by `supabase test db` (pgTAP) for RLS and the lifecycle;
- Deno tests for the functions: the unit tests, then the integration tests against `supabase functions serve` with the fake Transcriber, so the platform's `verify_jwt` is in the path. CORS is then checked against the functions run on the host (`serve_local.ts`), because the local gateway answers preflights itself with `*` while the hosted platform passes them to the function;
- Playwright end-to-end tests, with Chromium's fake mic (`--use-fake-device-for-media-stream --use-file-for-fake-audio-capture=<wav>`), against the same local stack. They drive the Playwright library from `node:test`, which records no traces.

**Keep-alive (ADR-0012).** A cron-job.org job calls `GET https://<ref>.supabase.co/functions/v1/health` every 2 days and emails on failure.

**Owner-only setup.** This is done by hand and tracked in its own ticket (#2); the step-by-step is [`docs/owner-setup.md`](../owner-setup.md):
- the Supabase project (Sydney), with sign-ups disabled and the email template showing `{{ .Token }}`;
- the owner user and its `members` row;
- an ElevenLabs account and key on prepaid credit with no overage billing, plus a low-balance alert;
- function secrets;
- GitHub secrets and variables;
- the Pages source;
- cron-job.org;
- the starting Vocabulary list.

## 9. Delivery

- **Branch.** All v2 work lands on an integration branch, `v2`, cut from `main` once the design docs are merged. Pull requests target `v2`. The phone keeps running v1 until cut-over.
- **Backend.** The backend deploys from `v2` as it lands, so it can be tested against the real project before cut-over.
- **Cut-over.** Switch Pages to "GitHub Actions", merge `v2` into `main`, re-add Jot to the home screen if its URL changed, and run §10 on the phone. Step by step: [`docs/cut-over.md`](../cut-over.md).
- **v1's old address.** v1 was served from `/jot/app/`. After cut-over, `app/app/` puts a "Jot has moved" page there, plus a service worker that replaces v1's. The replacement removes itself so the old shortcut stops serving v1 from its cache, and it leaves storage alone for the import. `test/e2e/cutover.test.mjs` rehearses the switch.
- **Rollback.** Revert the merge. v1 data is safe, because the import leaves v1 storage alone for 30 days.

## 10. Acceptance (whole build)

1. **Happy path.** On the CMF Phone 2 Pro: double-press power, say "Call Ngaio about the Fremantle lease", and stop talking. Within about 3 s, Jot shows the Item, spelled correctly with "Ngaio" and "Fremantle" in the Vocabulary. A row with `status='inbox'` and a Recording exists in Supabase.
2. **Undo.** Undo within 5 s, and the Item is `discarded`.
3. **Offline.** In airplane mode, capture twice and see `Offline · 2 queued`. Reconnect, and both are parked once each.
4. **Agent identity.** A `processor` agent can list Items and `process_item` them, but can't edit, discard or read the Vocabulary.
5. **Daily cap.** The 51st transcription of a Perth day gets `429`, and Jot queues it until midnight Perth time.
6. **v1 import.** v1 open and done tasks show up as Items, `inbox` and `processed`, with their original times.
7. **Deploys.** A push to `main` deploys Jot and the backend. CI is green.
