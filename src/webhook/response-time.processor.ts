import { InjectRepository } from '@nestjs/typeorm';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job } from 'bullmq';
import { Repository } from 'typeorm';
import { AppEnv } from '../config/env.validation';
import { AdvisorResponseTime } from './advisor-response-time.entity';
import { AiAttendedChat } from './ai-attended-chat.entity';
import { AdvisorTookOverJob, AiAttendedJob, ResponseTimeJob } from './response-time.tracker';
import {
  ADVISOR_TOOK_OVER_JOB,
  AI_ATTENDED_JOB,
  RESPONSE_TIME_QUEUE_TOKEN,
} from './webhook.tokens';

/**
 * Persists advisor response times and AI-attended chats. Lives on its own queue so
 * a slow or down Postgres can never back up (or be backed up by) the webhook queue.
 */
@Processor(RESPONSE_TIME_QUEUE_TOKEN)
export class ResponseTimeProcessor extends WorkerHost implements OnApplicationBootstrap {
  private readonly logger = new Logger(ResponseTimeProcessor.name);

  constructor(
    private readonly config: ConfigService<AppEnv, true>,
    @InjectRepository(AdvisorResponseTime)
    private readonly repo: Repository<AdvisorResponseTime>,
    @InjectRepository(AiAttendedChat)
    private readonly aiAttendedRepo: Repository<AiAttendedChat>,
  ) {
    super();
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.config.get('PROCESS_JOBS', { infer: true })) {
      await this.worker.close();
    }
  }

  async process(
    job: Job<ResponseTimeJob | AiAttendedJob | AdvisorTookOverJob>,
  ): Promise<void> {
    if (job.name === AI_ATTENDED_JOB) return this.openAiAttended(job.data as AiAttendedJob);
    if (job.name === ADVISOR_TOOK_OVER_JOB) {
      return this.closeAiAttended(job.data as AdvisorTookOverJob);
    }
    return this.persistResponseTime(job as Job<ResponseTimeJob>);
  }

  private async persistResponseTime(job: Job<ResponseTimeJob>): Promise<void> {
    const d = job.data;
    const responseSeconds = Math.max(0, Math.round((d.repliedAt - d.inboundAt) / 1000));

    // orIgnore → ON CONFLICT DO NOTHING on the unique outbound_message_id, so a
    // retried job never produces a duplicate row.
    await this.repo
      .createQueryBuilder()
      .insert()
      .values({
        locationId: d.locationId,
        contactId: d.contactId,
        userId: d.userId,
        channel: d.channel ?? null,
        inboundMessageId: d.inboundMessageId ?? null,
        outboundMessageId: d.outboundMessageId,
        inboundAt: new Date(d.inboundAt),
        repliedAt: new Date(d.repliedAt),
        responseSeconds,
      })
      .orIgnore()
      .execute();

    this.logger.debug(
      { jobId: job.id, userId: d.userId, responseSeconds },
      'advisor response time persisted',
    );
  }

  /**
   * Opens an episode. orIgnore → ON CONFLICT DO NOTHING: the partial unique index
   * on (location_id, contact_id) WHERE advisor_replied_at IS NULL keeps one open
   * episode per contact, so a retry or a second AI reply never duplicates it.
   */
  private async openAiAttended(d: AiAttendedJob): Promise<void> {
    await this.aiAttendedRepo
      .createQueryBuilder()
      .insert()
      .values({
        locationId: d.locationId,
        contactId: d.contactId,
        assignedUserId: d.assignedUserId,
        aiFirstReplyAt: new Date(d.aiRepliedAt),
        advisorRepliedAt: null,
      })
      .orIgnore()
      .execute();
  }

  /** Closes the contact's open episode; a no-op when there is none. */
  private async closeAiAttended(d: AdvisorTookOverJob): Promise<void> {
    await this.aiAttendedRepo
      .createQueryBuilder()
      .update()
      .set({ advisorRepliedAt: new Date(d.repliedAt) })
      .where('location_id = :locationId', { locationId: d.locationId })
      .andWhere('contact_id = :contactId', { contactId: d.contactId })
      .andWhere('advisor_replied_at IS NULL')
      .execute();
  }
}
