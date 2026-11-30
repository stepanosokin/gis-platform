from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


class MapsFixture(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urlsplit(self.path)
        if url.path == "/collections/control":
            content = (
                b'{"links":[{"rel":"https://www.opengis.net/def/rel/ogc/1.0/map",'
                b'"href":"/maps/collections/control/map?f=png","type":"image/png"}]}'
            )
            media_type = "application/json"
        elif url.path == "/collections/control/map":
            width = parse_qs(url.query).get("width")
            source = "map-above.png" if width == ["33"] else "map-exact.png"
            content = Path("/results", source).read_bytes()
            if width == ["34"]:
                content = content[:8]
            media_type = "image/png"
        else:
            self.send_error(404)
            return

        self.send_response(200)
        self.send_header("Content-Type", media_type)
        self.send_header("Content-Length", str(len(content)))
        if media_type == "image/png":
            self.send_header("Content-Bbox", "10.5,20.5,13.5,23.5")
            self.send_header("Content-Crs", "http://www.opengis.net/def/crs/OGC/1.3/CRS84")
        self.end_headers()
        try:
            self.wfile.write(content)
        except (BrokenPipeError, ConnectionResetError):
            # The client can stop reading the original once the inline byte cap is reached.
            pass


ThreadingHTTPServer(("0.0.0.0", 80), MapsFixture).serve_forever()
