"""Provision only disposable loopback identities for https.mjs."""
import hashlib
import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

from accounts import Accounts

fixture = Accounts()
fixture.binary = sys.argv[1]
fixture.setUp()
try:
    fixture.password = "isolated-password"
    if len(sys.argv)>2:
        # Seed a test-only Argon2 hash using the same site binding as the client.
        salt = ("weavora/isolated-test/v1/" + sys.argv[2]).encode()
        fixture.password = hashlib.pbkdf2_hmac("sha256",fixture.password.encode(),salt,600_000).hex()
    with fixture.server(test=True):
        fixture.register("template@example.test")
        players = [fixture.register(f"ip{i}@example.test") for i in range(3)]
    for name in (["accounts-ip-test"] if len(sys.argv)>2 else ["accounts"]):
        path = Path("registry", name + ".sqlite3")
        assert path.is_file()
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("ATTACH DATABASE ? AS fixture", (str(fixture.state / "accounts-test.sqlite3"),))
            if name == "accounts":
                for n in range(1, 13):
                    uid = f"{n:032x}"
                    db.execute("INSERT INTO users VALUES(?,?,?,0)", (uid, f"Player {n}", f"player{n}@example.test"))
                    db.execute("INSERT INTO player_ids(player_id,user_id) VALUES(?,?)", (str(10000000 + n), uid))
                    db.execute("INSERT INTO passwords SELECT ?,hash FROM fixture.passwords LIMIT 1", (uid,))
            else:
                db.execute("INSERT INTO users SELECT * FROM fixture.users")
                db.execute("INSERT INTO player_ids SELECT * FROM fixture.player_ids")
                db.execute("INSERT INTO passwords SELECT * FROM fixture.passwords")
    print(json.dumps(players))
finally:
    fixture.doCleanups()
