"""Exercise temporary TURN authorization on the real loopback /ws service."""
import argparse
import base64
import hmac
import json
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import sqlite3
from contextlib import closing
import time
import unittest

import accounts


class Socket:
    """Only the small, unfragmented text messages in this local test."""

    def __init__(self, test, address, *, auth=True, path="/ws", ticket=None, ip_test=False):
        self.test = test
        if auth and test.enabled and ticket is None:
            ticket = test.ticket(path == "/numbers")
        authority = accounts.TEST_AUTHORITY if ip_test else "localhost"
        proto = "http" if ip_test else "https"
        self.conn = socket.create_connection(("127.0.0.1", test.center.port), timeout=4)
        test.addCleanup(self.conn.close)
        self.reader = self.conn.makefile("rb")
        test.addCleanup(self.reader.close)
        key = base64.b64encode(secrets.token_bytes(16)).decode()
        self.conn.sendall((
            f"GET {path} HTTP/1.1\r\nHost: {authority}\r\nX-Forwarded-Proto: {proto}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {key}\r\nX-Forwarded-For: {address}\r\n\r\n"
        ).encode())
        status = self.reader.readline()
        if not test.enabled:
            test.assertTrue(status.startswith(b"HTTP/1.1 403 "))
            return
        test.assertTrue(status.startswith(b"HTTP/1.1 101 "))
        while self.reader.readline() not in (b"\r\n", b""):
            pass

        if ticket:
            self.frame(ticket.encode())

    def send(self, kind, **args):
        self.frame(json.dumps(dict(type=kind, **args), separators=(",", ":")).encode())

    def frame(self, data):
        self.test.assertLess(len(data), 126)
        mask = secrets.token_bytes(4)
        frame = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        self.conn.sendall(bytes([0x81, 0x80 | len(frame)]) + mask + frame)

    def read(self, kind):
        self.test.assertEqual(self.reader.read(1), b"\x81", f"expected {kind} frame")
        size = self.reader.read(1)[0]
        self.test.assertLessEqual(size, 126)
        if size == 126:
            size = int.from_bytes(self.reader.read(2), "big")
        raw = self.reader.read(size)
        self.test.assertFalse(self.test.secret.encode() in raw, "secret leaked")
        data = json.loads(raw)
        self.test.assertEqual(data["type"], kind)
        if kind != "turn":
            self.test.assertTrue({"iceServers", "credential", "username", "expiresAt"}.isdisjoint(data))
        return data


class GuestTurn(unittest.TestCase):
    def setUp(self):
        self.center = accounts.Accounts()
        self.center.binary = self.binary
        self.center.setUp()
        self.addCleanup(self.center.doCleanups)
        self.enabled = True
        with self.center.server(test=True):
            self.token = self.center.register("guest@example.test")["token"]
            self.other = self.center.register("other@example.test")["token"]
        with self.center.server():
            self.seed("accounts.sqlite3")
        self.secret = secrets.token_hex(32)
        self.urls = ["turn:relay.example.test:3478?transport=" + p for p in ("udp", "tcp")]
        self.turn = f"WEAVORA_TURN_URLS={','.join(self.urls)}\nWEAVORA_TURN_SECRET={self.secret}\n"
        self.config = self.turn + "WEAVORA_GUEST_TURN=1\n"

    def seed(self, name):
        with closing(sqlite3.connect(self.center.state / name)) as db, db:
            db.execute("ATTACH DATABASE ? AS fixture", (str(self.center.state / "accounts-test.sqlite3"),))
            db.execute("INSERT INTO users SELECT * FROM fixture.users")
            db.execute("INSERT INTO player_ids SELECT * FROM fixture.player_ids")
            db.execute("INSERT INTO sessions SELECT * FROM fixture.sessions")

    def ticket(self, numbers=False):
        return self.center.call("account/ticket", {"service": "numbers" if numbers else "room"},
                                self.token, headers=accounts.PROXY)["ticket"]

    def test_missing_replayed_expired_or_revoked_access_cannot_create_a_room(self):
        with self.center.server(config=self.config):
            self.center.call("account/ticket", {"service":"room"}, headers=accounts.PROXY, status=401)
            ticket = self.ticket()
            live = Socket(self, "192.0.2.2", ticket=ticket)
            live.send("create")
            live.read("created")
            for value, path in [(None,"/ws"), (ticket,"/ws"), (self.ticket(),"/numbers"),
                                (self.ticket(True),"/ws"), (None,"/numbers")]:
                denied = Socket(self, "192.0.2.2", auth=False, ticket=value, path=path)
                denied.send("create")
                self.assertNotEqual(denied.reader.read(1), b"\x81")
            pending = self.ticket()
            self.center.call("account/logout", {}, self.token, headers=accounts.PROXY)
            revoked = Socket(self, "192.0.2.2", ticket=pending)
            self.assertNotEqual(revoked.reader.read(1), b"\x81")

    def test_ip_mode_has_separate_tickets_and_rooms(self):
        with self.center.server(config=self.config+accounts.TEST_CONFIG, alias=accounts.TEST_CENTER):
            self.seed("accounts-ip-test.sqlite3")
            room = self.center.call("ip-test/rooms/create", {"name": "Club"}, self.token,
                                    headers=accounts.TEST_PROXY)["room"]
            self.center.call("ip-test/rooms/redeem", {"roomId": room["id"], "code": "a" * 32},
                             self.token, headers=accounts.TEST_PROXY, status=400)
            tool = Path(__file__).resolve().parents[1] / "room_gift.py"
            def issue(*flags):
                return subprocess.check_output([sys.executable, "-I", tool, self.center.state, *flags],
                                               timeout=10, text=True).strip().replace("-", "")
            def redeem(code, status):
                return self.center.call("ip-test/rooms/redeem", {"roomId":room["id"],"code":code},
                                        self.token, headers=accounts.TEST_PROXY, status=status)
            self.assertEqual(redeem(issue(),400)["error"], "invalid_gift")
            self.assertTrue(redeem(issue("--ip-test"),200)["ok"])
            def test_ticket():
                return self.center.call("ip-test/account/ticket", {"service":"room"}, self.token,
                                        headers=accounts.TEST_PROXY)["ticket"]
            for value, test in [(self.ticket(),True),(test_ticket(),False)]:
                denied = Socket(self, "192.0.2.5", ticket=value, ip_test=test)
                self.assertNotEqual(denied.reader.read(1), b"\x81")
            host = self.host()
            ip = Socket(self, "192.0.2.5", ticket=test_ticket(), ip_test=True)
            ip.send("join", room=host.room)
            ip.read("error")
            ip = Socket(self, "192.0.2.5", ticket=test_ticket(), ip_test=True)
            ip.send("create", room=host.room)
            ip.read("created")

    def host(self, *, enabled=True, opt=True, ip="192.0.2.1"):
        host = Socket(self, ip)
        host.send("create", **({"guestTurn": True} if opt else {}))
        created = host.read("created")
        self.assertIs(created.get("guestTurn"), True if enabled and opt else None)
        self.assertIs(created.get("meshTurn"), True if enabled and opt else None)
        host.room = created["room"]
        return host

    def join(self, host, *, enabled=True, opt=True, ip="192.0.2.2"):
        guest = Socket(self, ip)
        guest.send("join", room=host.room, **({"guestTurn": True} if opt else {}))
        joined = guest.read("joined")
        self.assertIs(joined.get("guestTurn"), True if enabled and opt else None)
        self.assertIs(joined.get("meshTurn"), True if enabled and opt else None)
        guest.id = joined["id"]
        self.assertEqual(host.read("peer")["id"], guest.id)
        return guest

    def signal(self, sender, receiver, guest):
        sender.send("signal", id=guest.id, data="encrypted")
        packet = receiver.read("signal")
        self.assertEqual(packet["id"], guest.id)
        self.assertEqual(packet["data"], "encrypted")

    def exchange(self, host, guest):
        self.signal(host, guest, guest)
        self.signal(guest, host, guest)

    def request(self, sender, guest, *, allowed=False):
        start = int(time.time())
        sender.send("turn", id=guest.id)
        return self.check_reply(sender, guest.id, start, allowed)

    def check_reply(self, sender, identifier, start, allowed):
        reply = sender.read("turn")
        self.assertEqual(reply["id"], identifier)
        if not allowed:
            self.assertTrue(reply["iceServers"] == [] and reply["expiresAt"] == 0)
            return
        server, = reply["iceServers"]
        self.assertEqual(server["urls"], self.urls)
        name = server["username"]
        deadline, pseudonym = name.split(":")
        self.assertTrue(start + 180 <= int(deadline) <= int(time.time()) + 180)
        self.assertEqual(reply["expiresAt"], int(deadline) * 1000)
        self.assertRegex(pseudonym, r"^[a-zA-Z0-9_-]{22}$")
        sig = base64.b64encode(hmac.digest(self.secret.encode(), name.encode(), "sha1")).decode()
        self.assertTrue(hmac.compare_digest(sig, server["credential"]))
        return pseudonym

    def test_mesh_grants_share_the_requesters_entry_quota_and_never_reach_the_host(self):
        with self.center.server(config=self.config):
            host = self.host()
            guest = self.join(host)
            self.exchange(host, guest)
            network = self.request(guest, guest, allowed=True)
            challenges = set()
            for i in range(26):
                if i == 25:
                    self.token = self.other
                requester = Socket(self, "192.0.2.3" if i == 24 else "192.0.2.2")
                start = int(time.time())
                requester.send("meshTurn", room=host.room)
                challenge = requester.read("meshChallenge")["id"]
                self.assertRegex(challenge, r"^[A-Z2-7]{26}$")
                self.assertNotIn(challenge, challenges)
                challenges.add(challenge)
                host.send("meshApprove", id=challenge)
                name = self.check_reply(requester, challenge, start, i < 23 or i == 25)
                if i < 23:
                    self.assertEqual(name, network)
                elif i == 25:
                    self.assertNotEqual(name, network)
            self.signal(guest, host, guest)

    def test_full_party_shares_one_network_and_approves_every_mesh_pair(self):
        # Simulate the 11 guests of a full quick room. Traffic stays on loopback.
        with self.center.server(test=True):
            players = [self.center.register(f"party{i}@example.test")["token"] for i in range(11)]
        with closing(sqlite3.connect(self.center.state / "accounts.sqlite3")) as db, db:
            db.execute("ATTACH DATABASE ? AS fixture", (str(self.center.state / "accounts-test.sqlite3"),))
            db.execute("INSERT OR IGNORE INTO users SELECT * FROM fixture.users")
            db.execute("INSERT OR IGNORE INTO player_ids SELECT * FROM fixture.player_ids")
            db.execute("INSERT OR IGNORE INTO sessions SELECT * FROM fixture.sessions")
        with self.center.server(config=self.config):
            ip = "192.0.2.1"
            host = self.host(ip=ip)
            names = set()
            for token in players:
                self.token = token
                guest = self.join(host, ip=ip)
                self.exchange(host, guest)
                self.request(host, guest, allowed=True)
                names.add(self.request(guest, guest, allowed=True))
            self.assertEqual(len(names), 11)
            for token in players:
                self.token = token
                for _ in range(10):
                    requester = Socket(self, ip)
                    start = int(time.time())
                    requester.send("meshTurn", room=host.room)
                    challenge = requester.read("meshChallenge")["id"]
                    host.send("meshApprove", id=challenge)
                    self.assertIn(self.check_reply(requester, challenge, start, True), names)
            self.exchange(host, guest)

    def test_logout_stops_new_relay_grants_for_live_connections(self):
        with self.center.server(config=self.config):
            host = self.host()
            guest = self.join(host)
            self.exchange(host, guest)
            self.center.call("account/logout", {}, self.token, headers=accounts.PROXY)
            self.center.call("account/ticket", {"service": "room"}, self.token, headers=accounts.PROXY, status=401)
            guest.send("turn", id=guest.id)
            self.assertNotEqual(guest.reader.read(1), b"\x81")

    def test_mesh_requires_enabled_host(self):
        with self.center.server(config=self.config):
            host = self.host(opt=False)
            requester = Socket(self, "192.0.2.2")
            requester.send("meshTurn", room=host.room)
            requester.read("error")

    def test_only_requester_gets_one_signed_credential_after_bidirectional_signaling(self):
        with self.center.server(config=self.config):
            host = self.host()
            self.token = self.other
            guest = self.join(host, ip="192.0.2.1")
            self.request(guest, guest)
            self.signal(host, guest, guest)
            self.request(host, guest)
            self.signal(guest, host, guest)
            a = self.request(guest, guest, allowed=True)
            b = self.request(host, guest, allowed=True)
            self.assertNotEqual(a, b)
            self.request(guest, guest)
            self.request(host, guest)
            # Ordered markers catch accidental broadcasts and connection teardown.
            self.exchange(host, guest)

    def test_neither_other_peers_nor_other_rooms_authorize_the_request(self):
        with self.center.server(config=self.config):
            host = self.host()
            a = self.join(host)
            b = self.join(host)
            other = self.host()
            self.exchange(host, a)
            unattached = Socket(self, "192.0.2.3")
            unattached.send("turn", room=host.room, id=a.id)
            unattached.read("error")
            self.request(host, b)
            self.request(b, b)
            self.exchange(host, b)
            self.exchange(other, self.join(other))
            self.request(b, a)
            self.request(other, a)
            self.request(a, a, allowed=True)
            self.request(b, b, allowed=True)
            a.conn.shutdown(socket.SHUT_RDWR)
            self.assertEqual(host.read("left")["id"], a.id)
            self.request(host, a)
            self.exchange(host, b)

    def test_both_peers_must_opt_in(self):
        with self.center.server(config=self.config):
            for host_opt, guest_opt in [(True, False), (False, True)]:
                host = self.host(opt=host_opt)
                guest = self.join(host, opt=guest_opt, enabled=False)
                self.exchange(host, guest)
                self.request(guest, guest)
                self.request(host, guest)

    def test_disabled_missing_config_and_ordinary_nodes(self):
        cases = [
            ("disabled", True, self.turn),
            ("missing", True, "WEAVORA_GUEST_TURN=1\n"),
            ("invalid", True, self.config.replace(self.secret, "short")),
            ("node", False, self.config),
        ]
        for name, center, config in cases:
            with self.subTest(name):
                self.enabled = center
                with self.center.server(center=center, config=config):
                    if not center:
                        Socket(self, "192.0.2.1")
                        continue
                    host = self.host(enabled=False)
                    guest = self.join(host, enabled=False)
                    self.exchange(host, guest)
                    self.request(guest, guest)
                    self.request(host, guest)
                    self.exchange(host, guest)

    def test_account_quota_follows_players_across_ipv6_addresses_and_rooms(self):
        with self.center.server(config=self.config):
            for index in range(13):
                host = self.host(ip="2001:db8::1")
                guest = self.join(host, ip=f"2001:db8::{index + 2:x}")
                self.exchange(host, guest)
                guest_name = self.request(guest, guest, allowed=index < 12)
                host_name = self.request(host, guest, allowed=index < 12)
                self.assertEqual(guest_name, host_name)
            peer = self.join(host, ip="2001:db8:0:1::1")
            self.exchange(host, peer)
            self.request(peer, peer)
            self.token = self.other
            peer = self.join(host, ip="2001:db8::1")
            self.exchange(host, peer)
            self.request(peer, peer, allowed=True)
            self.request(host, peer)
            self.exchange(host, peer)

    def test_denied_requests_share_the_signaling_frame_limit(self):
        with self.center.server(config=self.config):
            host = self.host()
            guest = self.join(host)
            self.signal(guest, host, guest)
            for _ in range(99):
                self.request(guest, guest)
            guest.send("turn", id=guest.id)
            self.assertEqual(host.read("left")["id"], guest.id)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    GuestTurn.binary = parser.parse_args().binary.resolve()
    unittest.main(argv=[__file__])
