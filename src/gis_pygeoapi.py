"""Select a protocol for the native pygeoapi request using the gateway route."""

import json
import os
from copy import deepcopy
from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryDirectory

from flask import abort, has_request_context, request, send_from_directory
from pygeoapi import flask_app, l10n
from pygeoapi.api import API, itemtypes
from pygeoapi.crs import DEFAULT_CRS, crs_transform_feature, get_crs, get_transform_from_crs
from pygeoapi.util import TEMPLATESDIR, render_j2_template
from werkzeug.local import LocalProxy


def protocol_api(protocol, profile, templates_path):
    config = deepcopy(flask_app.CONFIG)
    config['server']['url'] = profile['url']
    if templates_path:
        config['server']['templates'] = {'path': templates_path}
    config['resources'] = {name: config['resources'][name] for name in profile['collections']}
    metadata = config['metadata']
    metadata['identification'].update(
        title=f"GIS Platform {profile['name']}", description=f"OGC API {profile['name']} collections",
        keywords=[protocol, 'geospatial'], url=profile['url'], terms_of_service=profile['url'],
    )
    for section in ('license', 'provider', 'contact'):
        metadata[section]['url'] = profile['url']
    return API(config, flask_app.OPENAPI, flask_app.ASYNCAPI)


instance_url = os.environ.get('GIS_PYGEOAPI_INSTANCE_URL')
profiles = json.loads(os.environ['GIS_PYGEOAPI_PROTOCOLS'])
instance_templates = None
features_templates = None
if instance_url:
    # Keep upstream templates in the image intact and extend their base under a distinct name.
    instance_templates = TemporaryDirectory(prefix='gis-pygeoapi-templates-')
    templates = Path(instance_templates.name)
    adapter = Path(__file__).parent
    (templates / 'gis_upstream_base.html').symlink_to(Path(TEMPLATESDIR) / '_base.html')
    copyfile(adapter / 'gis_pygeoapi_base.html', templates / '_base.html')
    copyfile(adapter / 'gis_pygeoapi_instance.html', templates / 'gis_pygeoapi_instance.html')

    map_files = adapter / 'pygeoapi-features-map'
    if 'features' in profiles and map_files.is_dir():
        features_templates = templates / 'features'
        features_templates.mkdir()
        for name in ('_base.html', 'gis_upstream_base.html'):
            (features_templates / name).symlink_to(templates / name)
        (features_templates / 'gis_features_map_assets.html').symlink_to(map_files / 'assets.html')
        for name, upstream in (
            ('collection', 'collections/collection.html'),
            ('items', 'collections/items/index.html'),
            ('item', 'collections/items/item.html'),
        ):
            target = features_templates / upstream
            target.parent.mkdir(parents=True, exist_ok=True)
            target.symlink_to(map_files / f'{name}.html')
            (features_templates / f'gis_upstream_feature_{name}.html').symlink_to(Path(TEMPLATESDIR) / upstream)

templates_path = instance_templates.name if instance_templates else None
apis = {
    protocol: protocol_api(protocol, profile, str(features_templates)
                           if protocol == 'features' and features_templates else templates_path)
    for protocol, profile in profiles.items()
}
default_api = flask_app.api_


def request_protocol():
    protocol = request.headers.get('X-GIS-Protocol') if has_request_context() else None
    return protocol if protocol in apis else None


# pygeoapi 0.24 caches translated configuration by locale within a process.
# Keep one cache per configuration so HTML uses the requested profile's URLs and metadata.
if hasattr(l10n, '_cfg_cache'):
    locale_caches = {protocol: {} for protocol in apis}
    locale_caches[None] = {}
    l10n._cfg_cache = LocalProxy(lambda: locale_caches[request_protocol()])

flask_app.api_ = LocalProxy(lambda: apis.get(request_protocol(), default_api))
APP = flask_app.APP

if features_templates:
    def render_feature_items(config, tpl_config, template, data, locale_=None):
        # Leaflet takes CRS84 coordinates even when pygeoapi renders another output CRS.
        if tpl_config.get('path') == str(features_templates) and template in (
            'collections/items/index.html', 'collections/items/item.html',
        ):
            crs = request.args.get('crs') or DEFAULT_CRS
            transform = None if crs == DEFAULT_CRS else get_transform_from_crs(get_crs(crs), get_crs(DEFAULT_CRS))

            def map_feature(feature):
                result = {
                    'type': 'Feature', 'id': str(feature['id']),
                    'geometry': feature.get('geometry'), 'properties': {},
                }
                if transform:
                    crs_transform_feature(result, transform)
                return result

            if template == 'collections/items/index.html':
                map_data = {
                    'itemsPath': data['items_path'],
                    'features': [{
                        'geojson': map_feature(feature),
                        'label': str(feature['properties'].get(data.get('title_field'), feature['id'])),
                    } for feature in data['features']],
                }
            else:
                map_data = {'feature': map_feature(data)}
            data = {**data, 'gis_features_map': map_data}
        return render_j2_template(config, tpl_config, template, data, locale_)

    itemtypes.render_j2_template = render_feature_items

    @APP.get('/static/gis-features-map/<path:asset>')
    def features_map_asset(asset):
        if request_protocol() != 'features':
            abort(404)
        return send_from_directory(map_files / 'static', asset)

if instance_url:
    @APP.get('/_gis_instance_home')
    def instance_page():
        protocols = [{'name': profile['name'], 'url': profile['url']} for profile in profiles.values()]
        return render_j2_template(
            default_api.config, {'path': templates_path}, 'gis_pygeoapi_instance.html',
            {'url': instance_url, 'protocols': protocols}, default_api.default_locale,
        )
