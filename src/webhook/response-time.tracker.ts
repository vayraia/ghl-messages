import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { AppEnv } from '../config/env.validation';
import {
  ADVISOR_TOOK_OVER_JOB,
  AI_ATTENDED_JOB,
  RESPONSE_TIME_JOB,
  RESPONSE_TIME_QUEUE_TOKEN,
  WEBHOOK_REDIS_CLIENT,
} from './webhook.tokens';

/** How long we remember that a messageId was sent by the AI (outbound webhooks arrive within seconds). */
const AI_SENT_TTL_SECONDS = 3600;

/**
 * The AI replies several times per turn; only the first reply of a window needs a
 * Postgres job. The DB's partial unique index is the real guard against duplicate
 * open episodes — this only spares the queue the repeats.
 */
const AI_ATTENDED_THROTTLE_SECONDS = 3600;

export interface AiAttendedJob {
  locationId: string;
  contactId: string;
  assignedUserId: string;
  aiRepliedAt: number;
}

export interface AdvisorTookOverJob {
  locationId: string;
  contactId: string;
  repliedAt: number;
}

export interface PendingInbound {
  inboundAt: number;
  messageId?: string;
  channel?: string;
}

export interface ResponseTimeJob {
  locationId: string;
  contactId: string;
  userId: string;
  channel?: string;
  inboundMessageId?: string;
  outboundMessageId: string;
  inboundAt: number;
  repliedAt: number;
}

export type AdvisorReplyOutcome = 'recorded' | 'ai_message' | 'no_pending';

/**
 * Measures how long an advisor takes to answer a contact.
 *
 * Everything on the hot path is Redis (microseconds): the AI marks the
 * messageIds it sends, inbound registers the contact's oldest unanswered
 * message, and the outbound webhook closes the clock. The only durable write
 * (Postgres) is deferred to a BullMQ job so it can never delay a webhook.
 */
@Injectable()
export class ResponseTimeTracker {
  private readonly logger = new Logger(ResponseTimeTracker.name);
  private readonly enabled: boolean;
  private readonly pendingTtlSeconds: number;
  private readonly aiGraceMs: number;

  constructor(
    @Inject(WEBHOOK_REDIS_CLIENT) private readonly redis: Redis,
    @InjectQueue(RESPONSE_TIME_QUEUE_TOKEN) private readonly queue: Queue,
    config: ConfigService<AppEnv, true>,
  ) {
    this.enabled = Boolean(config.get('DATABASE_URL', { infer: true })?.trim());
    this.pendingTtlSeconds = config.get('RESPONSE_TIME_PENDING_TTL_SECONDS', { infer: true });
    this.aiGraceMs = config.get('RESPONSE_TIME_AI_GRACE_MS', { infer: true });
  }

  /**
   * Remembers that the AI sent this GHL messageId, so its outbound webhook isn't
   * taken for a human. Redis-only, so it works with or without Postgres (the
   * human-takeover tag depends on it; only persistence needs DATABASE_URL).
   */
  async markAiSent(messageId: string | undefined): Promise<void> {
    if (!messageId) return;
    await this.redis.set(aiSentKey(messageId), '1', 'EX', AI_SENT_TTL_SECONDS);
  }

  /**
   * Starts the clock for a contact. NX: if an earlier message is still
   * unanswered, that one keeps the clock (response time counts from the first
   * message the advisor hasn't answered yet).
   */
  async registerInbound(input: {
    locationId: string;
    contactId: string;
    messageId?: string;
    channel?: string;
    inboundAt: number;
  }): Promise<void> {
    if (!this.enabled) return;
    const value: PendingInbound = {
      inboundAt: input.inboundAt,
      messageId: input.messageId,
      channel: input.channel,
    };
    await this.redis.set(
      pendingKey(input.locationId, input.contactId),
      JSON.stringify(value),
      'EX',
      this.pendingTtlSeconds,
      'NX',
    );
  }

  /**
   * Called for every `sent`/`delivered` OutboundMessage that carries a userId.
   * Skips AI-sent messages, otherwise atomically takes the pending inbound (the
   * first of `sent`/`delivered` wins) and enqueues the Postgres write.
   */
  async recordAdvisorReply(input: {
    locationId: string;
    contactId: string;
    userId: string;
    messageId: string;
    repliedAt: number;
  }): Promise<AdvisorReplyOutcome> {
    if (!this.enabled) return 'no_pending';
    if (await this.wasSentByAi(input.messageId)) return 'ai_message';

    // A human wrote: whatever the response-time clock says, the advisor took this
    // chat, so any open "AI-attended" episode for the contact is over.
    // Best-effort: it must never cost the advisor's response time below.
    await this.closeAiAttended(input).catch((err) => {
      this.logger.warn(
        { locationId: input.locationId, contactId: input.contactId, err: (err as Error).message },
        'failed to close AI-attended chat (ignored)',
      );
    });

    const key = pendingKey(input.locationId, input.contactId);
    const results = await this.redis.multi().get(key).del(key).exec();
    const raw = results?.[0]?.[1];
    if (typeof raw !== 'string') return 'no_pending';

    let pending: PendingInbound;
    try {
      pending = JSON.parse(raw) as PendingInbound;
    } catch {
      return 'no_pending';
    }

    const job: ResponseTimeJob = {
      locationId: input.locationId,
      contactId: input.contactId,
      userId: input.userId,
      channel: pending.channel,
      inboundMessageId: pending.messageId,
      outboundMessageId: input.messageId,
      inboundAt: pending.inboundAt,
      repliedAt: input.repliedAt,
    };

    // BullMQ rejects custom job IDs containing ':'.
    await this.queue.add(RESPONSE_TIME_JOB, job, {
      jobId: `rt_${input.messageId.replace(/:/g, '_')}`,
      attempts: 5,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 7 * 86400 },
    });
    this.logger.debug(
      { locationId: input.locationId, contactId: input.contactId, userId: input.userId },
      'advisor reply enqueued for response-time persistence',
    );
    return 'recorded';
  }

  /**
   * The AI replied to a contact that has an assigned advisor: open (or keep open)
   * an "AI-attended chat" episode for that advisor. Without an assigned advisor
   * there is nobody to attribute the chat to, so nothing is recorded.
   */
  async recordAiAttended(input: {
    locationId: string;
    contactId: string;
    assignedUserId: string | undefined;
    aiRepliedAt: number;
  }): Promise<void> {
    if (!this.enabled || !input.assignedUserId) return;
    const first = await this.redis.set(
      aiAttendedKey(input.locationId, input.contactId),
      '1',
      'EX',
      AI_ATTENDED_THROTTLE_SECONDS,
      'NX',
    );
    if (first !== 'OK') return;

    const job: AiAttendedJob = {
      locationId: input.locationId,
      contactId: input.contactId,
      assignedUserId: input.assignedUserId,
      aiRepliedAt: input.aiRepliedAt,
    };
    await this.queue.add(AI_ATTENDED_JOB, job, {
      attempts: 5,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 7 * 86400 },
    });
  }

  private async closeAiAttended(input: {
    locationId: string;
    contactId: string;
    messageId: string;
    repliedAt: number;
  }): Promise<void> {
    // Lets the next AI reply (after the advisor's turn) open a fresh episode.
    await this.redis.del(aiAttendedKey(input.locationId, input.contactId));
    const job: AdvisorTookOverJob = {
      locationId: input.locationId,
      contactId: input.contactId,
      repliedAt: input.repliedAt,
    };
    await this.queue.add(ADVISOR_TOOK_OVER_JOB, job, {
      jobId: `ato_${input.messageId.replace(/:/g, '_')}`,
      attempts: 5,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 7 * 86400 },
    });
  }

  /**
   * True when the AI sent this messageId. The outbound webhook can beat our own
   * POST /conversations/messages response, so the mark may not exist yet:
   * re-check once after a short grace. Runs post-ack, so waiting costs nobody
   * latency.
   */
  async wasSentByAi(messageId: string): Promise<boolean> {
    if (await this.isAiSent(messageId)) return true;
    if (this.aiGraceMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.aiGraceMs));
      return this.isAiSent(messageId);
    }
    return false;
  }

  private async isAiSent(messageId: string): Promise<boolean> {
    return (await this.redis.exists(aiSentKey(messageId))) === 1;
  }
}

function aiSentKey(messageId: string): string {
  return `webhook:ai-sent:${messageId}`;
}

function aiAttendedKey(locationId: string, contactId: string): string {
  return `webhook:rt:ai-attended:${locationId}:${contactId}`;
}

function pendingKey(locationId: string, contactId: string): string {
  return `webhook:rt:pending:${locationId}:${contactId}`;
}
