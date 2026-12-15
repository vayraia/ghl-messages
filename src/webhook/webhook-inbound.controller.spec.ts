import { ConfigService } from '@nestjs/config';
import { AppEnv } from '../config/env.validation';
import { InboundMessagePayloadDto } from './dto/inbound-message-payload.dto';
import { GroupFetcher, GroupSettings } from './group-fetcher';
import { MessageDebouncer } from './message-debouncer';
import { GroupNotFoundError } from './group-fetcher';
import { ResponseTimeTracker } from './response-time.tracker';
import { TemplateFollowupsClient } from './template-followups-client';
import { WebhookInboundController } from './webhook-inbound.controller';

interface RedisMock {
  set: jest.Mock;
}

// `handleInbound` does the actual filtering/dedup/debounce work; `inbound()`
// only acks immediately and fires it off in the background (see the
// "immediate ack" describe block below). Business-logic tests call the
// private method directly so they can await and assert on its outcome
// deterministically, without racing the fire-and-forget wrapper.
interface TestableController {
  inbound(body: InboundMessagePayloadDto): { ok: true };
  handleInbound(body: InboundMessagePayloadDto): Promise<{
    ok: true;
    jobId?: string;
    debounced?: boolean;
    deduplicated?: boolean;
    skipped?: string;
  }>;
}

function makeController(
  over: Partial<Record<keyof AppEnv, number | boolean>> = {},
  group: Partial<GroupSettings> | Error = {},
) {
  const debouncer = {
    accept: jest.fn().mockResolvedValue({ jobId: 'j_1', pendingCount: 1 }),
  } as unknown as jest.Mocked<MessageDebouncer>;
  const groupFetcher = {
    fetch:
      group instanceof Error
        ? jest.fn().mockRejectedValue(group)
        : jest.fn().mockResolvedValue({ apiKey: 'k', ...group } as GroupSettings),
  } as unknown as jest.Mocked<GroupFetcher>;
  const redis: RedisMock = { set: jest.fn().mockResolvedValue('OK') };
  const templateFollowups = {
    cancel: jest.fn().mockResolvedValue(undefined),
    notifyReplied: jest.fn().mockResolvedValue(undefined),
  } as unknown as jest.Mocked<TemplateFollowupsClient>;
  const responseTime = {
    registerInbound: jest.fn().mockResolvedValue(undefined),
  } as unknown as jest.Mocked<ResponseTimeTracker>;
  const env: Record<string, number | boolean> = { IDEMPOTENCY_TTL_SECONDS: 3600, ...over };
  const config = {
    get: (k: keyof AppEnv) => env[k as string],
  } as unknown as ConfigService<AppEnv, true>;

  const controller = new WebhookInboundController(
    debouncer,
    groupFetcher,
    redis as never,
    templateFollowups,
    responseTime,
    config,
  ) as unknown as TestableController;
  return { controller, debouncer, groupFetcher, redis, templateFollowups, responseTime };
}

function payload(over: Partial<InboundMessagePayloadDto> = {}): InboundMessagePayloadDto {
  return {
    type: 'InboundMessage',
    direction: 'inbound',
    status: 'delivered',
    locationId: 'loc_1',
    contactId: 'c_1',
    messageId: 'm_1',
    body: 'hola',
    ...over,
  };
}

describe('WebhookInboundController', () => {
  describe('immediate ack', () => {
    it('inbound() acks { ok: true } synchronously, before any processing runs', () => {
      const { controller, debouncer } = makeController();
      // accept() never resolves in this test — if inbound() awaited it, this
      // test would hang. It doesn't, so the ack still returns.
      debouncer.accept.mockReturnValue(new Promise(() => {}));
      const r = controller.inbound(payload());
      expect(r).toEqual({ ok: true });
    });

    it('still acks { ok: true } when the background processing throws', () => {
      const { controller, debouncer } = makeController();
      debouncer.accept.mockRejectedValue(new Error('redis unreachable'));
      expect(() => controller.inbound(payload())).not.toThrow();
      expect(controller.inbound(payload())).toEqual({ ok: true });
    });
  });

  describe('the same message delivered twice, the second time with its image', () => {
    // GHL announces a WhatsApp image message as soon as it is created (no
    // attachments yet) and again once the media is stored. Same messageId.
    function withRedisSemantics(redis: RedisMock) {
      const store = new Map<string, string>();
      redis.set.mockImplementation(async (key: string, value: string, ...args: unknown[]) => {
        if (args.includes('NX') && store.has(key)) return null;
        store.set(key, value);
        return 'OK';
      });
    }
    const image = ['https://cdn.ghl.com/s/photo.jpeg'];

    it('processes the second delivery because it carries attachments the first did not', async () => {
      const { controller, debouncer, redis } = makeController();
      withRedisSemantics(redis);

      await controller.handleInbound(payload());
      const second = await controller.handleInbound(payload({ attachments: image }));

      expect(second.deduplicated).toBeUndefined();
      expect(debouncer.accept).toHaveBeenCalledTimes(2);
      expect(debouncer.accept).toHaveBeenLastCalledWith(
        expect.objectContaining({ requestId: 'm_1', attachments: image }),
      );
    });

    it('still drops a repeat of the delivery that carries the image', async () => {
      const { controller, debouncer, redis } = makeController();
      withRedisSemantics(redis);

      await controller.handleInbound(payload({ attachments: image }));
      const again = await controller.handleInbound(payload({ attachments: image }));

      expect(again).toEqual({ ok: true, deduplicated: true });
      expect(debouncer.accept).toHaveBeenCalledTimes(1);
    });

    it('still drops a repeat of a text-only delivery', async () => {
      const { controller, redis } = makeController();
      withRedisSemantics(redis);

      await controller.handleInbound(payload());
      expect(await controller.handleInbound(payload())).toEqual({ ok: true, deduplicated: true });
    });

    it('drops a text-only delivery that arrives after the one with the image', async () => {
      const { controller, debouncer, redis } = makeController();
      withRedisSemantics(redis);

      await controller.handleInbound(payload({ attachments: image }));
      const late = await controller.handleInbound(payload());

      expect(late).toEqual({ ok: true, deduplicated: true });
      expect(debouncer.accept).toHaveBeenCalledTimes(1);
    });

    it('an image-only message (empty first delivery is skipped) still goes through', async () => {
      const { controller, debouncer, redis } = makeController();
      withRedisSemantics(redis);

      const first = await controller.handleInbound(payload({ body: '' }));
      const second = await controller.handleInbound(payload({ body: '', attachments: image }));

      expect(first.skipped).toBe('empty_body');
      expect(second.deduplicated).toBeUndefined();
      expect(debouncer.accept).toHaveBeenCalledTimes(1);
    });
  });

  describe('handleInbound (business logic)', () => {
    it('routes a normal inbound DM through the debouncer', async () => {
      const { controller, debouncer } = makeController();
      const r = await controller.handleInbound(payload());
      expect(r).toEqual({ ok: true, jobId: 'j_1', debounced: false });
      expect(debouncer.accept).toHaveBeenCalled();
    });

    describe('gateway reply notification', () => {
      it('notifies the gateway with contactId + locationId for a valid inbound', async () => {
        const { controller, templateFollowups } = makeController();
        await controller.handleInbound(payload());
        expect(templateFollowups.notifyReplied).toHaveBeenCalledTimes(1);
        expect(templateFollowups.notifyReplied).toHaveBeenCalledWith({
          contactId: 'c_1',
          locationId: 'loc_1',
        });
      });

      it('does NOT notify for a filtered event (outbound)', async () => {
        const { controller, templateFollowups } = makeController();
        await controller.handleInbound(payload({ direction: 'outbound' }));
        expect(templateFollowups.notifyReplied).not.toHaveBeenCalled();
      });

      it('does NOT notify for a duplicate messageId', async () => {
        const { controller, redis, templateFollowups } = makeController();
        redis.set.mockResolvedValue(null);
        await controller.handleInbound(payload());
        expect(templateFollowups.notifyReplied).not.toHaveBeenCalled();
      });

      it('a notify failure does not break inbound handling', async () => {
        const { controller, debouncer, templateFollowups } = makeController();
        templateFollowups.notifyReplied.mockRejectedValue(new Error('gateway down'));
        const r = await controller.handleInbound(payload());
        expect(r).toEqual({ ok: true, jobId: 'j_1', debounced: false });
        expect(debouncer.accept).toHaveBeenCalled();
      });
    });

    describe('template followups cancellation', () => {
      it('cancels with contactId + locationId for a valid inbound', async () => {
        const { controller, templateFollowups } = makeController();
        await controller.handleInbound(payload());
        expect(templateFollowups.cancel).toHaveBeenCalledTimes(1);
        expect(templateFollowups.cancel).toHaveBeenCalledWith({
          contactId: 'c_1',
          locationId: 'loc_1',
        });
      });

      it('does NOT cancel for a filtered event (outbound)', async () => {
        const { controller, templateFollowups } = makeController();
        await controller.handleInbound(payload({ direction: 'outbound' }));
        expect(templateFollowups.cancel).not.toHaveBeenCalled();
      });

      it('does NOT cancel for a comment', async () => {
        const { controller, templateFollowups } = makeController();
        await controller.handleInbound(payload({ messageTypeString: 'TYPE_TIKTOK_COMMENT' }));
        expect(templateFollowups.cancel).not.toHaveBeenCalled();
      });

      it('does NOT cancel for a sticker-only message', async () => {
        const { controller, templateFollowups } = makeController();
        await controller.handleInbound(
          payload({ body: '', attachments: ['https://cdn.ghl.com/s/abc.webp'] }),
        );
        expect(templateFollowups.cancel).not.toHaveBeenCalled();
      });

      it('does NOT cancel for a stale event', async () => {
        const { controller, templateFollowups } = makeController({ INBOUND_MAX_AGE_SECONDS: 600 });
        await controller.handleInbound(payload({ dateAdded: '2026-03-05T11:12:09.000Z' }));
        expect(templateFollowups.cancel).not.toHaveBeenCalled();
      });

      it('does NOT cancel for a duplicate messageId', async () => {
        const { controller, redis, templateFollowups } = makeController();
        redis.set.mockResolvedValue(null);
        const r = await controller.handleInbound(payload());
        expect(r).toEqual({ ok: true, deduplicated: true });
        expect(templateFollowups.cancel).not.toHaveBeenCalled();
      });

      it('a cancel failure does not break inbound handling', async () => {
        const { controller, debouncer, templateFollowups } = makeController();
        templateFollowups.cancel.mockRejectedValue(new Error('jobs down'));
        const r = await controller.handleInbound(payload());
        expect(r).toEqual({ ok: true, jobId: 'j_1', debounced: false });
        expect(debouncer.accept).toHaveBeenCalled();
      });

      it('does not wait for a slow cancel before debouncing', async () => {
        const { controller, debouncer, templateFollowups } = makeController();
        templateFollowups.cancel.mockReturnValue(new Promise(() => {}));
        await controller.handleInbound(payload());
        expect(debouncer.accept).toHaveBeenCalled();
      });
    });

    describe('per-group debounce override', () => {
      it('forwards the group debounceMs as delayOverride', async () => {
        const { controller, debouncer } = makeController({}, { debounceMs: 25_000 });
        await controller.handleInbound(payload());
        expect(debouncer.accept).toHaveBeenCalledWith(
          expect.objectContaining({ delayOverride: 25_000 }),
        );
      });

      it('passes undefined delayOverride when the group has no debounce set', async () => {
        const { controller, debouncer } = makeController({}, {});
        await controller.handleInbound(payload());
        expect(debouncer.accept).toHaveBeenCalledWith(
          expect.objectContaining({ delayOverride: undefined }),
        );
      });

      it('fail-open: still enqueues (undefined override) when the group fetch throws', async () => {
        const { controller, debouncer } = makeController({}, new Error('chat api down'));
        const r = await controller.handleInbound(payload());
        expect(r).toEqual({ ok: true, jobId: 'j_1', debounced: false });
        expect(debouncer.accept).toHaveBeenCalledWith(
          expect.objectContaining({ delayOverride: undefined }),
        );
      });
    });

    describe('comment filter', () => {
      it('drops TYPE_TIKTOK_COMMENT (public comment, not a DM)', async () => {
        const { controller, debouncer, redis } = makeController();
        const r = await controller.handleInbound(
          payload({ messageTypeString: 'TYPE_TIKTOK_COMMENT', messageTypeId: 42 }),
        );
        expect(r).toEqual({ ok: true, skipped: 'comment' });
        expect(debouncer.accept).not.toHaveBeenCalled();
        expect(redis.set).not.toHaveBeenCalled();
      });

      it('drops TYPE_FACEBOOK_COMMENT', async () => {
        const { controller, debouncer } = makeController();
        const r = await controller.handleInbound(
          payload({ messageTypeString: 'TYPE_FACEBOOK_COMMENT' }),
        );
        expect(r).toEqual({ ok: true, skipped: 'comment' });
        expect(debouncer.accept).not.toHaveBeenCalled();
      });

      it('drops TYPE_INSTAGRAM_COMMENT', async () => {
        const { controller, debouncer } = makeController();
        const r = await controller.handleInbound(
          payload({ messageTypeString: 'TYPE_INSTAGRAM_COMMENT' }),
        );
        expect(r).toEqual({ ok: true, skipped: 'comment' });
        expect(debouncer.accept).not.toHaveBeenCalled();
      });

      it('drops when messageType string contains "comment"', async () => {
        const { controller, debouncer } = makeController();
        const r = await controller.handleInbound(payload({ messageType: 'Instagram Comment' }));
        expect(r).toEqual({ ok: true, skipped: 'comment' });
        expect(debouncer.accept).not.toHaveBeenCalled();
      });

      it('does NOT drop a regular TYPE_TIKTOK DM', async () => {
        const { controller, debouncer } = makeController();
        await controller.handleInbound(
          payload({ messageTypeString: 'TYPE_TIKTOK', messageTypeId: 41 }),
        );
        expect(debouncer.accept).toHaveBeenCalled();
      });

      it('does NOT drop when neither messageType nor messageTypeString are set', async () => {
        const { controller, debouncer } = makeController();
        await controller.handleInbound(payload());
        expect(debouncer.accept).toHaveBeenCalled();
      });
    });

    describe('sticker filter', () => {
      it('drops a sticker-only message (empty body + .webp attachment)', async () => {
        const { controller, debouncer, redis } = makeController();
        const r = await controller.handleInbound(
          payload({ body: '', attachments: ['https://cdn.ghl.com/s/abc.webp'] }),
        );
        expect(r).toEqual({ ok: true, skipped: 'sticker' });
        expect(debouncer.accept).not.toHaveBeenCalled();
        // Runs before idempotency, so no dedup key is burned.
        expect(redis.set).not.toHaveBeenCalled();
      });

      it('drops a real WhatsApp sticker payload', async () => {
        const { controller, debouncer } = makeController();
        const r = await controller.handleInbound(
          payload({
            messageType: 'WhatsApp',
            messageTypeString: 'TYPE_WHATSAPP',
            messageTypeId: 19,
            contentType: 'text/plain',
            body: '',
            attachments: [
              'https://static-assets.internal.usercontent.site/conversations-assets/location/fAnUgQDSzKBFYTEHyvKK/conversations/eG52zepvVavnZEcusgrD/2e829bc0-8d3a-443a-a29d-a7d8d7416572.webp',
            ],
          }),
        );
        expect(r).toEqual({ ok: true, skipped: 'sticker' });
        expect(debouncer.accept).not.toHaveBeenCalled();
      });

      it('drops a .webp with a query string', async () => {
        const { controller, debouncer } = makeController();
        const r = await controller.handleInbound(
          payload({ body: '', attachments: ['https://cdn.ghl.com/s/abc.webp?token=xyz'] }),
        );
        expect(r).toEqual({ ok: true, skipped: 'sticker' });
        expect(debouncer.accept).not.toHaveBeenCalled();
      });

      it('does NOT drop a normal image-only message (.jpeg)', async () => {
        const { controller, debouncer } = makeController();
        await controller.handleInbound(
          payload({ body: '', attachments: ['https://cdn.ghl.com/s/photo.jpeg'] }),
        );
        expect(debouncer.accept).toHaveBeenCalled();
      });

      it('does NOT drop a .webp sent alongside text', async () => {
        const { controller, debouncer } = makeController();
        await controller.handleInbound(
          payload({ body: 'mira esto', attachments: ['https://cdn.ghl.com/s/abc.webp'] }),
        );
        expect(debouncer.accept).toHaveBeenCalled();
      });

      it('does NOT drop when a .webp is mixed with a non-webp attachment', async () => {
        const { controller, debouncer } = makeController();
        await controller.handleInbound(
          payload({
            body: '',
            attachments: ['https://cdn.ghl.com/s/abc.webp', 'https://cdn.ghl.com/s/photo.jpeg'],
          }),
        );
        expect(debouncer.accept).toHaveBeenCalled();
      });
    });

    describe('stale-event guard (INBOUND_MAX_AGE_SECONDS)', () => {
      it('logs the locationId, contactId and messageId of a stale event', async () => {
        const { controller } = makeController({ INBOUND_MAX_AGE_SECONDS: 600 });
        const logger = (controller as unknown as { logger: { log: (...a: unknown[]) => void } })
          .logger;
        const log = jest.spyOn(logger, 'log').mockImplementation(() => undefined);
        await controller.handleInbound(payload({ dateAdded: '2026-03-05T11:12:09.000Z' }));
        expect(log.mock.calls[0][0]).toMatchObject({
          locationId: 'loc_1',
          contactId: 'c_1',
          messageId: 'm_1',
        });
      });

      it('drops an event older than the configured max age (GHL sync replay)', async () => {
        const { controller, debouncer, redis } = makeController({ INBOUND_MAX_AGE_SECONDS: 600 });
        const r = await controller.handleInbound(
          payload({ dateAdded: '2026-03-05T11:12:09.000Z' }),
        );
        expect(r).toEqual({ ok: true, skipped: 'stale' });
        expect(debouncer.accept).not.toHaveBeenCalled();
        // Stale check runs before idempotency, so no dedup key is burned.
        expect(redis.set).not.toHaveBeenCalled();
      });

      it('processes a fresh event (dateAdded within the window)', async () => {
        const { controller, debouncer } = makeController({ INBOUND_MAX_AGE_SECONDS: 600 });
        await controller.handleInbound(payload({ dateAdded: new Date().toISOString() }));
        expect(debouncer.accept).toHaveBeenCalled();
      });

      it('fail-open: processes when dateAdded is missing', async () => {
        const { controller, debouncer } = makeController({ INBOUND_MAX_AGE_SECONDS: 600 });
        await controller.handleInbound(payload());
        expect(debouncer.accept).toHaveBeenCalled();
      });

      it('fail-open: processes when dateAdded is unparseable', async () => {
        const { controller, debouncer } = makeController({ INBOUND_MAX_AGE_SECONDS: 600 });
        await controller.handleInbound(payload({ dateAdded: 'not-a-date' }));
        expect(debouncer.accept).toHaveBeenCalled();
      });

      it('fail-open: processes a future dateAdded (clock skew)', async () => {
        const { controller, debouncer } = makeController({ INBOUND_MAX_AGE_SECONDS: 600 });
        const future = new Date(Date.now() + 60_000).toISOString();
        await controller.handleInbound(payload({ dateAdded: future }));
        expect(debouncer.accept).toHaveBeenCalled();
      });

      it('guard off (0): processes even a very old event', async () => {
        const { controller, debouncer } = makeController({ INBOUND_MAX_AGE_SECONDS: 0 });
        await controller.handleInbound(payload({ dateAdded: '2020-01-01T00:00:00.000Z' }));
        expect(debouncer.accept).toHaveBeenCalled();
      });
    });
  });
});

describe('WebhookInboundController response-time clock', () => {
  it('starts the clock for a fresh inbound, using dateAdded', async () => {
    const { controller, responseTime } = makeController();
    await controller.handleInbound(payload({ dateAdded: '2026-01-01T00:00:00.000Z' }));
    expect(responseTime.registerInbound).toHaveBeenCalledWith(
      expect.objectContaining({
        locationId: 'loc_1',
        contactId: 'c_1',
        messageId: 'm_1',
        inboundAt: Date.parse('2026-01-01T00:00:00.000Z'),
      }),
    );
  });

  it('does not start the clock for a deduplicated inbound', async () => {
    const { controller, redis, responseTime } = makeController();
    redis.set.mockResolvedValue(null);
    await controller.handleInbound(payload());
    expect(responseTime.registerInbound).not.toHaveBeenCalled();
  });

  it('never fails the inbound when registering the clock errors', async () => {
    const { controller, responseTime, debouncer } = makeController();
    responseTime.registerInbound.mockRejectedValue(new Error('redis down'));
    await expect(controller.handleInbound(payload())).resolves.toMatchObject({ ok: true });
    expect(debouncer.accept).toHaveBeenCalled();
  });
});

describe('WebhookInboundController location without a group', () => {
  it('skips with no_group and does not enqueue a flush job that could only be skipped', async () => {
    const { controller, groupFetcher, debouncer } = makeController();
    groupFetcher.fetch.mockRejectedValue(new GroupNotFoundError('loc_1'));

    const result = await controller.handleInbound(payload());

    expect(result).toEqual({ ok: true, skipped: 'no_group' });
    expect(debouncer.accept).not.toHaveBeenCalled();
  });

  describe('skip logging', () => {
    function spyLog(controller: unknown) {
      const logger = (controller as { logger: { log: (...a: unknown[]) => void } }).logger;
      return jest.spyOn(logger, 'log').mockImplementation(() => undefined);
    }

    it.each([
      ['filtered', { status: 'pending' }],
      ['comment', { messageType: 'TYPE_FACEBOOK_COMMENT' }],
      ['missing_ids', { contactId: '' }],
      ['empty_body', { body: '  ' }],
      ['sticker', { body: '', attachments: ['https://cdn.ghl.com/s/abc.webp'] }],
    ] as Array<[string, Partial<InboundMessagePayloadDto>]>)(
      'logs one line with the reason for a %s skip',
      async (reason, over) => {
        const { controller } = makeController();
        const log = spyLog(controller);

        const r = await controller.handleInbound(payload(over));

        expect(r.skipped).toBe(reason);
        expect(log).toHaveBeenCalledTimes(1);
        expect(log.mock.calls[0][0]).toMatchObject({
          reason,
          locationId: 'loc_1',
          messageId: 'm_1',
        });
        expect(log.mock.calls[0][1]).toBe('inbound skipped');
      },
    );

    it('logs no_group and never the message text', async () => {
      const { controller, groupFetcher } = makeController();
      groupFetcher.fetch.mockRejectedValue(new GroupNotFoundError('loc_1'));
      const log = spyLog(controller);

      await controller.handleInbound(payload({ body: 'secret text' }));

      expect(log.mock.calls[0][0]).toMatchObject({ reason: 'no_group', hasText: true });
      expect(JSON.stringify(log.mock.calls)).not.toContain('secret text');
    });

    it('does not log a processed message', async () => {
      const { controller } = makeController();
      const log = spyLog(controller);
      await controller.handleInbound(payload());
      expect(log).not.toHaveBeenCalled();
    });

    it('is silent when LOG_INBOUND_SKIPS=false', async () => {
      const { controller } = makeController({ LOG_INBOUND_SKIPS: false });
      const log = spyLog(controller);
      const r = await controller.handleInbound(payload({ status: 'pending' }));
      expect(r.skipped).toBe('filtered');
      expect(log).not.toHaveBeenCalled();
    });
  });

  it('still fails open (default debounce) on any other group fetch error', async () => {
    const { controller, groupFetcher, debouncer } = makeController();
    groupFetcher.fetch.mockRejectedValue(new Error('chat api down'));

    const result = await controller.handleInbound(payload());

    expect(result).toMatchObject({ ok: true });
    expect(debouncer.accept).toHaveBeenCalled();
  });
});
