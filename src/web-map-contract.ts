export const webMapPath = '/mcp/web-map/v1';
export const webMapTemplateTool = 'get_web_map_template';
export const webMapAssets = ['map.js', 'maplibre-gl.mjs', 'maplibre-gl-worker.mjs', 'maplibre-gl.css'] as const;

export type WebMapDescription = {
  version: 1;
  gateway: string;
  publication_ids: string[];
  center: [number, number];
  zoom: number;
};

export type WebMapPublication = { id: string; title: string; protocol: string; url: string; style_url?: string };
