import { ConfigService } from '@nestjs/config';
import axios, { AxiosError } from 'axios';
import { UnrecoverableError } from 'bullmq';
import { GroupFetcher, GroupNotFoundError } from './group-fetcher';
import { AppEnv } from '../config/env.validation';

jest.mock('axios');

const mockedAxios = axios as jest.Mocked<typeof axios>;

function makeFetcher(over: Record<string, string | number> = {}) {
  const get = jest.fn();
  mockedAxios.create.mockReturnValue({ get } as unknown as ReturnType<typeof axios.create>);

  const env: Record<string, string | number> = {
    CHAT_API_URL: 'https://chat.example.com',
    CHAT_API_TIMEOUT_MS: 5000,
    ...over,
  };
  const config = {
    get: (key: string) => env[key],
  } as unknown as ConfigService<AppEnv, true>;

  return { fetcher: new GroupFetcher(config), get };
}

describe('GroupFetcher', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('configures axios with the chat baseURL and timeout', () => {
    makeFetcher();
    expect(mockedAxios.create).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: 'https://chat.example.com',
        timeout: 5000,
      }),
    );
  });

  it('sends X-Group-Secrets-Key when GROUP_SECRETS_API_KEY is set', () => {
    makeFetcher({ GROUP_SECRETS_API_KEY: '  gs_secret  ' });
    expect(mockedAxios.create).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: { 'content-type': 'application/json', 'X-Group-Secrets-Key': 'gs_secret' },
      }),
    );
  });

  it('omits X-Group-Secrets-Key when GROUP_SECRETS_API_KEY is unset or blank', () => {
    makeFetcher();
    expect(mockedAxios.create).toHaveBeenCalledWith(
      expect.objectContaining({ headers: { 'content-type': 'application/json' } }),
    );

    jest.clearAllMocks();
    makeFetcher({ GROUP_SECRETS_API_KEY: '   ' });
    expect(mockedAxios.create).toHaveBeenCalledWith(
      expect.objectContaining({ headers: { 'content-type': 'application/json' } }),
    );
  });

  it('GETs /groups/by-location/{id} and returns apiKey + insistences', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: {
        api_key: 'sk_xxx',
        general_settings: {
          insistences: [
            { hours: 0, minutes: 10, mode: 'static', text: 'hola' },
            { hours: 1, minutes: 0 },
          ],
        },
      },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(get).toHaveBeenCalledWith('/groups/by-location/loc_abc');
    expect(result).toEqual({
      apiKey: 'sk_xxx',
      insistences: [
        { hours: 0, minutes: 10, mode: 'static', text: 'hola' },
        { hours: 1, minutes: 0 },
      ],
      insistenceSchedule: undefined,
      aiFieldId: undefined,
      channelAgents: undefined,
      nonBlockingUsers: undefined,
    });
  });

  it('encodes special characters in the locationId path segment', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({ status: 200, data: { api_key: 'k' } });

    await fetcher.fetch('loc/with spaces', 'job-1');

    expect(get).toHaveBeenCalledWith('/groups/by-location/loc%2Fwith%20spaces');
  });

  it('returns insistences=undefined when general_settings is missing', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({ status: 200, data: { api_key: 'sk' } });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result).toEqual({
      apiKey: 'sk',
      insistences: undefined,
      insistenceSchedule: undefined,
      aiFieldId: undefined,
      channelAgents: undefined,
      nonBlockingUsers: undefined,
    });
  });

  it('parses channel_agents when entries are non-blank strings', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: {
        api_key: 'sk',
        general_settings: {
          channel_agents: {
            whatsapp: 'a_wpp',
            facebook: 'a_fb',
            instagram: 'a_ig',
            tiktok: 'a_tt',
          },
        },
      },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.channelAgents).toEqual({
      whatsapp: 'a_wpp',
      facebook: 'a_fb',
      instagram: 'a_ig',
      tiktok: 'a_tt',
    });
  });

  it('drops blank and non-string channel_agents entries and trims values', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: {
        api_key: 'sk',
        general_settings: {
          channel_agents: {
            whatsapp: '  a_wpp  ',
            facebook: '',
            instagram: '   ',
            tiktok: 42,
          },
        },
      },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.channelAgents).toEqual({ whatsapp: 'a_wpp' });
  });

  it('returns channelAgents=undefined when all entries are blank', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: {
        api_key: 'sk',
        general_settings: {
          channel_agents: { whatsapp: '', facebook: '   ', instagram: '', tiktok: '' },
        },
      },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.channelAgents).toBeUndefined();
  });

  it('returns channelAgents=undefined when channel_agents is not an object', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: { api_key: 'sk', general_settings: { channel_agents: 'a_wpp' } },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.channelAgents).toBeUndefined();
  });

  it('returns channelAgents=undefined when channel_agents is an array', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: { api_key: 'sk', general_settings: { channel_agents: [] } },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.channelAgents).toBeUndefined();
  });

  it('passes through insistence_schedule as-is when it is an object', async () => {
    const { fetcher, get } = makeFetcher();
    const schedule = {
      monday: { active: true, start: '09:00', end: '18:00' },
      tuesday: { active: true, start: '09:00', end: '18:00' },
      wednesday: { active: true, start: '09:00', end: '18:00' },
      thursday: { active: true, start: '09:00', end: '18:00' },
      friday: { active: true, start: '09:00', end: '18:00' },
      saturday: { active: false, start: '09:00', end: '13:00' },
      sunday: { active: false, start: '09:00', end: '13:00' },
    };
    get.mockResolvedValue({
      status: 200,
      data: { api_key: 'sk', general_settings: { insistence_schedule: schedule } },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.insistenceSchedule).toEqual(schedule);
  });

  it('returns insistenceSchedule=undefined when insistence_schedule is not an object', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: { api_key: 'sk', general_settings: { insistence_schedule: 'monday-friday' } },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.insistenceSchedule).toBeUndefined();
  });

  it('returns insistenceSchedule=undefined when insistence_schedule is an array', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: { api_key: 'sk', general_settings: { insistence_schedule: [] } },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.insistenceSchedule).toBeUndefined();
  });

  it('returns insistenceSchedule=undefined when insistence_schedule is null', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: { api_key: 'sk', general_settings: { insistence_schedule: null } },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.insistenceSchedule).toBeUndefined();
  });

  it('exposes aiFieldId when general_settings.ai_field_id has id and key', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: {
        api_key: 'sk',
        general_settings: {
          ai_field_id: { id: 'cf_1', key: 'ai_status' },
        },
      },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.aiFieldId).toEqual({ id: 'cf_1', key: 'ai_status' });
  });

  it('returns aiFieldId=undefined when ai_field_id is partially populated', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: {
        api_key: 'sk',
        general_settings: { ai_field_id: { id: 'cf_1' } },
      },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.aiFieldId).toBeUndefined();
  });

  it('returns aiFieldId=undefined when ai_field_id has blank strings', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: {
        api_key: 'sk',
        general_settings: { ai_field_id: { id: '   ', key: '' } },
      },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.aiFieldId).toBeUndefined();
  });

  it('parses non_blocking_users when entries have id and name', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: {
        api_key: 'sk',
        general_settings: {
          non_blocking_users: [
            { id: 'u_admin', name: 'Admin' },
            { id: 'u_owner', name: 'Owner' },
          ],
        },
      },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.nonBlockingUsers).toEqual([
      { id: 'u_admin', name: 'Admin' },
      { id: 'u_owner', name: 'Owner' },
    ]);
  });

  it('returns nonBlockingUsers=undefined when the field is missing', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: { api_key: 'sk', general_settings: {} },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.nonBlockingUsers).toBeUndefined();
  });

  it('returns nonBlockingUsers=undefined for an empty array', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: {
        api_key: 'sk',
        general_settings: { non_blocking_users: [] },
      },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.nonBlockingUsers).toBeUndefined();
  });

  it('returns nonBlockingUsers=undefined when the field is not an array', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: {
        api_key: 'sk',
        general_settings: { non_blocking_users: { id: 'u' } },
      },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.nonBlockingUsers).toBeUndefined();
  });

  it('drops non_blocking_users entries with missing or blank id', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: {
        api_key: 'sk',
        general_settings: {
          non_blocking_users: [
            { id: 'u_keep', name: 'Keep' },
            { id: '   ', name: 'Blank' },
            { name: 'No ID' },
            { id: 42, name: 'Wrong type' },
            null,
            'string-entry',
            { id: 'u_keep2', name: 'Also Keep' },
          ],
        },
      },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.nonBlockingUsers).toEqual([
      { id: 'u_keep', name: 'Keep' },
      { id: 'u_keep2', name: 'Also Keep' },
    ]);
  });

  it('normalizes missing or non-string name to empty string when id is valid', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: {
        api_key: 'sk',
        general_settings: {
          non_blocking_users: [
            { id: 'u_1' },
            { id: 'u_2', name: 99 },
            { id: 'u_3', name: '  Trimmed  ' },
          ],
        },
      },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.nonBlockingUsers).toEqual([
      { id: 'u_1', name: '' },
      { id: 'u_2', name: '' },
      { id: 'u_3', name: 'Trimmed' },
    ]);
  });

  it('parses whatsapp_number_id when it is a non-blank string', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: {
        api_key: 'sk',
        general_settings: { whatsapp_number_id: '  1130377746823770  ' },
      },
    });

    const result = await fetcher.fetch('loc_abc', 'job-1');

    expect(result.whatsappNumberId).toBe('1130377746823770');
  });

  it('returns whatsappNumberId=undefined when missing, blank, or non-string', async () => {
    const { fetcher, get } = makeFetcher();

    get.mockResolvedValue({
      status: 200,
      data: { api_key: 'sk', general_settings: {} },
    });
    expect((await fetcher.fetch('loc_abc', 'job-1')).whatsappNumberId).toBeUndefined();

    get.mockResolvedValue({
      status: 200,
      data: { api_key: 'sk', general_settings: { whatsapp_number_id: '   ' } },
    });
    expect((await fetcher.fetch('loc_abc', 'job-1')).whatsappNumberId).toBeUndefined();

    get.mockResolvedValue({
      status: 200,
      data: { api_key: 'sk', general_settings: { whatsapp_number_id: 42 } },
    });
    expect((await fetcher.fetch('loc_abc', 'job-1')).whatsappNumberId).toBeUndefined();
  });

  describe('debounce_ms', () => {
    it('parses a numeric debounce_ms', async () => {
      const { fetcher, get } = makeFetcher();
      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { debounce_ms: 25000 } },
      });

      expect((await fetcher.fetch('loc_abc', 'job-1')).debounceMs).toBe(25000);
    });

    it('parses a numeric-string debounce_ms and truncates to an integer', async () => {
      const { fetcher, get } = makeFetcher();
      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { debounce_ms: '15000.7' } },
      });

      expect((await fetcher.fetch('loc_abc', 'job-1')).debounceMs).toBe(15000);
    });

    it('accepts 0 (immediate flush)', async () => {
      const { fetcher, get } = makeFetcher();
      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { debounce_ms: 0 } },
      });

      expect((await fetcher.fetch('loc_abc', 'job-1')).debounceMs).toBe(0);
    });

    it('returns debounceMs=undefined when missing, negative, or non-numeric', async () => {
      const { fetcher, get } = makeFetcher();

      get.mockResolvedValue({ status: 200, data: { api_key: 'sk', general_settings: {} } });
      expect((await fetcher.fetch('loc_abc', 'job-1')).debounceMs).toBeUndefined();

      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { debounce_ms: -5 } },
      });
      expect((await fetcher.fetch('loc_abc', 'job-1')).debounceMs).toBeUndefined();

      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { debounce_ms: 'soon' } },
      });
      expect((await fetcher.fetch('loc_abc', 'job-1')).debounceMs).toBeUndefined();
    });
  });

  describe('drop_inbound_video', () => {
    it('parses a boolean drop_inbound_video', async () => {
      const { fetcher, get } = makeFetcher();
      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { drop_inbound_video: false } },
      });

      expect((await fetcher.fetch('loc_abc', 'job-1')).dropInboundVideo).toBe(false);
    });

    it('returns dropInboundVideo=undefined when missing or non-boolean', async () => {
      const { fetcher, get } = makeFetcher();

      get.mockResolvedValue({ status: 200, data: { api_key: 'sk', general_settings: {} } });
      expect((await fetcher.fetch('loc_abc', 'job-1')).dropInboundVideo).toBeUndefined();

      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { drop_inbound_video: 'true' } },
      });
      expect((await fetcher.fetch('loc_abc', 'job-1')).dropInboundVideo).toBeUndefined();
    });
  });

  describe('ai_reactivation', () => {
    it('parses a boolean ai_reactivation', async () => {
      const { fetcher, get } = makeFetcher();

      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { ai_reactivation: true } },
      });
      expect((await fetcher.fetch('loc_abc', 'job-1')).aiReactivation).toBe(true);

      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { ai_reactivation: false } },
      });
      expect((await fetcher.fetch('loc_abc', 'job-1')).aiReactivation).toBe(false);
    });

    it('returns aiReactivation=undefined when missing or non-boolean', async () => {
      const { fetcher, get } = makeFetcher();

      get.mockResolvedValue({ status: 200, data: { api_key: 'sk', general_settings: {} } });
      expect((await fetcher.fetch('loc_abc', 'job-1')).aiReactivation).toBeUndefined();

      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { ai_reactivation: 'true' } },
      });
      expect((await fetcher.fetch('loc_abc', 'job-1')).aiReactivation).toBeUndefined();
    });
  });

  describe('disable_ai_on_human_message', () => {
    it('parses a boolean flag', async () => {
      const { fetcher, get } = makeFetcher();
      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { disable_ai_on_human_message: true } },
      });
      expect((await fetcher.fetch('loc_abc', 'job-1')).disableAiOnHumanMessage).toBe(true);
    });

    it('is undefined (off) when missing or not a real boolean', async () => {
      const { fetcher, get } = makeFetcher();
      get.mockResolvedValue({ status: 200, data: { api_key: 'sk', general_settings: {} } });
      expect((await fetcher.fetch('loc_abc', 'job-1')).disableAiOnHumanMessage).toBeUndefined();

      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { disable_ai_on_human_message: 'true' } },
      });
      expect((await fetcher.fetch('loc_abc', 'job-1')).disableAiOnHumanMessage).toBeUndefined();
    });
  });

  describe('message_agents', () => {
    it('parses message_agents entries with message and agent_id', async () => {
      const { fetcher, get } = makeFetcher();
      get.mockResolvedValue({
        status: 200,
        data: {
          api_key: 'sk',
          general_settings: {
            message_agents: [
              { message: '¡Hola! Quiero más información', agent_id: 'agent_ads' },
              { message: 'Hola', agent_id: 'agent_generic' },
            ],
          },
        },
      });

      const result = await fetcher.fetch('loc_abc', 'job-1');

      expect(result.messageAgents).toEqual([
        { message: '¡Hola! Quiero más información', agentId: 'agent_ads' },
        { message: 'Hola', agentId: 'agent_generic' },
      ]);
    });

    it('trims message and agent_id and preserves array order', async () => {
      const { fetcher, get } = makeFetcher();
      get.mockResolvedValue({
        status: 200,
        data: {
          api_key: 'sk',
          general_settings: {
            message_agents: [{ message: '  Hola  ', agent_id: '  agent_x  ' }],
          },
        },
      });

      const result = await fetcher.fetch('loc_abc', 'job-1');

      expect(result.messageAgents).toEqual([{ message: 'Hola', agentId: 'agent_x' }]);
    });

    it('drops entries missing message or agent_id, or with blank values', async () => {
      const { fetcher, get } = makeFetcher();
      get.mockResolvedValue({
        status: 200,
        data: {
          api_key: 'sk',
          general_settings: {
            message_agents: [
              { message: 'Hola', agent_id: 'agent_keep' },
              { message: '   ', agent_id: 'agent_blank_message' },
              { message: 'No agent' },
              { agent_id: 'agent_no_message' },
              { message: 'Blank agent', agent_id: '   ' },
              null,
              'string-entry',
              { message: 42, agent_id: 'agent_wrong_type' },
            ],
          },
        },
      });

      const result = await fetcher.fetch('loc_abc', 'job-1');

      expect(result.messageAgents).toEqual([{ message: 'Hola', agentId: 'agent_keep' }]);
    });

    it('returns messageAgents=undefined when the field is missing', async () => {
      const { fetcher, get } = makeFetcher();
      get.mockResolvedValue({ status: 200, data: { api_key: 'sk', general_settings: {} } });

      expect((await fetcher.fetch('loc_abc', 'job-1')).messageAgents).toBeUndefined();
    });

    it('returns messageAgents=undefined for an empty array', async () => {
      const { fetcher, get } = makeFetcher();
      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { message_agents: [] } },
      });

      expect((await fetcher.fetch('loc_abc', 'job-1')).messageAgents).toBeUndefined();
    });

    it('returns messageAgents=undefined when the field is not an array', async () => {
      const { fetcher, get } = makeFetcher();
      get.mockResolvedValue({
        status: 200,
        data: {
          api_key: 'sk',
          general_settings: { message_agents: { message: 'Hola', agent_id: 'x' } },
        },
      });

      expect((await fetcher.fetch('loc_abc', 'job-1')).messageAgents).toBeUndefined();
    });
  });

  describe('stop_message', () => {
    it('parses a non-blank stop_message', async () => {
      const { fetcher, get } = makeFetcher();
      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { stop_message: '  STOP BOT  ' } },
      });

      expect((await fetcher.fetch('loc_abc', 'job-1')).stopMessage).toBe('STOP BOT');
    });

    it('returns stopMessage=undefined when missing, blank, or non-string', async () => {
      const { fetcher, get } = makeFetcher();

      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: {} },
      });
      expect((await fetcher.fetch('loc_abc', 'job-1')).stopMessage).toBeUndefined();

      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { stop_message: '   ' } },
      });
      expect((await fetcher.fetch('loc_abc', 'job-1')).stopMessage).toBeUndefined();

      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { stop_message: 42 } },
      });
      expect((await fetcher.fetch('loc_abc', 'job-1')).stopMessage).toBeUndefined();
    });
  });

  describe('in-memory cache (GROUP_CACHE_TTL_MS)', () => {
    it('serves a second fetch from cache without a new HTTP call', async () => {
      const { fetcher, get } = makeFetcher({ GROUP_CACHE_TTL_MS: 60_000 });
      get.mockResolvedValue({
        status: 200,
        data: { api_key: 'sk', general_settings: { debounce_ms: 8000 } },
      });

      const first = await fetcher.fetch('loc_abc', 'job-1');
      const second = await fetcher.fetch('loc_abc', 'job-2');

      expect(get).toHaveBeenCalledTimes(1);
      expect(second).toEqual(first);
    });

    it('caches per locationId (a different location triggers its own fetch)', async () => {
      const { fetcher, get } = makeFetcher({ GROUP_CACHE_TTL_MS: 60_000 });
      get.mockResolvedValue({ status: 200, data: { api_key: 'sk' } });

      await fetcher.fetch('loc_a', 'job-1');
      await fetcher.fetch('loc_b', 'job-2');

      expect(get).toHaveBeenCalledTimes(2);
    });

    it('does not cache when TTL is 0 (each fetch is live)', async () => {
      const { fetcher, get } = makeFetcher({ GROUP_CACHE_TTL_MS: 0 });
      get.mockResolvedValue({ status: 200, data: { api_key: 'sk' } });

      await fetcher.fetch('loc_abc', 'job-1');
      await fetcher.fetch('loc_abc', 'job-2');

      expect(get).toHaveBeenCalledTimes(2);
    });

    it('does not cache a failed fetch', async () => {
      const { fetcher, get } = makeFetcher({ GROUP_CACHE_TTL_MS: 60_000 });
      get.mockResolvedValueOnce({ status: 503, data: 'down' });
      get.mockResolvedValueOnce({ status: 200, data: { api_key: 'sk' } });

      await fetcher.fetch('loc_abc', 'job-1').catch(() => undefined);
      const ok = await fetcher.fetch('loc_abc', 'job-2');

      expect(get).toHaveBeenCalledTimes(2);
      expect(ok.apiKey).toBe('sk');
    });
  });

  it('throws UnrecoverableError when 2xx response has no api_key', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({
      status: 200,
      data: { general_settings: { insistences: [] } },
    });

    await expect(fetcher.fetch('loc_abc', 'job-1')).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('throws UnrecoverableError when api_key is blank', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({ status: 200, data: { api_key: '   ' } });

    await expect(fetcher.fetch('loc_abc', 'job-1')).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('throws UnrecoverableError when 2xx body is not an object', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({ status: 200, data: 'not json' });

    await expect(fetcher.fetch('loc_abc', 'job-1')).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('throws UnrecoverableError on 4xx', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({ status: 404, data: { error: 'not found' } });

    await expect(fetcher.fetch('loc_abc', 'job-1')).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('throws a regular Error on 5xx (retryable)', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({ status: 503, data: 'service down' });

    const err = await fetcher.fetch('loc_abc', 'job-1').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
    expect(err.message).toMatch(/503/);
  });

  it('throws a regular Error on transport failure (retryable)', async () => {
    const { fetcher, get } = makeFetcher();
    const transportErr = new Error('connect ECONNREFUSED') as AxiosError;
    transportErr.code = 'ECONNREFUSED';
    get.mockRejectedValue(transportErr);

    const err = await fetcher.fetch('loc_abc', 'job-1').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
    expect(err.message).toMatch(/ECONNREFUSED/);
  });
});

describe('GroupFetcher — location without a group', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const notFound = {
    status: 404,
    data: { detail: "Group with location 'MQv6DQoK0u8cSKAQ6qIG' not found" },
  };

  it('throws GroupNotFoundError (still an UnrecoverableError) for the chat API "group not found" 404', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue(notFound);

    const err = await fetcher.fetch('MQv6DQoK0u8cSKAQ6qIG', 'job-1').catch((e) => e);

    expect(err).toBeInstanceOf(GroupNotFoundError);
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect((err as GroupNotFoundError).locationId).toBe('MQv6DQoK0u8cSKAQ6qIG');
  });

  it('remembers the missing group for the cache TTL instead of asking the chat API again', async () => {
    const { fetcher, get } = makeFetcher({ GROUP_CACHE_TTL_MS: 60_000 });
    get.mockResolvedValue(notFound);

    await expect(fetcher.fetch('loc_x', 'job-1')).rejects.toBeInstanceOf(GroupNotFoundError);
    await expect(fetcher.fetch('loc_x', 'job-2')).rejects.toBeInstanceOf(GroupNotFoundError);

    expect(get).toHaveBeenCalledTimes(1);
  });

  it('asks again once the negative cache entry expired (a group created meanwhile is picked up)', async () => {
    const { fetcher, get } = makeFetcher({ GROUP_CACHE_TTL_MS: 60_000 });
    const now = jest.spyOn(Date, 'now');
    now.mockReturnValue(1_000);
    get.mockResolvedValueOnce(notFound);
    await expect(fetcher.fetch('loc_x', 'job-1')).rejects.toBeInstanceOf(GroupNotFoundError);

    now.mockReturnValue(1_000 + 60_001);
    get.mockResolvedValueOnce({ status: 200, data: { api_key: 'sk' } });
    await expect(fetcher.fetch('loc_x', 'job-2')).resolves.toMatchObject({ apiKey: 'sk' });

    expect(get).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  it('does not cache the miss when the group cache is disabled', async () => {
    const { fetcher, get } = makeFetcher({ GROUP_CACHE_TTL_MS: 0 });
    get.mockResolvedValue(notFound);

    await expect(fetcher.fetch('loc_x', 'job-1')).rejects.toBeInstanceOf(GroupNotFoundError);
    await expect(fetcher.fetch('loc_x', 'job-2')).rejects.toBeInstanceOf(GroupNotFoundError);

    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'a bare "Not Found" (wrong CHAT_API_URL or missing route)',
      { status: 404, data: { detail: 'Not Found' } },
    ],
    ['a 404 with another body', { status: 404, data: { error: 'not found' } }],
    ['a 403', { status: 403, data: { detail: "Group with location 'x' not found" } }],
    ['a 401', { status: 401, data: { detail: 'unauthorized' } }],
  ])('keeps %s as a loud, generic UnrecoverableError (not a skip)', async (_name, response) => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue(response);

    const err = await fetcher.fetch('loc_x', 'job-1').catch((e) => e);

    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(err).not.toBeInstanceOf(GroupNotFoundError);
  });

  it('a transport/5xx failure is never mistaken for a missing group', async () => {
    const { fetcher, get } = makeFetcher();
    get.mockResolvedValue({ status: 503, data: 'down' });

    const err = await fetcher.fetch('loc_x', 'job-1').catch((e) => e);

    expect(err).not.toBeInstanceOf(UnrecoverableError);
  });
});
