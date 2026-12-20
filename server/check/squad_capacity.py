"""Local HTTP smoke test with 80 temporary test accounts. Never contacts an external server."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from time import perf_counter

from accounts import Accounts
from rooms_recovery import resident_kib


def check(binary):
    api = Accounts()
    api.binary = binary.resolve()
    api.setUp()
    users = []
    try:
        # Populate the disposable fixture in batches before starting the timed run.
        for batch in range(8):
            with api.server(test=True):
                users.extend(api.register(f"p{batch}-{i}@example.test") for i in range(10))
        with api.server(test=True) as process:
            def send(action, body, user=users[0]):
                return api.call("rooms/" + action, body, user["token"])

            room = send("create", {"name": "capacity", "max": 80})["room"]["id"]
            base = {"roomId": room}
            invite = send("invite", base)
            for user in users[1:]:
                accepted = send("join", invite, user)
                assert accepted == dict(base, ok=True, status="member")
            info = send("get", base)
            assert info["room"]["memberCount"] == 80 and not info["pending"]
            assert len({member["playerId"] for member in info["members"]}) == 80
            first = send("hall", dict(base, nonce="a"*32, text="start"))
            cursor = dict(base, after=first["first"], instance=first["instance"])
            with ThreadPoolExecutor(max_workers=16) as pool:
                for size in (0, 80, 500):
                    count = 10 if size else 0
                    for i in range(count):
                        send("hall", dict(cursor, nonce=f"{size*10+i:032x}", text="测"*size), users[i+1])

                    def receive(user):
                        result = send("hall", cursor, user)
                        assert not result["reset"] and len(result["posts"]) == count
                        assert not result["activities"]
                        return len(json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode())

                    start = perf_counter()
                    total = sum(pool.map(receive, users))
                    elapsed = perf_counter() - start
                    print(f"80 readers, {count} x {size} CJK, {total} response bytes, "
                          f"{elapsed*1000:.0f} ms batch, {total*8/3.5e6:.3f} Mbps over 3.5 s, "
                          f"{resident_kib(process)} KiB RSS")
                    if count:
                        cursor["after"] = send("hall", cursor)["posts"][-1]["seq"]
    finally:
        api.doCleanups()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    check(parser.parse_args().binary)
