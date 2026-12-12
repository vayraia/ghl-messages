import { THROTTLER_SKIP } from '@nestjs/throttler/dist/throttler.constants';
import { WebhookInboundController } from './webhook-inbound.controller';
import { WebhookOutboundController } from './webhook-outbound.controller';
import { WebhookController } from './webhook.controller';

// GHL sends all its webhooks from a few IPs. The global per-IP throttler answered 429 to
// them (100% of the failed attempts in GHL's webhook logs), so these two endpoints opt out.
describe('GHL webhook endpoints and the global throttler', () => {
  const skipped = (fn: unknown) => Reflect.getMetadata(`${THROTTLER_SKIP}default`, fn as object);

  it('/inbound skips the throttler', () => {
    expect(skipped(WebhookInboundController.prototype.inbound)).toBe(true);
  });

  it('/outbound skips the throttler', () => {
    expect(skipped(WebhookOutboundController.prototype.outbound)).toBe(true);
  });

  it('other webhook endpoints keep their throttling', () => {
    expect(skipped(WebhookController.prototype.ingest)).not.toBe(true);
  });
});
