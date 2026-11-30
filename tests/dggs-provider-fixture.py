"""Serve fixed DGGS page bytes for the MCP size-limit check."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from shutil import copyfileobj
from urllib.parse import urlsplit


PAYLOAD = Path("/result.json")


class DGGSFixture(BaseHTTPRequestHandler):
    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/dggs/docs":
            self.send_response(200)
            self.end_headers()
            return
        if path != "/dggs/collections/sparse/dggs/h3/zones":
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/geo+json")
        self.send_header("Content-Length", str(PAYLOAD.stat().st_size))
        self.end_headers()
        try:
            with PAYLOAD.open("rb") as source:
                copyfileobj(source, self.wfile)
        except (BrokenPipeError, ConnectionResetError):
            # MCP stops reading on reaching its byte limit.
            pass


ThreadingHTTPServer(("0.0.0.0", 8000), DGGSFixture).serve_forever()
