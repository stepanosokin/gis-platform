import { fileURLToPath } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Express } from 'express';
import { z } from 'zod';
import type { McpConfiguration } from './mcp-config.js';
import { readRuntimeSettings, webMapPublications } from './mcp-runtime.js';
import { webMapAssets, webMapPath, webMapTemplateTool, type WebMapDescription, type WebMapPublication } from './web-map-contract.js';

const view = z.strictObject({
  publication_ids: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,62}$/)).min(1).max(20),
  center: z.tuple([z.number().min(-180).max(180), z.number().min(-85).max(85)]).default([0, 0]),
  zoom: z.number().min(0).max(24).default(1),
});

export function registerWebMapTemplate(server: McpServer, publications: McpConfiguration['publications'], gateway: string) {
  server.registerTool(webMapTemplateTool, {
    description: 'Подготовить официальный HTML-шаблон GIS Platform для публичных публикаций MVT. ' +
      'Сохраните текст результата в файл .html и откройте его в Chrome.',
    annotations: { readOnlyHint: true },
    inputSchema: view,
  }, (options) => {
    if (options.publication_ids.some((id) => !publications.some((publication) => publication.id === id))) {
      throw new Error('Публикация не найдена');
    }
    const description: WebMapDescription = { version: 1, gateway, ...options,
      publication_ids: [...new Set(options.publication_ids)] };
    const serialized = JSON.stringify(description).replaceAll('<', '\\u003c');
    const base = gateway + webMapPath;
    const html = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${gateway}; style-src ${gateway} 'unsafe-inline'; connect-src ${gateway}; img-src ${gateway} data: blob:; worker-src data: blob:; font-src ${gateway}">
<title>Карта GIS Platform</title>
<link rel="stylesheet" crossorigin="anonymous" href="${base}/maplibre-gl.css">
<style>
html, body { height: 100%; margin: 0 }
#gis-map { position: absolute; inset: 0; background: #f2f5f7 }
#gis-map-status, #gis-map-publication { position: absolute; z-index: 1; left: 1rem; font: 1rem system-ui; background: white; color: #1b282d; padding: .5rem }
#gis-map-status { bottom: 1rem }
#gis-map-publication { top: 1rem }
</style>
</head>
<body>
<main id="gis-map" aria-label="Карта"></main>
<select id="gis-map-publication" aria-label="Публикация" hidden></select>
<p id="gis-map-status" role="status">Загрузка карты…</p>
<script type="application/json" id="gis-web-map">${serialized}</script>
<script type="module" src="${base}/map.js"></script>
</body>
</html>
`;
    return { content: [{ type: 'text', text: html }] };
  });
}

export function registerWebMapRoutes(app: Express) {
  for (const asset of webMapAssets) {
    const assetUrl = asset === 'map.js'
      ? new URL('./web-map-v1.js', import.meta.url)
      : new URL(import.meta.resolve('maplibre-gl/dist/' + asset));
    app.get(webMapPath + '/' + asset, (_req, res) => {
      res.set('X-Content-Type-Options', 'nosniff').sendFile(fileURLToPath(assetUrl), { cacheControl: false });
    });
  }
  app.get(webMapPath + '/publications/:id', async (req, res) => {
    const publications = webMapPublications(await readRuntimeSettings());
    const publication = publications.find(({ id }) => id === req.params.id);
    if (!publication) {
      res.status(404).end();
      return;
    }
    const { id, title, protocol, url, protocol_metadata } = publication;
    const descriptor: WebMapPublication = { id, title, protocol, url,
      style_url: 'style_url' in protocol_metadata ? protocol_metadata.style_url : undefined };
    res.json(descriptor);
  });
}
