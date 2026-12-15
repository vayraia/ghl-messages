import { Body, Controller, HttpCode, HttpStatus, Inject, Logger, Post, Req } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Redis } from 'ioredis';
import { AppEnv } from '../config/env.validation';
import { resolveInboundChannel } from './channel-resolver';
import { InboundMessagePayloadDto } from './dto/inbound-message-payload.dto';
import { GroupFetcher, GroupNotFoundError } from './group-fetcher';
import { MessageDebouncer } from './message-debouncer';
import { ResponseTimeTracker } from './response-time.tracker';
import { TemplateFollowupsClient } from './template-followups-client';
import { WEBHOOK_REDIS_CLIENT } from './webhook.tokens';

interface InboundAck {
  ok: true;
}

interface InboundOutcome {
  ok: true;
  jobId?: string;
  debounced?: boolean;
  deduplicated?: boolean;
  skipped?: string;
}

/**
 * Endpoint for the native GHL `InboundMessage` webhook subscription.
 *
 * Filters down to delivered inbound messages, deduplicates by `messageId`,
 * and pushes the fragment into the shared debouncer keyed by
 * `loc:<locationId>` (the agentId is unknown at this point — it is resolved
 * by the processor from the group's `general_settings.default_agent`).
 */
@Controller({ path: 'webhook', version: ['1'] })
export class WebhookInboundController {
  private readonly logger = new Logger(WebhookInboundController.name);
  private readonly idempotencyTtlSeconds: number;
  private readonly logRawInbound: boolean;
  private readonly logSkips: boolean;
  private readonly maxInboundAgeSeconds: number;

  constructor(
    private readonly debouncer: MessageDebouncer,
    private readonly groupFetcher: GroupFetcher,
    @Inject(WEBHOOK_REDIS_CLIENT) private readonly redis: Redis,
    private readonly templateFollowups: TemplateFollowupsClient,
    private readonly responseTime: ResponseTimeTracker,
    config: ConfigService<AppEnv, true>,
  ) {
    this.idempotencyTtlSeconds = config.get('IDEMPOTENCY_TTL_SECONDS', { infer: true });
    this.logRawInbound = config.get('LOG_INBOUND_RAW', { infer: true });
    // Only an explicit `false` silences it, so a missing value keeps the default (on).
    this.logSkips = config.get('LOG_INBOUND_SKIPS', { infer: true }) !== false;
    this.maxInboundAgeSeconds = config.get('INBOUND_MAX_AGE_SECONDS', { infer: true });
  }

  /**
   * Claims a delivery of `messageId`; false when it is a repeat to drop.
   *
   * GHL announces a WhatsApp image message twice with the same messageId: first
   * as soon as it exists (no attachments yet, so a caption arrives alone) and
   * again once the media is stored (now with the attachments). A single key per
   * messageId swallowed the second one, so the image never reached the AI.
   * Deliveries with attachments therefore have their own key: the first one
   * with media always gets through, a repeat of it is dropped, and it also
   * claims the plain key so a text-only delivery that shows up later is a repeat.
   */
  private async claimMessage(messageId: string, hasAttachments: boolean): Promise<boolean> {
    if (hasAttachments) {
      const fresh = await this.redis.set(
        inboundMediaIdempotencyKey(messageId),
        '1',
        'EX',
        this.idempotencyTtlSeconds,
        'NX',
      );
      if (fresh === null) return false;
      await this.redis.set(inboundIdempotencyKey(messageId), '1', 'EX', this.idempotencyTtlSeconds);
      return true;
    }
    const fresh = await this.redis.set(
      inboundIdempotencyKey(messageId),
      '1',
      'EX',
      this.idempotencyTtlSeconds,
      'NX',
    );
    return fresh !== null;
  }

  // GHL sends every webhook from a handful of IPs, so the global per-IP throttler (600/min)
  // answered 429 to ~100% of its failed attempts. /inbound already acks 200 right away and
  // does its work off the request, so there is nothing for the throttler to protect.
  @SkipThrottle()
  @Post('inbound')
  @HttpCode(HttpStatus.OK)
  inbound(@Body() body: InboundMessagePayloadDto, @Req() req?: Request): InboundAck {
    // Ack GHL immediately, before any Redis/network I/O — GHL only reads the
    // status code (never the body) to decide whether to retry or eventually
    // disable the subscription, so there is nothing to gain by making it wait
    // on our own processing. Real work continues below, off the request; its
    // outcome (skip reason, dedup, jobId, or a hard failure) is only ever
    // visible in our own logs now, never in the response GHL sees.
    this.handleInbound(body, req)
      .then((outcome) => {
        if (outcome.skipped || outcome.deduplicated) {
          this.logger.debug(
            {
              locationId: body.locationId,
              contactId: body.contactId,
              messageId: body.messageId,
              ...outcome,
            },
            'inbound processed (post-ack)',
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
          'inbound webhook processing failed (post-ack) — message dropped',
        );
      });

    return { ok: true };
  }

  /**
   * Every inbound the service ignores leaves ONE info line (reason + routing ids +
   * type / direction / status / channel, never the message text), so "why did this message
   * never reach the AI?" can be answered from the logs without LOG_INBOUND_RAW. Silence it
   * with LOG_INBOUND_SKIPS=false.
   */
  private skip(reason: string, body: InboundMessagePayloadDto): InboundOutcome {
    if (this.logSkips) {
      this.logger.log(
        {
          reason,
          type: body.type,
          direction: body.direction,
          status: body.status,
          messageType: body.messageType,
          contentType: body.contentType,
          locationId: body.locationId,
          contactId: body.contactId,
          messageId: body.messageId,
          hasText: Boolean(body.body?.trim()),
          attachments: Array.isArray(body.attachments) ? body.attachments.length : 0,
        },
        'inbound skipped',
      );
    }
    return { ok: true, skipped: reason };
  }

  private async handleInbound(
    body: InboundMessagePayloadDto,
    req?: Request,
  ): Promise<InboundOutcome> {
    // Debug-only: log the FULL raw inbound payload (before whitelist stripping)
    // at INFO so it is visible regardless of log level. `req.body` is the
    // untransformed JSON parsed by body-parser, so it keeps every field the
    // DTO whitelist would otherwise drop (from, to, webhookId, dateAdded, …).
    // Gated behind LOG_INBOUND_RAW because it is verbose and serializes every
    // payload on the high-volume inbound path — keep it off in normal operation.
    if (this.logRawInbound) {
      this.logger.log({ rawBody: req?.body as unknown }, 'inbound webhook raw payload');
    }

    if (
      body.type !== 'InboundMessage' ||
      body.direction !== 'inbound' ||
      body.status !== 'delivered'
    ) {
      return this.skip('filtered', body);
    }

    // Public comments (TikTok / FB / IG) share the inbound webhook with DMs
    // but cannot reliably be answered through /conversations/messages, so
    // drop them before they hit the AI pipeline.
    if (isCommentMessage(body)) {
      return this.skip('comment', body);
    }

    const locationId = body.locationId?.trim();
    const contactId = body.contactId?.trim();
    const text = body.body?.trim() ?? '';
    if (!locationId || !contactId) {
      return this.skip('missing_ids', body);
    }

    const attachments = Array.isArray(body.attachments)
      ? body.attachments.filter((a) => typeof a === 'string' && a.length > 0)
      : [];

    // Voice notes / image-only / sticker messages arrive with empty body and
    // the real content in attachments. Drop only if BOTH are empty.
    if (!text && attachments.length === 0) {
      return this.skip('empty_body', body);
    }

    // Stickers are noise for the AI flow — a contact reacting with a sticker
    // isn't asking anything. WhatsApp delivers them as `.webp` attachments with
    // no text body (real photos are converted to `.jpeg`), so drop a message
    // that is sticker-only: empty text AND every attachment is a `.webp`. A
    // `.webp` sent alongside text, or mixed with a non-webp attachment, is
    // treated as a real image and processed normally.
    if (!text && attachments.every(isStickerAttachment)) {
      return this.skip('sticker', body);
    }

    // Stale-event guard. During contact syncs GHL replays past messages with
    // their original `dateAdded` (creation time on GHL's side). A genuine
    // inbound is seconds old; a sync replay is hours/days/months old. Drop
    // events older than INBOUND_MAX_AGE_SECONDS so they never reach the AI
    // flow. Placed before the idempotency SET NX so a stale replay doesn't burn
    // a dedup key. Fail-open: skip the check when the guard is off (<= 0), when
    // `dateAdded` is missing/unparseable, or when it is dated in the future
    // (clock skew) — better to answer a rare stale message than drop a real one.
    if (this.maxInboundAgeSeconds > 0 && body.dateAdded) {
      const addedMs = Date.parse(body.dateAdded);
      if (!Number.isNaN(addedMs)) {
        const ageSeconds = (Date.now() - addedMs) / 1000;
        if (ageSeconds > this.maxInboundAgeSeconds) {
          this.logger.log(
            {
              locationId: body.locationId,
              contactId,
              messageId: body.messageId,
              dateAdded: body.dateAdded,
              ageSeconds: Math.round(ageSeconds),
            },
            'inbound skipped: stale event (likely GHL sync replay)',
          );
          return { ok: true, skipped: 'stale' };
        }
      }
    }

    if (body.messageId && !(await this.claimMessage(body.messageId, attachments.length > 0))) {
      return { ok: true, deduplicated: true };
    }

    // A real, fresh reply from the contact: cancel their pending template
    // follow-ups in jobs. Best-effort and not awaited — it must never delay,
    // fail or alter the inbound processing below. The client already swallows
    // its own errors; the catch is a belt-and-braces guard.
    this.templateFollowups.cancel({ contactId, locationId }).catch((err) => {
      this.logger.warn(
        { locationId, contactId, err: (err as Error).message },
        'template followups cancel failed (ignored)',
      );
    });

    // Same reply signal, to ghl-external-gateway: it cancels its own pending
    // steps and fires the template's `template.replied` webhook once. Same
    // best-effort, not-awaited contract as the cancel above.
    this.templateFollowups.notifyReplied({ contactId, locationId }).catch((err) => {
      this.logger.warn(
        { locationId, contactId, err: (err as Error).message },
        'gateway reply notification failed (ignored)',
      );
    });

    const replyChannel = resolveInboundChannel(body);

    // Start the advisor response-time clock for this contact (kept if an earlier
    // message is still unanswered). One Redis SET NX; best-effort and not
    // awaited so it can never delay or fail the AI pipeline below.
    const addedMs = body.dateAdded ? Date.parse(body.dateAdded) : NaN;
    this.responseTime
      .registerInbound({
        locationId,
        contactId,
        messageId: body.messageId,
        channel: replyChannel,
        inboundAt: Number.isNaN(addedMs) ? Date.now() : addedMs,
      })
      .catch((err) => {
        this.logger.warn(
          { locationId, contactId, err: (err as Error).message },
          'response-time registerInbound failed (ignored)',
        );
      });

    // Per-group debounce override. The group is fetched (and cached by
    // GroupFetcher) here so a burst of messages shares one CHAT_API round-trip
    // and the flush worker reuses the same cache. Fail-open: any fetch error
    // falls back to the global MESSAGE_DEBOUNCE_MS — the flush will re-fetch and
    // surface a real config error there, so we don't fail the webhook here.
    let delayOverride: number | undefined;
    try {
      const group = await this.groupFetcher.fetch(locationId, body.messageId ?? 'inbound');
      delayOverride = group.debounceMs;
    } catch (err) {
      // No group for this location (installed but not configured): there is nothing to
      // answer, so do not even enqueue a flush job that could only be skipped.
      if (err instanceof GroupNotFoundError) {
        return this.skip('no_group', body);
      }
      this.logger.debug(
        { locationId, msg: (err as Error).message },
        'group fetch for debounce override failed — using default',
      );
    }

    const result = await this.debouncer.accept({
      debounceKey: `loc:${locationId}`,
      source: 'inbound',
      contactId,
      locationId,
      body: text,
      replyChannel,
      attachments: attachments.length > 0 ? attachments : undefined,
      requestId: body.messageId,
      delayOverride,
    });

    return {
      ok: true,
      jobId: result.jobId,
      debounced: result.pendingCount > 1,
    };
  }
}

function inboundIdempotencyKey(messageId: string): string {
  return `webhook:inbound:idem:${messageId}`;
}

function inboundMediaIdempotencyKey(messageId: string): string {
  return `webhook:inbound:idem:media:${messageId}`;
}

function isStickerAttachment(url: string): boolean {
  // Match a `.webp` extension before any query string / fragment
  // (e.g. https://cdn.ghl.com/abc.webp?token=…).
  return /\.webp(?:[?#]|$)/i.test(url);
}

function isCommentMessage(body: InboundMessagePayloadDto): boolean {
  const typeString = body.messageTypeString?.toLowerCase() ?? '';
  if (typeString.endsWith('_comment')) return true;
  const type = body.messageType?.toLowerCase() ?? '';
  if (type.includes('comment')) return true;
  return false;
}
