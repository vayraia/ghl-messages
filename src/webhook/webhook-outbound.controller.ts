import { Body, Controller, HttpCode, HttpStatus, Inject, Logger, Post, Req } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SkipThrottle } from '@nestjs/throttler';
import { UnrecoverableError } from 'bullmq';
import type { Request } from 'express';
import { Redis } from 'ioredis';
import { AppEnv } from '../config/env.validation';
import { OutboundWebhookPayloadDto } from './dto/outbound-webhook-payload.dto';
import { ContactFieldUpdate, GhlContactClient } from './ghl-contact-client';
import { GroupFetcher, GroupNotFoundError } from './group-fetcher';
import { InsistenceClient } from './insistence-client';
import { ResponseTimeTracker } from './response-time.tracker';
import { AI_DISABLE_TAG } from './webhook.processor';
import { WEBHOOK_REDIS_CLIENT } from './webhook.tokens';

interface OutboundAck {
  ok: true;
}

@Controller({ path: 'webhook', version: ['1'] })
export class WebhookOutboundController {
  private readonly logger = new Logger(WebhookOutboundController.name);
  private readonly idempotencyTtlSeconds: number;
  private readonly agentFieldKey: string;
  private readonly logRawOutbound: boolean;

  constructor(
    private readonly groupFetcher: GroupFetcher,
    private readonly contactClient: GhlContactClient,
    private readonly insistenceClient: InsistenceClient,
    @Inject(WEBHOOK_REDIS_CLIENT) private readonly redis: Redis,
    private readonly responseTime: ResponseTimeTracker,
    config: ConfigService<AppEnv, true>,
  ) {
    this.idempotencyTtlSeconds = config.get('IDEMPOTENCY_TTL_SECONDS', { infer: true });
    this.agentFieldKey = config.get('AGENT_FIELD_KEY', { infer: true });
    this.logRawOutbound = config.get('LOG_OUTBOUND_RAW', { infer: true });
  }

  // GHL sends every webhook from a handful of IPs, so the global per-IP throttler (600/min)
  // answered 429 to ~100% of its failed attempts. /outbound already acks 200 right away and
  // does its work off the request, so there is nothing for the throttler to protect.
  @SkipThrottle()
  @Post('outbound')
  @HttpCode(HttpStatus.OK)
  outbound(@Body() body: OutboundWebhookPayloadDto, @Req() req?: Request): OutboundAck {
    // Debug-only: log the FULL raw outbound payload (before whitelist
    // stripping) at INFO so it is visible regardless of log level. Gated
    // behind LOG_OUTBOUND_RAW because it is verbose — keep it off in normal
    // operation. Same pattern as WebhookInboundController.inbound().
    if (this.logRawOutbound) {
      this.logger.log({ rawBody: req?.body as unknown }, 'outbound webhook raw payload');
    }

    // Ack GHL immediately, before any Redis/network I/O — same reasoning as
    // WebhookInboundController.inbound(): GHL only reads the status code to
    // decide whether to retry / eventually disable the subscription, so
    // there is nothing to gain by making it wait on the group fetch + tag
    // write below. Live path, independent of the disabled block further
    // down: a delivered OutboundMessage whose body exactly matches the
    // group's general_settings.stop_message tags the contact with
    // AI_DISABLE_TAG. Its outcome (tagged / skipped / failed) is only ever
    // visible in our own logs now, never in the response GHL sees.
    this.handleStopMessage(body)
      .then((tagged) => {
        if (tagged !== undefined) {
          this.logger.debug(
            {
              locationId: body.locationId,
              contactId: body.contactId,
              messageId: body.messageId,
              tagged,
            },
            'outbound processed (post-ack)',
          );
        }
      })
      .catch((err) => {
        this.logger.error(
          {
            locationId: body.locationId,
            contactId: body.contactId,
            messageId: body.messageId,
            err: (err as Error).message,
          },
          'outbound webhook processing failed (post-ack)',
        );
      });

    // Human takeover (per-group flag): a message written by a human agent tags the
    // contact with AI_DISABLE_TAG. Independent and post-ack like the others.
    this.handleHumanTakeover(body).catch((err) => {
      this.logger.error(
        { messageId: body.messageId, contactId: body.contactId, err: (err as Error).message },
        'human takeover processing failed (post-ack)',
      );
    });

    // Advisor response-time tracking: independent of the stop_message path above
    // and equally post-ack, so neither can delay or break the other.
    this.trackAdvisorReply(body).catch((err) => {
      this.logger.warn(
        { messageId: body.messageId, contactId: body.contactId, err: (err as Error).message },
        'advisor response-time tracking failed (post-ack)',
      );
    });

    // ────────────────────────────────────────────────────────────────────────
    // ENDPOINT DISABLED (commented out, not deleted): everything else the
    // /outbound webhook used to do stays off — it just acknowledges with
    // `{ ok: true }`. The entire original body is preserved below for
    // reference / future re-enable:
    //   • type/status filter, userId check, locationId/contactId validation
    //   • Redis idempotency guard
    //   • group fetch, non-blocking-user skip, insistence cancel
    //   • contact custom-field writes (AI disable + aiagent clear)
    // To re-enable, delete this early `return` and remove the comment markers.
    // ────────────────────────────────────────────────────────────────────────
    return { ok: true };

    /*
    this.logger.log(`outbound payload: ${JSON.stringify(body)}`);

    if (body.type !== 'OutboundMessage' || body.status !== 'delivered') {
      return { ok: true };
    }

    if (!body.userId) {
      this.logger.debug(
        { messageId: body.messageId, contactId: body.contactId },
        'No userId on delivered OutboundMessage — skipping AI disable',
      );
      return { ok: true };
    }

    const locationId = body.locationId?.trim();
    const contactId = body.contactId?.trim();
    if (!locationId || !contactId) {
      this.logger.warn(
        { messageId: body.messageId },
        'Missing locationId or contactId on delivered OutboundMessage — skipping',
      );
      return { ok: true };
    }

    if (body.messageId) {
      const wasFresh = await this.redis.set(
        outboundIdempotencyKey(body.messageId),
        '1',
        'EX',
        this.idempotencyTtlSeconds,
        'NX',
      );
      if (wasFresh === null) {
        return { ok: true, deduplicated: true };
      }
    }

    // ────────────────────────────────────────────────────────────────────────
    // TEMPORARILY DISABLED (commented out, not deleted): everything from the
    // group fetch onward — group config lookup, non-blocking-user skip,
    // insistence cancel, and the contact custom-field writes (AI disable +
    // aiagent clear). With this block off, a delivered OutboundMessage that
    // passes the filters above (steps 1–4) is acknowledged with `{ ok: true }`
    // and NO side effects: the AI is no longer disabled on human takeover and
    // pending insistences are no longer cancelled. Re-enable by removing the
    // comment markers and deleting the early `return` below.
    // ────────────────────────────────────────────────────────────────────────
    return { ok: true };
    */

    /*
    const jobId = body.messageId ?? `${contactId}:${locationId}`;

    let group;
    try {
      group = await this.groupFetcher.fetch(locationId, jobId);
    } catch (err) {
      if (err instanceof UnrecoverableError) {
        this.logger.warn(
          { jobId, contactId, err: err.message },
          'Group fetch failed permanently — swallowed',
        );
        return { ok: true };
      }
      throw err;
    }

    // Non-blocking users: this GHL user replied manually but the group config
    // says they should NOT stop the AI. Skip both insistence cancel and AI
    // field disable so the AI keeps running.
    if (group.nonBlockingUsers?.some((u) => u.id === body.userId)) {
      this.logger.debug(
        { jobId, contactId, userId: body.userId },
        'userId in non_blocking_users — skipping cancel + disable',
      );
      return { ok: true, skipped: 'non_blocking_user' };
    }

    // Human took over — cancel any pending insistences for this contact.
    // Fire-and-forget: client already swallows non-2xx and transport errors,
    // and we wrap in try/catch as defense-in-depth so it never aborts
    // the disable-AI step that follows.
    try {
      await this.insistenceClient.cancel({ jobId, contactId });
    } catch (err) {
      this.logger.warn(
        { jobId, contactId, err: (err as Error).message },
        'Insistence cancel threw unexpectedly — swallowed',
      );
    }

    // Human took over → build the contact custom-field writes for a single PUT:
    //   1. disable the AI gate (aiFieldId → "Disabled"), when configured.
    //   2. clear the per-contact agent override (aiagent → ""), so the next
    //      inbound message falls back to the channel/default agent.
    const fields: ContactFieldUpdate[] = [];

    if (group.aiFieldId) {
      fields.push({ id: group.aiFieldId.id, key: group.aiFieldId.key, value: 'Disabled' });
    } else {
      this.logger.debug(
        { jobId, locationId, contactId },
        'Group has no ai_field_id configured — skipping AI disable',
      );
    }

    const agentClear = await this.buildAgentClearField(jobId, locationId, group.apiKey);
    if (agentClear) fields.push(agentClear);

    if (fields.length === 0) {
      this.logger.debug(
        { jobId, locationId, contactId },
        'Nothing to update — no ai_field_id and no aiagent field resolved',
      );
      return { ok: true, skipped: 'nothing_to_update' };
    }

    try {
      await this.contactClient.updateContactFields({
        jobId,
        contactId,
        apiKey: group.apiKey,
        fields,
      });
      return { ok: true, updated: true };
    } catch (err) {
      if (err instanceof UnrecoverableError) {
        this.logger.warn(
          { jobId, contactId, err: err.message },
          'Outbound contact update failed permanently — swallowed',
        );
        return { ok: true };
      }
      throw err;
    }
    */
  }

  /**
   * Group flag `general_settings.disable_ai_on_human_message`: when a HUMAN agent
   * writes to the contact, tags it with `AI_DISABLE_TAG` so the AI stops.
   *
   * "Human" = a `sent`/`delivered` OutboundMessage that carries a `userId` and
   * whose messageId the AI did NOT send (see `ResponseTimeTracker.markAiSent`).
   * No `userId` means the message came through the API (AI, automations), which
   * never counts. Users in `non_blocking_users` are ignored, and the group's
   * stop/start phrases are left to `handleStopMessage` (a human sending the
   * start phrase must not be re-tagged here).
   *
   * Returns `undefined` when not applicable, `false` when skipped, `true` once
   * the tag write succeeds.
   */
  private async handleHumanTakeover(body: OutboundWebhookPayloadDto): Promise<boolean | undefined> {
    if (body.type !== 'OutboundMessage') return undefined;
    if (body.status !== 'sent' && body.status !== 'delivered') return undefined;

    const locationId = body.locationId?.trim();
    const contactId = body.contactId?.trim();
    const userId = body.userId?.trim();
    const messageId = body.messageId?.trim();
    if (!locationId || !contactId || !userId || !messageId) return undefined;

    let group;
    try {
      group = await this.groupFetcher.fetch(locationId, messageId);
    } catch (err) {
      if (err instanceof GroupNotFoundError) return undefined;
      if (err instanceof UnrecoverableError) {
        this.logger.warn(
          { messageId, contactId, err: err.message },
          'human takeover: group fetch failed permanently — swallowed',
        );
        return false;
      }
      throw err;
    }

    if (!group.disableAiOnHumanMessage) return undefined;
    if (group.nonBlockingUsers?.some((u) => u.id === userId)) return false;

    const text = body.body?.trim().toLowerCase() ?? '';
    if (text) {
      const stop = group.stopMessage?.trim().toLowerCase();
      const start = group.startMessage?.trim().toLowerCase();
      if (text === stop || text === start) return false;
    }

    // GHL emits `sent` and later `delivered` for the same message: handle it once.
    const key = takeoverKey(messageId);
    const fresh = await this.redis.set(key, '1', 'EX', this.idempotencyTtlSeconds, 'NX');
    if (fresh === null) return undefined;

    try {
      if (await this.responseTime.wasSentByAi(messageId)) return false;
      await this.contactClient.addTags({
        jobId: messageId,
        contactId,
        apiKey: group.apiKey,
        tags: [AI_DISABLE_TAG],
      });
      this.logger.log(
        { messageId, contactId, locationId, userId },
        'human agent wrote — tagged contact to disable the AI',
      );
      return true;
    } catch (err) {
      // Let a later `sent`/`delivered` event retry instead of losing the takeover.
      await this.redis.del(key).catch(() => undefined);
      if (err instanceof UnrecoverableError) {
        this.logger.warn(
          { messageId, contactId, err: err.message },
          'human takeover: add-tags failed permanently — swallowed',
        );
        return false;
      }
      throw err;
    }
  }

  /**
   * Closes the response-time clock when an advisor (a `userId` that is NOT the
   * AI's own send, see `ResponseTimeTracker.markAiSent`) answers the contact.
   * GHL stamps the assigned agent's `userId` on AI-sent messages too, which is
   * why the AI's messageIds are tracked instead of trusting `userId` alone.
   */
  private async trackAdvisorReply(body: OutboundWebhookPayloadDto): Promise<void> {
    if (body.type !== 'OutboundMessage') return;
    if (body.status !== 'sent' && body.status !== 'delivered') return;

    const locationId = body.locationId?.trim();
    const contactId = body.contactId?.trim();
    const userId = body.userId?.trim();
    const messageId = body.messageId?.trim();
    if (!locationId || !contactId || !userId || !messageId) return;

    const dateMs = body.dateAdded ? Date.parse(body.dateAdded) : NaN;
    await this.responseTime.recordAdvisorReply({
      locationId,
      contactId,
      userId,
      messageId,
      repliedAt: Number.isNaN(dateMs) ? Date.now() : dateMs,
    });
  }

  /**
   * When a `sent` `OutboundMessage`'s `body` exactly matches (trim +
   * case-insensitive) the group's `general_settings.stop_message` — a manual
   * "kill switch" phrase — tags the contact with `AI_DISABLE_TAG` so future
   * inbound messages skip the AI (see the hard-stop check in
   * `WebhookProcessor.process`). Applies to any outbound message, human or
   * bot-sent — `userId` is not checked.
   *
   * Returns `undefined` when the payload doesn't qualify (wrong type/status,
   * missing locationId/contactId/body, or the group has no stop_message
   * configured) — the caller omits `tagged` from the response in that case.
   * Returns `false` when it qualified but didn't match, or a downstream call
   * failed in a way that was swallowed; `true` once the tag write succeeds.
   * Best-effort: a misconfigured group (`UnrecoverableError`) is swallowed;
   * a retryable Error propagates so GHL redelivers the webhook.
   */
  private async handleStopMessage(body: OutboundWebhookPayloadDto): Promise<boolean | undefined> {
    // GHL emits `sent` first for WhatsApp (`delivered` may arrive late or never),
    // but Facebook/Instagram/TikTok only ever report `delivered`. Accept both —
    // tagging twice is idempotent.
    if (body.type !== 'OutboundMessage') return undefined;
    if (body.status !== 'sent' && body.status !== 'delivered') return undefined;

    const locationId = body.locationId?.trim();
    const contactId = body.contactId?.trim();
    const text = body.body?.trim();
    if (!locationId || !contactId || !text) return undefined;

    const jobId = body.messageId ?? `${contactId}:${locationId}`;

    let group;
    try {
      group = await this.groupFetcher.fetch(locationId, jobId);
    } catch (err) {
      if (err instanceof GroupNotFoundError) return undefined;
      if (err instanceof UnrecoverableError) {
        this.logger.warn(
          { jobId, contactId, err: err.message },
          'stop_message: group fetch failed permanently — swallowed',
        );
        return false;
      }
      throw err;
    }

    if (!group.stopMessage && !group.startMessage) return undefined;

    const normalized = text.toLowerCase();

    // Counterpart of stop_message: removes the tag so the AI resumes.
    if (group.startMessage && normalized === group.startMessage.trim().toLowerCase()) {
      try {
        await this.contactClient.removeTags({
          jobId,
          contactId,
          apiKey: group.apiKey,
          tags: [AI_DISABLE_TAG],
        });
        this.logger.log(
          { jobId, contactId, locationId },
          'start_message matched — removed AI disable tag',
        );
        return true;
      } catch (err) {
        if (err instanceof UnrecoverableError) {
          this.logger.warn(
            { jobId, contactId, err: err.message },
            'start_message: remove-tags failed permanently — swallowed',
          );
          return false;
        }
        throw err;
      }
    }

    if (!group.stopMessage) return false;
    if (normalized !== group.stopMessage.trim().toLowerCase()) return false;

    try {
      await this.contactClient.addTags({
        jobId,
        contactId,
        apiKey: group.apiKey,
        tags: [AI_DISABLE_TAG],
      });
      this.logger.log({ jobId, contactId, locationId }, 'stop_message matched — tagged contact');
      return true;
    } catch (err) {
      if (err instanceof UnrecoverableError) {
        this.logger.warn(
          { jobId, contactId, err: err.message },
          'stop_message: add-tags failed permanently — swallowed',
        );
        return false;
      }
      throw err;
    }
  }

  /**
   * Resolves the `aiagent` (AGENT_FIELD_KEY) field for this location and returns
   * a write that clears it (empty value). The PUT is unconditional — a clear
   * over an already-empty field is idempotent, so we don't GET the contact to
   * check first. Best-effort: if the field definitions can't be fetched or the
   * key isn't defined for this location, returns `undefined` (nothing to clear).
   * The defs are cached per location, shared with the inbound enrichment.
   */
  private async buildAgentClearField(
    jobId: string,
    locationId: string,
    apiKey: string,
  ): Promise<ContactFieldUpdate | undefined> {
    try {
      const defs = await this.contactClient.listFieldDefs({ jobId, locationId, apiKey });
      const id = defs.keyToId.get(this.agentFieldKey.trim().toLowerCase());
      if (!id) {
        this.logger.debug(
          { jobId, locationId, agentFieldKey: this.agentFieldKey },
          'aiagent field not defined for location — skipping clear',
        );
        return undefined;
      }
      return { id, key: this.agentFieldKey, value: '' };
    } catch (err) {
      this.logger.warn(
        { jobId, locationId, err: (err as Error).message },
        'aiagent field def resolution failed — skipping clear',
      );
      return undefined;
    }
  }
}

function takeoverKey(messageId: string): string {
  return `webhook:outbound:takeover:${messageId}`;
}

function outboundIdempotencyKey(messageId: string): string {
  return `webhook:outbound:idem:${messageId}`;
}
