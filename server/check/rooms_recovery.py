"""Local-only HTTP checks for account races, room capacity and recovery."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
import http.client
import json
from pathlib import Path
import resource
import sqlite3
from threading import Barrier
from time import perf_counter
import unittest

import accounts


def resident_kib(process):
    if process is not None:
        status = Path(f"/proc/{process.pid}/status")
        if status.is_file():
            for line in status.read_text().splitlines():
                if line.startswith("VmRSS:"):
                    return int(line.split()[1])
    return None


def together(items, action):
    start = Barrier(len(items), timeout=10)

    def run(item):
        start.wait()
        return action(item)

    with ThreadPoolExecutor(max_workers=len(items)) as workers:
        return list(workers.map(run, items))


class Recovery(unittest.TestCase):
    def setUp(self):
        self.center = accounts.Accounts()
        self.center.binary = self.binary
        self.center.setUp()
        self.addCleanup(self.center.doCleanups)

    def request(self, path, body, user=None, *, statuses=(200,)):
        headers = {"Content-Type": "application/json", "Origin": accounts.ORIGIN}
        if user:
            headers["Authorization"] = "Bearer " + user["token"]
        # Do not print response bodies, addresses, tokens or capability links.
        with closing(http.client.HTTPConnection("127.0.0.1", self.center.port, timeout=5)) as conn:
            conn.request("POST", "/v1/" + path, json.dumps(body), headers)
            with conn.getresponse() as response:
                self.assertIn(response.status, statuses, path)
                self.assertEqual(response.getheader("Cache-Control"), "no-store")
                return json.load(response)

    def test_simultaneous_registration_issues_one_login(self):
        with self.center.server(test=True):
            email = "single@example.test"
            code_request = {"email": email, "purpose": "register"}
            self.request("account/code", code_request)
            mail = json.loads((self.center.state / "test-mail.jsonl").read_text().strip())
            payload = {"email": email, "code": mail["code"], "password": self.center.password}
            replies = together(range(12), lambda _: self.request(
                "account/register", payload, statuses=(200, 400, 429)))
            self.assertEqual(sum("token" in r for r in replies), 1)
            self.assertEqual(sum(r.get("error") in ("invalid_code", "busy") for r in replies), 11)
            winner = next(r for r in replies if "token" in r)
            self.assertEqual(len(self.request("account/sessions", {}, winner)["sessions"]), 1)
            self.request("account/code", code_request, statuses=(429,))
        with self.center.server(test=True):
            again = self.center.login(email)
            self.assertEqual(again["user"]["id"], winner["user"]["id"])
            self.assertEqual(len(self.request("account/sessions", {}, again)["sessions"]), 2)

    def test_concurrent_invites_direct_joins_and_full_party(self):
        before = resource.getrusage(resource.RUSAGE_CHILDREN)
        started = perf_counter()
        with self.center.server(test=True) as process:
            owner, *guests = [self.center.register(f"player{n}@example.test") for n in range(13)]
            room = self.request("rooms/create", {"name": "十二人", "max": 12}, owner)["room"]
            base = {"roomId": room["id"]}
            links = together(range(8), lambda _: self.request("rooms/invite", base, owner))
            # Eight competing refreshes of the same invitation must leave
            # exactly one useful capability, independent of network order.
            results = together(links, lambda link: self.request(
                "rooms/join", link, guests[0], statuses=(200, 404)))
            self.assertEqual(sum(r.get("status") == "member" for r in results), 1)
            invite = links[next(i for i, r in enumerate(results) if r.get("status") == "member")]
            joined = together(guests, lambda user: self.request("rooms/join", invite, user, statuses=(200, 400)))
            self.assertEqual(sum(r.get("error") == "room_full" for r in joined), 1)
            self.assertEqual(joined.count(dict(base, ok=True, status="member")), 11)
            self.assertEqual(self.request("rooms/get", base, owner)["room"]["pendingCount"], 0)
            party = [owner] + [g for g, result in zip(guests, joined) if result.get("ok")]
            self.assertEqual(len(party), 12)
            roster = self.request("rooms/get", base, owner)
            self.assertEqual(len(roster["members"]), 12)
            self.assertEqual(len(roster["pending"]), 0)
            self.assertEqual(len({m["playerId"] for m in roster["members"]}), 12)
            waiting = guests[next(i for i, r in enumerate(joined) if "error" in r)]
            self.assertEqual(self.request("rooms/list", {}, waiting), {"pending": [], "rooms": []})
            self.request("rooms/claim", base, waiting, statuses=(403,))
            self.request("rooms/get", base, waiting, statuses=(403,))
            claims = together(party, lambda user: self.request("rooms/claim", base, user))
            self.assertEqual(sum(r["hosting"] for r in claims), 1)
            self.assertEqual(sum("lease" in r for r in claims), 1)
            index = next(i for i, r in enumerate(claims) if r["hosting"])
            auth = dict(base, lease=claims[index]["lease"])
            entry = "wss://api.weavora.test/ws#" + "X" * 22
            self.request("rooms/publish", dict(auth, invite=entry), party[index])
            reads = [
                ("account/me", {}), ("rooms/list", {}), ("rooms/get", base),
                ("rooms/claim", dict(base, epoch=claims[index]["epoch"])),
                ("social/list", {"status": "online"}), ("social/inbox", {}),
            ]

            def burst(user):
                times = []
                for _ in range(3):
                    for route, payload in reads:
                        begin = perf_counter()
                        self.request(route, payload, user)
                        times.append((perf_counter() - begin) * 1000)
                return times

            begin = perf_counter()
            times = sorted(t for part in together(party, burst) for t in part)
            duration = perf_counter() - begin
            rss = resident_kib(process)
            self.assertEqual(len(times), 216)
            self.assertEqual(self.request("rooms/get", base, owner)["room"]["memberCount"], 12)
        elapsed = perf_counter() - started
        after = resource.getrusage(resource.RUSAGE_CHILDREN)
        cpu = after.ru_utime + after.ru_stime - before.ru_utime - before.ru_stime
        p50, p95 = times[len(times) // 2], times[int(len(times) * .95)]
        print(f"\nLoopback, 12 clients, {len(times)} mixed requests in {duration:.3f}s, "
              f"p50 {p50:.2f}ms, p95 {p95:.2f}ms, peak latency {max(times):.2f}ms. "
              f"Whole scenario {elapsed:.3f}s, server CPU {cpu:.3f}s, final RSS {rss} KiB.")
        db = self.center.state / "accounts-test.sqlite3"
        with closing(sqlite3.connect(db)) as conn:
            self.assertEqual(conn.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
            self.assertEqual(conn.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(conn.execute("SELECT count(*) FROM users").fetchone()[0], 13)

    def test_handoff_has_one_winner_and_cannot_switch_login(self):
        api = self.center
        # Two valid logins of the same account, obtained across a restart.
        with api.server(test=True):
            other_device = api.register("successor@example.test")
        with api.server(test=True):
            owner = api.register("owner@example.test")
            successor = api.login("successor@example.test")
            peer = api.register("peer@example.test")
            self.assertEqual(other_device["user"]["id"], successor["user"]["id"])
            room = self.request("rooms/create", {"name": "交接"}, owner)["room"]
            base = {"roomId": room["id"]}
            code = self.request("rooms/invite", base, owner)
            host = self.request("rooms/claim", base, owner)
            entry = "wss://api.weavora.test/ws#" + "W" * 22
            self.request("rooms/publish", dict(base, lease=host["lease"], invite=entry), owner)
            authenticated = []
            for n, user in enumerate([successor, peer], 1):
                self.assertEqual(self.request("rooms/join", code, user)["status"], "member")
                key = base64.urlsafe_b64encode(bytes([4]) + bytes([n]) * 64).decode().rstrip("=")
                request = dict(base, epoch=host["epoch"], deviceKey=key)
                proof = self.request("rooms/proof", request, user)
                verified = self.request("rooms/verify", dict(request, proof=proof["proof"]), owner)
                self.assertEqual(verified["userId"], user["user"]["id"])
                authenticated.append(request)
            selected, remaining = authenticated
            release = dict(base, lease=host["lease"], successorId=successor["user"]["id"],
                           deviceKey=selected["deviceKey"])
            self.request("rooms/release", release, owner)
            self.request("rooms/follow", selected, other_device, statuses=(403,))
            self.request("rooms/follow", remaining, successor, statuses=(403,))
            self.request("rooms/renew", dict(base, lease=host["lease"]), owner, statuses=(400,))
            waiting = self.request("rooms/follow", remaining, peer)
            self.assertFalse(waiting["hosting"])
            self.assertEqual(waiting["hostKey"], selected["deviceKey"])
            self.assertEqual(len(waiting["members"]), 2)
            replies = together(range(12), lambda _: self.request("rooms/follow", selected, successor))
            self.assertEqual(sum(r["hosting"] for r in replies), 1)
            self.assertEqual(sum("lease" in r for r in replies), 1)
            self.assertTrue(all(r["epoch"] == waiting["epoch"] for r in replies))
            lease = next(r["lease"] for r in replies if r["hosting"])
            new_entry = "wss://api.weavora.test/ws#" + "B" * 22
            publish = dict(base, lease=lease, invite=new_entry)
            self.request("rooms/publish", publish, other_device, statuses=(400,))
            self.request("rooms/publish", publish, successor)
            self.request("rooms/invite", base, successor, statuses=(403,))
            continued = self.request("rooms/follow", remaining, peer)
            self.assertTrue(continued["invite"] == new_entry)
            self.request("account/logout", {}, successor)
            self.request("rooms/follow", remaining, peer, statuses=(400,))
            self.assertTrue(self.request("rooms/claim", base, peer)["hosting"])
            self.assertEqual(self.request("rooms/get", base, owner)["room"]["ownerId"], owner["user"]["id"])

    def tool(self, action, source, target, *, success=True):
        import subprocess
        import sys
        tool = Path(__file__).resolve().parents[1] / "rooms_backup.py"
        result = subprocess.run(
            [sys.executable, "-B", tool, action, source, target],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15,
        )
        self.assertEqual(result.returncode == 0, success, action)

    def test_one_room_gift_cannot_unlock_two_rooms_concurrently(self):
        import subprocess
        import sys
        api = self.center
        tool = Path(__file__).resolve().parents[1] / "room_gift.py"
        with api.server(test=True):
            players = [api.register(f"leader{i}@example.test") for i in range(2)]
            rooms = [self.request("rooms/create", {"name": "Team"}, user)["room"]["id"]
                     for user in players]
        (api.state / "accounts-test.sqlite3").rename(api.state / "accounts.sqlite3")
        with api.server():
            issued = subprocess.run([sys.executable, "-I", tool, api.state, "--days", "1"],
                                    capture_output=True, check=True, timeout=10)
            code = issued.stdout.decode().strip().replace("-", "")
            self.assertEqual(len(code), 32)
            def claim(i):
                return api.call("rooms/redeem", {"roomId": rooms[i], "code": code},
                                players[i]["token"], headers=accounts.PROXY, status=(200, 400))
            results = together(range(2), claim)
            self.assertEqual(sum(r.get("ok", False) for r in results), 1)
            self.assertEqual(sum(r.get("error") == "invalid_gift" for r in results), 1)
        with api.server():
            for i, result in enumerate(results):
                room = api.call("rooms/get", {"roomId": rooms[i]}, players[i]["token"],
                                headers=accounts.PROXY)["room"]
                self.assertEqual(room["unlocked"], bool(result.get("ok")))
            self.assertFalse(any(r.get("ok") for r in together(range(2), claim)))
        with closing(sqlite3.connect(api.state / "accounts.sqlite3")) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM room_gifts").fetchone()[0], 0)

    def test_offline_backup_recovery_drill(self):
        api = self.center
        backup = api.root / "backup"
        restored = api.root / "restored"
        with api.server(test=True):
            owner = api.register("owner@example.test")
            member = api.register("member@example.test")
            applicant = api.register("pending@example.test")
            room = self.request("rooms/create", {"name": "恢复测试"}, owner)["room"]
            base = {"roomId": room["id"]}
            invite = self.request("rooms/invite", base, owner)
            self.assertEqual(self.request("rooms/join", invite, member)["status"], "member")
            target = dict(base, userId=member["user"]["id"])
            self.request("rooms/mute", dict(target, muted=True), owner)
            self.request("social/request", {"userId": member["user"]["id"]}, owner)
            self.request("social/accept", {"userId": owner["user"]["id"]}, member)
            self.request("social/list", {}, member)
            self.request("social/send", {"userId": member["user"]["id"], "text": "test-dm-only"}, owner)
            current = self.request("rooms/claim", base, member)
            self.tool("backup", api.state, backup, success=False)
            self.assertFalse(backup.exists())

        # The offline utility deliberately has no test database switch. Build
        # an isolated production-shaped directory from the synthetic accounts.
        db = api.state / "accounts.sqlite3"
        (api.state / "accounts-test.sqlite3").rename(db)
        # Exercise the directory lock with a real SQLite snapshot in place.
        with api.server(test=True):
            self.tool("backup", api.state, backup, success=False)
            self.assertFalse(backup.exists())
        nodes = api.state / "nodes.json"
        nodes.write_text("[]")
        nodes.chmod(0o600)
        with closing(sqlite3.connect(db)) as store, store:
            # The backup still has to discard pending requests from older databases.
            store.execute("INSERT INTO room_members(room_id,user_id,status,joined) VALUES(?,?,'pending',1)",
                          (room["id"], applicant["user"]["id"]))
            store.execute("INSERT INTO room_gifts VALUES(?,?)", (b"a"*32, 2_000_000_000_000))
            store.execute("INSERT INTO room_style VALUES(?,?,?,1)", (room["id"], "周六集合", "sunset"))
        source_bytes = db.read_bytes()
        nodes.chmod(0o644)
        self.tool("backup", api.state, backup, success=False)
        self.assertFalse(backup.exists())
        nodes.chmod(0o600)
        self.tool("backup", api.state, backup)
        self.assertEqual({p.name for p in backup.iterdir()},
                         {"accounts.sqlite3", "nodes.json", "weavora-backup.json"})
        self.assertTrue(db.read_bytes() == source_bytes)
        backup_db = backup / "accounts.sqlite3"
        self.assertEqual(backup.stat().st_mode & 0o777, 0o700)
        self.assertTrue(all(p.stat().st_mode & 0o777 == 0o600 for p in backup.iterdir()))
        with closing(sqlite3.connect(backup_db)) as store:
            self.assertEqual(store.execute("SELECT count(*) FROM room_gifts").fetchone()[0], 0)
        backup_bytes = backup_db.read_bytes()
        self.assertTrue(all(text.encode() not in backup_bytes for text in [
            "test-dm-only", current["lease"], owner["token"], invite["invite"]]))
        for value in (owner["token"], member["token"], applicant["token"], "weavora/direct-join/v1/" + invite["invite"]):
            digest = hashlib.sha256(value.encode()).digest()
            self.assertTrue(digest in source_bytes)
            self.assertTrue(digest not in backup_bytes)
        with closing(sqlite3.connect(db)) as source:
            self.assertEqual(source.execute("SELECT count(*) FROM sessions").fetchone()[0], 3)
            self.assertEqual(source.execute("SELECT count(*) FROM room_invites").fetchone()[0], 1)
        self.tool("backup", api.state, backup, success=False)
        backup.chmod(0o755)
        self.tool("restore", backup, restored, success=False)
        self.assertFalse(restored.exists())
        backup.chmod(0o700)
        self.tool("restore", backup, restored)
        self.assertEqual({p.name for p in restored.iterdir()}, {"accounts.sqlite3", "nodes.json"})
        self.assertEqual(restored.stat().st_mode & 0o777, 0o700)
        self.assertTrue(all(p.stat().st_mode & 0o777 == 0o600 for p in restored.iterdir()))
        self.tool("restore", backup, restored, success=False)
        (backup / "nodes.json").write_text("[ ]")
        invalid = api.root / "invalid"
        self.tool("restore", backup, invalid, success=False)
        self.assertFalse(invalid.exists())
        (backup / "nodes.json").unlink()
        (backup / "nodes.json").symlink_to(nodes)
        self.tool("restore", backup, invalid, success=False)
        self.assertFalse(invalid.exists())

        api.state = restored
        (restored / "accounts.sqlite3").rename(restored / "accounts-test.sqlite3")
        with api.server(test=True):
            self.request("account/me", {}, owner, statuses=(401,))
            self.request("account/me", {}, member, statuses=(401,))
            owner2 = api.login("owner@example.test")
            member2 = api.login("member@example.test")
            self.assertEqual(owner2["user"]["id"], owner["user"]["id"])
            self.assertEqual(owner2["user"]["playerId"], owner["user"]["playerId"])
            self.assertEqual(member2["user"]["playerId"], member["user"]["playerId"])
            detail = self.request("rooms/get", base, owner2)
            self.assertEqual(detail["room"]["role"], "owner")
            self.assertEqual(detail["room"]["memberCount"], 2)
            self.assertEqual(detail["room"]["notice"], "周六集合")
            self.assertEqual(detail["room"]["theme"], "sunset")
            self.assertTrue(detail["room"]["unlocked"])
            self.assertFalse(detail["room"]["online"])
            self.assertEqual(detail["room"]["pendingCount"], 0)
            self.assertTrue(detail["members"][1]["muted"])
            self.assertEqual(self.request("social/list", {}, member2)["friends"][0]["id"], owner["user"]["id"])
            self.assertEqual(self.request("social/inbox", {}, member2)["messages"], [])
            self.request("rooms/join", invite, member2, statuses=(404,))
            fresh = self.request("rooms/claim", base, member2)
            self.assertGreater(fresh["epoch"], current["epoch"])
            self.request("rooms/renew", dict(base, lease=current["lease"]), member2, statuses=(400,))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    Recovery.binary = parser.parse_args().binary.resolve()
    unittest.main(argv=[__file__])
