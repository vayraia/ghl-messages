import { ConfigService } from '@nestjs/config';
import { AppEnv } from '../config/env.validation';
import { ResponseTimeTracker } from './response-time.tracker';

function makeTracker(graceMs = 0, enabled = true) {
  const exec = jest.fn();
  const multi = { get: jest.fn().mockReturnThis(), del: jest.fn().mockReturnThis(), exec };
  const redis = {
    set: jest.fn().mockResolvedValue('OK'),
    exists: jest.fn().mockResolvedValue(0),
    del: jest.fn().mockResolvedValue(1),
    multi: jest.fn().mockReturnValue(multi),
  };
  const queue = { add: jest.fn().mockResolvedValue(undefined) };
  const env: Record<string, number | string | undefined> = {
    DATABASE_URL: enabled ? 'postgres://x' : undefined,
    RESPONSE_TIME_PENDING_TTL_SECONDS: 600,
    RESPONSE_TIME_AI_GRACE_MS: graceMs,
  };
  const config = { get: (k: string) => env[k] } as unknown as ConfigService<AppEnv, true>;
  const tracker = new ResponseTimeTracker(redis as never, queue as never, config);
  return { tracker, redis, queue, exec };
}

const reply = {
  locationId: 'loc_1',
  contactId: 'c_1',
  userId: 'u_1',
  messageId: 'm_out',
  repliedAt: 2_000,
};

describe('ResponseTimeTracker', () => {
  it('markAiSent stores the messageId with a TTL and ignores undefined', async () => {
    const { tracker, redis } = makeTracker();
    await tracker.markAiSent('m_ai');
    await tracker.markAiSent(undefined);
    expect(redis.set).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledWith('webhook:ai-sent:m_ai', '1', 'EX', 3600);
  });

  it('registerInbound keeps the OLDEST unanswered message (SET NX) with the pending TTL', async () => {
    const { tracker, redis } = makeTracker();
    await tracker.registerInbound({
      locationId: 'loc_1',
      contactId: 'c_1',
      messageId: 'm_in',
      channel: 'WhatsApp',
      inboundAt: 1_000,
    });
    expect(redis.set).toHaveBeenCalledWith(
      'webhook:rt:pending:loc_1:c_1',
      JSON.stringify({ inboundAt: 1_000, messageId: 'm_in', channel: 'WhatsApp' }),
      'EX',
      600,
      'NX',
    );
  });

  it('does not count a message the AI sent, and does not touch the pending clock', async () => {
    const { tracker, redis, queue } = makeTracker();
    redis.exists.mockResolvedValue(1);
    await expect(tracker.recordAdvisorReply(reply)).resolves.toBe('ai_message');
    expect(redis.multi).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('re-checks the AI mark after the grace window (outbound can beat the send response)', async () => {
    const { tracker, redis, queue } = makeTracker(5);
    redis.exists.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    await expect(tracker.recordAdvisorReply(reply)).resolves.toBe('ai_message');
    expect(redis.exists).toHaveBeenCalledTimes(2);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('returns no_pending when there is no unanswered inbound (no response-time row is persisted)', async () => {
    const { tracker, exec, queue } = makeTracker();
    exec.mockResolvedValue([
      [null, null],
      [null, 0],
    ]);
    await expect(tracker.recordAdvisorReply(reply)).resolves.toBe('no_pending');
    expect(queue.add).not.toHaveBeenCalledWith(
      'persist-response-time',
      expect.anything(),
      expect.anything(),
    );
  });

  it('closes the clock for an advisor reply: takes the pending inbound and enqueues the persist job', async () => {
    const { tracker, exec, queue } = makeTracker();
    exec.mockResolvedValue([
      [null, JSON.stringify({ inboundAt: 1_000, messageId: 'm_in', channel: 'WhatsApp' })],
      [null, 1],
    ]);
    await expect(tracker.recordAdvisorReply(reply)).resolves.toBe('recorded');
    expect(queue.add).toHaveBeenCalledWith(
      'persist-response-time',
      {
        locationId: 'loc_1',
        contactId: 'c_1',
        userId: 'u_1',
        channel: 'WhatsApp',
        inboundMessageId: 'm_in',
        outboundMessageId: 'm_out',
        inboundAt: 1_000,
        repliedAt: 2_000,
      },
      expect.objectContaining({ jobId: 'rt_m_out', attempts: 5 }),
    );
  });

  describe('AI-attended chats', () => {
    const attended = {
      locationId: 'loc_1',
      contactId: 'c_1',
      assignedUserId: 'u_adv',
      aiRepliedAt: 1_500,
    };

    it('opens an episode for the assigned advisor on the first AI reply of the window', async () => {
      const { tracker, redis, queue } = makeTracker();
      await tracker.recordAiAttended(attended);
      expect(redis.set).toHaveBeenCalledWith(
        'webhook:rt:ai-attended:loc_1:c_1',
        '1',
        'EX',
        3600,
        'NX',
      );
      expect(queue.add).toHaveBeenCalledWith(
        'open-ai-attended-chat',
        {
          locationId: 'loc_1',
          contactId: 'c_1',
          assignedUserId: 'u_adv',
          aiRepliedAt: 1_500,
        },
        expect.objectContaining({ attempts: 5 }),
      );
    });

    it('enqueues nothing for the AI replies that follow inside the throttle window', async () => {
      const { tracker, redis, queue } = makeTracker();
      redis.set.mockResolvedValue(null);
      await tracker.recordAiAttended(attended);
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('records nothing when the contact has no assigned advisor', async () => {
      const { tracker, redis, queue } = makeTracker();
      await tracker.recordAiAttended({ ...attended, assignedUserId: undefined });
      expect(redis.set).not.toHaveBeenCalled();
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('is a no-op without DATABASE_URL', async () => {
      const { tracker, redis, queue } = makeTracker(0, false);
      await tracker.recordAiAttended(attended);
      expect(redis.set).not.toHaveBeenCalled();
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('a human advisor reply closes the open episode even with no pending inbound', async () => {
      const { tracker, redis, exec, queue } = makeTracker();
      exec.mockResolvedValue([
        [null, null],
        [null, 0],
      ]);
      await expect(tracker.recordAdvisorReply(reply)).resolves.toBe('no_pending');
      expect(redis.del).toHaveBeenCalledWith('webhook:rt:ai-attended:loc_1:c_1');
      expect(queue.add).toHaveBeenCalledWith(
        'close-ai-attended-chat',
        { locationId: 'loc_1', contactId: 'c_1', repliedAt: 2_000 },
        expect.objectContaining({ jobId: 'ato_m_out' }),
      );
    });

    it('a message the AI sent does not close the episode', async () => {
      const { tracker, redis, queue } = makeTracker();
      redis.exists.mockResolvedValue(1);
      await tracker.recordAdvisorReply(reply);
      expect(redis.del).not.toHaveBeenCalled();
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('a failure closing the episode never costs the advisor response time', async () => {
      const { tracker, exec, queue } = makeTracker();
      queue.add.mockRejectedValueOnce(new Error('redis down'));
      exec.mockResolvedValue([
        [null, JSON.stringify({ inboundAt: 1_000, messageId: 'm_in' })],
        [null, 1],
      ]);
      await expect(tracker.recordAdvisorReply(reply)).resolves.toBe('recorded');
      expect(queue.add).toHaveBeenCalledWith(
        'persist-response-time',
        expect.anything(),
        expect.anything(),
      );
    });
  });

  it('persistence is a no-op without DATABASE_URL, but the AI mark still works (Redis only)', async () => {
    const { tracker, redis, queue } = makeTracker(0, false);
    await tracker.registerInbound({ locationId: 'l', contactId: 'c', inboundAt: 1 });
    await expect(tracker.recordAdvisorReply(reply)).resolves.toBe('no_pending');
    expect(redis.set).not.toHaveBeenCalled();
    expect(redis.multi).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();

    await tracker.markAiSent('m_ai');
    expect(redis.set).toHaveBeenCalledWith('webhook:ai-sent:m_ai', '1', 'EX', 3600);
  });

  it('wasSentByAi works without DATABASE_URL and re-checks after the grace window', async () => {
    const { tracker, redis } = makeTracker(5, false);
    redis.exists.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    await expect(tracker.wasSentByAi('m_x')).resolves.toBe(true);
    expect(redis.exists).toHaveBeenCalledTimes(2);

    redis.exists.mockReset().mockResolvedValue(0);
    await expect(tracker.wasSentByAi('m_y')).resolves.toBe(false);
  });
});
