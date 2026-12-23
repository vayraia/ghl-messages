import { ConfigService } from '@nestjs/config';
import { Job, UnrecoverableError } from 'bullmq';
import { WebhookProcessor } from './webhook.processor';
import { MessageDebouncer, DebouncedMessage, FlushJobData } from './message-debouncer';
import { WebhookForwarder } from './webhook-forwarder';
import { GhlContactClient } from './ghl-contact-client';
import { GhlReply } from './ghl-reply';
import { AttachmentClassifier } from './attachment-classifier';
import { GroupFetcher } from './group-fetcher';
import { InsistenceClient } from './insistence-client';
import { GroupNotFoundError } from './group-fetcher';
import { AiBillingNotifier } from './ai-billing-notifier';
import { ResponseTimeTracker } from './response-time.tracker';
import { WEBHOOK_FLUSH_JOB } from './webhook.tokens';
import { AppEnv } from '../config/env.validation';

function makeProcessor() {
  const debouncer = { drain: jest.fn() } as unknown as MessageDebouncer;
  const forwarder = { forward: jest.fn() } as unknown as WebhookForwarder;
  const ghl = { send: jest.fn() } as unknown as GhlReply;
  const responseTime = {
    markAiSent: jest.fn().mockResolvedValue(undefined),
    recordAiAttended: jest.fn().mockResolvedValue(undefined),
  } as unknown as ResponseTimeTracker;
  const aiBilling = {
    notifyReply: jest.fn().mockResolvedValue(undefined),
  } as unknown as AiBillingNotifier;
  const classifier = {
    partitionVideos: jest
      .fn()
      .mockImplementation((urls: string[]) => Promise.resolve({ videoUrls: [], keptUrls: urls })),
  } as unknown as AttachmentClassifier;
  const groupFetcher = { fetch: jest.fn() } as unknown as GroupFetcher;
  const insistence = {
    schedule: jest.fn(),
    cancel: jest.fn(),
  } as unknown as InsistenceClient;
  const contactClient = {
    get: jest
      .fn()
      .mockResolvedValue({ status: 200, customFields: [], firstName: undefined, tags: [] }),
    listCustomFields: jest.fn().mockResolvedValue(new Map<string, string>()),
    listFieldDefs: jest.fn().mockResolvedValue({
      idToName: new Map<string, string>(),
      keyToId: new Map<string, string>(),
    }),
    getUser: jest.fn(),
    updateContactFields: jest.fn(),
    removeTags: jest.fn(),
  } as unknown as GhlContactClient;
  const config = {
    get: (key: string) =>
      key === 'WEBHOOK_WORKER_CONCURRENCY'
        ? 5
        : key === 'AGENT_FIELD_KEY'
          ? 'contact.aiagent'
          : key === 'DROP_INBOUND_VIDEO'
            ? true
            : undefined,
  } as unknown as ConfigService<AppEnv, true>;

  const processor = new WebhookProcessor(
    config,
    debouncer,
    forwarder,
    ghl,
    classifier,
    groupFetcher,
    insistence,
    contactClient,
    responseTime,
    aiBilling,
  );

  return {
    responseTime,
    aiBilling,
    processor,
    debouncer,
    forwarder,
    ghl,
    classifier,
    groupFetcher,
    insistence,
    contactClient,
  };
}

function makeJob(
  overrides: Partial<{ id: string; name: string; attemptsMade: number; data: FlushJobData }> = {},
) {
  const data =
    overrides.data ??
    ({
      debounceKey: 'ventas',
      contactId: 'c1',
      source: 'workflow',
      agentId: 'ventas',
    } as FlushJobData);
  const job = {
    id: overrides.id ?? 'job-1',
    name: overrides.name ?? WEBHOOK_FLUSH_JOB,
    attemptsMade: overrides.attemptsMade ?? 0,
    data,
    updateData: jest.fn().mockImplementation((next: FlushJobData) => {
      job.data = next;
      return Promise.resolve();
    }),
  };
  return job as unknown as Job<FlushJobData, unknown, string>;
}

const sampleItems: DebouncedMessage[] = [
  {
    body: 'hola',
    replyChannel: 'WhatsApp',
    contactName: 'Fabio',
    locationId: 'loc_abc',
    requestId: 'req-1',
    receivedAt: '2026-04-28T00:00:00.000Z',
  },
];

describe('WebhookProcessor.process', () => {
  it('fetches the group first, then forwards to chat, then ghl, then schedules insistence', async () => {
    const { processor, debouncer, forwarder, ghl, groupFetcher, insistence } = makeProcessor();

    (debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
    (groupFetcher.fetch as jest.Mock).mockResolvedValue({
      apiKey: 'pit-loc-key',
      insistences: [{ hours: 0, minutes: 10 }],
    });
    (forwarder.forward as jest.Mock).mockResolvedValue({
      messages: [{ type: 'text', content: 'reply' }],
      durationMs: 5,
    });
    (ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 3 });
    (insistence.schedule as jest.Mock).mockResolvedValue(undefined);

    const result = await processor.process(makeJob());

    expect(groupFetcher.fetch).toHaveBeenCalledWith('loc_abc', 'job-1');
    expect(forwarder.forward).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'ventas',
        contactId: 'c1',
        locationId: 'loc_abc',
        apiKey: 'pit-loc-key',
      }),
    );
    expect(ghl.send).toHaveBeenCalledWith({
      jobId: 'job-1',
      contactId: 'c1',
      message: 'reply',
      type: 'WhatsApp',
      apiKey: 'pit-loc-key',
    });
    expect(insistence.schedule).toHaveBeenCalledWith({
      jobId: 'job-1',
      locationId: 'loc_abc',
      contactId: 'c1',
      agentId: 'ventas',
      replyChannel: 'WhatsApp',
      apiKey: 'pit-loc-key',
      insistences: [{ hours: 0, minutes: 10 }],
      schedule: undefined,
    });

    const groupOrder = (groupFetcher.fetch as jest.Mock).mock.invocationCallOrder[0];
    const fwdOrder = (forwarder.forward as jest.Mock).mock.invocationCallOrder[0];
    const ghlOrder = (ghl.send as jest.Mock).mock.invocationCallOrder[0];
    const schedOrder = (insistence.schedule as jest.Mock).mock.invocationCallOrder[0];
    expect(groupOrder).toBeLessThan(fwdOrder);
    expect(fwdOrder).toBeLessThan(ghlOrder);
    expect(ghlOrder).toBeLessThan(schedOrder);

    expect(result).toMatchObject({ ok: true, drained: 1, ghlStatus: 200 });
  });

  it('forwards group.insistenceSchedule to the insistence client as schedule', async () => {
    const { processor, debouncer, forwarder, ghl, groupFetcher, insistence } = makeProcessor();

    const schedule = {
      monday: { active: true, start: '09:00', end: '18:00' },
      saturday: { active: false, start: '09:00', end: '13:00' },
    };
    (debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
    (groupFetcher.fetch as jest.Mock).mockResolvedValue({
      apiKey: 'pit-loc-key',
      insistences: [{ hours: 0, minutes: 10 }],
      insistenceSchedule: schedule,
    });
    (forwarder.forward as jest.Mock).mockResolvedValue({
      messages: [{ type: 'text', content: 'reply' }],
      durationMs: 5,
    });
    (ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 3 });
    (insistence.schedule as jest.Mock).mockResolvedValue(undefined);

    await processor.process(makeJob());

    expect(insistence.schedule).toHaveBeenCalledWith(expect.objectContaining({ schedule }));
  });

  it('throws UnrecoverableError when locationId is missing on the conversation', async () => {
    const { processor, debouncer, forwarder, ghl, groupFetcher } = makeProcessor();

    (debouncer.drain as jest.Mock).mockResolvedValue([
      { ...sampleItems[0], locationId: undefined },
    ]);

    await expect(processor.process(makeJob())).rejects.toBeInstanceOf(UnrecoverableError);
    expect(groupFetcher.fetch).not.toHaveBeenCalled();
    expect(forwarder.forward).not.toHaveBeenCalled();
    expect(ghl.send).not.toHaveBeenCalled();
  });

  it('propagates GroupFetcher errors so BullMQ controls the retry policy', async () => {
    const { processor, debouncer, forwarder, ghl, groupFetcher } = makeProcessor();

    (debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
    (groupFetcher.fetch as jest.Mock).mockRejectedValue(
      new Error('Group fetch returned 503: down'),
    );

    await expect(processor.process(makeJob())).rejects.toThrow(/503/);
    expect(forwarder.forward).not.toHaveBeenCalled();
    expect(ghl.send).not.toHaveBeenCalled();
  });

  it('still returns ok=true when the scheduler throws — failure is swallowed', async () => {
    const { processor, debouncer, forwarder, ghl, groupFetcher, insistence } = makeProcessor();

    (debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
    (groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'k', insistences: [] });
    (forwarder.forward as jest.Mock).mockResolvedValue({
      messages: [{ type: 'text', content: 'reply' }],
      durationMs: 5,
    });
    (ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 3 });
    (insistence.schedule as jest.Mock).mockRejectedValue(new Error('boom'));

    const result = await processor.process(makeJob());

    expect(result).toMatchObject({ ok: true, drained: 1, ghlStatus: 200 });
  });

  describe('AI gate', () => {
    function setupHappyPathMocks(p: ReturnType<typeof makeProcessor>) {
      (p.debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [{ type: 'text', content: 'reply' }],
        durationMs: 1,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 1 });
      (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);
    }

    it('still fetches the contact when there is no aiFieldId (for firstName)', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'k' });
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [],
        firstName: 'Fabio',
      });

      await p.processor.process(makeJob());

      expect(p.contactClient.get).toHaveBeenCalledWith({
        jobId: 'job-1',
        contactId: 'c1',
        apiKey: 'k',
      });
      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ contactName: 'Fabio' }),
      );
      expect(p.ghl.send).toHaveBeenCalled();
    });

    it('forwards undefined contactName when the contact has no firstName', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'k' });
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [],
        firstName: undefined,
      });

      await p.processor.process(makeJob());

      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ contactName: undefined }),
      );
    });

    it('continues the flow when the ai_field is "Enabled"', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
        apiKey: 'k',
        aiFieldId: { id: 'cf_1', key: 'ai_status' },
      });
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [{ id: 'cf_1', value: 'Enabled' }],
      });

      const result = await p.processor.process(makeJob());

      expect(p.contactClient.get).toHaveBeenCalledWith({
        jobId: 'job-1',
        contactId: 'c1',
        apiKey: 'k',
      });
      expect(p.forwarder.forward).toHaveBeenCalled();
      expect(p.ghl.send).toHaveBeenCalled();
      expect(result).toMatchObject({ ok: true, ghlStatus: 200 });
      expect(result).not.toHaveProperty('skipped');
    });

    it('continues when the ai_field is missing from the contact (treated as Enabled)', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
        apiKey: 'k',
        aiFieldId: { id: 'cf_1', key: 'ai_status' },
      });
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [{ id: 'other_field', value: 'whatever' }],
      });

      await p.processor.process(makeJob());

      expect(p.forwarder.forward).toHaveBeenCalled();
      expect(p.ghl.send).toHaveBeenCalled();
    });

    it('continues when the ai_field has an unexpected value (treated as Enabled)', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
        apiKey: 'k',
        aiFieldId: { id: 'cf_1', key: 'ai_status' },
      });
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [{ id: 'cf_1', value: 'Maybe' }],
      });

      await p.processor.process(makeJob());

      expect(p.forwarder.forward).toHaveBeenCalled();
      expect(p.ghl.send).toHaveBeenCalled();
    });

    it.each(['Disabled', 'disabled', 'DISABLED', '  Disabled  '])(
      'stops the flow when ai_field value is %j (case/whitespace insensitive)',
      async (raw) => {
        const p = makeProcessor();
        setupHappyPathMocks(p);
        (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
          apiKey: 'k',
          aiFieldId: { id: 'cf_1', key: 'ai_status' },
        });
        (p.contactClient.get as jest.Mock).mockResolvedValue({
          status: 200,
          customFields: [{ id: 'cf_1', value: raw }],
        });

        const result = await p.processor.process(makeJob());

        expect(p.forwarder.forward).not.toHaveBeenCalled();
        expect(p.ghl.send).not.toHaveBeenCalled();
        expect(p.insistence.schedule).not.toHaveBeenCalled();
        expect(result).toMatchObject({ ok: true, drained: 1, skipped: 'ai_disabled' });
      },
    );

    it('propagates UnrecoverableError from contact GET (4xx)', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
        apiKey: 'k',
        aiFieldId: { id: 'cf_1', key: 'ai_status' },
      });
      (p.contactClient.get as jest.Mock).mockRejectedValue(
        new UnrecoverableError('401 unauthorized'),
      );

      await expect(p.processor.process(makeJob())).rejects.toBeInstanceOf(UnrecoverableError);
      expect(p.forwarder.forward).not.toHaveBeenCalled();
    });

    it('propagates retryable Error from contact GET (5xx)', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
        apiKey: 'k',
        aiFieldId: { id: 'cf_1', key: 'ai_status' },
      });
      (p.contactClient.get as jest.Mock).mockRejectedValue(new Error('contact GET 503'));

      await expect(p.processor.process(makeJob())).rejects.toThrow(/503/);
      expect(p.forwarder.forward).not.toHaveBeenCalled();
    });
  });

  describe('desactivar ia tag', () => {
    function setupHappyPathMocks(p: ReturnType<typeof makeProcessor>) {
      (p.debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [{ type: 'text', content: 'reply' }],
        durationMs: 1,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 1 });
      (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'k' });
    }

    it('skips the whole flow when the contact has the "desactivar ia" tag', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [],
        tags: ['cliente', 'desactivar ia'],
      });

      const result = await p.processor.process(makeJob());

      expect(p.contactClient.get).toHaveBeenCalled();
      expect(p.forwarder.forward).not.toHaveBeenCalled();
      expect(p.ghl.send).not.toHaveBeenCalled();
      expect(p.insistence.schedule).not.toHaveBeenCalled();
      expect(result).toMatchObject({ ok: true, drained: 1, skipped: 'ai_disabled_tag' });
    });

    it('continues the flow when the contact does not have the tag', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [],
        tags: ['cliente', 'vip'],
      });

      const result = await p.processor.process(makeJob());

      expect(p.forwarder.forward).toHaveBeenCalled();
      expect(p.ghl.send).toHaveBeenCalled();
      expect(result).not.toHaveProperty('skipped');
    });

    it('continues the flow when the contact has no tags', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [],
        tags: [],
      });

      await p.processor.process(makeJob());

      expect(p.forwarder.forward).toHaveBeenCalled();
      expect(p.ghl.send).toHaveBeenCalled();
    });

    it('forwards the contact tags to chat, excluding "desactivar ia"', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      // The hard-stop only triggers on an exact "desactivar ia"; a contact can
      // still carry other tags. The forwarded set must drop the control tag if
      // it were ever present alongside a non-exact variant.
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [],
        tags: ['paciente_nuevo', 'techo_propio', 'vip'],
      });

      await p.processor.process(makeJob());

      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ tags: ['paciente_nuevo', 'techo_propio', 'vip'] }),
      );
    });

    it('forwards tags=undefined when the contact has no tags', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [],
        tags: [],
      });

      await p.processor.process(makeJob());

      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ tags: undefined }),
      );
    });
  });

  describe('AI reactivation', () => {
    const adBody =
      '*Headline:* Saca tu Cita Aquí\n*Source URL:* https://fb.me/4ViOwqT2G\n\nEstoy interesado en el servicio de baropodometría y plantillas personalizadas.';
    const adItems: DebouncedMessage[] = [
      {
        body: adBody,
        replyChannel: 'WhatsApp',
        locationId: undefined,
        requestId: 'msg_1',
        receivedAt: '2026-05-06T19:50:39.476Z',
      },
    ];
    const aiFieldId = { id: 'cf_ai_gate', key: 'contact.ai_gate' };

    function inboundJob(): Job<FlushJobData, unknown, string> {
      return makeJob({
        data: {
          debounceKey: 'loc:LOC123',
          contactId: 'c1',
          source: 'inbound',
          locationId: 'LOC123',
        },
      });
    }

    function setup(
      p: ReturnType<typeof makeProcessor>,
      opts: {
        group?: Record<string, unknown>;
        contact?: Record<string, unknown>;
        items?: DebouncedMessage[];
      } = {},
    ) {
      (p.debouncer.drain as jest.Mock).mockResolvedValue(opts.items ?? adItems);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
        apiKey: 'k',
        aiReactivation: true,
        defaultAgent: 'agent_default',
        ...opts.group,
      });
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [],
        tags: ['desactivar ia'],
        ...opts.contact,
      });
      (p.contactClient.removeTags as jest.Mock).mockResolvedValue({ status: 200, durationMs: 1 });
      (p.contactClient.updateContactFields as jest.Mock).mockResolvedValue({
        status: 200,
        durationMs: 1,
      });
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [{ type: 'text', content: 'reply' }],
        durationMs: 1,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 1 });
      (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);
    }

    function expectBlocked(
      p: ReturnType<typeof makeProcessor>,
      result: unknown,
      skipped: string,
    ): void {
      expect(result).toMatchObject({ ok: true, skipped });
      expect(p.contactClient.removeTags).not.toHaveBeenCalled();
      expect(p.contactClient.updateContactFields).not.toHaveBeenCalled();
      expect(p.forwarder.forward).not.toHaveBeenCalled();
    }

    it('removes the tag and continues to forward', async () => {
      const p = makeProcessor();
      setup(p, { contact: { tags: ['vip', 'desactivar ia'] } });

      const result = await p.processor.process(inboundJob());

      expect(p.contactClient.removeTags).toHaveBeenCalledWith({
        jobId: 'job-1',
        contactId: 'c1',
        apiKey: 'k',
        tags: ['desactivar ia'],
      });
      expect(p.contactClient.updateContactFields).not.toHaveBeenCalled();
      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'agent_default', tags: ['vip'] }),
      );
      expect(result).not.toHaveProperty('skipped');
    });

    it('writes Enabled to a Disabled ai_field and continues (forwarding Enabled custom_fields)', async () => {
      const p = makeProcessor();
      setup(p, {
        group: { aiFieldId },
        contact: { tags: [], customFields: [{ id: 'cf_ai_gate', value: 'Disabled' }] },
      });
      (p.contactClient.listCustomFields as jest.Mock).mockResolvedValue(
        new Map([['cf_ai_gate', 'AI']]),
      );

      const result = await p.processor.process(inboundJob());

      expect(p.contactClient.removeTags).not.toHaveBeenCalled();
      expect(p.contactClient.updateContactFields).toHaveBeenCalledWith({
        jobId: 'job-1',
        contactId: 'c1',
        apiKey: 'k',
        fields: [{ id: 'cf_ai_gate', key: 'contact.ai_gate', value: 'Enabled' }],
      });
      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({
          customFields: [{ id: 'cf_ai_gate', name: 'AI', value: 'Enabled' }],
        }),
      );
      expect(result).not.toHaveProperty('skipped');
    });

    it('clears both the tag and the ai_field when both block', async () => {
      const p = makeProcessor();
      setup(p, {
        group: { aiFieldId },
        contact: {
          tags: ['desactivar ia'],
          customFields: [{ id: 'cf_ai_gate', value: 'disabled' }],
        },
      });

      const result = await p.processor.process(inboundJob());

      expect(p.contactClient.removeTags).toHaveBeenCalledTimes(1);
      expect(p.contactClient.updateContactFields).toHaveBeenCalledTimes(1);
      expect(p.forwarder.forward).toHaveBeenCalled();
      expect(result).not.toHaveProperty('skipped');
    });

    it('stays blocked when no agent resolves (tag)', async () => {
      const p = makeProcessor();
      setup(p, { group: { defaultAgent: undefined } });

      const result = await p.processor.process(inboundJob());

      expectBlocked(p, result, 'ai_disabled_tag');
    });

    it('stays blocked when no agent resolves (ai_field)', async () => {
      const p = makeProcessor();
      setup(p, {
        group: { aiFieldId, defaultAgent: undefined },
        contact: { tags: [], customFields: [{ id: 'cf_ai_gate', value: 'Disabled' }] },
      });

      const result = await p.processor.process(inboundJob());

      // No agent resolves, so the inbound flush is skipped before the ai_field gate.
      expectBlocked(p, result, 'no_default_agent');
    });

    it('reactivates when resolved ONLY via a message_agents prefix match', async () => {
      const p = makeProcessor();
      setup(p, {
        group: {
          defaultAgent: undefined,
          messageAgents: [{ message: 'Estoy interesado', agentId: 'agent_ad' }],
        },
      });

      await p.processor.process(inboundJob());

      expect(p.contactClient.removeTags).toHaveBeenCalled();
      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'agent_ad' }),
      );
    });

    it('reactivates when resolved ONLY via the contact aiagent field', async () => {
      const p = makeProcessor();
      setup(p, {
        group: { defaultAgent: undefined },
        contact: { customFields: [{ id: 'cf_agent', value: 'agent_from_contact' }] },
      });
      (p.contactClient.listFieldDefs as jest.Mock).mockResolvedValue({
        idToName: new Map<string, string>(),
        keyToId: new Map<string, string>([['contact.aiagent', 'cf_agent']]),
      });

      await p.processor.process(inboundJob());

      expect(p.contactClient.removeTags).toHaveBeenCalled();
      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'agent_from_contact' }),
      );
    });

    it('keeps message_agents and contact aiagent as the winning final agent', async () => {
      const p = makeProcessor();
      setup(p, {
        group: {
          channelAgents: { whatsapp: 'agent_wpp' },
          messageAgents: [{ message: 'Estoy interesado', agentId: 'agent_ad' }],
        },
        contact: { customFields: [{ id: 'cf_agent', value: 'agent_from_contact' }] },
      });
      (p.contactClient.listFieldDefs as jest.Mock).mockResolvedValue({
        idToName: new Map<string, string>(),
        keyToId: new Map<string, string>([['contact.aiagent', 'cf_agent']]),
      });

      await p.processor.process(inboundJob());

      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'agent_ad' }),
      );

      const p2 = makeProcessor();
      setup(p2, {
        group: { channelAgents: { whatsapp: 'agent_wpp' } },
        contact: { customFields: [{ id: 'cf_agent', value: 'agent_from_contact' }] },
      });
      (p2.contactClient.listFieldDefs as jest.Mock).mockResolvedValue({
        idToName: new Map<string, string>(),
        keyToId: new Map<string, string>([['contact.aiagent', 'cf_agent']]),
      });

      await p2.processor.process(inboundJob());

      expect(p2.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'agent_from_contact' }),
      );
    });

    it('stays blocked when ai_reactivation is off', async () => {
      const p = makeProcessor();
      setup(p, { group: { aiReactivation: undefined } });

      expectBlocked(p, await p.processor.process(inboundJob()), 'ai_disabled_tag');

      const p2 = makeProcessor();
      setup(p2, { group: { aiReactivation: false } });

      expectBlocked(p2, await p2.processor.process(inboundJob()), 'ai_disabled_tag');
    });

    it('stays blocked on a non-WhatsApp channel', async () => {
      const p = makeProcessor();
      setup(p, { items: [{ ...adItems[0], replyChannel: 'IG' }] });

      expectBlocked(p, await p.processor.process(inboundJob()), 'ai_disabled_tag');
    });

    it('stays blocked when the message has no ad preamble', async () => {
      const p = makeProcessor();
      setup(p, { items: [{ ...adItems[0], body: 'Estoy interesado en el servicio' }] });

      expectBlocked(p, await p.processor.process(inboundJob()), 'ai_disabled_tag');
    });

    it('does not run for a workflow-sourced flush', async () => {
      const p = makeProcessor();
      setup(p);

      const job = makeJob({
        data: {
          debounceKey: 'ventas',
          contactId: 'c1',
          source: 'workflow',
          agentId: 'ventas',
          locationId: 'LOC123',
        },
      });

      const result = await p.processor.process(job);

      expectBlocked(p, result, 'ai_disabled_tag');
    });

    it('does not resolve the agent for a contact that is not blocked', async () => {
      const p = makeProcessor();
      setup(p, { contact: { tags: [], customFields: [{ id: 'cf_agent', value: 'x' }] } });

      await p.processor.process(inboundJob());

      expect(p.contactClient.removeTags).not.toHaveBeenCalled();
      // Only the normal flow resolves the agent: one definitions lookup, not two.
      expect(p.contactClient.listFieldDefs).toHaveBeenCalledTimes(1);
    });

    it('resolves the agent only once per flush when reactivating', async () => {
      const p = makeProcessor();
      setup(p, {
        contact: { customFields: [{ id: 'cf_agent', value: 'agent_from_contact' }] },
      });
      (p.contactClient.listFieldDefs as jest.Mock).mockResolvedValue({
        idToName: new Map<string, string>(),
        keyToId: new Map<string, string>([['contact.aiagent', 'cf_agent']]),
      });

      await p.processor.process(inboundJob());

      expect(p.contactClient.removeTags).toHaveBeenCalled();
      expect(p.contactClient.listFieldDefs).toHaveBeenCalledTimes(1);
    });

    it('throws (retryable) when removing the tag fails, without forwarding', async () => {
      const p = makeProcessor();
      setup(p);
      (p.contactClient.removeTags as jest.Mock).mockRejectedValue(new Error('GHL 503'));

      await expect(p.processor.process(inboundJob())).rejects.toThrow('GHL 503');
      expect(p.forwarder.forward).not.toHaveBeenCalled();
    });

    it('throws (retryable) when writing the ai_field fails, without forwarding', async () => {
      const p = makeProcessor();
      setup(p, {
        group: { aiFieldId },
        contact: { tags: [], customFields: [{ id: 'cf_ai_gate', value: 'Disabled' }] },
      });
      (p.contactClient.updateContactFields as jest.Mock).mockRejectedValue(new Error('GHL 503'));

      await expect(p.processor.process(inboundJob())).rejects.toThrow('GHL 503');
      expect(p.forwarder.forward).not.toHaveBeenCalled();
    });
  });

  describe('custom field resolution', () => {
    function setupHappyPathMocks(p: ReturnType<typeof makeProcessor>) {
      (p.debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [{ type: 'text', content: 'reply' }],
        durationMs: 1,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 1 });
      (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'k' });
    }

    it('resolves contact custom fields to { id, name, value } and forwards them', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [
          { id: 'cf_1', value: 'Juan' },
          { id: 'cf_2', value: 'Premium' },
        ],
      });
      (p.contactClient.listCustomFields as jest.Mock).mockResolvedValue(
        new Map([
          ['cf_1', 'Nombre Cliente'],
          ['cf_2', 'Plan'],
        ]),
      );

      await p.processor.process(makeJob());

      expect(p.contactClient.listCustomFields).toHaveBeenCalledWith({
        jobId: 'job-1',
        locationId: 'loc_abc',
        apiKey: 'k',
      });
      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({
          customFields: [
            { id: 'cf_1', name: 'Nombre Cliente', value: 'Juan' },
            { id: 'cf_2', name: 'Plan', value: 'Premium' },
          ],
        }),
      );
    });

    it('skips the lookup and forwards undefined when the contact has no custom fields', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [],
      });

      await p.processor.process(makeJob());

      expect(p.contactClient.listCustomFields).not.toHaveBeenCalled();
      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ customFields: undefined }),
      );
    });

    it('forwards undefined when no field id matches a definition', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [{ id: 'cf_unknown', value: 'x' }],
      });
      (p.contactClient.listCustomFields as jest.Mock).mockResolvedValue(
        new Map([['cf_1', 'Nombre']]),
      );

      await p.processor.process(makeJob());

      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ customFields: undefined }),
      );
    });

    it('degrades gracefully and still forwards when the lookup throws', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [{ id: 'cf_1', value: 'Juan' }],
      });
      (p.contactClient.listCustomFields as jest.Mock).mockRejectedValue(
        new Error('custom fields GET 503'),
      );

      const result = await p.processor.process(makeJob());

      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ customFields: undefined }),
      );
      expect(p.ghl.send).toHaveBeenCalled();
      expect(result).toMatchObject({ ok: true });
    });
  });

  describe('assigned user resolution', () => {
    function setupHappyPathMocks(p: ReturnType<typeof makeProcessor>) {
      (p.debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [{ type: 'text', content: 'reply' }],
        durationMs: 1,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 1 });
      (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'k' });
    }

    it('resolves the assigned user and forwards it as assignedUser', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [],
        assignedTo: 'QulqSPUfFcNHSIfoHdVR',
      });
      (p.contactClient.getUser as jest.Mock).mockResolvedValue({
        id: 'QulqSPUfFcNHSIfoHdVR',
        name: 'Maria Lopez',
        email: 'maria@example.com',
      });

      await p.processor.process(makeJob());

      expect(p.contactClient.getUser).toHaveBeenCalledWith({
        jobId: 'job-1',
        userId: 'QulqSPUfFcNHSIfoHdVR',
        apiKey: 'k',
      });
      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({
          assignedUser: {
            id: 'QulqSPUfFcNHSIfoHdVR',
            name: 'Maria Lopez',
            email: 'maria@example.com',
          },
        }),
      );
    });

    it('skips the lookup and forwards undefined when the contact has no assignedTo', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [],
        assignedTo: undefined,
      });

      await p.processor.process(makeJob());

      expect(p.contactClient.getUser).not.toHaveBeenCalled();
      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ assignedUser: undefined }),
      );
    });

    it('degrades gracefully and still forwards when the user lookup throws', async () => {
      const p = makeProcessor();
      setupHappyPathMocks(p);
      (p.contactClient.get as jest.Mock).mockResolvedValue({
        status: 200,
        customFields: [],
        assignedTo: 'u1',
      });
      (p.contactClient.getUser as jest.Mock).mockRejectedValue(new Error('user GET 503'));

      const result = await p.processor.process(makeJob());

      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ assignedUser: undefined }),
      );
      expect(p.ghl.send).toHaveBeenCalled();
      expect(result).toMatchObject({ ok: true });
    });
  });

  describe('inbound source', () => {
    function inboundJob(): Job<FlushJobData, unknown, string> {
      return makeJob({
        data: {
          debounceKey: 'loc:LOC123',
          contactId: 'c1',
          source: 'inbound',
          locationId: 'LOC123',
        },
      });
    }

    const inboundItems: DebouncedMessage[] = [
      {
        body: 'hola',
        replyChannel: 'WhatsApp',
        locationId: undefined,
        requestId: 'msg_1',
        receivedAt: '2026-05-06T19:50:39.476Z',
      },
    ];

    it('skips with no_default_agent when the group has no default_agent', async () => {
      const p = makeProcessor();
      (p.debouncer.drain as jest.Mock).mockResolvedValue(inboundItems);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'k' });

      const result = await p.processor.process(inboundJob());

      expect(p.groupFetcher.fetch).toHaveBeenCalledWith('LOC123', 'job-1');
      expect(p.forwarder.forward).not.toHaveBeenCalled();
      expect(p.ghl.send).not.toHaveBeenCalled();
      expect(p.insistence.schedule).not.toHaveBeenCalled();
      expect(result).toMatchObject({ ok: true, drained: 1, skipped: 'no_default_agent' });
    });

    it('uses group.defaultAgent as agentId and runs the full flow', async () => {
      const p = makeProcessor();
      (p.debouncer.drain as jest.Mock).mockResolvedValue(inboundItems);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
        apiKey: 'pit-k',
        defaultAgent: 'agent_default',
        insistences: [{ hours: 1 }],
      });
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [{ type: 'text', content: 'reply' }],
        durationMs: 1,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 1 });
      (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);

      const result = await p.processor.process(inboundJob());

      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'agent_default', contactId: 'c1', body: 'hola' }),
      );
      expect(p.ghl.send).toHaveBeenCalledWith({
        jobId: 'job-1',
        contactId: 'c1',
        message: 'reply',
        type: 'WhatsApp',
        apiKey: 'pit-k',
      });
      expect(p.insistence.schedule).toHaveBeenCalledWith(
        expect.objectContaining({
          locationId: 'LOC123',
          contactId: 'c1',
          agentId: 'agent_default',
          replyChannel: 'WhatsApp',
          apiKey: 'pit-k',
        }),
      );
      expect(result).toMatchObject({ ok: true, drained: 1, ghlStatus: 200 });
    });

    it('prefers channel_agents over default_agent when the channel has an entry', async () => {
      const p = makeProcessor();
      (p.debouncer.drain as jest.Mock).mockResolvedValue(inboundItems);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
        apiKey: 'pit-k',
        defaultAgent: 'agent_default',
        channelAgents: { whatsapp: 'agent_wpp' },
        insistences: [{ hours: 1 }],
      });
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [{ type: 'text', content: 'reply' }],
        durationMs: 1,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 1 });
      (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);

      await p.processor.process(inboundJob());

      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'agent_wpp' }),
      );
      expect(p.insistence.schedule).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'agent_wpp' }),
      );
    });

    it('falls back to default_agent when channel_agents has no entry for the channel', async () => {
      const p = makeProcessor();
      (p.debouncer.drain as jest.Mock).mockResolvedValue(inboundItems);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
        apiKey: 'pit-k',
        defaultAgent: 'agent_default',
        channelAgents: { facebook: 'agent_fb' },
        insistences: [{ hours: 1 }],
      });
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [{ type: 'text', content: 'reply' }],
        durationMs: 1,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 1 });
      (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);

      await p.processor.process(inboundJob());

      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'agent_default' }),
      );
    });

    it('skips when neither channel_agents nor default_agent resolves an agent', async () => {
      const p = makeProcessor();
      (p.debouncer.drain as jest.Mock).mockResolvedValue(inboundItems);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
        apiKey: 'pit-k',
        channelAgents: { facebook: 'agent_fb' },
      });

      const result = await p.processor.process(inboundJob());

      expect(p.forwarder.forward).not.toHaveBeenCalled();
      expect(p.ghl.send).not.toHaveBeenCalled();
      expect(p.insistence.schedule).not.toHaveBeenCalled();
      expect(result).toMatchObject({ ok: true, drained: 1, skipped: 'no_default_agent' });
    });

    describe('contact aiagent override', () => {
      function withAiAgent(p: ReturnType<typeof makeProcessor>, value: unknown): void {
        (p.contactClient.get as jest.Mock).mockResolvedValue({
          status: 200,
          customFields: [{ id: 'cf_ai', value }],
        });
        (p.contactClient.listFieldDefs as jest.Mock).mockResolvedValue({
          idToName: new Map<string, string>(),
          keyToId: new Map<string, string>([['contact.aiagent', 'cf_ai']]),
        });
      }

      function withReply(p: ReturnType<typeof makeProcessor>): void {
        (p.forwarder.forward as jest.Mock).mockResolvedValue({
          messages: [{ type: 'text', content: 'reply' }],
          durationMs: 1,
        });
        (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 1 });
        (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);
      }

      it('prefers the contact aiagent field over channel_agents and default_agent', async () => {
        const p = makeProcessor();
        (p.debouncer.drain as jest.Mock).mockResolvedValue(inboundItems);
        (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
          apiKey: 'pit-k',
          defaultAgent: 'agent_default',
          channelAgents: { whatsapp: 'agent_wpp' },
          insistences: [{ hours: 1 }],
        });
        withAiAgent(p, 'agent_from_contact');
        withReply(p);

        await p.processor.process(inboundJob());

        expect(p.forwarder.forward).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: 'agent_from_contact' }),
        );
        expect(p.insistence.schedule).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: 'agent_from_contact' }),
        );
      });

      it('forwards using the contact aiagent even with no channel_agent or default_agent', async () => {
        const p = makeProcessor();
        (p.debouncer.drain as jest.Mock).mockResolvedValue(inboundItems);
        (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'pit-k' });
        withAiAgent(p, 'agent_from_contact');
        withReply(p);

        const result = await p.processor.process(inboundJob());

        expect(p.forwarder.forward).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: 'agent_from_contact' }),
        );
        expect(result).toMatchObject({ ok: true, drained: 1, ghlStatus: 200 });
      });

      it('falls back to default_agent when the aiagent value is blank', async () => {
        const p = makeProcessor();
        (p.debouncer.drain as jest.Mock).mockResolvedValue(inboundItems);
        (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
          apiKey: 'pit-k',
          defaultAgent: 'agent_default',
          insistences: [{ hours: 1 }],
        });
        withAiAgent(p, '   ');
        withReply(p);

        await p.processor.process(inboundJob());

        expect(p.forwarder.forward).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: 'agent_default' }),
        );
      });

      it('falls back to default_agent when the field-definition lookup throws', async () => {
        const p = makeProcessor();
        (p.debouncer.drain as jest.Mock).mockResolvedValue(inboundItems);
        (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
          apiKey: 'pit-k',
          defaultAgent: 'agent_default',
          insistences: [{ hours: 1 }],
        });
        (p.contactClient.get as jest.Mock).mockResolvedValue({
          status: 200,
          customFields: [{ id: 'cf_ai', value: 'agent_from_contact' }],
        });
        (p.contactClient.listFieldDefs as jest.Mock).mockRejectedValue(new Error('boom'));
        withReply(p);

        await p.processor.process(inboundJob());

        expect(p.forwarder.forward).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: 'agent_default' }),
        );
      });
    });

    describe('message_agents prefix match', () => {
      const adLeadItems: DebouncedMessage[] = [
        {
          body: 'Headline: Épica\n*Source URL:* https://www.instagram.com/p/DO01q06gO1c/\n\n¡Hola! Quiero más información',
          replyChannel: 'WhatsApp',
          locationId: undefined,
          requestId: 'msg_1',
          receivedAt: '2026-05-06T19:50:39.476Z',
        },
      ];

      function withReply(p: ReturnType<typeof makeProcessor>): void {
        (p.forwarder.forward as jest.Mock).mockResolvedValue({
          messages: [{ type: 'text', content: 'reply' }],
          durationMs: 1,
        });
        (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 1 });
        (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);
      }

      it('routes to the matched agent, strips the ad preamble, and persists it onto the contact', async () => {
        const p = makeProcessor();
        (p.debouncer.drain as jest.Mock).mockResolvedValue(adLeadItems);
        (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
          apiKey: 'pit-k',
          defaultAgent: 'agent_default',
          messageAgents: [{ message: '¡Hola! Quiero más información', agentId: 'agent_ads' }],
        });
        (p.contactClient.listFieldDefs as jest.Mock).mockResolvedValue({
          idToName: new Map<string, string>(),
          keyToId: new Map<string, string>([['contact.aiagent', 'cf_ai']]),
        });
        withReply(p);

        const result = await p.processor.process(inboundJob());

        expect(p.forwarder.forward).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: 'agent_ads' }),
        );
        expect(p.contactClient.updateContactFields).toHaveBeenCalledWith({
          jobId: 'job-1',
          contactId: 'c1',
          apiKey: 'pit-k',
          fields: [{ id: 'cf_ai', key: 'contact.aiagent', value: 'agent_ads' }],
        });
        expect(result).toMatchObject({ ok: true, drained: 1, ghlStatus: 200 });
      });

      it('overrides an existing contact aiagent value when a message_agents rule matches', async () => {
        const p = makeProcessor();
        (p.debouncer.drain as jest.Mock).mockResolvedValue(adLeadItems);
        (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
          apiKey: 'pit-k',
          messageAgents: [{ message: '¡Hola! Quiero más información', agentId: 'agent_ads' }],
        });
        (p.contactClient.get as jest.Mock).mockResolvedValue({
          status: 200,
          customFields: [{ id: 'cf_ai', value: 'agent_from_contact' }],
        });
        (p.contactClient.listFieldDefs as jest.Mock).mockResolvedValue({
          idToName: new Map<string, string>(),
          keyToId: new Map<string, string>([['contact.aiagent', 'cf_ai']]),
        });
        withReply(p);

        await p.processor.process(inboundJob());

        expect(p.forwarder.forward).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: 'agent_ads' }),
        );
      });

      it('falls back to the existing precedence when no message_agents rule matches', async () => {
        const p = makeProcessor();
        (p.debouncer.drain as jest.Mock).mockResolvedValue(inboundItems);
        (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
          apiKey: 'pit-k',
          defaultAgent: 'agent_default',
          messageAgents: [{ message: 'no-match-prefix', agentId: 'agent_ads' }],
        });
        withReply(p);

        await p.processor.process(inboundJob());

        expect(p.forwarder.forward).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: 'agent_default' }),
        );
        expect(p.contactClient.updateContactFields).not.toHaveBeenCalled();
      });

      it('matches against the first item of the batch, not later items', async () => {
        const p = makeProcessor();
        (p.debouncer.drain as jest.Mock).mockResolvedValue([
          {
            body: 'Hola',
            replyChannel: 'WhatsApp',
            locationId: undefined,
            requestId: 'msg_1',
            receivedAt: '2026-05-06T19:50:39.476Z',
          },
          {
            body: '¡Hola! Quiero más información',
            replyChannel: 'WhatsApp',
            locationId: undefined,
            requestId: 'msg_2',
            receivedAt: '2026-05-06T19:50:40.000Z',
          },
        ]);
        (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
          apiKey: 'pit-k',
          defaultAgent: 'agent_default',
          messageAgents: [{ message: '¡Hola! Quiero más información', agentId: 'agent_ads' }],
        });
        withReply(p);

        await p.processor.process(inboundJob());

        expect(p.forwarder.forward).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: 'agent_default' }),
        );
        expect(p.contactClient.updateContactFields).not.toHaveBeenCalled();
      });

      it('still forwards with the matched agent when persisting the aiagent field fails', async () => {
        const p = makeProcessor();
        (p.debouncer.drain as jest.Mock).mockResolvedValue(adLeadItems);
        (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
          apiKey: 'pit-k',
          messageAgents: [{ message: '¡Hola! Quiero más información', agentId: 'agent_ads' }],
        });
        (p.contactClient.listFieldDefs as jest.Mock).mockRejectedValue(new Error('boom'));
        withReply(p);

        const result = await p.processor.process(inboundJob());

        expect(p.forwarder.forward).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: 'agent_ads' }),
        );
        expect(result).toMatchObject({ ok: true, ghlStatus: 200 });
      });

      it('skips the write when the aiagent field is not defined for the location', async () => {
        const p = makeProcessor();
        (p.debouncer.drain as jest.Mock).mockResolvedValue(adLeadItems);
        (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
          apiKey: 'pit-k',
          messageAgents: [{ message: '¡Hola! Quiero más información', agentId: 'agent_ads' }],
        });
        withReply(p);

        await p.processor.process(inboundJob());

        expect(p.contactClient.updateContactFields).not.toHaveBeenCalled();
        expect(p.forwarder.forward).toHaveBeenCalledWith(
          expect.objectContaining({ agentId: 'agent_ads' }),
        );
      });
    });
  });

  describe('video attachment gate', () => {
    // Item whose ONLY attachment is a video, but with a text body alongside
    // it in the SAME item — per-item granularity treats this as a video
    // message and drops the whole item, text included.
    const itemVideoPlusTextSameItem: DebouncedMessage[] = [
      {
        body: 'mirá esto',
        replyChannel: 'WhatsApp',
        locationId: 'loc_abc',
        requestId: 'req-1',
        receivedAt: '2026-04-28T00:00:00.000Z',
        attachments: ['https://cdn.ghl.com/abc.mp4'],
      },
    ];

    const videoOnlyItems: DebouncedMessage[] = [
      {
        body: '',
        replyChannel: 'WhatsApp',
        locationId: 'loc_abc',
        requestId: 'req-1',
        receivedAt: '2026-04-28T00:00:00.000Z',
        attachments: ['https://cdn.ghl.com/abc.mp4'],
      },
    ];

    // Video-only item merged (by the debouncer) with a separate text-only
    // item — the video item is dropped, the text item survives on its own.
    const videoThenSeparateTextItems: DebouncedMessage[] = [
      {
        body: '',
        replyChannel: 'WhatsApp',
        locationId: 'loc_abc',
        requestId: 'req-1',
        receivedAt: '2026-04-28T00:00:00.000Z',
        attachments: ['https://cdn.ghl.com/abc.mp4'],
      },
      {
        body: 'Hola quiero información',
        replyChannel: 'WhatsApp',
        locationId: 'loc_abc',
        requestId: 'req-2',
        receivedAt: '2026-04-28T00:00:01.000Z',
      },
    ];

    // Item with a video AND a non-video attachment (e.g. an image) — the
    // video is stripped but the item (text + image) survives.
    const itemVideoPlusImage: DebouncedMessage[] = [
      {
        body: 'mirá esto',
        replyChannel: 'WhatsApp',
        locationId: 'loc_abc',
        requestId: 'req-1',
        receivedAt: '2026-04-28T00:00:00.000Z',
        attachments: ['https://cdn.ghl.com/abc.mp4', 'https://cdn.ghl.com/img.jpg'],
      },
    ];

    function setupReply(p: ReturnType<typeof makeProcessor>) {
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'k' });
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [{ type: 'text', content: 'reply' }],
        durationMs: 1,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 1 });
      (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);
    }

    it('drops the flush when it is video-only (no text left to forward)', async () => {
      const p = makeProcessor();
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'k' });
      (p.debouncer.drain as jest.Mock).mockResolvedValue(videoOnlyItems);
      (p.classifier.partitionVideos as jest.Mock).mockResolvedValue({
        videoUrls: ['https://cdn.ghl.com/abc.mp4'],
        keptUrls: [],
      });

      const result = await p.processor.process(makeJob());

      expect(p.classifier.partitionVideos).toHaveBeenCalledWith(
        ['https://cdn.ghl.com/abc.mp4'],
        'job-1',
      );
      expect(p.groupFetcher.fetch).toHaveBeenCalledWith('loc_abc', 'job-1');
      expect(p.forwarder.forward).not.toHaveBeenCalled();
      expect(p.ghl.send).not.toHaveBeenCalled();
      expect(p.insistence.schedule).not.toHaveBeenCalled();
      expect(result).toMatchObject({ ok: true, drained: 1, skipped: 'video' });
    });

    it('drops the whole item (text included) when its only attachment is a video', async () => {
      const p = makeProcessor();
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'k' });
      (p.debouncer.drain as jest.Mock).mockResolvedValue(itemVideoPlusTextSameItem);
      (p.classifier.partitionVideos as jest.Mock).mockResolvedValue({
        videoUrls: ['https://cdn.ghl.com/abc.mp4'],
        keptUrls: [],
      });

      const result = await p.processor.process(makeJob());

      expect(p.classifier.partitionVideos).toHaveBeenCalledWith(
        ['https://cdn.ghl.com/abc.mp4'],
        'job-1',
      );
      expect(p.groupFetcher.fetch).toHaveBeenCalledWith('loc_abc', 'job-1');
      expect(p.forwarder.forward).not.toHaveBeenCalled();
      expect(p.ghl.send).not.toHaveBeenCalled();
      expect(result).toMatchObject({ ok: true, drained: 1, skipped: 'video' });
    });

    it('drops the video-only item but forwards a separate text item from the same batch', async () => {
      const p = makeProcessor();
      (p.debouncer.drain as jest.Mock).mockResolvedValue(videoThenSeparateTextItems);
      setupReply(p);
      (p.classifier.partitionVideos as jest.Mock).mockResolvedValue({
        videoUrls: ['https://cdn.ghl.com/abc.mp4'],
        keptUrls: [],
      });

      const result = await p.processor.process(makeJob());

      expect(p.classifier.partitionVideos).toHaveBeenCalledWith(
        ['https://cdn.ghl.com/abc.mp4'],
        'job-1',
      );
      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ body: 'Hola quiero información', attachments: undefined }),
      );
      expect(p.ghl.send).toHaveBeenCalled();
      expect(result).not.toHaveProperty('skipped');
    });

    it('strips only the video and keeps the item when it also carries a non-video attachment', async () => {
      const p = makeProcessor();
      (p.debouncer.drain as jest.Mock).mockResolvedValue(itemVideoPlusImage);
      setupReply(p);
      (p.classifier.partitionVideos as jest.Mock).mockResolvedValue({
        videoUrls: ['https://cdn.ghl.com/abc.mp4'],
        keptUrls: ['https://cdn.ghl.com/img.jpg'],
      });

      const result = await p.processor.process(makeJob());

      expect(p.classifier.partitionVideos).toHaveBeenCalledWith(
        ['https://cdn.ghl.com/abc.mp4', 'https://cdn.ghl.com/img.jpg'],
        'job-1',
      );
      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({
          body: 'mirá esto',
          attachments: ['https://cdn.ghl.com/img.jpg'],
        }),
      );
      expect(p.ghl.send).toHaveBeenCalled();
      expect(result).not.toHaveProperty('skipped');
    });

    it('continues normally when the attachment is not a video (audio/image)', async () => {
      const p = makeProcessor();
      (p.debouncer.drain as jest.Mock).mockResolvedValue(itemVideoPlusTextSameItem);
      setupReply(p);
      (p.classifier.partitionVideos as jest.Mock).mockResolvedValue({
        videoUrls: [],
        keptUrls: ['https://cdn.ghl.com/abc.mp4'],
      });

      const result = await p.processor.process(makeJob());

      expect(p.classifier.partitionVideos).toHaveBeenCalled();
      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ attachments: ['https://cdn.ghl.com/abc.mp4'] }),
      );
      expect(p.ghl.send).toHaveBeenCalled();
      expect(result).not.toHaveProperty('skipped');
    });

    it('does not probe when there are no attachments', async () => {
      const p = makeProcessor();
      (p.debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
      setupReply(p);

      await p.processor.process(makeJob());

      expect(p.classifier.partitionVideos).not.toHaveBeenCalled();
      expect(p.forwarder.forward).toHaveBeenCalled();
    });

    it('does not probe or drop when DROP_INBOUND_VIDEO is disabled', async () => {
      const p = makeProcessor();
      const config = {
        get: (key: string) => (key === 'DROP_INBOUND_VIDEO' ? false : undefined),
      } as unknown as ConfigService<AppEnv, true>;
      (p.processor as unknown as { config: ConfigService<AppEnv, true> }).config = config;
      (p.debouncer.drain as jest.Mock).mockResolvedValue(itemVideoPlusTextSameItem);
      setupReply(p);
      // Even if it were a video, the toggle short-circuits before probing.
      (p.classifier.partitionVideos as jest.Mock).mockResolvedValue({
        videoUrls: ['https://cdn.ghl.com/abc.mp4'],
        keptUrls: [],
      });

      const result = await p.processor.process(makeJob());

      expect(p.classifier.partitionVideos).not.toHaveBeenCalled();
      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ attachments: ['https://cdn.ghl.com/abc.mp4'] }),
      );
      expect(result).not.toHaveProperty('skipped');
    });

    it('per-group drop_inbound_video: false overrides a global DROP_INBOUND_VIDEO=true default', async () => {
      const p = makeProcessor();
      (p.debouncer.drain as jest.Mock).mockResolvedValue(itemVideoPlusTextSameItem);
      setupReply(p);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
        apiKey: 'k',
        dropInboundVideo: false,
      });
      // Even if it were a video, the group override short-circuits before probing.
      (p.classifier.partitionVideos as jest.Mock).mockResolvedValue({
        videoUrls: ['https://cdn.ghl.com/abc.mp4'],
        keptUrls: [],
      });

      const result = await p.processor.process(makeJob());

      expect(p.classifier.partitionVideos).not.toHaveBeenCalled();
      expect(p.forwarder.forward).toHaveBeenCalledWith(
        expect.objectContaining({ attachments: ['https://cdn.ghl.com/abc.mp4'] }),
      );
      expect(result).not.toHaveProperty('skipped');
    });

    it('per-group drop_inbound_video: true overrides a global DROP_INBOUND_VIDEO=false default', async () => {
      const p = makeProcessor();
      const config = {
        get: (key: string) => (key === 'DROP_INBOUND_VIDEO' ? false : undefined),
      } as unknown as ConfigService<AppEnv, true>;
      (p.processor as unknown as { config: ConfigService<AppEnv, true> }).config = config;
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
        apiKey: 'k',
        dropInboundVideo: true,
      });
      (p.debouncer.drain as jest.Mock).mockResolvedValue(videoOnlyItems);
      (p.classifier.partitionVideos as jest.Mock).mockResolvedValue({
        videoUrls: ['https://cdn.ghl.com/abc.mp4'],
        keptUrls: [],
      });

      const result = await p.processor.process(makeJob());

      expect(p.classifier.partitionVideos).toHaveBeenCalledWith(
        ['https://cdn.ghl.com/abc.mp4'],
        'job-1',
      );
      expect(result).toMatchObject({ ok: true, drained: 1, skipped: 'video' });
    });
  });

  it('does not invoke any downstream when the drained list is empty', async () => {
    const { processor, debouncer, groupFetcher, forwarder, ghl, insistence } = makeProcessor();
    (debouncer.drain as jest.Mock).mockResolvedValue([]);

    const result = await processor.process(makeJob());

    expect(groupFetcher.fetch).not.toHaveBeenCalled();
    expect(forwarder.forward).not.toHaveBeenCalled();
    expect(ghl.send).not.toHaveBeenCalled();
    expect(insistence.schedule).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: true, drained: 0 });
  });

  it('persists drained items onto the job on the first attempt', async () => {
    const { processor, debouncer, groupFetcher, forwarder, ghl, insistence } = makeProcessor();
    (debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
    (groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'pit-loc-key', insistences: [] });
    (forwarder.forward as jest.Mock).mockResolvedValue({
      messages: [{ type: 'text', content: 'reply' }],
      durationMs: 5,
    });
    (ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 3 });
    (insistence.schedule as jest.Mock).mockResolvedValue(undefined);

    const job = makeJob({ attemptsMade: 0 });
    await processor.process(job);

    expect(debouncer.drain).toHaveBeenCalledTimes(1);
    expect(job.updateData).toHaveBeenCalledWith(
      expect.objectContaining({ drainedItems: sampleItems }),
    );
  });

  it('reuses drainedItems from job.data on a retry instead of draining again', async () => {
    const { processor, debouncer, groupFetcher, forwarder, ghl, insistence } = makeProcessor();
    (groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'pit-loc-key', insistences: [] });
    (forwarder.forward as jest.Mock).mockResolvedValue({
      messages: [{ type: 'text', content: 'reply' }],
      durationMs: 5,
    });
    (ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 3 });
    (insistence.schedule as jest.Mock).mockResolvedValue(undefined);

    const job = makeJob({
      attemptsMade: 1,
      data: {
        debounceKey: 'ventas',
        contactId: 'c1',
        source: 'workflow',
        agentId: 'ventas',
        drainedItems: sampleItems,
      } as FlushJobData,
    });

    const result = await processor.process(job);

    expect(debouncer.drain).not.toHaveBeenCalled();
    expect(forwarder.forward).toHaveBeenCalledWith(expect.objectContaining({ contactId: 'c1' }));
    expect(result).toMatchObject({ ok: true, drained: 1 });
  });

  it('completes as a no-op retry when drainedItems is missing (e.g. pre-fix job)', async () => {
    const { processor, debouncer, groupFetcher, forwarder } = makeProcessor();

    const job = makeJob({ attemptsMade: 1 });
    const result = await processor.process(job);

    expect(debouncer.drain).not.toHaveBeenCalled();
    expect(groupFetcher.fetch).not.toHaveBeenCalled();
    expect(forwarder.forward).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: true, drained: 0 });
  });

  describe('multi-message fan-out', () => {
    // Resolve sleep() immediately while still capturing the delay value for
    // assertions — keeps these tests synchronous-fast without real waits.
    let setTimeoutSpy: jest.SpyInstance;

    beforeEach(() => {
      setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((
        cb: (..._args: unknown[]) => void,
      ) => {
        cb();
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }) as unknown as typeof setTimeout);
    });

    afterEach(() => {
      setTimeoutSpy.mockRestore();
    });

    function setupHappyDeps(p: ReturnType<typeof makeProcessor>) {
      (p.debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
        apiKey: 'pit-loc-key',
        insistences: [{ hours: 0, minutes: 10 }],
      });
      (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);
    }

    it('sends each chat message as a separate GHL call in order', async () => {
      const p = makeProcessor();
      setupHappyDeps(p);
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [
          { type: 'text', content: 'Encontré 3 opciones para vos.' },
          { type: 'image', url: 'https://cdn.app.com/img1.jpg', caption: 'Modelo A' },
          { type: 'text', content: 'Este tiene mejor batería.' },
          { type: 'file', url: 'https://cdn.app.com/specs.pdf', filename: 'specs.pdf' },
        ],
        durationMs: 5,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 3 });

      await p.processor.process(makeJob());

      expect(p.ghl.send).toHaveBeenCalledTimes(4);
      const calls = (p.ghl.send as jest.Mock).mock.calls.map((c) => c[0]);
      expect(calls[0]).toMatchObject({
        message: 'Encontré 3 opciones para vos.',
        type: 'WhatsApp',
        attachments: undefined,
      });
      // image + WhatsApp routes through the structured whatsapp.media body,
      // not the flat attachments array.
      expect(calls[1]).toMatchObject({
        message: 'Modelo A',
        type: 'WhatsApp',
        whatsappMedia: {
          type: 'image',
          url: 'https://cdn.app.com/img1.jpg',
          caption: 'Modelo A',
          mimeType: 'image/jpeg',
        },
      });
      expect(calls[1]).not.toHaveProperty('attachments');
      expect(calls[2]).toMatchObject({
        message: 'Este tiene mejor batería.',
        attachments: undefined,
      });
      // file + WhatsApp routes through the structured whatsapp.media document
      // body, not the flat attachments array.
      expect(calls[3]).toMatchObject({
        message: '',
        type: 'WhatsApp',
        whatsappMedia: {
          type: 'document',
          name: 'specs.pdf',
          url: 'https://cdn.app.com/specs.pdf',
          caption: '',
          mimeType: 'application/pdf',
        },
      });
      expect(calls[3]).not.toHaveProperty('attachments');
    });

    it('waits 2500ms between consecutive sends (N-1 gaps for N messages)', async () => {
      const p = makeProcessor();
      setupHappyDeps(p);
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [
          { type: 'text', content: 'a' },
          { type: 'text', content: 'b' },
          { type: 'text', content: 'c' },
        ],
        durationMs: 5,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 1 });

      await p.processor.process(makeJob());

      const delays = setTimeoutSpy.mock.calls.map((c) => c[1]);
      expect(delays).toEqual([2500, 2500]);
    });

    it('does not delay before the first send for a single-message reply', async () => {
      const p = makeProcessor();
      setupHappyDeps(p);
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [{ type: 'text', content: 'solo' }],
        durationMs: 5,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 1 });

      await p.processor.process(makeJob());

      expect(setTimeoutSpy).not.toHaveBeenCalled();
      expect(p.ghl.send).toHaveBeenCalledTimes(1);
    });

    it('continues after a mid-sequence send failure and still schedules insistence', async () => {
      const p = makeProcessor();
      setupHappyDeps(p);
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [
          { type: 'text', content: 'one' },
          { type: 'text', content: 'two' },
          { type: 'text', content: 'three' },
        ],
        durationMs: 5,
      });
      (p.ghl.send as jest.Mock)
        .mockResolvedValueOnce({ status: 200, durationMs: 1 })
        .mockRejectedValueOnce(new Error('GHL returned 500'))
        .mockResolvedValueOnce({ status: 200, durationMs: 1 });

      const result = await p.processor.process(makeJob());

      expect(p.ghl.send).toHaveBeenCalledTimes(3);
      expect(p.insistence.schedule).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ ok: true, drained: 1, ghlStatus: 200 });
    });

    it('skips insistence scheduling when every send fails', async () => {
      const p = makeProcessor();
      setupHappyDeps(p);
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [
          { type: 'text', content: 'one' },
          { type: 'text', content: 'two' },
        ],
        durationMs: 5,
      });
      (p.ghl.send as jest.Mock).mockRejectedValue(new Error('GHL returned 500'));

      const result = await p.processor.process(makeJob());

      expect(p.ghl.send).toHaveBeenCalledTimes(2);
      expect(p.insistence.schedule).not.toHaveBeenCalled();
      expect(result).toMatchObject({ ok: true, drained: 1 });
      expect(result).not.toHaveProperty('ghlStatus', 200);
    });
  });

  describe('WhatsApp image media routing', () => {
    function setupImageReply(p: ReturnType<typeof makeProcessor>, group: Record<string, unknown>) {
      (p.debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'pit-loc-key', ...group });
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [
          {
            type: 'image',
            url: 'https://assets.cdn.filesafe.space/loc/media/abc.jpg',
            caption: 'Prueba mensaje',
          },
        ],
        durationMs: 5,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 3 });
      (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);
    }

    it('sends whatsapp.media with fromNumberId when the group has whatsappNumberId', async () => {
      const p = makeProcessor();
      setupImageReply(p, { whatsappNumberId: '1130377746823770' });

      await p.processor.process(makeJob());

      expect(p.ghl.send).toHaveBeenCalledWith({
        jobId: 'job-1',
        contactId: 'c1',
        message: 'Prueba mensaje',
        type: 'WhatsApp',
        apiKey: 'pit-loc-key',
        locationId: 'loc_abc',
        whatsappMedia: {
          type: 'image',
          url: 'https://assets.cdn.filesafe.space/loc/media/abc.jpg',
          caption: 'Prueba mensaje',
          mimeType: 'image/jpeg',
          fromNumberId: '1130377746823770',
        },
      });
    });

    it('sends whatsapp.media with fromNumberId=undefined when the group has no whatsappNumberId', async () => {
      const p = makeProcessor();
      setupImageReply(p, {});

      await p.processor.process(makeJob());

      const sent = (p.ghl.send as jest.Mock).mock.calls[0][0];
      expect(sent).toMatchObject({
        type: 'WhatsApp',
        whatsappMedia: { type: 'image', mimeType: 'image/jpeg' },
      });
      expect(sent.whatsappMedia.fromNumberId).toBeUndefined();
      expect(sent).not.toHaveProperty('attachments');
    });

    it('keeps the flat attachments shape for an image on a non-WhatsApp channel', async () => {
      const p = makeProcessor();
      (p.debouncer.drain as jest.Mock).mockResolvedValue([
        { ...sampleItems[0], replyChannel: 'IG' },
      ]);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
        apiKey: 'pit-loc-key',
        whatsappNumberId: '1130377746823770',
      });
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [{ type: 'image', url: 'https://cdn.app.com/img.jpg', caption: 'cap' }],
        durationMs: 5,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 3 });
      (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);

      await p.processor.process(makeJob());

      const sent = (p.ghl.send as jest.Mock).mock.calls[0][0];
      expect(sent).toMatchObject({
        type: 'IG',
        message: 'cap',
        attachments: ['https://cdn.app.com/img.jpg'],
      });
      expect(sent).not.toHaveProperty('whatsappMedia');
    });
  });

  describe('WhatsApp file (document) media routing', () => {
    function setupFileReply(
      p: ReturnType<typeof makeProcessor>,
      group: Record<string, unknown>,
      fileMessage: Record<string, unknown>,
    ) {
      (p.debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'pit-loc-key', ...group });
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [fileMessage],
        durationMs: 5,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 3 });
      (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);
    }

    it('sends whatsapp.media document with name, mimeType and fromNumberId', async () => {
      const p = makeProcessor();
      setupFileReply(
        p,
        { whatsappNumberId: '1130377746823770' },
        {
          type: 'file',
          url: 'https://cdn.ejemplo.com/docs/cotizacion-1234.pdf',
          filename: 'cotizacion-1234.pdf',
          caption: 'Cotización válida por 7 días',
        },
      );

      await p.processor.process(makeJob());

      expect(p.ghl.send).toHaveBeenCalledWith({
        jobId: 'job-1',
        contactId: 'c1',
        message: 'Cotización válida por 7 días',
        type: 'WhatsApp',
        apiKey: 'pit-loc-key',
        locationId: 'loc_abc',
        whatsappMedia: {
          type: 'document',
          name: 'cotizacion-1234.pdf',
          url: 'https://cdn.ejemplo.com/docs/cotizacion-1234.pdf',
          caption: 'Cotización válida por 7 días',
          mimeType: 'application/pdf',
          fromNumberId: '1130377746823770',
        },
      });
    });

    it('omits fromNumberId when the group has no whatsappNumberId', async () => {
      const p = makeProcessor();
      setupFileReply(
        p,
        {},
        { type: 'file', url: 'https://cdn.app.com/a.pdf', filename: 'a.pdf', caption: 'x' },
      );

      await p.processor.process(makeJob());

      const sent = (p.ghl.send as jest.Mock).mock.calls[0][0];
      expect(sent.whatsappMedia.fromNumberId).toBeUndefined();
      expect(sent).not.toHaveProperty('attachments');
    });

    it('derives media.name from the URL basename when filename is missing', async () => {
      const p = makeProcessor();
      setupFileReply(
        p,
        { whatsappNumberId: 'n1' },
        { type: 'file', url: 'https://cdn.app.com/media/6a29a45d.pdf', caption: '' },
      );

      await p.processor.process(makeJob());

      const sent = (p.ghl.send as jest.Mock).mock.calls[0][0];
      expect(sent.whatsappMedia.name).toBe('6a29a45d.pdf');
      expect(sent.whatsappMedia.mimeType).toBe('application/pdf');
    });

    it('keeps the flat shape for a file on a non-WhatsApp channel, using caption as message', async () => {
      const p = makeProcessor();
      (p.debouncer.drain as jest.Mock).mockResolvedValue([
        { ...sampleItems[0], replyChannel: 'IG' },
      ]);
      (p.groupFetcher.fetch as jest.Mock).mockResolvedValue({
        apiKey: 'pit-loc-key',
        whatsappNumberId: 'n1',
      });
      (p.forwarder.forward as jest.Mock).mockResolvedValue({
        messages: [
          {
            type: 'file',
            url: 'https://cdn.app.com/a.pdf',
            filename: 'a.pdf',
            caption: 'mirá esto',
          },
        ],
        durationMs: 5,
      });
      (p.ghl.send as jest.Mock).mockResolvedValue({ status: 200, durationMs: 3 });
      (p.insistence.schedule as jest.Mock).mockResolvedValue(undefined);

      await p.processor.process(makeJob());

      const sent = (p.ghl.send as jest.Mock).mock.calls[0][0];
      expect(sent).toMatchObject({
        type: 'IG',
        message: 'mirá esto',
        attachments: ['https://cdn.app.com/a.pdf'],
      });
      expect(sent).not.toHaveProperty('whatsappMedia');
    });
  });

  describe('onApplicationBootstrap', () => {
    function bootWith(processJobs: boolean | undefined) {
      const values: Record<string, unknown> = {
        PROCESS_JOBS: processJobs,
        WEBHOOK_WORKER_CONCURRENCY: 20,
      };
      const config = {
        get: (key: string) => values[key],
      } as unknown as ConfigService<AppEnv, true>;
      const { processor } = makeProcessor();
      // Swap in the config that carries PROCESS_JOBS.
      (processor as unknown as { config: ConfigService<AppEnv, true> }).config = config;
      // WorkerHost exposes `worker` as a getter-only property, so stub it via
      // defineProperty rather than a plain assignment.
      const worker = { close: jest.fn().mockResolvedValue(undefined), concurrency: 0 };
      Object.defineProperty(processor, 'worker', { get: () => worker, configurable: true });
      return { processor, worker };
    }

    it('closes the worker and does not set concurrency when PROCESS_JOBS=false', async () => {
      const { processor, worker } = bootWith(false);
      await processor.onApplicationBootstrap();
      expect(worker.close).toHaveBeenCalledTimes(1);
      expect(worker.concurrency).toBe(0);
    });

    it('sets concurrency and keeps the worker open when PROCESS_JOBS=true', async () => {
      const { processor, worker } = bootWith(true);
      await processor.onApplicationBootstrap();
      expect(worker.close).not.toHaveBeenCalled();
      expect(worker.concurrency).toBe(20);
    });
  });
});

describe('WebhookProcessor AI-sent marking', () => {
  function arrange(sendResult: { status: number; durationMs: number; messageId?: string }) {
    const ctx = makeProcessor();
    (ctx.debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
    (ctx.groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'k', insistences: [] });
    (ctx.forwarder.forward as jest.Mock).mockResolvedValue({
      messages: [{ type: 'text', content: 'reply' }],
      durationMs: 5,
    });
    (ctx.ghl.send as jest.Mock).mockResolvedValue(sendResult);
    (ctx.insistence.schedule as jest.Mock).mockResolvedValue(undefined);
    return ctx;
  }

  it('marks the GHL messageId of each AI reply so its outbound webhook is not counted as an advisor', async () => {
    const { processor, responseTime } = arrange({
      status: 200,
      durationMs: 3,
      messageId: 'msg_ai',
    });
    await processor.process(makeJob());
    expect(responseTime.markAiSent).toHaveBeenCalledWith('msg_ai');
  });

  it('still completes the job when marking fails', async () => {
    const { processor, responseTime } = arrange({
      status: 200,
      durationMs: 3,
      messageId: 'msg_ai',
    });
    (responseTime.markAiSent as jest.Mock).mockRejectedValue(new Error('redis down'));
    await expect(processor.process(makeJob())).resolves.toBeDefined();
  });

  it("records the AI-attended chat against the contact's assigned advisor", async () => {
    const ctx = arrange({ status: 200, durationMs: 3, messageId: 'msg_ai' });
    (ctx.contactClient.get as jest.Mock).mockResolvedValue({
      status: 200,
      customFields: [],
      tags: [],
      assignedTo: 'u_adv',
    });
    await ctx.processor.process(makeJob());
    expect(ctx.responseTime.recordAiAttended).toHaveBeenCalledWith({
      locationId: expect.any(String),
      contactId: expect.any(String),
      assignedUserId: 'u_adv',
      aiRepliedAt: expect.any(Number),
    });
  });

  it('passes no advisor when the contact is unassigned (the tracker then records nothing)', async () => {
    const { processor, responseTime } = arrange({
      status: 200,
      durationMs: 3,
      messageId: 'msg_ai',
    });
    await processor.process(makeJob());
    expect(responseTime.recordAiAttended).toHaveBeenCalledWith(
      expect.objectContaining({ assignedUserId: undefined }),
    );
  });

  it('still completes the job when recording the AI-attended chat fails', async () => {
    const { processor, responseTime } = arrange({
      status: 200,
      durationMs: 3,
      messageId: 'msg_ai',
    });
    (responseTime.recordAiAttended as jest.Mock).mockRejectedValue(new Error('redis down'));
    await expect(processor.process(makeJob())).resolves.toBeDefined();
  });
});

describe('WebhookProcessor AI billing notification', () => {
  function arrange(sendResult: unknown, sendFails = false) {
    const ctx = makeProcessor();
    (ctx.debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
    (ctx.groupFetcher.fetch as jest.Mock).mockResolvedValue({ apiKey: 'k', insistences: [] });
    (ctx.forwarder.forward as jest.Mock).mockResolvedValue({
      messages: [{ type: 'text', content: 'reply' }],
      durationMs: 5,
    });
    if (sendFails) (ctx.ghl.send as jest.Mock).mockRejectedValue(new Error('GHL down'));
    else (ctx.ghl.send as jest.Mock).mockResolvedValue(sendResult);
    (ctx.insistence.schedule as jest.Mock).mockResolvedValue(undefined);
    return ctx;
  }

  it('tells ai once the reply had at least one message accepted by GHL', async () => {
    const { processor, aiBilling } = arrange({ status: 200, durationMs: 3 });
    await processor.process(makeJob());
    expect(aiBilling.notifyReply).toHaveBeenCalledTimes(1);
    expect(aiBilling.notifyReply).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'job-1',
        contactId: expect.any(String),
        locationId: expect.any(String),
      }),
    );
  });

  it('does not tell ai when every GHL send failed (nothing was delivered)', async () => {
    const { processor, aiBilling } = arrange(undefined, true);
    await processor.process(makeJob());
    expect(aiBilling.notifyReply).not.toHaveBeenCalled();
  });

  it('never fails the reply when the notification rejects', async () => {
    const { processor, aiBilling } = arrange({ status: 200, durationMs: 3 });
    (aiBilling.notifyReply as jest.Mock).mockRejectedValue(new Error('redis down'));
    await expect(processor.process(makeJob())).resolves.toBeDefined();
  });
});

describe('WebhookProcessor suspended chat reply', () => {
  function arrange() {
    const ctx = makeProcessor();
    (ctx.debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
    (ctx.groupFetcher.fetch as jest.Mock).mockResolvedValue({
      apiKey: 'k',
      insistences: [{ hours: 0, minutes: 10 }],
    });
    (ctx.forwarder.forward as jest.Mock).mockResolvedValue({
      messages: [],
      durationMs: 5,
      suspended: 'billing_unpaid_limit',
    });
    return ctx;
  }

  it('sends nothing, schedules no insistence and does not notify billing', async () => {
    const { processor, ghl, insistence, aiBilling, responseTime } = arrange();
    const result = await processor.process(makeJob());
    expect(result).toMatchObject({ ok: true, skipped: 'billing_suspended' });
    expect(ghl.send).not.toHaveBeenCalled();
    expect(insistence.schedule).not.toHaveBeenCalled();
    expect(aiBilling.notifyReply).not.toHaveBeenCalled();
    expect(responseTime.markAiSent).not.toHaveBeenCalled();
  });
});

describe('WebhookProcessor location without a group', () => {
  it('skips the flush (not a failed job): nothing sent, nothing billed, nothing scheduled', async () => {
    const ctx = makeProcessor();
    (ctx.debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
    (ctx.groupFetcher.fetch as jest.Mock).mockRejectedValue(new GroupNotFoundError('loc_abc'));

    const result = await ctx.processor.process(makeJob());

    expect(result).toMatchObject({ ok: true, skipped: 'no_group' });
    expect(ctx.contactClient.get).not.toHaveBeenCalled();
    expect(ctx.forwarder.forward).not.toHaveBeenCalled();
    expect(ctx.ghl.send).not.toHaveBeenCalled();
    expect(ctx.insistence.schedule).not.toHaveBeenCalled();
    expect(ctx.aiBilling.notifyReply).not.toHaveBeenCalled();
  });

  it('still fails the job for any other group fetch error', async () => {
    const ctx = makeProcessor();
    (ctx.debouncer.drain as jest.Mock).mockResolvedValue(sampleItems);
    (ctx.groupFetcher.fetch as jest.Mock).mockRejectedValue(
      new UnrecoverableError('Group fetch rejected with 401: nope'),
    );

    await expect(ctx.processor.process(makeJob())).rejects.toBeInstanceOf(UnrecoverableError);
  });
});
