import { fileURLToPath } from 'node:url';
import type { Express } from 'express';
import { publicationReaderPath } from './mcp-auth-contract.js';

export function mountPublicationReader(app: Express) {
  const asset = fileURLToPath(new URL('./publication-reader-cli.js', import.meta.url));
  app.get(publicationReaderPath, (_req, res) => {
    res.set('X-Content-Type-Options', 'nosniff').type('text/plain').sendFile(asset, { cacheControl: false });
  });
}
