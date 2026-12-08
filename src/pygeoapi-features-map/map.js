/* global L */
(() => {
  const data = JSON.parse(document.getElementById('gis-features-map-data').textContent);
  const map = L.map(data.bbox ? 'collection-map' : 'items-map', { maxZoom: 18 });
  let geometry;
  if (data.bbox) {
    const [west, south, east, north] = data.bbox;
    geometry = L.rectangle([[south, west], [north, east < west ? east + 360 : east]]);
  } else if (data.features) {
    geometry = L.featureGroup(data.features.filter(({ geojson }) => geojson.geometry).map(({ geojson, label }) => {
      const feature = L.geoJSON(geojson);
      const id = String(geojson.id).split('/').map(encodeURIComponent).join('/');
      const items = new URL(data.itemsPath, location.href);
      const url = new URL(`${items.pathname}/${id}?f=html`, items.origin);
      if (url.origin === location.origin && url.pathname.startsWith(items.pathname + '/')) {
        const link = document.createElement('a');
        link.href = url.href;
        link.textContent = label;
        feature.bindPopup(link);
      }
      return feature;
    }));
    const cluster = L.markerClusterGroup({ disableClusteringAtZoom: 9, chunkedLoading: true, chunkInterval: 500 });
    cluster.addLayer(geometry).addTo(map);
    const limits = document.getElementById('limits');
    const current = new URL(location.href);
    limits.value = current.searchParams.get('limit') || limits.options[0].value;
    limits.addEventListener('change', () => {
      current.searchParams.set('limit', limits.value);
      location.href = current.href;
    });
  } else {
    geometry = L.geoJSON(data.feature);
  }
  if (!data.features) geometry.addTo(map);
  const bounds = geometry.getBounds();
  if (bounds.isValid()) map.fitBounds(bounds, { maxZoom: data.bbox ? 10 : 15 });
  else map.setView([0, 0], 1);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 18,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
  }).addTo(map);
})();
