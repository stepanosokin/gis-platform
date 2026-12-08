"""Select a protocol for the native pygeoapi request using the gateway route."""

import json
import os
from copy import deepcopy
from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryDirectory

from flask import has_request_context, request
from pygeoapi import flask_app, l10n
from pygeoapi.api import API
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
instance_templates = None
if instance_url:
    # Keep upstream templates in the image intact and extend their base under a distinct name.
    instance_templates = TemporaryDirectory(prefix='gis-pygeoapi-templates-')
    templates = Path(instance_templates.name)
    adapter = Path(__file__).parent
    (templates / 'gis_upstream_base.html').symlink_to(Path(TEMPLATESDIR) / '_base.html')
    copyfile(adapter / 'gis_pygeoapi_base.html', templates / '_base.html')
    copyfile(adapter / 'gis_pygeoapi_instance.html', templates / 'gis_pygeoapi_instance.html')

profiles = json.loads(os.environ['GIS_PYGEOAPI_PROTOCOLS'])
templates_path = instance_templates.name if instance_templates else None
apis = {protocol: protocol_api(protocol, profile, templates_path) for protocol, profile in profiles.items()}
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

if instance_url:
    @APP.get('/_gis_instance_home')
    def instance_page():
        protocols = [{'name': profile['name'], 'url': profile['url']} for profile in profiles.values()]
        return render_j2_template(
            default_api.config, {'path': templates_path}, 'gis_pygeoapi_instance.html',
            {'url': instance_url, 'protocols': protocols}, default_api.default_locale,
        )
