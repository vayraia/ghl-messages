import { ConfigService } from '@nestjs/config';
import { Job } from 'bullmq';
import { AppEnv } from '../config/env.validation';
import { ResponseTimeProcessor } from './response-time.processor';
import { ADVISOR_TOOK_OVER_JOB, AI_ATTENDED_JOB, RESPONSE_TIME_JOB } from './webhook.tokens';

/** A chainable TypeORM query-builder stub that records every call. */
function makeBuilder() {
  const b: Record<string, jest.Mock> = {};
  for (const m of ['insert', 'update', 'values', 'set', 'where', 'andWhere', 'orIgnore']) {
    b[m] = jest.fn().mockReturnValue(b);
  }
  b.execute = jest.fn().mockResolvedValue(undefined);
  return b;
}

function makeProcessor() {
  const responseBuilder = makeBuilder();
  const aiBuilder = makeBuilder();
  const repo = { createQueryBuilder: jest.fn().mockReturnValue(responseBuilder) };
  const aiRepo = { createQueryBuilder: jest.fn().mockReturnValue(aiBuilder) };
  const config = { get: () => true } as unknown as ConfigService<AppEnv, true>;
  const processor = new ResponseTimeProcessor(config, repo as never, aiRepo as never);
  return { processor, responseBuilder, aiBuilder };
}

const job = (name: string, data: unknown) => ({ id: 'j1', name, data }) as unknown as Job;

describe('ResponseTimeProcessor', () => {
  it('persists a response time with ON CONFLICT DO NOTHING (unchanged behaviour)', async () => {
    const { processor, responseBuilder, aiBuilder } = makeProcessor();
    await processor.process(
      job(RESPONSE_TIME_JOB, {
        locationId: 'loc_1',
        contactId: 'c_1',
        userId: 'u_1',
        outboundMessageId: 'm_out',
        inboundAt: 1_000,
        repliedAt: 4_000,
      }),
    );
    expect(responseBuilder.values).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u_1', responseSeconds: 3 }),
    );
    expect(responseBuilder.orIgnore).toHaveBeenCalled();
    expect(aiBuilder.execute).not.toHaveBeenCalled();
  });

  it('opens an AI-attended episode, ignoring a conflict with the open one', async () => {
    const { processor, aiBuilder, responseBuilder } = makeProcessor();
    await processor.process(
      job(AI_ATTENDED_JOB, {
        locationId: 'loc_1',
        contactId: 'c_1',
        assignedUserId: 'u_adv',
        aiRepliedAt: 1_500,
      }),
    );
    expect(aiBuilder.values).toHaveBeenCalledWith({
      locationId: 'loc_1',
      contactId: 'c_1',
      assignedUserId: 'u_adv',
      aiFirstReplyAt: new Date(1_500),
      advisorRepliedAt: null,
    });
    expect(aiBuilder.orIgnore).toHaveBeenCalled();
    expect(responseBuilder.execute).not.toHaveBeenCalled();
  });

  it("closes only the contact's still-open episode when an advisor takes over", async () => {
    const { processor, aiBuilder } = makeProcessor();
    await processor.process(
      job(ADVISOR_TOOK_OVER_JOB, { locationId: 'loc_1', contactId: 'c_1', repliedAt: 2_000 }),
    );
    expect(aiBuilder.set).toHaveBeenCalledWith({ advisorRepliedAt: new Date(2_000) });
    expect(aiBuilder.where).toHaveBeenCalledWith('location_id = :locationId', {
      locationId: 'loc_1',
    });
    expect(aiBuilder.andWhere).toHaveBeenCalledWith('contact_id = :contactId', {
      contactId: 'c_1',
    });
    expect(aiBuilder.andWhere).toHaveBeenCalledWith('advisor_replied_at IS NULL');
    expect(aiBuilder.execute).toHaveBeenCalledTimes(1);
  });
});
