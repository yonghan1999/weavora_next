"""No installed service, DNS or public network required. Optional real coturn on loopback."""
import base64
import hashlib
import hmac
import os
from pathlib import Path
import re
import secrets
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest

TOOL = Path(__file__).resolve().parents[1] / "turn_config.py"
TURN = os.getenv("TURN_SERVER")


class TurnConfig(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.out = self.root / "relay"
        self.args = ("create", self.out, "--public-ip", "8.8.8.8", "--host", "relay.example.org")

    def tool(self, *args, success=True):
        result = subprocess.run([sys.executable, "-I", TOOL, *args], cwd=self.root, capture_output=True)
        logs = result.stdout + result.stderr
        self.assertEqual(result.returncode == 0, success)
        self.assertIsNone(re.search(rb"[0-9a-f]{64}", logs), "secret in diagnostics")
        self.assertNotIn(b"Traceback", logs)

    def test_private_pair_and_explicitly_shared_secret(self):
        self.tool(*self.args, "--listen-ip", "10.1.2.3", "--deny", "9.0.0.0/8",
                  "--cert", "/etc/cert.pem", "--key", "/etc/key.pem")
        self.tool("check", self.out)
        self.assertEqual(self.out.stat().st_mode & 0o777, 0o700)
        for path in self.out.iterdir():
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        conf = (self.out / "turnserver.conf").read_text()
        for line in ("external-ip=8.8.8.8/10.1.2.3", "no-cli", "no-stun", "no-tcp-relay",
                     "no-dtls", "no-tlsv1", "no-tlsv1_1", "no-multicast-peers", "use-auth-secret",
                     "denied-peer-ip=9.0.0.0-9.255.255.255", "denied-peer-ip=127.0.0.0-127.255.255.255",
                     "denied-peer-ip=169.254.0.0-169.254.255.255", "user-quota=24", "total-quota=160",
                     "max-bps=1000000", "bps-capacity=10000000", "tls-listening-port=5349"):
            self.assertTrue(line in conf.splitlines(), line)
        env = self.out / "turn.env"
        secret = env.read_text().splitlines()[1]
        self.assertTrue("static-auth-secret=" + secret.split("=")[1] in conf.splitlines())
        self.assertTrue("turns:relay.example.org:5349?transport=tcp" in env.read_text().splitlines()[0])
        for share in (False, True):
            other = self.root / str(share)
            args = ["--share", env] if share else []
            self.tool("create", other, "--public-ip", "1.1.1.1", *args)
            self.assertEqual(secret == (other / "turn.env").read_text().splitlines()[1], share)
            self.assertTrue("no-tls" in (other / "turnserver.conf").read_text().splitlines())
        self.tool(*self.args, success=False)
        self.assertTrue((self.out / "turnserver.conf").read_text() == conf)

    def test_fail_closed(self):
        for extra in (
            ("--host", "relay.example.org\nno-auth"), ("--host", "127.0.0.1"), ("--public-ip", "10.2.3.4"),
            ("--listen-ip", "127.0.0.1"), ("--listen-ip", "0.0.0.0"), ("--public-ip", "224.0.0.2"),
            ("--port", "49165"), ("--max-port", "49166"), ("--user-quota", "0"), ("--deny", "0.0.0.0/0"),
            ("--cert", "/tmp/f.pem"), ("--max-bps", "0"), ("--bps-capacity", "100"),
            ("--cert", "/tmp/f\nno-auth"), ("--deny", "9.0.0.0-10.0.0.0"),
        ):
            self.tool(*self.args, *extra, success=False)
            self.assertFalse(self.out.exists())
        self.tool(*self.args)
        env, conf = self.out / "turn.env", self.out / "turnserver.conf"
        env.chmod(0o644)
        self.tool("check", self.out, success=False)
        env.chmod(0o600)
        with conf.open("a") as handle:
            handle.write("no-auth\n")
        self.tool("check", self.out, success=False)
        conf.unlink()
        conf.symlink_to(env)
        self.tool("check", self.out, success=False)

    @unittest.skipUnless(TURN, "Set TURN_SERVER to a coturn executable")
    def test_local_turn_authentication_and_peer_policy(self):
        # Use a private copy for loopback. Production generation never allows that binding.
        with socket.socket() as free:
            free.bind(("127.0.0.1", 0))
            port = free.getsockname()[1]
        low = 34000 if port > 35000 else 38000
        self.tool(*self.args, "--port", str(port), "--min-port", str(low), "--max-port", str(low + 199),
                  "--deny", "9.0.0.0/8")
        conf = self.out / "turnserver.conf"
        conf.write_text(conf.read_text().replace("-ip=8.8.8.8\n", "-ip=127.0.0.1\n"))
        secret = (self.out / "turn.env").read_text().splitlines()[1].split("=")[1]
        with subprocess.Popen([TURN, "-c", conf, "--pidfile="], cwd=self.root, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL) as process:
            try:
                for _ in range(100):
                    if process.poll() is not None:
                        self.fail("coturn startup failed")
                    with socket.socket() as probe:
                        if probe.connect_ex(("127.0.0.1", port)) == 0:
                            break
                    time.sleep(0.03)
                else:
                    self.fail("coturn timeout")
                for ttl, signing_key in [(-60, secret), (600, secrets.token_hex(32)), (600, secret)]:
                    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as conn:
                        conn.connect(("127.0.0.1", port))
                        conn.settimeout(3)
                        self.check_permissions(conn, signing_key, ttl, ttl > 0 and signing_key == secret)
            finally:
                process.terminate()
                process.wait(5)

    def check_permissions(self, conn, secret, ttl, authorized):
        # RFC 8489 long-term challenge, then TURN Allocate and CreatePermission.
        # No media, Send indications or traffic to the requested peers.
        cookie = 0x2112A442

        def item(kind, data):
            return struct.pack("!HH", kind, len(data)) + data + b"\x00" * (-len(data) % 4)

        def exchange(kind, data, key=None):
            txid = secrets.token_bytes(12)
            header = struct.pack("!HHI", kind, len(data) + (24 if key else 0), cookie) + txid
            if key:
                data += item(8, hmac.digest(key, header + data, "sha1"))
            conn.send(header + data)
            response = conn.recv(4096)
            self.assertEqual(txid, response[8:20])
            attrs, pos = {}, 20
            while pos < len(response):
                tag, size = struct.unpack_from("!HH", response, pos)
                attrs[tag] = response[pos + 4:pos + 4 + size]
                pos += 4 + size + (-size % 4)
            return attrs

        transport = item(0x19, b"\x11\0\0\0")
        challenge = exchange(3, transport)
        self.assertEqual(challenge[9][2:4], b"\x04\x01")
        name = f"{int(time.time()) + ttl}:test".encode()
        password = base64.b64encode(hmac.digest(secret.encode(), name, "sha1"))
        key = hashlib.md5(name + b":" + challenge[20] + b":" + password).digest()
        auth = item(6, name) + item(20, challenge[20]) + item(21, challenge[21])
        allocation = exchange(3, auth + transport, key)
        if not authorized:
            self.assertEqual(allocation[9][2:4], b"\x04\x01")
            return
        self.assertTrue(0x16 in allocation)
        for ip in ("127.0.0.1", "10.1.2.3", "169.254.169.254", "9.1.2.3", "224.1.2.3"):
            address = int.from_bytes(socket.inet_aton(ip), "big") ^ cookie
            peer = item(0x12, struct.pack("!HHI", 1, 1234 ^ (cookie >> 16), address))
            response = exchange(8, auth + peer, key)
            self.assertEqual(response[9][2:4], b"\x04\x03", ip)


if __name__ == "__main__":
    unittest.main()
