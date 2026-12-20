#!/usr/bin/env python3
"""Offline central-state backup or restore into a brand-new private directory."""

import argparse
from contextlib import closing, contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import sys


DB = "accounts.sqlite3"
NODES = "nodes.json"
INDEX = "weavora-backup.json"
FORMAT = 1
REQUIRED = {"users", "sessions", "rooms", "room_members", "room_invites", "friendships", "blocks"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


@contextmanager
def private_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        require(not info.st_mode & 0o077, "数据目录必须为私有目录（0700）")
        require(os.geteuid() in (0, info.st_uid), "数据目录属于其他用户")
        try:
            # The Linux registry takes the same advisory lock for its lifetime.
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError("目录正在使用。请先停止主站，或等待其他备份命令结束") from error
        yield
    finally:
        os.close(fd)


def private_file(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and not info.st_mode & 0o077,
            "拒绝读取非普通文件、链接或权限过宽的文件。私有文件权限应为 0600")


def write_new(path, data):
    with path.open("xb") as out:
        out.write(data)
        out.flush()
        os.fsync(out.fileno())


def checksum(path):
    value = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(256 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()


def check_database(db):
    db.execute("PRAGMA trusted_schema=OFF")
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
    require(REQUIRED <= tables, "数据库缺少主站必需的数据表，请使用匹配版本")
    require(db.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "数据库完整性校验未通过")
    require(db.execute("PRAGMA foreign_key_check").fetchone() is None, "数据库关联校验未通过")


def snapshot(source, target):
    # Use SQLite's own snapshot even offline. Never copy the main file in
    # isolation from journal state or attempt a repair on the source.
    with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as src:
        check_database(src)
        write_new(target, b"")
        with closing(sqlite3.connect(target)) as copy:
            src.backup(copy)
            copy.execute("PRAGMA trusted_schema=OFF")
            copy.execute("PRAGMA journal_mode=DELETE")
            copy.execute("PRAGMA secure_delete=ON")
            with copy:
                # A restored snapshot must not resurrect revoked devices or links.
                copy.execute("DELETE FROM sessions")
                copy.execute("DELETE FROM room_invites")
                # Discard outstanding gift codes so a restore cannot spend them twice.
                if copy.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='room_gifts'").fetchone():
                    copy.execute("DELETE FROM room_gifts")
                copy.execute("DELETE FROM room_members WHERE status='pending'")
            check_database(copy)
    private_file(target)


def run(action, source, target):
    source = source.absolute()
    target = target.absolute()
    require(not target.is_relative_to(source) and not target.resolve().is_relative_to(source.resolve()),
            "请使用源目录以外的新目录")
    require(not target.exists() and not target.is_symlink(), "目标路径已存在，拒绝覆盖")
    require(target.parent.is_dir(), "请先创建可信的上级目录")
    parent = target.parent.stat()
    require(not parent.st_mode & 0o022, "目标的上级目录不应允许组或其他人写入")
    with private_directory(source):
        files = {DB}
        existing = {f.name for f in source.iterdir()}
        if NODES in existing:
            files.add(NODES)
        for name in files:
            private_file(source / name)
        if action == "restore":
            require(existing == files | {INDEX}, "备份目录内容不符")
            private_file(source / INDEX)
            manifest = json.loads((source / INDEX).read_bytes())
            require(isinstance(manifest, dict) and manifest.get("format") == FORMAT, "未知的备份格式")
            require(manifest.get("sha256") == {n: checksum(source / n) for n in files},
                    "备份校验失败，请保留原件并检查备份来源")
        else:
            for suffix in ("-journal", "-wal", "-shm"):
                if DB + suffix in existing:
                    private_file(source / (DB + suffix))
        if NODES in files:
            nodes = (source / NODES).read_bytes()
            require(isinstance(json.loads(nodes), list), "节点目录格式异常")

        # Never merge, rename over, chmod or remove an existing destination.
        target.mkdir(mode=0o700, exist_ok=False)
        with private_directory(target):
            snapshot(source / DB, target / DB)
            if NODES in files:
                write_new(target / NODES, nodes)
            if action == "backup":
                metadata = {
                    "format": FORMAT,
                    "created": datetime.now(timezone.utc).isoformat(),
                    "sha256": {n: checksum(target / n) for n in files},
                }
                write_new(target / INDEX, json.dumps(metadata, sort_keys=True).encode())
            for directory in [target, target.parent]:
                fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["backup", "restore"])
    parser.add_argument("source", type=Path, help="Stopped center state or verified backup directory")
    parser.add_argument("target", type=Path, help="New directory in a trusted parent, never an existing path")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        run(args.action, args.source, args.target)
    except (ValueError, OSError, sqlite3.Error) as exc:
        print(f"操作失败，{exc}。若生成了未完成的目录，请勿使用。", file=sys.stderr)
        return 1
    print("备份和数据校验已完成。" if args.action == "backup" else "恢复副本已校验，尚未切换线上数据。")
    print("登录会话、房间邀请和未审核申请已从副本移除。请在恢复后重新登录、生成邀请。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
