import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job, UnrecoverableError } from 'bullmq';
import { AppEnv } from '../config/env.validation';
import { isAiAvailable } from './ai-schedule';
import { ReplyChannel, resolveAgentForChannel } from './channel-resolver';
import { resolveAgentForMessagePrefix } from './message-agent-resolver';
import { ChatMessage, WebhookForwarder } from './webhook-forwarder';
import {
  GhlContactClient,
  buildNamedCustomFields,
  resolveFieldValueByKey,
  ContactFieldUpdate,
  NamedCustomField,
  AssignedUser,
  GetContactResult,
} from './ghl-contact-client';
import { GhlReply, inferImageMimeType, inferDocumentMimeType, basenameFromUrl } from './ghl-reply';
import { AttachmentClassifier } from './attachment-classifier';
import { hasAdPreamble } from './ad-preamble';
import { GroupFetcher, GroupNotFoundError, GroupSettings } from './group-fetcher';
import { InsistenceClient } from './insistence-client';
import { DebouncedMessage, FlushJobData, MessageDebouncer } from './message-debouncer';
import { AiBillingNotifier } from './ai-billing-notifier';
import { ResponseTimeTracker } from './response-time.tracker';
import { WEBHOOK_FLUSH_JOB, WEBHOOK_QUEUE_TOKEN } from './webhook.tokens';

/**
 * Pacing between consecutive GHL sends when the chat reply contains
 * multiple messages — GHL doesn't guarantee ordering on rapid-fire posts,
 * so we space them out client-side.
 */
const CHAT_MESSAGE_DELAY_MS = 2500;

/**
 * Contact tag that hard-stops the AI flow. When the GHL contact carries this
 * tag, the flush is skipped entirely (no agent resolution, no forward). Matched
 * case-insensitively against the contact's normalized tags.
 */
export const AI_DISABLE_TAG = 'desactivar ia';

/**
 * Value written to the group's `ai_field_id` custom field when `ai_reactivation`
 * re-enables the AI. Assumes the GHL field uses the Enabled/Disabled values
 * (the outbound flow writes 'Disabled'; `isAiDisabled` only matches that).
 */
export const AI_ENABLED_VALUE = 'Enabled';

interface InboundAgentResolution {
  resolved: string | undefined;
  prefixMatch: ReturnType<typeof resolveAgentForMessagePrefix>;
  contactAgent: string | undefined;
}

export interface FlushResult {
  ok: true;
  drained: number;
  chatStatus?: number;
  ghlStatus?: number;
  totalMs: number;
  skipped?:
    | 'ai_disabled'
    | 'ai_disabled_tag'
    | 'no_default_agent'
    | 'ai_off_hours'
    | 'video'
    | 'billing_suspended'
    | 'no_group';
}

/**
 * Drains the per-(agent, contact) Redis list, forwards the concatenated
 * text to the chat API, then ships the chat reply to GHL. Both downstream
 * calls share a single job so retries cover the full pipeline.
 */
@Processor(WEBHOOK_QUEUE_TOKEN)
export class WebhookProcessor extends WorkerHost implements OnApplicationBootstrap {
  private readonly logger = new Logger(WebhookProcessor.name);

  constructor(
    private readonly config: ConfigService<AppEnv, true>,
    private readonly debouncer: MessageDebouncer,
    private readonly forwarder: WebhookForwarder,
    private readonly ghl: GhlReply,
    private readonly classifier: AttachmentClassifier,
    private readonly groupFetcher: GroupFetcher,
    private readonly insistence: InsistenceClient,
    private readonly contactClient: GhlContactClient,
    private readonly responseTime: ResponseTimeTracker,
    private readonly aiBilling: AiBillingNotifier,
  ) {
    super();
  }

  async onApplicationBootstrap(): Promise<void> {
    // Ingest-only tiers (PROCESS_JOBS=false, e.g. the HTTP/API process) close
    // the auto-started worker so its event loop isn't competing with job
    // processing. The dedicated worker process keeps the default and drains.
    if (!this.config.get('PROCESS_JOBS', { infer: true })) {
      await this.worker.close();
      this.logger.log('PROCESS_JOBS=false — webhook worker closed (ingest-only process)');
      return;
    }
    this.worker.concurrency = this.config.get('WEBHOOK_WORKER_CONCURRENCY', { infer: true });
  }

  async process(
    job: Job<FlushJobData, unknown, string>,
  ): Promise<FlushResult | { ok: true; drained: 0 }> {
    if (job.name !== WEBHOOK_FLUSH_JOB) {
      this.logger.warn({ name: job.name }, 'Unknown job name received');
      return { ok: true, drained: 0 };
    }

    const { debounceKey, contactId, source } = job.data;
    const started = Date.now();

    // `drain()` empties the Redis list, so it must only run on the first
    // attempt — a BullMQ retry re-entering process() would otherwise find an
    // already-drained (empty) list and complete as a silent no-op, losing
    // the message that failed to forward. The drained items are persisted
    // onto the job so retries reuse them instead of draining again.
    let items: DebouncedMessage[];
    if (job.attemptsMade === 0) {
      items = await this.debouncer.drain(debounceKey, contactId);
      if (items.length > 0) {
        await job.updateData({ ...job.data, drainedItems: items });
      }
    } else {
      items = job.data.drainedItems ?? [];
    }
    const drainedCount = items.length;
    if (items.length === 0) {
      // Could happen if a more recent flush job already drained the list.
      this.logger.debug({ jobId: job.id, debounceKey, contactId }, 'Flush ran with empty list');
      return { ok: true, drained: 0 };
    }

    // locationId is uniform across every item in the batch (they're grouped by
    // the same debounceKey+contactId, which for the inbound source encodes the
    // location). Resolved from the pre-filter items so the group can be
    // fetched before the video gate below needs its per-group override.
    const locationId = job.data.locationId ?? items[0].locationId;
    if (!locationId) {
      this.logger.warn(
        { jobId: job.id, debounceKey, contactId },
        'Missing locationId — non-retryable',
      );
      throw new UnrecoverableError('locationId is required');
    }

    // A location with no group in the chat API is not an error: the app can be installed
    // in sub-accounts that are not configured. Nothing to answer, nothing to retry.
    let group: GroupSettings;
    try {
      group = await this.groupFetcher.fetch(locationId, String(job.id));
    } catch (err) {
      if (err instanceof GroupNotFoundError) {
        this.logger.debug(
          { jobId: job.id, contactId, locationId, drained: drainedCount },
          'Flush skipped — no group for this location',
        );
        return {
          ok: true,
          drained: drainedCount,
          totalMs: Date.now() - started,
          skipped: 'no_group',
        };
      }
      throw err;
    }

    // Video gate: GHL can't tell us an attachment is a video (audio and video
    // both arrive as a `.mp4` URL), so we probe the CDN's Content-Type on
    // every attachment in the batch. Filtering runs per item, not per batch:
    //   - an item whose ONLY attachment(s) are confirmed video is dropped
    //     entirely (text included) — a plain video message carries an empty
    //     body, and a video sent with a text caption is treated the same way.
    //   - an item that also carries a non-video attachment (e.g. a video sent
    //     alongside an image) keeps the item — only the video URL is
    //     stripped — since there's other real content to forward.
    // The group is fetched (cached) first so `general_settings.drop_inbound_video`
    // can override the global DROP_INBOUND_VIDEO default per group. Runs
    // before the contact fetch so a video-only conversation still costs
    // nothing beyond the (cached) group lookup. Only pays the HEAD when
    // attachments exist.
    const allAttachments = items.flatMap((i) => i.attachments ?? []);
    const dropInboundVideo =
      group.dropInboundVideo ?? this.config.get('DROP_INBOUND_VIDEO', { infer: true });
    if (allAttachments.length > 0 && dropInboundVideo) {
      const { videoUrls } = await this.classifier.partitionVideos(allAttachments, String(job.id));
      if (videoUrls.length > 0) {
        const videoUrlSet = new Set(videoUrls);
        const survivingItems: typeof items = [];
        let droppedItems = 0;
        for (const item of items) {
          const itemAttachments = item.attachments ?? [];
          const nonVideoAttachments = itemAttachments.filter((url) => !videoUrlSet.has(url));
          if (nonVideoAttachments.length === itemAttachments.length) {
            survivingItems.push(item); // No video on this item — unaffected.
          } else if (nonVideoAttachments.length > 0) {
            survivingItems.push({ ...item, attachments: nonVideoAttachments });
          } else {
            droppedItems++; // Item's only attachment(s) were video — drop it entirely.
          }
        }

        this.logger.log(
          { jobId: job.id, contactId, droppedItems, survivingItems: survivingItems.length },
          'Dropped video-only item(s) from inbound flush',
        );

        if (survivingItems.length === 0) {
          this.logger.log(
            { jobId: job.id, contactId, drained: drainedCount },
            'Inbound flush dropped — every item was video-only',
          );
          return {
            ok: true,
            drained: drainedCount,
            totalMs: Date.now() - started,
            skipped: 'video',
          };
        }
        items = survivingItems;
      }
    }

    const concatenated = items.map((i) => i.body).join('\n');
    const attachments = items.flatMap((i) => i.attachments ?? []);
    const last = items[items.length - 1];
    const replyChannel = last.replyChannel;
    const requestId = last.requestId;
    const receivedAt = items[0].receivedAt;

    // Availability gate: if the group defines an `ai_schedule` and the current
    // time falls outside its active window, do not invoke the AI. This covers
    // BOTH sources — inbound replies and workflow-sourced flushes (insistence
    // follow-ups): if the AI may not reply to a contact right now, it must not
    // nudge them either. Absent/null schedule => 24/7 (no change).
    if (!isAiAvailable(group.aiSchedule, new Date())) {
      this.logger.log(
        {
          jobId: job.id,
          locationId,
          contactId,
          source,
          timezone: group.aiSchedule?.timezone,
        },
        'AI gate stopped flow — outside ai_schedule window',
      );
      return {
        ok: true,
        drained: drainedCount,
        totalMs: Date.now() - started,
        skipped: 'ai_off_hours',
      };
    }

    // The contact is fetched up-front: inbound agent resolution can be
    // overridden by a per-contact custom field, and the AI gate + custom_fields
    // enrichment below need it regardless.
    const contact = await this.contactClient.get({
      jobId: String(job.id),
      contactId,
      apiKey: group.apiKey,
    });

    // Resolved at most once per flush: the reactivation step below may need it
    // before the hard-stop, and the normal inbound flow reuses the same result.
    let inboundResolution: InboundAgentResolution | undefined;

    // AI reactivation: with `general_settings.ai_reactivation` on, an inbound
    // WhatsApp ad-lead message (ad preamble) re-enables the AI for a blocked
    // contact — overriding the block even if a human stop_message set it — but
    // only when an agent would actually handle it (final resolved agent exists).
    // Clears the "desactivar ia" tag and/or flips the ai_field back to Enabled,
    // then flows on normally. Write failures throw so BullMQ retries.
    if (
      source === 'inbound' &&
      replyChannel === 'WhatsApp' &&
      group.aiReactivation === true &&
      hasAdPreamble(items[0].body)
    ) {
      const hasTag = (contact.tags ?? []).includes(AI_DISABLE_TAG);
      const aiField = group.aiFieldId
        ? contact.customFields.find((f) => f.id === group.aiFieldId!.id)
        : undefined;
      const fieldDisabled = !!aiField && isAiDisabled(aiField.value);

      if (hasTag || fieldDisabled) {
        inboundResolution = await this.resolveInboundAgent(
          items[0].body,
          contact,
          locationId,
          group,
          replyChannel,
          String(job.id),
        );
        if (inboundResolution.resolved) {
          const cleared: string[] = [];
          if (hasTag) {
            await this.contactClient.removeTags({
              jobId: String(job.id),
              contactId,
              apiKey: group.apiKey,
              tags: [AI_DISABLE_TAG],
            });
            contact.tags = (contact.tags ?? []).filter((t) => t !== AI_DISABLE_TAG);
            cleared.push('tag');
          }
          if (fieldDisabled && group.aiFieldId && aiField) {
            const field: ContactFieldUpdate = {
              id: group.aiFieldId.id,
              key: group.aiFieldId.key,
              value: AI_ENABLED_VALUE,
            };
            await this.contactClient.updateContactFields({
              jobId: String(job.id),
              contactId,
              apiKey: group.apiKey,
              fields: [field],
            });
            aiField.value = AI_ENABLED_VALUE;
            cleared.push('ai_field');
          }
          this.logger.log(
            {
              jobId: job.id,
              contactId,
              locationId,
              agentId: inboundResolution.resolved,
              cleared,
            },
            'AI reactivated by inbound ad-lead message',
          );
        }
      }
    }

    // Hard stop: a contact tagged with "desactivar ia" opts out of the AI
    // entirely. Skip everything downstream (agent resolution, AI gate, forward)
    // and drop the drained messages. Tags are already normalized (lowercased +
    // trimmed) by the contact client; `?? []` tolerates a partial contact.
    if ((contact.tags ?? []).includes(AI_DISABLE_TAG)) {
      this.logger.log(
        { jobId: job.id, contactId, locationId, tag: AI_DISABLE_TAG, drained: drainedCount },
        'Flow skipped — contact has "desactivar ia" tag',
      );
      return {
        ok: true,
        drained: drainedCount,
        totalMs: Date.now() - started,
        skipped: 'ai_disabled_tag',
      };
    }

    // Inbound flushes resolve agentId with this precedence:
    //   message_agents prefix match (e.g. an ad-lead message) when it matches
    //     -> contact.<AGENT_FIELD_KEY> (e.g. contact.aiagent) when set
    //     -> channel_agents.<channel>
    //     -> default_agent
    //     -> skip (no agent to forward to).
    // A message_agents match always wins, even over a previously-set contact
    // override: it also overwrites contact.<AGENT_FIELD_KEY> below so the new
    // routing sticks for any follow-up in the conversation. The per-contact
    // override otherwise lets a single contact pin a specific agent even when
    // the location has no default configured.
    let agentId: string;
    let messageAgentMatch: string | undefined;
    if (source === 'inbound') {
      inboundResolution ??= await this.resolveInboundAgent(
        items[0].body,
        contact,
        locationId,
        group,
        replyChannel,
        String(job.id),
      );
      const { resolved, prefixMatch, contactAgent } = inboundResolution;
      if (!resolved) {
        this.logger.log(
          { jobId: job.id, locationId, contactId, replyChannel },
          'Inbound flush skipped — no contact agent, channel_agent or default_agent configured',
        );
        return {
          ok: true,
          drained: drainedCount,
          totalMs: Date.now() - started,
          skipped: 'no_default_agent',
        };
      }
      if (prefixMatch) {
        messageAgentMatch = prefixMatch.agentId;
        this.logger.log(
          {
            jobId: job.id,
            locationId,
            contactId,
            agentId: prefixMatch.agentId,
            rule: prefixMatch.message,
          },
          'Inbound agent_id resolved by message_agents prefix match',
        );
      } else if (contactAgent) {
        this.logger.log(
          { jobId: job.id, locationId, contactId, agentId: contactAgent },
          'Inbound agent_id overridden by contact custom field',
        );
      }
      agentId = resolved;
    } else {
      if (!job.data.agentId) {
        throw new UnrecoverableError('agentId missing for workflow flush');
      }
      agentId = job.data.agentId;
    }

    this.logger.log(
      {
        jobId: job.id,
        agentId,
        contactId,
        source,
        attempt: job.attemptsMade + 1,
        drained: drainedCount,
        replyChannel,
      },
      'Flushing debounced messages',
    );

    if (group.aiFieldId) {
      const field = contact.customFields.find((f) => f.id === group.aiFieldId!.id);
      if (field && isAiDisabled(field.value)) {
        this.logger.log(
          {
            jobId: job.id,
            agentId,
            contactId,
            locationId,
            aiFieldId: group.aiFieldId.id,
          },
          'AI gate stopped flow — ai_field is Disabled for contact',
        );
        return {
          ok: true,
          drained: drainedCount,
          totalMs: Date.now() - started,
          skipped: 'ai_disabled',
        };
      }
    }

    // Resolve the contact's custom fields (id → value) into { id, name, value }
    // entries for the chat API. Best-effort: if the definitions can't be
    // fetched we forward without `custom_fields` rather than fail the job.
    let customFields: NamedCustomField[] | undefined;
    if (contact.customFields.length > 0) {
      try {
        const defs = await this.contactClient.listCustomFields({
          jobId: String(job.id),
          locationId,
          apiKey: group.apiKey,
        });
        const named = buildNamedCustomFields(contact.customFields, defs);
        if (named.length > 0) {
          customFields = named;
        }
      } catch (err) {
        this.logger.warn(
          { jobId: job.id, locationId, contactId, err: (err as Error).message },
          'Custom field name resolution failed — forwarding without custom_fields',
        );
      }
    }

    // Resolve the contact's assigned GHL user (agent) into { id, name, email }
    // for the chat API. Best-effort: if the lookup fails we forward without
    // `assigned_user` rather than fail the job.
    let assignedUser: AssignedUser | undefined;
    if (contact.assignedTo) {
      try {
        assignedUser = await this.contactClient.getUser({
          jobId: String(job.id),
          userId: contact.assignedTo,
          apiKey: group.apiKey,
        });
      } catch (err) {
        this.logger.warn(
          { jobId: job.id, contactId, userId: contact.assignedTo, err: (err as Error).message },
          'Assigned user resolution failed — forwarding without assigned_user',
        );
      }
    }

    // Forward the contact's tags to the chat API, excluding the AI-control tag
    // (a contact carrying `desactivar ia` never reaches here — the hard-stop
    // above returns early — so the filter is defensive). Omitted when empty.
    const tags = (contact.tags ?? []).filter((t) => t !== AI_DISABLE_TAG);

    // A message_agents match persists its agent id onto the contact's
    // <AGENT_FIELD_KEY> field so any follow-up flush (which re-reads that
    // field via resolveContactAgent) keeps routing to the same agent, not
    // just this one. Best-effort: the forward below uses `agentId` (already
    // resolved) regardless of whether this write succeeds.
    if (messageAgentMatch) {
      await this.persistContactAgent(
        contactId,
        locationId,
        group.apiKey,
        messageAgentMatch,
        String(job.id),
      );
    }

    const chat = await this.forwarder.forward({
      jobId: String(job.id),
      agentId,
      contactId,
      locationId,
      apiKey: group.apiKey,
      body: concatenated,
      channel: replyChannel,
      contactName: contact.firstName,
      contactEmail: contact.email,
      contactPhone: contact.phone,
      tags: tags.length > 0 ? tags : undefined,
      customFields,
      assignedUser,
      attachments: attachments.length > 0 ? attachments : undefined,
      receivedAt,
      requestId,
    });

    // The AI service chose not to answer (e.g. the group reached its unpaid-contacts
    // limit). Nothing to send, nothing to bill, no insistence to schedule.
    if (chat.suspended) {
      this.logger.log(
        { jobId: job.id, contactId, locationId, reason: chat.suspended },
        'AI reply suspended by the chat service — nothing sent',
      );
      return {
        ok: true,
        drained: drainedCount,
        chatStatus: 200,
        totalMs: Date.now() - started,
        skipped: 'billing_suspended',
      };
    }

    let lastStatus: number | undefined;
    let sent = 0;
    let failed = 0;
    for (let i = 0; i < chat.messages.length; i++) {
      if (i > 0) await sleep(CHAT_MESSAGE_DELAY_MS);
      const message = chat.messages[i];
      try {
        // WhatsApp image/file replies use GHL's structured `whatsapp.media`
        // body (with the group's `fromNumberId` when available); every other
        // case uses the flat message/attachments shape.
        let result;
        if (message.type === 'image' && replyChannel === 'WhatsApp') {
          const caption = message.caption ?? '';
          result = await this.ghl.send({
            jobId: String(job.id),
            contactId,
            message: caption,
            type: replyChannel,
            apiKey: group.apiKey,
            locationId,
            whatsappMedia: {
              type: 'image',
              url: message.url,
              caption,
              mimeType: inferImageMimeType(message.url),
              fromNumberId: group.whatsappNumberId,
            },
          });
        } else if (message.type === 'file' && replyChannel === 'WhatsApp') {
          const caption = message.caption ?? '';
          result = await this.ghl.send({
            jobId: String(job.id),
            contactId,
            message: caption,
            type: replyChannel,
            apiKey: group.apiKey,
            locationId,
            whatsappMedia: {
              type: 'document',
              name: message.filename ?? basenameFromUrl(message.url),
              url: message.url,
              caption,
              mimeType: inferDocumentMimeType(message.url),
              fromNumberId: group.whatsappNumberId,
            },
          });
        } else {
          const payload = toGhlPayload(message);
          result = await this.ghl.send({
            jobId: String(job.id),
            contactId,
            message: payload.message,
            type: replyChannel,
            apiKey: group.apiKey,
            attachments: payload.attachments,
          });
        }
        sent++;
        lastStatus = result.status;
        // Tag this message as AI-sent so its outbound webhook isn't mistaken for
        // the assigned advisor's reply. Best-effort: never fails the send.
        await this.responseTime.markAiSent(result.messageId).catch((err) => {
          this.logger.warn(
            { jobId: job.id, contactId, err: (err as Error).message },
            'failed to mark AI-sent messageId (ignored)',
          );
        });
        // The AI attended a contact that has an advisor: open an "AI-attended chat"
        // for that advisor (closed when a human writes). Best-effort, like the mark.
        await this.responseTime
          .recordAiAttended({
            locationId,
            contactId,
            assignedUserId: contact.assignedTo,
            aiRepliedAt: Date.now(),
          })
          .catch((err) => {
            this.logger.warn(
              { jobId: job.id, contactId, err: (err as Error).message },
              'failed to record AI-attended chat (ignored)',
            );
          });
      } catch (err) {
        failed++;
        // Best-effort: a mid-sequence failure must NOT bubble up, otherwise
        // BullMQ would retry the whole job and re-send the messages that
        // already landed before the failure. Log and continue.
        this.logger.warn(
          {
            jobId: job.id,
            contactId,
            index: i,
            total: chat.messages.length,
            messageType: message.type,
            err: (err as Error).message,
          },
          'GHL send failed mid-sequence — continuing with remaining messages',
        );
      }
    }

    // Only schedule follow-ups if the bot actually said something. If every
    // send failed there is nothing for the contact to "insist" against.
    if (sent > 0) {
      // Per-contact monthly billing: tell ai at least one message was accepted by GHL.
      // Queued and best-effort, so it can never delay or fail the reply.
      await this.aiBilling
        .notifyReply({ locationId, contactId, jobId: String(job.id) })
        .catch(() => undefined);
      try {
        await this.insistence.schedule({
          jobId: String(job.id),
          locationId,
          contactId,
          agentId,
          replyChannel,
          apiKey: group.apiKey,
          insistences: group.insistences,
          schedule: group.insistenceSchedule,
        });
      } catch (err) {
        this.logger.warn(
          { jobId: job.id, err: (err as Error).message },
          'Insistence scheduling failed (swallowed)',
        );
      }
    } else {
      this.logger.warn(
        { jobId: job.id, contactId, failed, total: chat.messages.length },
        'All GHL sends failed — skipping insistence schedule',
      );
    }

    return {
      ok: true,
      drained: drainedCount,
      chatStatus: 200,
      ghlStatus: lastStatus,
      totalMs: Date.now() - started,
    };
  }

  /**
   * Inbound agent resolution (see the precedence note in `process`): message_agents
   * prefix match -> contact override -> channel agent -> default agent.
   */
  private async resolveInboundAgent(
    body: string,
    contact: GetContactResult,
    locationId: string,
    group: GroupSettings,
    replyChannel: ReplyChannel,
    jobId: string,
  ): Promise<InboundAgentResolution> {
    const prefixMatch = resolveAgentForMessagePrefix(body, group.messageAgents);
    const contactAgent = await this.resolveContactAgent(contact, locationId, group.apiKey, jobId);
    const channelAgent = resolveAgentForChannel(group.channelAgents, replyChannel);
    const resolved = prefixMatch?.agentId ?? contactAgent ?? channelAgent ?? group.defaultAgent;
    return { resolved, prefixMatch, contactAgent };
  }

  /**
   * Resolves the inbound agent override from the contact's custom field whose
   * `fieldKey` is `AGENT_FIELD_KEY` (default `contact.aiagent`). Returns its
   * value (the agent id) when set, else `undefined`. Best-effort: the
   * field-definition lookup is wrapped so a failure falls back to the
   * channel/default agent rather than failing the job. The definitions are
   * cached per location, so this shares the fetch with the custom_fields
   * enrichment below.
   */
  private async resolveContactAgent(
    contact: GetContactResult,
    locationId: string,
    apiKey: string,
    jobId: string,
  ): Promise<string | undefined> {
    if (contact.customFields.length === 0) return undefined;
    const fieldKey = this.config.get('AGENT_FIELD_KEY', { infer: true });
    try {
      const defs = await this.contactClient.listFieldDefs({ jobId, locationId, apiKey });
      return resolveFieldValueByKey(contact.customFields, defs.keyToId, fieldKey);
    } catch (err) {
      this.logger.warn(
        { jobId, locationId, err: (err as Error).message },
        'Contact agent override resolution failed — falling back to channel/default agent',
      );
      return undefined;
    }
  }

  /**
   * Writes `agentId` onto the contact's `<AGENT_FIELD_KEY>` field (e.g.
   * `contact.aiagent`) after a `message_agents` prefix match. Best-effort:
   * the field-definition lookup and the write are both swallowed on failure
   * so a message_agents match still reaches `/chat` even if persisting the
   * override fails. The defs are cached per location, shared with
   * `resolveContactAgent`.
   */
  private async persistContactAgent(
    contactId: string,
    locationId: string,
    apiKey: string,
    agentId: string,
    jobId: string,
  ): Promise<void> {
    const fieldKey = this.config.get('AGENT_FIELD_KEY', { infer: true });
    try {
      const defs = await this.contactClient.listFieldDefs({ jobId, locationId, apiKey });
      const id = defs.keyToId.get(fieldKey.trim().toLowerCase());
      if (!id) {
        this.logger.debug(
          { jobId, locationId, agentFieldKey: fieldKey },
          'message_agents match — aiagent field not defined for location, skipping write',
        );
        return;
      }
      const field: ContactFieldUpdate = { id, key: fieldKey, value: agentId };
      await this.contactClient.updateContactFields({ jobId, contactId, apiKey, fields: [field] });
    } catch (err) {
      this.logger.warn(
        { jobId, locationId, contactId, err: (err as Error).message },
        'message_agents match — persisting aiagent field failed (swallowed)',
      );
    }
  }
}

interface GhlSendPayload {
  message: string;
  attachments?: string[];
}

/**
 * Maps a single `/chat` reply element to the body fields used by
 * `POST /conversations/messages` on the flat (non-WhatsApp-media) path. Both
 * `image` and `file` use their `caption` as the message body so it renders as
 * a caption in the receiving channel; the URL goes in `attachments`.
 */
function toGhlPayload(m: ChatMessage): GhlSendPayload {
  switch (m.type) {
    case 'text':
      return { message: m.content };
    case 'image':
      return { message: m.caption ?? '', attachments: [m.url] };
    case 'file':
      return { message: m.caption ?? '', attachments: [m.url] };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The custom field can store the value with mixed casing or surrounding
 * whitespace depending on how the operator configured it. We only treat
 * an explicit "disabled" (case-insensitive) as the off switch — anything
 * else, including missing or unexpected values, leaves the AI Enabled.
 */
function isAiDisabled(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return value.trim().toLowerCase() === 'disabled';
}
