import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const clientIdPattern = /^gis-dcr\.([A-Za-z0-9_-]{1,3000})\.([A-Za-z0-9_-]{43})$/;
const registration = z.tuple([z.uuid(), z.array(z.string()), z.boolean()]);

export function mcpClientRegistrations(secret: string, resource: string) {
  const key = createHmac('sha256', secret).update('GIS Platform MCP client registration v1').digest();
  const sign = (payload: string) => createHmac('sha256', key).update(resource).update('\0').update(payload).digest();

  return {
    issue(redirectUris: string[], refresh: boolean) {
      // The signed ID carries the registration without creating a row for each anonymous request.
      const payload = Buffer.from(JSON.stringify([randomUUID(), redirectUris, refresh])).toString('base64url');
      if (payload.length > 3000) return undefined;
      return `gis-dcr.${payload}.${sign(payload).toString('base64url')}`;
    },
    read(clientId: string) {
      const [, payload, signature] = clientIdPattern.exec(clientId) ?? [];
      if (!payload || !signature || !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(payload).toString('base64url')))) {
        return undefined;
      }
      const [, redirectUris, refresh] = registration.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
      return { redirectUris, refresh };
    },
  };
}
