# Webhook API

## `POST /v1/webhook`

Accepts a chat-style webhook event, authenticates it, debounces multiple
messages from the same `(agent_id, contact_id)` pair, and asynchronously
forwards the concatenated text to the configured chat API. The chat
reply is then sent back to the contact through GHL.

### Authentication

Every request must include the shared secret in the `x-webhook-secret`
header. The server compares it against the configured `WEBHOOK_SECRET`
using `crypto.timingSafeEqual`, so the comparison runs in constant time
and does not leak the secret via response timing.

```
x-webhook-secret: <secret-from-WEBHOOK_SECRET>
```

### Headers

| Header               | Required | Description                                                      |
| -------------------- | -------- | ---------------------------------------------------------------- |
| `x-webhook-secret`   | yes      | Shared secret for caller authentication                          |
| `x-idempotency-key`  | no       | Stable string identifying this delivery; enables inbound dedup   |
| `x-request-id`       | no       | Trace identifier; auto-generated UUID v4 if absent and echoed in the response |
| `content-type`       | yes      | `application/json`                                               |

### Request body

```json
{
  "agent_id": "ventas",
  "contact_id": "c_01HZX...",
  "message": { "body": "Hola, quería más info" },

  "first_name": "Fabio",
  "last_name": "Coronado",

  "customData": { "channel": "WhatsApp" },
  "contact": { "lastAttributionSource": { "medium": "WhatsApp" } }
}
```

| Field                                       | Type   | Required | Notes                                                       |
| ------------------------------------------- | ------ | -------- | ----------------------------------------------------------- |
| `agent_id`                                  | string | yes      | Routes the conversation to a specific agent in your chat API |
| `contact_id`                                | string | yes      | Stable id used for debounce coalescing and GHL replies       |
| `message.body`                              | string | yes¹     | Inbound user text                                            |
| `customData.message`                        | string | yes¹     | Fallback text source if `message.body` is missing            |
| `message.type`                              | string | no       | Hint for `replyChannel`                                      |
| `customData.channel`                        | string | no       | Hint for `replyChannel`                                      |
| `contact.lastAttributionSource.medium`      | string | no       | Highest-priority `replyChannel` hint                          |
| `contact.attributionSource.medium`          | string | no       | Second-priority `replyChannel` hint                           |
| `name`, `full_name`, `first_name`, `last_name` | string | no    | Accepted for backward compat — ignored. `contact_data.name` is now sourced from `GET /contacts/{id}` (`firstName`) |
| `event`, `id`, `data`                       | any    | no       | Pass-through metadata, kept for future expansion             |

¹ At least one of `message.body` / `customData.message` must yield
non-empty text. An empty body returns `202` without enqueuing.

Unknown top-level fields are rejected with `400`.

### Responses

#### `202 Accepted`

```json
{
  "accepted": true,
  "jobId": "flush_ventas_c_01H..._1714281600000-a3f1d2c4",
  "deduplicated": false,
  "debounced": false
}
```

- `jobId` — id of the delayed flush job (or the idempotency key when
  deduplicated).
- `deduplicated` — `true` when `x-idempotency-key` matched a previously
  seen delivery (TTL = `IDEMPOTENCY_TTL_SECONDS`, default 1 h).
- `debounced` — `true` when this message extended an already-pending
  flush window for the same `(agent_id, contact_id)` pair.

#### `400 Bad Request`

Returned when the body fails validation (missing `agent_id` /
`contact_id`, unknown fields, type mismatch, length limits).

#### `401 Unauthorized`

Returned when `x-webhook-secret` is missing or does not match.

#### `429 Too Many Requests`

Returned when the per-IP rate limit (`THROTTLE_LIMIT` per
`THROTTLE_TTL_SECONDS`) is exceeded.

#### `5xx`

Returned when Redis is unreachable. Providers should retry.

### Example — single message

```bash
curl -i -X POST http://localhost:3000/v1/webhook \
  -H "content-type: application/json" \
  -H "x-webhook-secret: $WEBHOOK_SECRET" \
  -H "x-idempotency-key: evt_01HZX0000000000000000001" \
  -d '{
    "agent_id": "ventas",
    "contact_id": "c_01HZX0000000000000000ABC",
    "message": { "body": "Hola, quiero información sobre brackets" },
    "contact": { "lastAttributionSource": { "medium": "WhatsApp" } }
  }'
```

### Example — debounce in action

Three messages from the same `contact_id` arriving within the debounce
window collapse into **one** call to `/chat`:

```bash
# t=0
curl -X POST http://localhost:3000/v1/webhook \
  -H "x-webhook-secret: $WEBHOOK_SECRET" \
  -d '{"agent_id":"ventas","contact_id":"c1","message":{"body":"hola"}}'

# t=2s
curl -X POST http://localhost:3000/v1/webhook \
  -H "x-webhook-secret: $WEBHOOK_SECRET" \
  -d '{"agent_id":"ventas","contact_id":"c1","message":{"body":"buen día"}}'

# t=5s
curl -X POST http://localhost:3000/v1/webhook \
  -H "x-webhook-secret: $WEBHOOK_SECRET" \
  -d '{"agent_id":"ventas","contact_id":"c1","message":{"body":"quiero info"}}'
```

`MESSAGE_DEBOUNCE_MS` (default `10000`) milliseconds after the **last**
arrival, the worker fires a single forward:

> **Per-group override.** For the native inbound webhook, the debounce window
> can be set per location via `general_settings.debounce_ms` on the group. When
> present (a non-negative integer, in ms) it overrides `MESSAGE_DEBOUNCE_MS` for
> that location only; when absent the global default applies. The inbound
> controller reads it through `GroupFetcher` (cached for `GROUP_CACHE_TTL_MS`, so
> a burst shares one CHAT_API round-trip) and passes it as the flush delay.
>
> **Image messages arrive twice.** GHL announces a WhatsApp image message as soon as it
> exists (without `attachments`) and again about 2-4 s later, with the same `messageId`,
> once the media is stored. The inbound controller lets that second delivery through
> because it carries attachments the first did not (a repeat of either one is still
> dropped), and the flush keeps one fragment per `messageId`. If the group's
> `debounce_ms` is shorter than that gap, the first delivery is flushed alone and the AI
> answers twice (once without the image); keep `debounce_ms` at 5000 or more for
> groups whose agent reads photos.

```http
POST $CHAT_API_URL/chat
content-type: application/json
x-webhook-job-id: flush_ventas_c1_1714281605000-7af2d91c
x-webhook-received-at: 2026-04-28T12:00:00.000Z
x-request-id: <uuid>

{
  "agent_id": "ventas",
  "contact_id": "c1",
  "contact_data": {
    "ghl_token": "pit-...",
    "location_id": "loc_...",
    "name": "Fabio",
    "email": "fabio@example.com",
    "phone": "+51987654321",
    "tags": ["paciente_nuevo", "techo_propio", "vip"],
    "custom_fields": [
      { "id": "cf_1", "name": "Reprogramar Cita", "value": "https://..." }
    ],
    "assigned_user": { "id": "QulqSPUfFcNHSIfoHdVR", "name": "Maria Lopez", "email": "maria@...", "phone": "+51987654321" }
  },
  "message": { "body": "hola\nbuen día\nquiero info" }
}
```

## Pipeline overview

```
GHL  ──POST──►  /v1/webhook
                    │
                    ├─ idempotency dedup (Redis SET NX, TTL = IDEMPOTENCY_TTL_SECONDS)
                    │
                    └─ MessageDebouncer.accept
                          ├─ RPUSH debounce:msgs:{agent}:{contact} <fragment>
                          ├─ EXPIRE 5 min
                          └─ schedule BullMQ flush (delay = MESSAGE_DEBOUNCE_MS)
                                                │
                                          (timer expires)
                                                │
                                                ▼
                                  WebhookProcessor.process
                                          ├─ drain Redis list (LRANGE + DEL atomic)
                                          ├─ GET  $GHL_API_BASE_URL/contacts/{id}   (firstName + email + phone + custom fields + assignedTo)
                                          ├─ GET  $GHL_API_BASE_URL/users/{assignedTo}   (assigned agent — best-effort, cached)
                                          ├─ POST $CHAT_API_URL/chat
                                          │     body: { agent_id, contact_id, contact_data: { ghl_token, location_id, name?, email?, phone?, tags?, custom_fields?, assigned_user? }, message: { body, type } }
                                          │     → expects { messages: [...] }
                                          └─ POST $GHL_API_BASE_URL/conversations/messages
                                                Authorization: Bearer $GHL_API_KEY
                                                Version:       $GHL_API_VERSION
                                                body: { contactId, message, type: replyChannel }
```

### Chat API contract (`POST $CHAT_API_URL/chat`)

The forwarder POSTs:

```json
{
  "agent_id": "ventas",
  "contact_id": "c_01H...",
  "contact_data": {
    "ghl_token": "pit-...",
    "location_id": "loc_...",
    "name": "Fabio",
    "email": "fabio@example.com",
    "phone": "+51987654321",
    "tags": ["paciente_nuevo", "techo_propio", "vip"],
    "custom_fields": [
      { "id": "cf_1", "name": "Reprogramar Cita", "value": "https://..." }
    ],
    "assigned_user": { "id": "QulqSPUfFcNHSIfoHdVR", "name": "Maria Lopez", "email": "maria@...", "phone": "+51987654321" }
  },
  "message": { "body": "hola\nbuen día", "type": "WhatsApp" }
}
```

`contact_data` always carries `ghl_token` (the location's GHL API key,
from the group's `api_key`) and `location_id` (the GHL location the
conversation belongs to). The chat API can use these to call GHL on
behalf of the location (read fields, create opportunities, etc.).

`contact_data.name` is the contact's `firstName` from
`GET $GHL_API_BASE_URL/contacts/{id}`. The forwarder fetches the contact
on every flush (regardless of whether the group has an `ai_field_id`
gate configured), so the same call serves both the AI toggle and the
name lookup. When the contact has no `firstName`, `name` is omitted from
`contact_data`.

`agent_id` for **inbound** messages (native GHL `InboundMessage` webhook,
which carry no `agent_id` themselves) is resolved with this precedence:

1. The contact custom field whose `fieldKey` is `AGENT_FIELD_KEY`
   (default `contact.aiagent`) — when set to a non-blank value, it is used
   verbatim as `agent_id`, letting a single contact pin a specific agent.
2. `general_settings.channel_agents.<channel>` — the per-channel override
   for the message's channel.
3. `general_settings.default_agent` — the location-wide fallback.

If none resolve, the flush is dropped silently (`skipped: no_default_agent`).
The override field id is resolved from
`GET $GHL_API_BASE_URL/locations/{id}/customFields` (cached per location,
shared with the `custom_fields` lookup); resolution is best-effort, so a
failed definitions lookup falls back to the channel/default agent rather
than failing the job. Workflow-sourced webhooks keep their explicit
top-level / `customData.agent_id` and are not affected by this override.

**AI reactivation.** When the group sets `general_settings.ai_reactivation:
true` (strict boolean; anything else is off), an inbound **WhatsApp** ad-lead
message — text starting with the ad preamble (`Headline:` / `*Source URL:*`
lines followed by a blank line) — re-enables the AI for a blocked contact. A
contact is blocked when it carries the `desactivar ia` tag or the group's
`ai_field_id` value is `Disabled`. This overrides the block even when it was set
by a human `stop_message`. Reactivation only happens when an agent resolves
(`message_agents` prefix → contact `aiagent` → `channel_agents.whatsapp` →
`default_agent`); otherwise the contact stays blocked. It then removes the tag
(`DELETE $GHL_API_BASE_URL/contacts/{id}/tags`) and/or writes `Enabled` to the
`ai_field_id` field (only the writes needed), and the flush continues normally.
A failed write fails the job (BullMQ retries). Runs after the `ai_schedule` gate.

`contact_data.email` and `contact_data.phone` are the contact's own email
and phone from the same `GET $GHL_API_BASE_URL/contacts/{id}`. Each is
included only when present and non-blank — otherwise omitted from
`contact_data`.

`contact_data.tags` is the contact's GHL tags, read off the same
`GET $GHL_API_BASE_URL/contacts/{id}` and normalized to lowercased+trimmed
strings. The AI-control tag `desactivar ia` is excluded (a contact carrying it
hard-stops the flow before the forward, so it never reaches the chat API). When
the contact has no other tags, `tags` is omitted entirely from `contact_data`.

`contact_data.custom_fields` is an array of the contact's custom fields,
each entry carrying `{ id, name, value }`. The `id` is GHL's custom-field
id, `name` is resolved from `GET $GHL_API_BASE_URL/locations/{id}/customFields`
(cached per location), and `value` is the contact's value normalized to a
string. Resolution is best-effort: if the contact has no custom fields, or
the definitions lookup fails, `custom_fields` is omitted entirely rather
than failing the job.

`contact_data.assigned_user` is the contact's assigned GHL user (agent),
carrying `{ id, name?, email?, phone? }`. The `id` comes from the contact's
`assignedTo` (read off the same `GET /contacts/{id}`), and `name`/`email`/`phone`
are resolved from `GET $GHL_API_BASE_URL/users/{assignedTo}` (cached per
user id). `name` prefers the user's explicit `name`, falling back to
`firstName`/`lastName`; `email` and `phone` are included only when present
and non-blank. Resolution is best-effort: if the contact has no `assignedTo`,
or the user lookup fails, `assigned_user` is omitted entirely rather than
failing the job.

`message.type` is the originating channel of the inbound message, one of
`SMS`, `RCS`, `Email`, `WhatsApp`, `IG`, `FB`, `Custom`, `Live_Chat`,
`TIKTOK` (the same enum GHL accepts on `POST /conversations/messages`). It
lets the chat API know whether the message came from WhatsApp, Instagram,
Facebook, etc. It is the same channel the reply is sent back on.

Headers added by the forwarder:

| Header                  | Value                                  |
| ----------------------- | -------------------------------------- |
| `content-type`          | `application/json`                     |
| `x-webhook-job-id`      | The BullMQ flush job id                |
| `x-webhook-received-at` | ISO timestamp of the **first** message |
| `x-request-id`          | Trace identifier                       |

The chat API **must** respond with:

```json
{ "message": "the assistant reply" }
```

| Chat API response               | Result                                                                  |
| ------------------------------- | ----------------------------------------------------------------------- |
| `2xx` with non-empty `message`  | Pipeline continues to GHL                                               |
| `2xx` without `message`         | Job marked **failed without retry** (contract violation)                |
| `4xx`                           | Job marked **failed without retry**                                     |
| `5xx` / network / timeout       | Retried by BullMQ with exponential backoff (`WEBHOOK_JOB_*` env)       |

`CHAT_API_TIMEOUT_MS` is the per-attempt axios timeout.

### GHL outbound (`POST /conversations/messages`)

```json
{
  "contactId": "c_01H...",
  "message": "<reply from /chat>",
  "type": "WhatsApp"
}
```

Headers:

| Header          | Value                          |
| --------------- | ------------------------------ |
| `Authorization` | `Bearer ${GHL_API_KEY}`        |
| `Version`       | `${GHL_API_VERSION}`           |
| `Content-Type`  | `application/json`             |

The `type` field is the resolved `replyChannel`, picked from (in order):
`contact.lastAttributionSource.medium` → `contact.attributionSource.medium`
→ `customData.channel` → `message.type`. Falls back to `WhatsApp`.

A `/chat` reply element of `type: image` or `type: file` on the **WhatsApp**
channel is sent with GHL's structured `whatsapp.media` body instead of the flat
`attachments` array.

Image (`media.type: image`):

```json
{
  "contactId": "c_01H...",
  "locationId": "wfS46PMu1sOToYyj38Mq",
  "type": "WhatsApp",
  "message": "<caption>",
  "whatsapp": {
    "type": "media",
    "fromNumberId": "1130377746823770",
    "media": {
      "type": "image",
      "url": "https://.../media/abc.jpg",
      "caption": "<caption>",
      "mimeType": "image/jpeg"
    }
  }
}
```

File / document (`media.type: document`, adds `media.name`):

```json
{
  "contactId": "c_01H...",
  "locationId": "wfS46PMu1sOToYyj38Mq",
  "type": "WhatsApp",
  "message": "<caption>",
  "whatsapp": {
    "type": "media",
    "fromNumberId": "1130377746823770",
    "media": {
      "type": "document",
      "name": "cotizacion-1234.pdf",
      "url": "https://.../media/abc.pdf",
      "caption": "<caption>",
      "mimeType": "application/pdf"
    }
  }
}
```

- `fromNumberId` comes from the group's `general_settings.whatsapp_number_id`.
  When the group has no `whatsapp_number_id`, the same `whatsapp.media` body is
  sent **without** the `fromNumberId` key.
- `mimeType` is inferred from the URL extension. Images: `.png`→`image/png`,
  `.webp`→`image/webp`, `.gif`→`image/gif`, else `image/jpeg`. Documents:
  `.pdf`→`application/pdf`, `.doc/.docx`, `.xls/.xlsx`, `.ppt/.pptx`, `.txt`,
  `.csv`, `.zip`, else `application/octet-stream`.
- `media.name` (documents only) is the reply's `filename`, falling back to the
  URL basename; omitted when neither yields a value.
- This structured shape applies **only** on WhatsApp. On other channels
  (IG/FB/…) `image` and `file` replies keep the flat `message`/`attachments`
  shape — the reply's `caption` becomes `message`. `text` replies always use
  the flat shape.

Failure handling matches the chat call: 4xx → no retry, 5xx / network →
retried by BullMQ. Because both downstream calls live inside one job, a
GHL retry will re-call `/chat` as well. If you observe high duplicate
load on `/chat`, return idempotent replies based on `x-webhook-job-id`.

## `POST /v1/webhook/outbound`

Handles the native GHL **OutboundMessage** webhook to detect a **human
takeover** — a GHL user (not the bot) replying to the contact — and stop
the AI from continuing the conversation.

The controller only acts when **all** of these hold; every other shape is
silently acknowledged with `200 { "ok": true }`:

- `type === "OutboundMessage"`
- `status === "delivered"`
- `userId` is present (a human agent sent it, not the bot)
- `locationId` and `contactId` are present

### Request body

| Field        | Type   | Notes                                                       |
| ------------ | ------ | ----------------------------------------------------------- |
| `type`       | string | Must be `OutboundMessage` to act                            |
| `status`     | string | Must be `delivered` to act                                  |
| `locationId` | string | GHL location the conversation belongs to                    |
| `contactId`  | string | The contact whose AI should be stopped                      |
| `messageId`  | string | Used as the idempotency key and the job/trace id            |
| `userId`     | string | The GHL user who replied — gates `non_blocking_users`       |

Deduplicated on `messageId` via Redis `SET NX EX` (`IDEMPOTENCY_TTL_SECONDS`);
a repeat returns `{ "ok": true, "deduplicated": true }`.

### What it does on a human takeover

If `userId` is in the group's `general_settings.non_blocking_users`, the
whole flow is skipped (that user is allowed to reply without stopping the
AI) and the response is `{ "ok": true, "skipped": "non_blocking_user" }`.

Otherwise it:

1. **Cancels pending insistences** for the contact (best-effort —
   failures are swallowed and never abort the steps below).
2. **Updates the contact's custom fields in a single
   `PUT $GHL_API_BASE_URL/contacts/{id}`**, writing whichever of these apply:
   - **AI gate** → sets `general_settings.ai_field_id` to `Disabled`, so the
     next inbound flush is stopped by the AI gate. Skipped when the group has
     no `ai_field_id` configured.
   - **Agent override** → clears the contact custom field whose `fieldKey` is
     `AGENT_FIELD_KEY` (default `contact.aiagent`) by setting it to an empty
     value, so a future inbound message falls back to the channel/default
     agent instead of the pinned one (see the inbound `agent_id` precedence
     above). The field id is resolved from `GET
     $GHL_API_BASE_URL/locations/{id}/customFields` (cached per location,
     shared with the inbound lookups). The clear is **unconditional** — no
     contact GET is performed first, since clearing an already-empty field is
     idempotent.

Both writes go out in **one PUT**. The agent-override clear is best-effort:
if the definitions lookup fails or the location has no `aiagent` field, that
field is omitted and the AI gate is still disabled.

### Responses

| Body                                          | When                                                              |
| --------------------------------------------- | ---------------------------------------------------------------- |
| `{ "ok": true }`                              | Ignored shape (not a delivered OutboundMessage / no `userId` / missing ids) |
| `{ "ok": true, "deduplicated": true }`        | `messageId` already seen within the idempotency window           |
| `{ "ok": true, "skipped": "non_blocking_user" }` | `userId` is in `non_blocking_users`                           |
| `{ "ok": true, "skipped": "nothing_to_update" }` | No `ai_field_id` configured **and** no `aiagent` field resolved |
| `{ "ok": true, "updated": true }`             | The contact PUT succeeded (AI disabled and/or `aiagent` cleared) |

Failure handling on the contact PUT matches the rest of the pipeline: `4xx`
is treated as a misconfiguration and swallowed (returns `200`), while `5xx` /
network errors are re-thrown so GHL retries the webhook.

### Human takeover: `disable_ai_on_human_message`

Per-group flag in `general_settings` (boolean, **off by default**). When on, a
`sent`/`delivered` `OutboundMessage` written by a **human agent** tags the
contact with `desactivar ia`, so the AI stops answering. A message counts as
human when it carries a `userId` **and** its `messageId` is not one the AI sent
(`webhook:ai-sent:{id}`, re-checked once after `RESPONSE_TIME_AI_GRACE_MS`).
Not tagged: messages with no `userId` (sent through the API), users in
`non_blocking_users`, and messages equal to `stop_message`/`start_message`
(those keep their own logic). `sent` and `delivered` of the same message are
handled once. Works with or without `DATABASE_URL`.

### Advisor response-time tracking

Independent of the above (and post-ack), every `sent`/`delivered`
`OutboundMessage` with a `userId` can close a response-time clock:

1. **Inbound** starts the clock: `SET webhook:rt:pending:{locationId}:{contactId}`
   with `NX`, so the contact's *oldest unanswered* message keeps it
   (TTL `RESPONSE_TIME_PENDING_TTL_SECONDS`, default 7 d).
2. **AI replies are tagged**: after each `POST /conversations/messages` the
   returned `messageId` is stored as `webhook:ai-sent:{messageId}` (1 h). GHL
   stamps the assigned agent's `userId` on AI-sent messages too, so `userId`
   alone cannot tell AI from advisor.
3. **Outbound** skips tagged messages. Since the outbound webhook can arrive
   before our send response, an untagged message is re-checked once after
   `RESPONSE_TIME_AI_GRACE_MS` (default 1500 ms). Otherwise it atomically takes
   the pending inbound (first of `sent`/`delivered` wins) and enqueues a job on
   the `response-times` queue.
4. A worker inserts one row into `advisor_response_times`
   (`location_id`, `contact_id`, `user_id`, `channel`, `inbound_message_id`,
   `outbound_message_id` unique, `inbound_at`, `replied_at`,
   `response_seconds`). The table is created by hand with
   `psql "$DATABASE_URL" -f migrations/053_advisor_response_times.sql` from the
   `ai` repo (idempotent).

Only the **first** advisor reply after a contact message is recorded; contacts
nobody answers produce no row.

### AI-attended chats

The same queue also feeds `ai_attended_chats` (created with
`psql "$DATABASE_URL" -f migrations/075_ai_attended_chats.sql` from the `ai`
repo, idempotent), which backs the "Chats solo IA" column of the advisor report:

- When the AI sends a reply to a contact that has an `assignedTo` advisor, an
  `open-ai-attended-chat` job inserts one episode (`assigned_user_id` is the
  advisor at that moment; a later reassignment does not change it). A partial
  unique index keeps one open episode per contact, and a Redis key
  (`webhook:rt:ai-attended:{loc}:{contact}`, 1 h) spares the queue the AI's
  repeated replies. Contacts without an assigned advisor record nothing.
- When a human advisor writes (an outbound with `userId` that the AI did not
  send — the same rule as above, independent of any pending inbound), a
  `close-ai-attended-chat` job sets `advisor_replied_at` on the open episode.
- Failures in either step are logged and ignored; they never affect the AI
  reply or the response-time row.

There is no backfill: only chats the AI attends after the deploy are counted.

**Needs Postgres.** It turns on by itself when `DATABASE_URL` is set (the same
Postgres `ai` reads for the report) and then needs that table (see above).
Without `DATABASE_URL` the tracker does nothing and no database connection is
opened, so the Redis-only deployment keeps booting.

## AI billing events (per contact and month)

After a reply in which GHL accepted **at least one message**, the service tells `ai`
(`POST CHAT_API_URL/billing/ai-contacts/register`, header `X-API-Key`) which
contact was answered. `ai` decides from the group's settings whether the contact
counts for the month (free or billable); this service decides nothing.

The event goes through the `ai-billing-events` BullMQ queue (5 attempts, exponential
backoff), so the HTTP call can never delay or fail a reply. A `4xx` other than `429`
is a misconfiguration and is not retried. **It is off unless `AI_SERVICE_API_KEY` is
set** (the service key `ai` requires); blank means off.

### Skipped inbound messages are logged

Every inbound the service ignores (`filtered`, `comment`, `missing_ids`, `empty_body`,
`sticker`, `no_group`) leaves one info line, `inbound skipped`, with the reason,
`type`, `direction`, `status`, `messageType`, `contentType`, `locationId`, `contactId`,
`messageId`, `hasText` and the attachment count. The message text is never logged. It
answers "why did this message never reach the AI?" without `LOG_INBOUND_RAW`. Silence it
with `LOG_INBOUND_SKIPS=false` (default `true`).

### Locations without a group

The GHL app can be installed in sub-accounts that are not configured as a group in the
chat API. For those, `GET CHAT_API_URL/groups/by-location/{id}` answers `404
{"detail":"Group with location '...' not found"}`. That is **not an error**: the
service treats it as a skip (`GroupNotFoundError`, still an `UnrecoverableError` for
older handlers):

- `/inbound` answers `{ ok: true, skipped: "no_group" }` and does not enqueue anything.
- A flush job that still reaches the processor ends with `skipped: "no_group"`, not as a
  failed job, and is logged at debug level.
- `/outbound` handlers (stop/start message, human takeover) do nothing.
- The miss is cached for `GROUP_CACHE_TTL_MS` (default 60 s), so a busy unconfigured
  location does not cost one chat API call per message; a group created meanwhile is
  picked up when the entry expires.

Only the chat API's own "Group with location ... not found" body counts. A bare `Not
Found` (wrong `CHAT_API_URL` or missing route), a `401`/`403` or any other `4xx` keeps
failing loudly, because those are real misconfigurations.

### Suspended replies

`ai` can decide not to answer a contact (for example when the group reached its
unpaid-contacts limit) by replying `200 { "messages": [], "suspended": true,
"reason": "billing_unpaid_limit" }`. That is a normal outcome, not an error: the
flush job ends with `skipped: "billing_suspended"`, nothing is sent to the contact,
no insistence is scheduled, nothing is billed and nothing is retried. An empty
`messages` array WITHOUT `suspended: true` is still a contract violation
(non-retryable error), as before.

## `GET /v1/oauth/callback`

Redirect URL registered in the GHL Marketplace app that owns the AI billing
meter (the **billing app**, not the payments app). GHL sends the browser here
after the agency installs it. This service does not keep the tokens; the `ai`
backend does (agency token, encrypted, with refresh). So the endpoint only
forwards `code` (or `error`) server-to-server to
`CHAT_API_URL/ghl/oauth/billing/callback` and relays the status and HTML page
`ai` answers (`200` installed, `400` cancelled / not an agency install, `403`
agency not allowed, `502`/`503` exchange failed / not configured). If `ai` is
unreachable it answers `502` with a short page. The `code` is single-use and is
never logged.

Because the `redirect_uri` of the token exchange must equal the URL GHL used,
`ai` needs
`GHL_BILLING_OAUTH_REDIRECT_URI=https://<this-host>/v1/oauth/callback`.

## `GET /v1/health/live`

Liveness probe. Returns `{ "status": "ok" }` as long as the process is
running.

## `GET /v1/health/ready`

Readiness probe. Returns `200` only when Redis responds to `PING`.
