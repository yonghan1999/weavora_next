#!/usr/bin/env python3
"""Issue one room theme code for a trusted operator on the center host."""
from contextlib import closing
from hashlib import sha256
from pathlib import Path
import argparse
import os
import secrets
import sqlite3
import stat
import time


def issue(directory, days, *, ip_test=False):
    path = directory / ("accounts-ip-test.sqlite3" if ip_test else "accounts.sqlite3")
    folder, file = directory.lstat(), path.lstat()
    if (not stat.S_ISDIR(folder.st_mode) or not stat.S_ISREG(file.st_mode)
            or file.st_nlink != 1 or folder.st_mode & 0o077 or file.st_mode & 0o077
            or folder.st_uid != os.geteuid() or file.st_uid != os.geteuid()):
        raise ValueError("请以主站服务用户运行，检查数据目录和账号库权限")
    now = int(time.time() * 1000)
    code = secrets.token_hex(16)
    with closing(sqlite3.connect(path.absolute().as_uri() + "?mode=rw", uri=True)) as db, db:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("DELETE FROM room_gifts WHERE expires<=?", (now,))
        db.execute("INSERT INTO room_gifts(hash,expires) VALUES(?,?)",
                   (sha256(code.encode()).digest(), now + days * 86400000))
    return "-".join(code[i:i+8] for i in range(0, 32, 8))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="生成一张单房间主题兑换码，默认使用常规账号库。只显示一次，请勿写入日志。")
    parser.add_argument("directory", type=Path, help="主站私有数据目录")
    parser.add_argument("--days", type=int, default=30, help="兑换期限，默认 30 天")
    parser.add_argument("--ip-test", action="store_true", help="仅在隔离的 IP 测试库签发")
    args = parser.parse_args()
    if not 1 <= args.days <= 365:
        parser.error("请输入 1 到 365 之间的天数")
    try:
        print(issue(args.directory, args.days, ip_test=args.ip_test))
    except (ValueError, OSError, sqlite3.Error) as error:
        parser.error(str(error))
