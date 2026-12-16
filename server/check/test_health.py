"""Exercise the installer probes with real HTTP and verified TLS on loopback."""

from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import socket
from socketserver import TCPServer
import ssl
import subprocess
import sys
import tempfile
from threading import Thread
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from installer import manage


DOMAIN = "signal.example.test"
IP = "192.0.2.8"
IP6 = "2001:db8::8"


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.requests.append((self.headers["Host"], self.path))
        if self.path == "/healthz":
            self.send_response(self.server.health_status)
            self.end_headers()
        elif self.path == "/v1/nodes" and self.server.nodes is not None:
            body = json.dumps({"nodes": self.server.nodes}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_error(404)


def issue_certs(root):
    def openssl(*args):
        subprocess.run(["openssl", *args], cwd=root, check=True, capture_output=True)

    req = ["req", "-new", "-nodes", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"]
    openssl(*req, "-x509", "-days", "1", "-subj", "/CN=Health test CA",
            "-addext", "basicConstraints=critical,CA:TRUE",
            "-addext", "keyUsage=critical,keyCertSign,cRLSign",
            "-addext", "subjectKeyIdentifier=hash", "-keyout", "ca.key", "-out", "ca.pem")
    openssl(*req, "-subj", f"/CN={DOMAIN}", "-keyout", "server.key", "-out", "server.csr")
    (root / "ext").write_text("basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n"
                              "authorityKeyIdentifier=keyid:always\n"
                              f"subjectAltName=DNS:{DOMAIN},IP:{IP},IP:{IP6}\n")
    openssl("x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key",
            "-CAcreateserial", "-days", "1", "-extfile", "ext", "-out", "server.pem")


class HealthTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        root = Path(tmp.name)

        issue_certs(root)
        cls.tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        cls.tls.load_cert_chain(root / "server.pem", root / "server.key")
        cls.trust = {"SSL_CERT_FILE": str(root / "ca.pem"), "SSL_CERT_DIR": str(root / "empty")}

    def start_server(self, context=None):
        server = TCPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        if context:
            server.socket = context.wrap_socket(server.socket, server_side=True)
        server.requests = []
        server.health_status = 204
        server.nodes = None
        worker = Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(server.shutdown)
        return server

    def setUp(self):
        self.local = self.start_server()
        self.http = self.start_server()
        self.proxy = self.start_server(self.tls)
        targets = {("127.0.0.1", 8765): self.local, ("127.0.0.1", 443): self.proxy,
                   ("127.0.0.1", 80): self.http}
        connect = socket.create_connection

        def loopback(address, *args, **kwargs):
            self.assertIn(address, targets, "health probe attempted a non-loopback destination")
            return connect(targets[address].server_address, *args, **kwargs)

        self.enterContext(patch.object(socket, "create_connection", loopback))
        self.enterContext(patch.dict(os.environ, self.trust))

    def test_center_checks_local_tls_and_official_directory(self):
        for host, authority in [(DOMAIN, DOMAIN), (IP, IP), (IP6, f"[{IP6}]")]:
            with self.subTest(host=host):
                self.proxy.nodes = [{"url": f"wss://{authority}/ws", "name": authority, "official": True}]
                manage.health({"role": "center", "host": host})
                self.assertEqual(self.local.requests, [("127.0.0.1:8765", "/healthz")])
                self.assertEqual(self.proxy.requests, [(authority, "/healthz"), (authority, "/v1/nodes")])
                self.local.requests.clear()
                self.proxy.requests.clear()

    def test_node_skips_directory(self):
        manage.health({"role": "node", "host": DOMAIN})
        self.assertEqual(self.proxy.requests, [(DOMAIN, "/healthz")])

    def test_nginx_install_backend_then_status_http_checks_both_directory_entries(self):
        cfg = {"project": "demo", "role": "center", "proxy": "host-nginx", "host": IP,
               "insecure": True, "alias": f"wss://{DOMAIN}/ws"}
        self.local.nodes = self.http.nodes = [
            {"url": f"ws://{IP}/ws", "official": True}, {"url": cfg["alias"], "official": True}]
        manage.health(cfg)
        self.assertEqual(self.local.requests, [("127.0.0.1:8765", "/healthz"), ("127.0.0.1:8765", "/v1/nodes")])
        self.assertEqual(self.http.requests, [])
        manage.health(cfg, proxy=True)
        self.assertEqual(self.http.requests, [(IP, "/healthz"), (IP, "/v1/nodes")])
        self.assertEqual(self.proxy.requests, [])
        self.http.nodes = self.local.nodes[:1]
        with self.assertRaisesRegex(RuntimeError, "中心目录"):
            manage.health(cfg, proxy=True)

    def test_nginx_default_requires_verified_https_and_never_falls_back(self):
        cfg = {"project": "demo", "role": "node", "proxy": "host-nginx", "host": IP6}
        manage.health(cfg, proxy=True)
        self.assertEqual(self.proxy.requests, [(f"[{IP6}]", "/healthz")])
        with self.assertRaises(RuntimeError) as err:
            manage.health(dict(cfg, host="other.example.test"), proxy=True)
        self.assertIsInstance(err.exception.__cause__, ssl.SSLCertVerificationError)
        self.assertFalse(self.http.requests)

    def test_nginx_preflight_only_checks_rust_loopback(self):
        with patch.object(socket, "socket") as create:
            manage.check_ports(docker=True, nginx=True)
        create.assert_called_once_with(socket.AF_INET)
        create.return_value.__enter__.return_value.bind.assert_called_once_with(("127.0.0.1", 8765))

    def test_center_rejects_empty_unofficial_or_mismatched_directory(self):
        official = {"url": f"wss://{DOMAIN}/ws", "name": DOMAIN, "official": True}
        for nodes in ([], [dict(official, official=False)], [dict(official, url=f"wss://{IP}/ws")]):
            with self.subTest(nodes=nodes):
                self.proxy.nodes = nodes
                with self.assertRaises(RuntimeError):
                    manage.health({"role": "center", "host": DOMAIN})
                self.assertEqual(self.proxy.requests[-1], (DOMAIN, "/v1/nodes"))

    def test_both_health_endpoints_require_204(self):
        for server in (self.local, self.proxy):
            with self.subTest(server=server):
                server.health_status = 200
                with self.assertRaises(RuntimeError):
                    manage.health({"role": "node", "host": DOMAIN})
                server.health_status = 204

    def test_tls_requires_trusted_issuer_and_matching_host(self):
        for host, trust in [(DOMAIN, {"SSL_CERT_FILE": os.devnull}), ("other.example.test", {})]:
            with self.subTest(host=host), patch.dict(os.environ, trust):
                with self.assertRaises(RuntimeError) as exc:
                    manage.health({"role": "node", "host": host})
                self.assertIsInstance(exc.exception.__cause__, ssl.SSLCertVerificationError)
                self.assertEqual(self.proxy.requests, [])


if __name__ == "__main__":
    unittest.main()
