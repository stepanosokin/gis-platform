import { fileURLToPath } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Express } from 'express';
import { z } from 'zod';
import { mcpOptionalReadSecurity } from './mcp-auth-contract.js';
import type { McpConfiguration } from './mcp-config.js';
import { readRuntimeSettings, webMapPublications } from './mcp-runtime.js';
import { publicationIdPattern, webMapAssets, webMapDescriptor, webMapDescriptorPath, webMapPath,
  webMapTemplateTool, type WebMapDescription } from './web-map-contract.js';

const view = z.strictObject({
  publication_ids: z.array(z.string().regex(publicationIdPattern)).min(1).max(20),
  center: z.tuple([z.number().min(-180).max(180), z.number().min(-85).max(85)]).default([0, 0]),
  zoom: z.number().min(0).max(24).default(1),
});

export function registerWebMapTemplate(server: McpServer, publications: McpConfiguration['publications'], gateway: string,
  supportsSignIn: boolean) {
  server.registerTool(webMapTemplateTool, {
    description: 'Подготовить официальный HTML-шаблон GIS Platform для доступных вам публикаций Features, Maps, Tiles, MVT и DGGS. ' +
      'Сохраните текст результата в файл .html и откройте его в Chrome.',
    annotations: { readOnlyHint: true },
    _meta: supportsSignIn ? mcpOptionalReadSecurity : undefined,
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
#gis-map-detail { position: absolute; z-index: 1; top: 1rem; right: 1rem; max-width: min(26rem, 45vw); max-height: 45vh; overflow: auto; padding: .5rem; background: white; color: #1b282d }
#gis-map-detail pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere }
</style>
</head>
<body>
<main id="gis-map" aria-label="Карта"></main>
<select id="gis-map-publication" aria-label="Публикация" hidden></select>
<aside id="gis-map-detail" aria-label="Данные выбранного объекта" hidden></aside>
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
      : asset.startsWith('maplibre-') ? new URL(import.meta.resolve('maplibre-gl/dist/' + asset))
        : new URL('./' + asset, import.meta.url);
    app.get(webMapPath + '/' + asset, (_req, res) => {
      res.set('X-Content-Type-Options', 'nosniff').sendFile(fileURLToPath(assetUrl), { cacheControl: false });
    });
  }
  app.get(webMapDescriptorPath + '/:id', async (req, res) => {
    const publications = webMapPublications(await readRuntimeSettings());
    const publication = publications.find(({ id }) => id === req.params.id);
    if (!publication) {
      res.status(404).end();
      return;
    }
    res.json(webMapDescriptor(publication));
  });
}
