"""Exercise central account HTTP routes with simulated local mail only."""
import argparse
import base64
import hashlib
import hmac
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, closing
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import tempfile
from threading import Barrier
import unittest

ORIGIN = "http://127.0.0.1:38261"
PROXY = {"X-Forwarded-For": "192.0.2.5", "X-Forwarded-Proto": "https"}
# Addresses below are request metadata. All sockets use loopback.
TEST_AUTHORITY = "8.8.8.8:18080"
TEST_CENTER = f"ws://{TEST_AUTHORITY}/ws"
TEST_CONFIG = f"WEAVORA_IP_TEST_CENTER={TEST_CENTER}\n"
TEST_PROXY = {**PROXY, "Host": TEST_AUTHORITY, "X-Forwarded-Proto": "http"}


class Accounts(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.state = self.root / "database"
        self.password = secrets.token_urlsafe(24)

    @contextmanager
    def server(self, *, center=True, test=False, config=None, turn=None, public="wss://api.weavora.test/ws",
               alias=None):
        args = [self.binary, "-listen", "127.0.0.1:0"]
        if center:
            args.extend(["-registry", self.state, "-public", public])
            if alias:
                args.extend(["-alias", alias])
        env = {k: v for k, v in os.environ.items() if not k.startswith("WEAVORA_")}
        if test:
            env["WEAVORA_ACCOUNT_TEST"] = "1"
            if turn:
                env["WEAVORA_TURN_URLS"], env["WEAVORA_TURN_SECRET"] = turn
        else:
            args.extend(["-trusted-proxy", "127.0.0.1"])
        if config is not None:
            file = self.root / "accounts.env"
            file.write_text(config)
            file.chmod(0o600)
            env["WEAVORA_ACCOUNT_FILE"] = str(file)
        with subprocess.Popen(args, cwd=self.root, env=env, stderr=subprocess.PIPE) as process:
            try:
                first = process.stderr.readline()
                self.assertTrue(first.startswith(b"weavora-signald 127.0.0.1:"), "server startup failed")
                self.port = int(first.split()[1].split(b":")[-1])
                yield process
            finally:
                process.terminate()
                process.wait(timeout=5)

    def call(self, path, body=None, token=None, *, status=200, headers=None, method="POST"):
        fields = {"Content-Type": "application/json", "Origin": ORIGIN}
        if token:
            fields["Authorization"] = "Bearer " + token
        fields.update(headers or {})
        with closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)) as conn:
            conn.request(method, "/v1/" + path, json.dumps(body or {}), fields)
            with conn.getresponse() as response:
                self.assertIn(response.status, status if isinstance(status, tuple) else (status,), path)
                if response.status == 404:
                    return
                if method == "OPTIONS":
                    self.assertEqual(response.getheader("Access-Control-Allow-Origin"), fields["Origin"])
                    self.assertIn("Authorization", response.getheader("Access-Control-Allow-Headers"))
                    return
                self.assertEqual(response.getheader("Cache-Control"), "no-store")
                return json.load(response)

    def code(self, address, purpose):
        self.call("account/code", {"email": address, "purpose": purpose})
        inbox = self.state / "test-mail.jsonl"
        self.assertEqual(inbox.stat().st_mode & 0o777, 0o600)
        message = json.loads(inbox.read_text().splitlines()[-1])
        self.assertEqual(message["email"], address)
        self.assertEqual(message["purpose"], purpose)
        return message["code"]

    def register(self, address):
        return self.call("account/register", {
            "email": address, "code": self.code(address, "register"),
            "password": self.password, "device": "PC", "name": "游戏玩家",
        })

    def login(self, address):
        return self.call("account/login", {"email": address, "password": self.password, "device": "PC"})

    def test_password_sign_in_never_sends_mail_and_reset_revokes_other_devices(self):
        email = "player@example.test"
        login = {"email": email, "password": self.password}
        new = secrets.token_urlsafe(24)
        with self.server(test=True):
            self.assertEqual(self.call("account/code", {"email": email, "purpose": "login"},
                                       status=400)["error"], "invalid_request")
            self.assertEqual(self.call("account/login", login, status=400)["error"], "invalid_credentials")
            self.assertEqual((self.state / "test-mail.jsonl").stat().st_size, 0)
            code = self.code(email, "register")
            payload = dict(login, code=code, remember=True)
            self.assertEqual(self.call("account/login", payload, status=400)["error"], "invalid_request")
            self.assertEqual(self.call("account/reset", payload, status=400)["error"], "invalid_code")
            self.assertEqual(self.call("account/register", dict(payload, password="short"),
                                       status=400)["error"], "invalid_password")
            account = self.call("account/register", payload)
            self.assertEqual(self.call("account/register", payload, status=400)["error"], "invalid_code")
        with self.server(test=True):
            inbox = self.state / "test-mail.jsonl"
            before = inbox.read_bytes()
            self.assertEqual(self.call("account/login", dict(login, password=new),
                                       status=400)["error"], "invalid_credentials")
            other = self.login(email)
            self.assertEqual(other["user"], account["user"])
            self.assertTrue(before == inbox.read_bytes())
            duplicate = dict(login, code=self.code(email, "register"), password=new)
            self.assertEqual(self.call("account/register", duplicate, status=400)["error"], "email_taken")
            reset = dict(duplicate, code=self.code(email, "reset"))
            after = self.call("account/reset", reset)
            self.assertEqual(after["user"], account["user"])
            for session in (account, other):
                self.call("account/me", token=session["token"], status=401)
            self.assertEqual(self.call("account/reset", reset, status=400)["error"], "invalid_code")
            self.assertEqual(self.call("account/login", login, status=400)["error"], "invalid_credentials")
        data = (self.state / "accounts-test.sqlite3").read_bytes()
        self.assertTrue(all(value.encode() not in data for value in (self.password, new)))
        # A production-shaped center with SMTP offline can still sign in existing users.
        (self.state / "accounts-test.sqlite3").rename(self.state / "accounts.sqlite3")
        with self.server():
            self.call("account/code", {"email": email, "purpose": "reset"}, headers=PROXY, status=503)
            returned = self.call("account/login", dict(login, password=new), headers=PROXY)
            self.assertEqual(returned["user"], account["user"])
            current = self.call("account/me", token=after["token"], headers=PROXY)
            self.assertEqual(current["user"], returned["user"])

    def test_existing_account_without_password_keeps_identity_and_rooms_on_first_reset(self):
        email = "original@example.test"
        with self.server(test=True):
            account = self.register(email)
            room = self.call("rooms/create", {"name": "原有房间"}, account["token"])["room"]
        # Simulate an earlier account database that only used email codes.
        with closing(sqlite3.connect(self.state / "accounts-test.sqlite3")) as conn, conn:
            conn.execute("DROP TABLE passwords")
        with self.server(test=True):
            login = {"email": email, "password": self.password}
            self.assertEqual(self.call("account/login", login, status=400)["error"], "invalid_credentials")
            self.assertEqual(self.call("account/register", dict(login, code=self.code(email, "register")),
                                       status=400)["error"], "email_taken")
            reset = self.call("account/reset", dict(login, code=self.code(email, "reset")))
            self.assertEqual(reset["user"], account["user"])
            self.assertEqual(self.call("rooms/list", token=reset["token"])["rooms"][0]["id"], room["id"])
            self.call("account/me", token=account["token"], status=401)
            self.assertEqual(self.login(email)["user"], account["user"])

    def test_restart_keeps_rooms_and_sessions_but_drops_active_leases(self):
        with self.server(test=True):
            self.call("account/code", headers={"Origin": "http://127.0.0.1:5173"}, method="OPTIONS", status=204)
            self.call("account/code", headers=PROXY, status=403)
            owner = self.register("owner@example.test")
            guest = self.register("guest@example.test")
            token = owner["token"]
            self.call("account/profile", {"name": "游戏队长"}, token)
            room = self.call("rooms/create", {"name": "临时测试"}, token)["room"]
            body = {"roomId": room["id"]}
            claim = self.call("rooms/claim", body, token)
            self.assertTrue(claim["hosting"])
            active = dict(body, epoch=claim["epoch"])
            self.call("account/turn", active, guest["token"], status=403)
            self.assertEqual(self.call("account/turn", active, token)["iceServers"], [])
            self.call("social/list", token=token)
        db = self.state / "accounts-test.sqlite3"
        self.assertEqual(db.stat().st_mode & 0o777, 0o600)
        with closing(sqlite3.connect(db)) as conn:
            tables = [row[0] for row in conn.execute("SELECT name FROM sqlite_master")]
            self.assertIn("rooms", tables)
            self.assertTrue({"live_rooms", "entry_proofs", "presence", "whispers"}.isdisjoint(tables))
        data = db.read_bytes()
        self.assertTrue(all(value.encode() not in data for value in [token, claim["lease"]]))
        with self.server(test=True):
            self.assertEqual(self.call("account/me", token=token)["user"]["name"], "游戏队长")
            rooms = self.call("rooms/list", token=token)["rooms"]
            self.assertEqual(rooms[0]["id"], room["id"])
            self.assertFalse(rooms[0]["online"])
            self.call("account/turn", active, token, status=400)
            self.call("account/logout", token=token)
            self.call("account/me", token=token, status=401)

    def test_chat_files_require_a_live_login_and_disappear_on_restart(self):
        data = secrets.token_bytes(22 * 1024)
        meta = dict(name=secrets.token_hex(12) + ".dat", size=len(data), sha256=hashlib.sha256(data).hexdigest())
        with self.server(test=True):
            owner = self.register("chat-owner@example.test")
            guest = self.register("chat-guest@example.test")
            token, peer = owner["token"], guest["token"]
            target = {"userId": guest["user"]["id"]}
            sender = {"userId": owner["user"]["id"]}
            self.call("social/request", target, token)
            self.call("social/accept", sender, peer)
            self.call("social/list", token=peer)
            room = self.call("rooms/create", {"name": "files"}, token)["room"]
            base = {"roomId": room["id"]}
            joined = self.call("rooms/join", self.call("rooms/invite", base, token), peer)
            self.assertEqual(joined, dict(base, ok=True, status="member"))
            reads = {}
            for scope, to, source, action in [("rooms/", base, base, "hall"), ("social/", target, sender, "send")]:
                key = self.call(scope + "prepare", dict(to, **meta), token)["id"]
                part = dict(to, attachmentId=key, offset=0, data=base64.b64encode(data).decode())
                self.call(scope + "upload", part, token)
                read = dict(source, attachmentId=key, offset=0)
                self.call(scope + "download", read, peer, status=400)
                self.call(scope + action, dict(to, text="", attachmentId=key, nonce=secrets.token_hex(16)), token)
                self.call(scope + "download", read, status=401)
                result = self.call(scope + "download", read, peer)
                self.assertTrue(base64.b64decode(result["data"]) == data)
                reads[scope] = read
            self.call("account/logout", token=peer)
            for scope, read in reads.items():
                self.call(scope + "download", read, peer, status=401)
        db = (self.state / "accounts-test.sqlite3").read_bytes()
        self.assertFalse(any(mark in db for mark in (data[:64], meta["name"].encode(), meta["sha256"].encode())))
        with self.server(test=True):
            peer = self.login("chat-guest@example.test")["token"]
            self.assertEqual(self.call("rooms/hall", base, peer)["posts"], [])
            self.assertEqual(self.call("social/inbox", token=peer)["messages"], [])
            for scope, read in reads.items():
                self.assertEqual(self.call(scope + "download", read, peer, status=400)["error"], "attachment_gone")

    def test_player_ids_and_direct_invites_survive_upgrading_and_restarting(self):
        with self.server(test=True):
            owner = self.register("leader@example.test")
            guest = self.register("guest@example.test")
            token, player = owner["token"], guest["token"]
            room = self.call("rooms/create", {"name": "existing"}, token)["room"]
            base = {"roomId": room["id"]}
            old = self.call("rooms/invite", base, token)
        # Simulate the earlier schema with application-only invite hashes.
        with closing(sqlite3.connect(self.state / "accounts-test.sqlite3")) as conn, conn:
            conn.execute("DROP TABLE player_ids")
            conn.execute("UPDATE room_invites SET token_hash=?", (hashlib.sha256(old["invite"].encode()).digest(),))
        with self.server(test=True):
            self.call("rooms/preview", old, player, status=404)
            self.call("rooms/join", old, player, status=404)
            mine = self.call("account/me", token=token)["user"]
            other = self.call("account/me", token=player)["user"]
            self.assertEqual((mine["id"], other["id"]), (owner["user"]["id"], guest["user"]["id"]))
            self.assertRegex(mine["playerId"], r"^[1-9][0-9]{7}$")
            self.assertRegex(other["playerId"], r"^[1-9][0-9]{7}$")
            self.assertNotEqual(mine["playerId"], other["playerId"])
            short = {"userId": other["playerId"]}
            self.call("social/search", short, status=401)
            found = self.call("social/search", short, token)["user"]
            self.assertEqual(found, {k: other[k] for k in ("id", "name", "playerId")})
            self.call("social/request", short, token)
            request = self.call("social/list", token=player)["incoming"][0]
            self.assertEqual(request["playerId"], mine["playerId"])
            self.call("social/accept", {"userId": mine["id"]}, player)
            invite = self.call("rooms/invite", base, token)
            self.assertEqual(self.call("rooms/preview", invite, player), {"name": "existing"})
            self.assertEqual(self.call("rooms/list", {}, player), {"rooms": [], "pending": []})
        with self.server(test=True):
            self.assertEqual(self.call("account/me", token=token)["user"], mine)
            self.assertEqual(self.call("account/me", token=player)["user"], other)
            self.assertEqual(self.call("social/list", token=token)["friends"][0]["playerId"], other["playerId"])
            self.call("rooms/join", invite, status=401)
            for _ in range(2):
                self.assertEqual(self.call("rooms/join", invite, player), dict(base, ok=True, status="member"))
            roster = self.call("rooms/get", base, token)
            self.assertEqual(roster["pending"], [])
            self.assertEqual({u["playerId"] for u in roster["members"]}, {mine["playerId"], other["playerId"]})
            post = self.call("rooms/hall", dict(base, text="hi", nonce=secrets.token_hex(16)), player)
            self.assertEqual(post["posts"][0]["playerId"], other["playerId"])
        with self.server(test=True):
            self.assertEqual(self.call("rooms/get", base, token)["members"], roster["members"])

    def test_old_application_persists_and_withdrawal_cannot_race_an_approval(self):
        def legacy_request(stamp):
            # New invitations never create a pending request. Retain coverage
            # for applications already present in an earlier account database.
            with closing(sqlite3.connect(self.state / "accounts-test.sqlite3")) as conn, conn:
                conn.execute("INSERT INTO room_members(room_id,user_id,status,joined) VALUES(?,?,'pending',?)",
                             (room["id"], target, stamp))

        with self.server(test=True):
            owner = self.register("owner@example.test")["token"]
            applicant = self.register("player@example.test")
            player = applicant["token"]
            target = applicant["user"]["id"]
            outsider = self.register("outsider@example.test")["token"]
            room = self.call("rooms/create", {"name": "申请测试"}, owner)["room"]
            base = {"roomId": room["id"]}
            legacy_request(1)
            listing = self.call("rooms/list", {}, player)
            self.assertEqual(listing["rooms"], [])
            request = listing["pending"][0]
            self.assertEqual(set(request), {"id", "name", "requestedAt"})
            self.assertEqual((request["id"], request["name"]), (room["id"], room["name"]))
            old = dict(base, requestedAt=request["requestedAt"])
            self.call("rooms/withdraw", old, status=401)
            self.call("rooms/withdraw", base, player, status=400)
            self.call("rooms/withdraw", dict(old, userId=target), outsider)
            self.assertEqual(self.call("rooms/list", {"userId": target}, outsider)["pending"], [])
        with self.server(test=True):
            self.assertEqual(self.call("rooms/list", {}, player), listing)
            self.call("rooms/withdraw", old, player)
            self.call("rooms/withdraw", old, player)
            self.assertEqual(self.call("rooms/get", base, owner)["pending"], [])
            legacy_request(2)
            current = self.call("rooms/list", {}, player)["pending"][0]
            self.assertGreater(current["requestedAt"], old["requestedAt"])
            self.call("rooms/withdraw", old, player)
            self.assertEqual(self.call("rooms/list", {}, player)["pending"], [current])

            barrier = Barrier(2, timeout=3)

            def decide(path, user, payload, status):
                barrier.wait()
                return self.call(path, payload, user, status=status)

            with ThreadPoolExecutor(max_workers=2) as pool:
                approval = pool.submit(decide, "rooms/approve", owner, dict(base, userId=target), (200, 403))
                withdrawal = pool.submit(decide, "rooms/withdraw", player,
                                         dict(base, requestedAt=current["requestedAt"]), 200)
            won = approval.result().get("ok", False)
            self.assertEqual(withdrawal.result().get("status") == "member", won)
            result = self.call("rooms/list", {}, player)
            self.assertEqual(result["pending"], [])
            self.assertEqual([r["id"] for r in result["rooms"]], [room["id"]] if won else [])
            details = self.call("rooms/get", base, owner)
            self.assertEqual(details["pending"], [])
            self.assertEqual(details["room"]["memberCount"], 2 if won else 1)

    def test_host_logout_invalidates_the_entry_immediately_without_disbanding(self):
        with self.server(test=True):
            owner = self.register("owner@example.test")
            guest = self.register("guest@example.test")
            token = owner["token"]
            room = self.call("rooms/create", {"name": "会话测试"}, token)["room"]
            body = {"roomId": room["id"]}
            invitation = self.call("rooms/invite", body, token)
            self.assertEqual(self.call("rooms/join", invitation, guest["token"])["status"], "member")
            host = self.call("rooms/claim", body, token)
            entry = "wss://api.weavora.test/ws#" + "Y" * 22
            self.call("rooms/publish", dict(body, invite=TEST_CENTER + "#" + "Y" * 22,
                                            lease=host["lease"]), token, status=400)
            self.call("rooms/publish", dict(body, invite=entry, lease=host["lease"]), token)
            self.assertTrue(self.call("rooms/claim", body, guest["token"])["invite"] == entry)
            self.call("account/logout", token=token)
            next_host = self.call("rooms/claim", body, guest["token"])
            self.assertTrue(next_host["hosting"])
            self.assertGreater(next_host["epoch"], host["epoch"])
            self.assertFalse(next_host.get("invite"))
            self.assertEqual(self.call("rooms/get", body, guest["token"])["room"]["memberCount"], 2)

    def test_turn_credentials_for_current_members_only(self):
        url = "turn:relay.example.org:3478?transport=udp"
        secret = secrets.token_hex(32)
        with self.server(test=True, turn=(url, secret)):
            owner = self.register("owner@example.test")
            token = owner["token"]
            room = self.call("rooms/create", {"name": "测试中转"}, token)["room"]
            claim = self.call("rooms/claim", {"roomId": room["id"]}, token)
            body = {"roomId": room["id"], "epoch": claim["epoch"]}
            self.call("account/turn", body, status=401)
            self.call("account/turn", body, self.register("guest@example.test")["token"], status=403)
            result = self.call("account/turn", body, token)
            server = result["iceServers"][0]
            self.assertEqual(server["urls"], [url])
            name = server["username"]
            self.assertEqual(int(name.split(":")[0]) * 1000, result["expiresAt"])
            self.assertFalse(any(value in name for value in [owner["user"]["id"], owner["user"]["email"]]))
            expected = base64.b64encode(hmac.digest(secret.encode(), name.encode(), "sha1"))
            self.assertTrue(hmac.compare_digest(server["credential"].encode(), expected))
            self.assertTrue(secret not in json.dumps(result))

    def test_tls_and_origin_policy_and_production_mail_disabled(self):
        with self.server(config="WEAVORA_ACCOUNT_ORIGINS=https://web.example.org\n"):
            self.call("account/me", status=403)
            self.call("account/me", headers={**PROXY, "X-Forwarded-Proto": "http"}, status=403)
            self.call("account/me", headers={**PROXY, "Origin": "https://bad.example.org"}, status=403)
            self.call("account/me", headers={**PROXY, "Origin": "https://web.example.org"},
                      method="OPTIONS", status=204)
            self.call("account/me", headers=PROXY, status=401)
            self.call("account/code", {"email": "example@weavora.test", "purpose": "register"},
                      headers=PROXY, status=503)
            self.assertEqual(self.call("account/login", {"email": "example@weavora.test", "code": "000000"},
                                       headers=PROXY, status=400)["error"], "invalid_request")
            self.assertEqual((self.state / "accounts.sqlite3").stat().st_mode & 0o777, 0o600)
            self.assertFalse((self.state / "test-mail.jsonl").exists())

    def test_ip_mode_requires_explicit_opt_in_and_exact_proxy_authority(self):
        path = "ip-test/account/me"
        database = self.state / "accounts-ip-test.sqlite3"
        with self.server(alias=TEST_CENTER):
            for section in ("account/me", "rooms/list", "social/list"):
                result = self.call("ip-test/" + section, headers=TEST_PROXY, status=403)
                self.assertEqual(result["error"], "ip_test_disabled")
            self.assertFalse(database.exists())
        # The deployed test topology has two WS listeners on the same IP.
        # Only the explicit port, not the other official entry, is eligible.
        with self.server(public="ws://8.8.8.8/ws", alias=TEST_CENTER, config=TEST_CONFIG):
            self.assertEqual(database.stat().st_mode & 0o777, 0o600)
            self.call(path, headers=TEST_PROXY, method="OPTIONS", status=204)
            expected = {"login": "password", "rememberDays": 30, "mailConfigured": False}
            for endpoint, headers in (("ip-test/account/status", TEST_PROXY), ("account/status", PROXY)):
                self.assertEqual(self.call(endpoint, {}, headers=headers), expected)
                self.call(endpoint, {"email":"test@example.test"}, headers=headers, status=400)
                self.call(endpoint, {}, token="0"*64, headers=headers, status=400)
            self.call(path, headers=TEST_PROXY, status=401)
            self.call("account/me", headers=TEST_PROXY, status=403)
            self.call(path, headers={**PROXY, "Host": TEST_AUTHORITY}, status=403)
            self.call(path, headers={**TEST_PROXY, "Origin": "http://foreign.example.test"}, status=403)
            self.call(path, headers={"Host": TEST_AUTHORITY, "X-Forwarded-Proto": "http"}, status=400)
            self.call(path, headers={**TEST_PROXY, "X-Forwarded-For": "192.0.2.1, 192.0.2.2"}, status=400)
            for host in ("8.8.8.8", "8.8.8.8:18081", "8.8.8.8:018080", "api.weavora.test"):
                self.call(path, headers={**TEST_PROXY, "Host": host, "X-Forwarded-Host": TEST_AUTHORITY},
                          status=403)
            # The public test path still requires an SMTP provider. It cannot
            # write to the private loopback mailbox, or bypass verification.
            self.call("ip-test/account/code", {"email": "test@example.test", "purpose": "register"},
                      headers=TEST_PROXY, status=503)
            body = {"email": "test@example.test", "testCredential": "a" * 64, "code": "000000"}
            self.assertEqual(self.call("ip-test/account/register", body, headers=TEST_PROXY,
                                       status=400)["error"], "invalid_code")
            self.assertEqual(self.call("ip-test/account/login", dict(body, password=self.password),
                                       headers=TEST_PROXY, status=400)["error"], "invalid_request")
            self.assertFalse((self.state / "test-mail.jsonl").exists())
        for authority in ("8.8.8.8", "[2606:4700:4700::1111]:18080"):
            endpoint = f"ws://{authority}/ws"
            with self.server(public=endpoint, config=f"WEAVORA_IP_TEST_CENTER={endpoint}\n"):
                self.call(path, headers={**TEST_PROXY, "Host": authority}, status=401)
                self.call(path, headers=TEST_PROXY, status=403)

    def test_ip_mode_rejects_bad_server_configuration(self):
        args = [self.binary, "-listen", "127.0.0.1:0", "-registry", self.state]
        safe = {k: v for k, v in os.environ.items() if not k.startswith("WEAVORA_")}
        for official, center, proxied in (
                (TEST_CENTER, "ws://8.8.8.8/ws", True),
                ("ws://api.weavora.test/ws", "ws://api.weavora.test/ws", True),
                ("wss://8.8.8.8/ws", "wss://8.8.8.8/ws", True),
                (TEST_CENTER, TEST_CENTER, False)):
            proxy = ["-trusted-proxy", "127.0.0.1"] if proxied else []
            with self.subTest(official=official, configured=center, proxy=proxied):
                result = subprocess.run(
                    [*args, "-public", official, *proxy], env=dict(safe, WEAVORA_IP_TEST_CENTER=center),
                    cwd=self.root, capture_output=True, timeout=4,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse((self.state / "accounts-ip-test.sqlite3").exists())

    def test_ip_mode_isolates_accounts_and_pins_live_room_address(self):
        # Get real ephemeral users and session rows from the binary's isolated
        # loopback fixture. The release binary never trusts a mock SMTP CA.
        with self.server(test=True):
            host = self.register("owner@example.test")
            guest = self.register("player@example.test")
            secure = self.register("secure@example.test")

        def seed(database, *users):
            with closing(sqlite3.connect(self.state / database)) as conn, conn:
                conn.execute("ATTACH DATABASE ? AS fixture", (str(self.state / "accounts-test.sqlite3"),))
                for user in users:
                    uid = user["user"]["id"]
                    conn.execute("INSERT INTO users SELECT * FROM fixture.users WHERE id=?", (uid,))
                    conn.execute("INSERT INTO player_ids SELECT * FROM fixture.player_ids WHERE user_id=?", (uid,))
                    conn.execute("INSERT INTO sessions SELECT * FROM fixture.sessions WHERE user_id=?", (uid,))

        def ip(path, body=None, token=None, status=200):
            return self.call("ip-test/" + path, body, token, headers=TEST_PROXY, status=status)

        token, peer = host["token"], guest["token"]
        target = {"userId": guest["user"]["id"]}
        relay = "turn:relay.example.org:3478?transport=udp"
        config = TEST_CONFIG + f"WEAVORA_TURN_URLS={relay}\nWEAVORA_TURN_SECRET={secrets.token_hex(32)}\n"
        with self.server(alias=TEST_CENTER, config=config):
            seed("accounts-ip-test.sqlite3", host, guest)
            seed("accounts.sqlite3", secure)
            self.call("account/me", token=token, headers=PROXY, status=401)
            ip("account/me", token=secure["token"], status=401)
            public = {"userId": guest["user"]["playerId"]}
            self.assertEqual(ip("social/search", public, token)["user"]["id"], target["userId"])
            ip("social/request", public, token)
            ip("social/accept", {"userId": host["user"]["id"]}, peer)
            self.assertEqual(ip("social/list", {}, token)["friends"][0]["id"], target["userId"])
            self.call("social/search", target, secure["token"], headers=PROXY, status=404)

            room = ip("rooms/create", {"name": "IP test"}, token)["room"]
            base = {"roomId": room["id"]}
            self.assertEqual(ip("rooms/join", ip("rooms/invite", base, token), peer), dict(base, ok=True, status="member"))
            claim = ip("rooms/claim", base, token)
            auth = dict(base, lease=claim["lease"])
            code = "#" + secrets.token_urlsafe(16)
            for other in ("ws://8.8.8.8/ws", "ws://8.8.4.4:18080/ws", "wss://api.weavora.test/ws",
                          "ws://127.0.0.1:18080/ws", "ws://8.8.8.8:18080/ws?other=1"):
                ip("rooms/publish", dict(auth, invite=other + code), token, status=400)
            ip("rooms/publish", dict(auth, invite=TEST_CENTER + code), token)
            self.assertTrue(ip("rooms/claim", base, peer)["invite"] == TEST_CENTER + code)
            turned = ip("account/turn", dict(base, epoch=claim["epoch"]), peer)
            self.assertEqual(turned["iceServers"][0]["urls"], [relay])
            self.assertEqual(self.call("rooms/list", token=secure["token"], headers=PROXY)["rooms"], [])
            # The WS alias is in the public directory but cannot be published
            # by a TLS account, even when the test service is enabled.
            tls = secure["token"]
            saved = self.call("rooms/create", {"name": "TLS"}, tls, headers=PROXY)["room"]
            live = self.call("rooms/claim", {"roomId": saved["id"]}, tls, headers=PROXY)
            publication = {"roomId": saved["id"], "lease": live["lease"], "invite": TEST_CENTER + code}
            self.call("rooms/publish", publication, tls, headers=PROXY, status=400)
            publication["invite"] = "wss://api.weavora.test/ws" + code
            self.call("rooms/publish", publication, tls, headers=PROXY)

        # Disabling the endpoint cannot unlock the regular APIs. Re-enabling
        # preserves both the saved room and unexpired test sessions.
        with self.server(alias=TEST_CENTER):
            ip("account/me", token=token, status=403)
            self.call("account/me", token=secure["token"], headers=PROXY)
        with self.server(alias=TEST_CENTER, config=TEST_CONFIG):
            ip("account/me", token=token)
            with closing(sqlite3.connect(self.state / "accounts-ip-test.sqlite3")) as conn:
                self.assertEqual(conn.execute("SELECT id FROM rooms").fetchall(), [(room["id"],)])

    def test_publicly_readable_central_credentials_are_rejected(self):
        file = self.root / "accounts.env"
        canary = secrets.token_hex(32)
        file.write_text(f"WEAVORA_TURN_SECRET={canary}\n")
        file.chmod(0o644)
        env = {k: v for k, v in os.environ.items() if not k.startswith("WEAVORA_")}
        env["WEAVORA_ACCOUNT_FILE"] = str(file)
        result = subprocess.run(
            [self.binary, "-listen", "127.0.0.1:0", "-registry", self.state,
             "-public", "wss://api.weavora.test/ws", "-trusted-proxy", "127.0.0.1"],
            cwd=self.root, env=env, capture_output=True, timeout=4,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(canary.encode() not in result.stdout + result.stderr)
        self.assertFalse((self.state / "accounts.sqlite3").exists())

    def test_starttls_refuses_an_unencrypted_smtp_server(self):
        # No messages leave loopback. Refusing the TLS upgrade must stop both
        # authentication and mail delivery, even if plaintext AUTH is advertised.
        with socket.socket() as smtp, ThreadPoolExecutor(max_workers=1) as workers:
            smtp.settimeout(4)
            smtp.bind(("127.0.0.1", 0))
            smtp.listen()
            port = smtp.getsockname()[1]
            config = f"""WEAVORA_SMTP_HOST=127.0.0.1
WEAVORA_SMTP_PORT={port}
WEAVORA_SMTP_TLS=starttls
WEAVORA_SMTP_USER=sender@example.test
WEAVORA_SMTP_PASSWORD=test-only
WEAVORA_SMTP_FROM=sender@example.test
"""
            with self.server(config=config):
                task = workers.submit(self.call, "account/code",
                                      {"email": "recipient@example.test", "purpose": "register"},
                                      status=503, headers=PROXY)
                conn, _ = smtp.accept()
                with conn, conn.makefile("rb") as wire:
                    conn.settimeout(3)
                    conn.sendall(b"220 Local test SMTP\r\n")
                    self.assertTrue(wire.readline(2048).startswith(b"EHLO "))
                    conn.sendall(b"250-test\r\n250 AUTH LOGIN PLAIN\r\n")
                    command = wire.readline(2048).strip()
                    self.assertIn(command, (b"", b"QUIT", b"STARTTLS"))
                    if command:
                        conn.sendall(b"454 TLS unavailable\r\n")
                self.assertEqual(task.result()["error"], "mail_unavailable")
                self.assertFalse((self.state / "test-mail.jsonl").exists())

    def test_simultaneous_mail_requests_wait_for_smtp_without_exposing_provider_errors(self):
        with socket.socket() as smtp, ThreadPoolExecutor(max_workers=12) as workers:
            smtp.settimeout(4)
            smtp.bind(("127.0.0.1", 0))
            smtp.listen(16)
            config = f"""WEAVORA_SMTP_HOST=127.0.0.1
WEAVORA_SMTP_PORT={smtp.getsockname()[1]}
WEAVORA_SMTP_TLS=starttls
WEAVORA_SMTP_USER=sender@example.test
WEAVORA_SMTP_PASSWORD=test-only
WEAVORA_SMTP_FROM=sender@example.test
"""
            with self.server(config=config) as process:
                tasks = [workers.submit(self.call, "account/code",
                                        {"email": f"peer{i}@example.test", "purpose": "register"},
                                        status=503, headers=PROXY) for i in range(12)]
                # A single provider outage must not fill the API workers or
                # cause all but the first four players to be rate-limited.
                for _ in range(3):
                    batch = [smtp.accept()[0] for _ in range(4)]
                    self.call("account/me", headers=PROXY, status=401)
                    for conn in batch:
                        with conn:
                            conn.sendall(b"421 peer@example.test diagnostic-secret\r\n")
                for task in tasks:
                    self.assertEqual(task.result(), {"error": "mail_unavailable"})
                self.call("account/code", {"email": "peer0@example.test", "purpose": "register"},
                          headers=PROXY, status=429)
                process.terminate()
                process.wait(timeout=3)
                logs = process.stderr.read()
                self.assertTrue(b"SMTP delivery failed" in logs)
                self.assertFalse(any(value in logs for value in [b"test-only", b"@example.test",
                                                               b"diagnostic-secret"]))

    def test_ordinary_node_has_no_database_or_account_routes(self):
        with self.server(center=False):
            for path in ("account/code", "account/register", "account/login", "account/reset",
                         "rooms/list", "social/list"):
                self.call(path, headers=PROXY, status=404)
                self.call("ip-test/" + path, headers=TEST_PROXY, status=404)
            self.assertFalse(self.state.exists())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    Accounts.binary = parser.parse_args().binary.resolve()
    unittest.main(argv=[__file__])
