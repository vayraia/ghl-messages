import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosError, AxiosInstance } from 'axios';
import { AppEnv } from '../config/env.validation';

export interface CancelTemplateFollowupsInput {
  contactId: string;
  locationId: string;
}

/**
 * HTTP client for the template follow-ups, fired when a contact replies
 * (inbound webhook flow):
 *
 *  - `cancel()` deletes the contact's pending follow-ups in the JOBS_URL
 *    `/template-followups` resource.
 *  - `notifyReplied()` tells ghl-external-gateway (`POST /v1/followups:replied`),
 *    which cancels its own pending steps and fires the template's
 *    `template.replied` webhook once. Needs GATEWAY_URL + GATEWAY_INTERNAL_TOKEN.
 *
 * Fire-and-forget: every failure is logged and swallowed so it never bubbles
 * up and alters inbound processing. Each call does nothing when its URL is unset.
 */
@Injectable()
export class TemplateFollowupsClient {
  private readonly logger = new Logger(TemplateFollowupsClient.name);
  private readonly client?: AxiosInstance;
  private readonly gateway?: AxiosInstance;

  constructor(config: ConfigService<AppEnv, true>) {
    const baseURL: string | undefined = config.get('JOBS_URL', { infer: true });
    const timeout: number = config.get('JOBS_API_TIMEOUT_MS', { infer: true });

    if (baseURL) {
      this.client = axios.create({
        baseURL,
        timeout,
        headers: { 'content-type': 'application/json' },
        validateStatus: () => true,
        maxRedirects: 0,
      });
    }

    const gatewayURL: string | undefined = config.get('GATEWAY_URL', { infer: true });
    const gatewayToken: string | undefined = config.get('GATEWAY_INTERNAL_TOKEN', {
      infer: true,
    });
    if (gatewayURL && gatewayToken) {
      this.gateway = axios.create({
        baseURL: gatewayURL,
        timeout,
        headers: { 'content-type': 'application/json', 'x-internal-token': gatewayToken },
        validateStatus: () => true,
        maxRedirects: 0,
      });
    }
  }

  async notifyReplied(input: CancelTemplateFollowupsInput): Promise<void> {
    if (!this.gateway) return;

    let response;
    try {
      response = await this.gateway.post('/v1/followups:replied', {
        location_id: input.locationId,
        contact_id: input.contactId,
      });
    } catch (err) {
      const axiosErr = err as AxiosError;
      this.logger.warn(
        {
          contactId: input.contactId,
          locationId: input.locationId,
          code: axiosErr.code ?? 'UNKNOWN',
          msg: axiosErr.message,
        },
        'Gateway followups:replied transport error (swallowed)',
      );
      return;
    }

    const { status } = response;
    if (status >= 200 && status < 300) {
      const data = response.data as { cancelled?: number; webhook?: string } | undefined;
      this.logger.log(
        {
          contactId: input.contactId,
          locationId: input.locationId,
          status,
          cancelled: data?.cancelled,
          webhook: data?.webhook,
        },
        'Gateway notified of reply',
      );
      return;
    }

    this.logger.warn(
      {
        contactId: input.contactId,
        locationId: input.locationId,
        status,
        body: summarizeBody(response.data),
      },
      'Gateway followups:replied returned non-2xx (swallowed)',
    );
  }

  async cancel(input: CancelTemplateFollowupsInput): Promise<void> {
    if (!this.client) return;

    const path = `/template-followups/${encodeURIComponent(input.contactId)}`;
    let response;
    try {
      response = await this.client.delete(path, { params: { locationId: input.locationId } });
    } catch (err) {
      const axiosErr = err as AxiosError;
      this.logger.warn(
        {
          contactId: input.contactId,
          locationId: input.locationId,
          code: axiosErr.code ?? 'UNKNOWN',
          msg: axiosErr.message,
        },
        'Template followups DELETE transport error (swallowed)',
      );
      return;
    }

    const { status } = response;

    if (status >= 200 && status < 300) {
      this.logger.log(
        {
          contactId: input.contactId,
          locationId: input.locationId,
          status,
          cancelled: (response.data as { cancelled?: number } | undefined)?.cancelled,
        },
        'Template followups cancelled',
      );
      return;
    }

    if (status === 404) {
      this.logger.log(
        { contactId: input.contactId, locationId: input.locationId, status },
        'Template followups DELETE returned 404 — nothing to cancel (treated as normal)',
      );
      return;
    }

    this.logger.warn(
      {
        contactId: input.contactId,
        locationId: input.locationId,
        status,
        body: summarizeBody(response.data),
      },
      'Template followups DELETE returned non-2xx (swallowed)',
    );
  }
}

function summarizeBody(body: unknown): string {
  const s = typeof body === 'string' ? body : safeStringify(body);
  return s.length > 500 ? `${s.slice(0, 500)}…` : s;
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return '[unserializable]';
  }
}
