"""Optional loopback integration for the host Nginx WS and WSS includes."""

import base64
from contextlib import closing, ExitStack
import http.client
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_health import DOMAIN, issue_certs
from installer import containers


LOCAL = "127.0.0.1"
# The public IP is only a Host header and directory entry. Always dial LOCAL.
HOST = "101.42.1.164"
PUBLIC = f"ws://{HOST}/ws"
ALIAS = f"wss://{DOMAIN}/ws"
NGINX = os.getenv("NGINX")
SIGNAL = os.getenv("WEAVORA_SIGNAL_BIN")


class NginxTest(unittest.TestCase):
    nginx = NGINX

    def setUp(self):
        if not self.nginx or not SIGNAL:
            self.skipTest("set NGINX and WEAVORA_SIGNAL_BIN for local proxy tests")

    def start(self, args, port, env=None):
        proc = subprocess.Popen(args, cwd=self.root, env=env)
        self.addCleanup(proc.wait, timeout=5)
        self.addCleanup(proc.terminate)
        for _ in range(100):
            self.assertIsNone(proc.poll(), f"{args[0]} exited during startup")
            try:
                with socket.create_connection((LOCAL, port), timeout=1):
                    return
            except ConnectionRefusedError:
                time.sleep(0.03)
        self.fail(f"{args[0]} did not start")

    def start_backend(self, center, addr):
        args = [Path(SIGNAL).resolve(), "-listen", addr, "-trusted-proxy", LOCAL]
        if center:
            args.extend(["-registry", "registry", "-public", PUBLIC, "-alias", ALIAS])
        self.start(args, int(addr.rsplit(":", 1)[1]))

    def launch(self, center):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        issue_certs(self.root)
        self.tls = ssl.create_default_context(cafile=self.root / "ca.pem")
        with ExitStack() as stack:
            sockets = [stack.enter_context(socket.socket()) for _ in range(3)]
            for sock in sockets:
                sock.bind((LOCAL, 0))
            backend, self.http, self.https = [sock.getsockname()[1] for sock in sockets]

        addr = f"{LOCAL}:{backend}"
        self.start_backend(center, addr)
        for insecure, scheme in [(True, "ws"), (False, "wss")]:
            snippet = containers.snippet(center, insecure).replace("127.0.0.1:8765", addr)
            (self.root / f"nginx-{scheme}.conf").write_text(snippet)
        config = self.root / "nginx.conf"
        config.write_text(f"""pid nginx.pid;
error_log stderr;
master_process off;
daemon off;
events {{}}
http {{
    access_log off;
    client_body_temp_path body;
    proxy_temp_path proxy;
    fastcgi_temp_path fastcgi;
    scgi_temp_path scgi;
    uwsgi_temp_path uwsgi;
    server {{
        listen {LOCAL}:{self.http};
        server_name {HOST};
        location / {{ return 200 'Original site'; }}
        include nginx-ws.conf;
    }}
    server {{
        listen {LOCAL}:{self.https} ssl;
        server_name {DOMAIN};
        ssl_certificate server.pem;
        ssl_certificate_key server.key;
        location / {{ return 200 'Original site'; }}
        include nginx-wss.conf;
    }}
}}
""")
        cmd = [Path(self.nginx).resolve(), "-p", str(self.root) + "/", "-c", config, "-e", "stderr"]
        # Nginx itself interprets $NGINX as a list of inherited sockets.
        env = os.environ.copy()
        env.pop("NGINX", None)
        subprocess.run([*cmd, "-t"], cwd=self.root, check=True, env=env)
        self.start(cmd, self.https, env)

    def request(self, port, path, status, *, upgrade=False, post=None, token=None):
        headers = {"Host": DOMAIN if port == self.https else HOST, "X-Forwarded-For": "forged, chain"}
        if upgrade:
            headers.update({"Upgrade": "websocket", "Connection": "Upgrade",
                            "Sec-WebSocket-Key": base64.b64encode(os.urandom(16)).decode(),
                            "Sec-WebSocket-Version": "13"})
        if post is not None and path.startswith(("/v1/account/", "/v1/rooms/", "/v1/social/")):
            headers["Content-Type"] = "application/json"
        if token:
            headers["Authorization"] = "Bearer " + token
        with closing(http.client.HTTPConnection(LOCAL, port, timeout=3)) as conn:
            if port == self.https:
                conn.connect()
                conn.sock = self.tls.wrap_socket(conn.sock, server_hostname=DOMAIN)
            conn.request("POST" if post is not None else "GET", path, body=post, headers=headers)
            with conn.getresponse() as res:
                self.assertEqual(res.status, status, path)
                if status == 101:
                    self.assertEqual(res.getheader("Upgrade", "").lower(), "websocket")
                return res.read(65536)

    def check_shared_paths(self):
        for port in (self.http, self.https):
            self.request(port, "/healthz", 204)
            self.request(port, "/ws", 101, upgrade=True)
            self.assertEqual(self.request(port, "/original", 200), b"Original site")
        self.assertEqual(self.request(self.http, "/", 200), b"Original site")
        self.assertIn(b"weavora://join", self.request(self.https, "/", 200))

    def test_center_keeps_registration_and_heartbeat_on_https(self):
        self.launch(center=True)
        self.check_shared_paths()
        for port in (self.http, self.https):
            self.request(port, "/numbers", 101, upgrade=True)
            nodes = json.loads(self.request(port, "/v1/nodes", 200))["nodes"]
            self.assertEqual([n["url"] for n in nodes if n["official"]], [PUBLIC, ALIAS])
        for path in ("/v1/register", "/v1/heartbeat"):
            self.assertEqual(self.request(self.http, path, 200, post=""), b"Original site")
        for path in ("/v1/account/me", "/v1/rooms/list", "/v1/social/list"):
            self.assertEqual(self.request(self.http, path, 200, post="{}"), b"Original site")
            self.assertEqual(json.loads(self.request(self.https, path, 401, post="{}"))["error"], "unauthorized")
        for node in ("ws://one.example.test/ws", "wss://two.example.test/ws"):
            apply = self.request(self.https, "/v1/register", 201, post=node)
            self.request(self.https, "/v1/heartbeat", 202, post="", token=json.loads(apply)["token"])

    def test_node_preserves_existing_site_on_center_paths(self):
        self.launch(center=False)
        self.check_shared_paths()
        for port in (self.http, self.https):
            for path in ("/numbers", "/v1/nodes", "/v1/register", "/v1/heartbeat",
                         "/v1/account/me", "/v1/rooms/list", "/v1/social/list"):
                self.assertEqual(self.request(port, path, 200), b"Original site")


if __name__ == "__main__":
    unittest.main()
