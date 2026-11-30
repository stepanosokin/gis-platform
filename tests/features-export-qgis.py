"""Measure one export by QGIS through the public OGC API Features endpoint."""

import json
import os
import re
from contextlib import contextmanager
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock, Thread
from time import perf_counter
from urllib.parse import parse_qs, urlsplit

from qgis.core import Qgis, QgsApplication, QgsDataSourceUri, QgsNetworkAccessManager, QgsSettings, QgsVectorLayer


@contextmanager
def observe_pages(gateway, collection):
    """Forward the original HTTP requests and record page counts without saving their data."""
    origin = urlsplit(gateway)
    assert origin.scheme == "http" and origin.hostname == "localhost" and origin.port
    items_path = f"/pygeoapi/features/collections/{collection}/items"
    observations = {"started": None, "pages": [], "errors": [], "ids": set(), "requests": 0}
    lock = Lock()

    class GatewayProxy(BaseHTTPRequestHandler):
        def do_GET(self):
            request = urlsplit(self.path)
            if (request.scheme, request.netloc) != (origin.scheme, origin.netloc):
                self.send_error(403)
                return
            with lock:
                observations["requests"] += 1
            upstream = HTTPConnection("127.0.0.1", origin.port, timeout=40)
            try:
                path = request.path + ("?" + request.query if request.query else "")
                headers = {name: self.headers[name] for name in ("Accept", "Accept-Language") if name in self.headers}
                headers["Host"] = origin.netloc
                upstream.request("GET", path, headers=headers)
                response = upstream.getresponse()
                body = response.read()
                self.send_response(response.status)
                for name in ("Content-Type", "Content-Encoding", "Link", "Location", "Cache-Control"):
                    value = response.getheader(name)
                    if value is not None:
                        self.send_header(name, value)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                elapsed = (perf_counter() - observations["started"]) * 1000 if observations["started"] else None
                if elapsed is not None and request.path == items_path:
                    if response.status != 200:
                        raise ValueError(f"Items request failed with HTTP {response.status}")
                    page = json.loads(body)
                    ids = [feature["id"] for feature in page["features"]]
                    limit = parse_qs(request.query).get("limit", [None])[0]
                    with lock:
                        if len(set(ids)) != len(ids) or not observations["ids"].isdisjoint(ids):
                            raise ValueError("Duplicate IDs in the pages received by QGIS")
                        observations["ids"].update(ids)
                        observations["pages"].append(
                            {"objects": len(ids), "utf8_bytes": len(body), "received_ms": elapsed,
                             "requested_limit": int(limit) if limit is not None else None}
                        )
            except (OSError, KeyError, ValueError) as error:
                observations["errors"].append(type(error).__name__)
                raise
            finally:
                upstream.close()

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), GatewayProxy) as proxy:
        proxy.daemon_threads = False
        thread = Thread(target=proxy.serve_forever, daemon=True)
        thread.start()
        try:
            yield proxy.server_address[1], observations
        finally:
            proxy.shutdown()
            thread.join()


def export():
    gateway = os.environ["GIS_TEST_PUBLIC_URL"]
    collection = os.environ["GIS_TEST_EXPORT_COLLECTION"]
    page_size = int(os.environ["GIS_TEST_EXPORT_PAGE_SIZE"])
    total = int(os.environ["GIS_TEST_EXPORT_COUNT"])
    profile = os.environ["QGIS_CUSTOM_CONFIG_PATH"]
    app = QgsApplication([], False, profile)
    app.setPrefixPath(os.environ.get("QGIS_PREFIX_PATH", app.prefixPath()), True)
    app.initQgis()

    with observe_pages(gateway, collection) as (port, observations):
        settings = QgsSettings()
        settings.setValue("proxy/proxyEnabled", True)
        settings.setValue("proxy/proxyType", "HttpProxy")
        settings.setValue("proxy/proxyHost", "127.0.0.1")
        settings.setValue("proxy/proxyPort", str(port))
        settings.sync()
        QgsNetworkAccessManager.instance().setupDefaultProxyAndCache()
        uri = QgsDataSourceUri()
        uri.setParam("url", gateway + "/pygeoapi/features")
        uri.setParam("typename", collection)
        uri.setParam("pageSize", str(page_size))
        uri.setParam("hideDownloadProgressDialog", "1")
        layer = QgsVectorLayer(uri.uri(), collection, "oapif")
        if not layer.isValid():
            raise RuntimeError("QGIS could not open the OGC API Features collection")
        expected_geometry = Qgis.GeometryType.Point if collection == "points" else Qgis.GeometryType.Polygon
        if layer.geometryType() != expected_geometry:
            raise AssertionError("QGIS opened an unexpected geometry type")
        if observations["requests"] == 0:
            raise RuntimeError("The isolated QGIS client bypassed the measurement proxy")

        seen = set()
        pattern = re.compile(re.escape(collection) + r"-(\d{6})")
        observations["started"] = perf_counter()
        for feature in layer.getFeatures():
            identity = str(feature["source_id"])
            match = pattern.fullmatch(identity)
            if not match or not 1 <= int(match[1]) <= total or identity in seen or not feature.hasGeometry():
                raise AssertionError("QGIS exported an unexpected or duplicate ID, or omitted its geometry")
            seen.add(identity)
        finished_ms = (perf_counter() - observations["started"]) * 1000
        del layer
        app.exitQgis()

    if observations["errors"]:
        raise AssertionError(f"Could not measure the QGIS HTTP response: {observations['errors'][0]}")
    pages = sorted(observations["pages"], key=lambda page: page["received_ms"])
    if len(seen) != total or observations["ids"] != seen:
        raise AssertionError(f"QGIS exported {len(seen)} IDs and measured {len(pages)} pages, expected {total} objects")
    return {
        "client": "QGIS OGC API Features",
        "client_version": Qgis.QGIS_VERSION,
        "objects": len(seen),
        "first_page_ms": pages[0]["received_ms"],
        "total_ms": finished_ms,
        "pages": pages,
    }


report = export()
Path(os.environ["GIS_TEST_EXPORT_QGIS_RESULT"]).write_text(json.dumps(report), encoding="utf-8")
