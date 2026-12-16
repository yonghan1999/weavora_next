"""Verify and stage the two Linux executables without running package code."""

import gzip
import hashlib
from http.client import HTTPException
import io
import json
import os
from pathlib import Path
import re
import stat
import tarfile
from typing import Optional
from urllib.request import HTTPRedirectHandler, Request, build_opener
import zipfile
import zlib


_REPO = "yonghan1999/weavora_next"
_API = f"https://api.github.com/repos/{_REPO}/actions"
_ARTIFACT = "Weavora-signald-Linux"
_SUMS = "SHA256SUMS.txt"
_MACHINES = {"amd64": 62, "arm64": 183}
_BINARY = "weavora-signald"
_SCRIPT = "register-node.sh"
_ZIP_LIMIT = 16 << 20
_PACKAGE_LIMIT = 8 << 20
_TAR_LIMIT = 32 << 20


def _read(stream, limit):
    data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError("下载或解压内容超出大小限制")
    return data


class _HTTPSRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not newurl.startswith("https://"):
            raise ValueError("下载重定向必须使用 HTTPS")
        if req.full_url.startswith(_API + "/") and not req.full_url.endswith("/zip"):
            raise ValueError("不接受 GitHub 构建信息重定向")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _download(url, limit):
    request = Request(url, headers={"User-Agent": "Weavora-installer"})
    token = os.environ.get("GH_TOKEN")
    if token and url.startswith(_API + "/"):
        # urllib copies ordinary headers to the signed storage URL on redirects.
        request.add_unredirected_header("Authorization", "Bearer " + token)
    with build_opener(_HTTPSRedirect).open(request, timeout=30) as response:
        return _read(response, limit)


def _latest():
    query = "branch=main&event=push&status=success&per_page=5"
    url = f"{_API}/workflows/windows.yml/runs?{query}"
    runs = json.loads(_download(url, 1 << 20))["workflow_runs"]
    for run in runs[:5]:
        rid, repo = run["id"], run["repository"]
        if not (
            type(rid) is int and rid > 0
            and run["path"] == ".github/workflows/windows.yml"
            and run["event"] == "push" and run["head_branch"] == "main"
            and run["status"] == "completed" and run["conclusion"] == "success"
            and repo["full_name"] == run["head_repository"]["full_name"] == _REPO
            and repo["id"] == run["head_repository"]["id"]
            and re.fullmatch("[0-9a-f]{40}", run["head_sha"])
        ):
            raise ValueError("构建信息不符")
        artifacts = json.loads(_download(f"{_API}/runs/{rid}/artifacts", 1 << 20))
        for artifact in artifacts["artifacts"]:
            if artifact["name"] != _ARTIFACT or artifact["expired"] is not False:
                continue
            origin, aid = artifact["workflow_run"], artifact["id"]
            if not (
                type(aid) is int and aid > 0
                and origin["id"] == rid and origin["head_branch"] == "main"
                and origin["repository_id"] == origin["head_repository_id"] == repo["id"]
                and origin["head_sha"] == run["head_sha"]
                and re.fullmatch("sha256:[0-9a-f]{64}", artifact["digest"])
            ):
                raise ValueError("构建产物来源不符")
            if os.environ.get("GH_TOKEN"):
                url = f"{_API}/artifacts/{aid}/zip"
            else:
                url = f"https://nightly.link/{_REPO}/actions/runs/{rid}/{_ARTIFACT}.zip"
            data = _download(url, _ZIP_LIMIT)
            if "sha256:" + hashlib.sha256(data).hexdigest() != artifact["digest"]:
                raise ValueError("GitHub 构建产物摘要不符")
            return data
    raise ValueError("没有可用的构建产物")


def _online():
    try:
        return _latest()
    except (OSError, HTTPException, ValueError, KeyError, TypeError, RecursionError):
        # Network errors may contain a signed URL or an invalid header value.
        raise RuntimeError(
            "无法获取或验证 GitHub 构建。可设置有 Actions 读取权限的 GH_TOKEN，"
            "或从成功的 main 构建下载并指定 --bundle /路径/Weavora-signald-Linux.zip"
        ) from None


def read_file(path, limit):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"缺少普通文件 {path.name}")
    with path.open("rb") as stream:
        return _read(stream, limit)


def _package(read, arch, requested=None):
    manifest = read(_SUMS, 16384).decode("ascii")
    pattern = re.compile(
        rf"([0-9a-fA-F]{{64}}) [ *](Weavora-signald-([0-9]+\.[0-9]+\.[0-9]+)-Linux-{arch}\.tar\.gz)"
    )
    matches = [m for line in manifest.splitlines() if (m := pattern.fullmatch(line))]
    if len(matches) != 1:
        raise ValueError(f"{_SUMS} 必须只列出一个 {arch} 信令包")
    digest, name, version = matches[0].groups()
    if requested is not None and name != requested:
        raise ValueError(f"指定的包与 {_SUMS} 中的 {arch} 信令包不符")
    data = read(name, _PACKAGE_LIMIT)
    if hashlib.sha256(data).hexdigest() != digest.lower():
        raise ValueError(f"{arch} 信令包 SHA-256 校验失败")
    return version, name[:-len(".tar.gz")], data


def _zip(data, arch):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        names = archive.namelist()
        if len(names) > 64 or len(names) != len(set(names)):
            raise ValueError("ZIP 文件数量异常或存在重复条目")
        for entry in archive.infolist():
            if (not re.fullmatch(r"[a-zA-Z0-9_.-]+", entry.orig_filename)
                    or entry.filename in (".", "..")
                    or stat.S_IFMT(entry.external_attr >> 16) not in (0, stat.S_IFREG)
                    or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
                raise ValueError("ZIP 中有不安全的条目")

        def read(name, limit):
            if name not in names:
                raise ValueError(f"ZIP 中缺少 {name}")
            with archive.open(name) as stream:
                return _read(stream, limit)

        return _package(read, arch)


def _executables(root, package, arch):
    # Bound gzip expansion before tarfile can follow extended headers or offsets.
    with gzip.GzipFile(fileobj=io.BytesIO(package)) as stream:
        raw = _read(stream, _TAR_LIMIT)
    files, seen = {}, set()
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as archive:
        for entry in archive:
            parts = entry.name.split("/")
            if (parts[0] != root or entry.name in seen or len(seen) >= 256
                    or any(p in ("", ".", "..") or "\\" in p for p in parts)):
                raise ValueError("信令包中有不安全或重复的路径")
            seen.add(entry.name)
            if entry.isdir():
                continue
            if (entry.type not in (tarfile.REGTYPE, tarfile.AREGTYPE)
                    or entry.issparse() or entry.size < 0 or entry.size > len(raw)):
                raise ValueError("信令包中有异常文件或链接")
            if len(parts) == 2 and parts[1] in (_BINARY, _SCRIPT):
                files[parts[1]] = archive.extractfile(entry).read()
    if set(files) != {_BINARY, _SCRIPT}:
        raise ValueError("信令包中缺少服务程序或注册脚本")
    check_elf(files[_BINARY], arch)
    if not files[_SCRIPT].startswith(b"#!/bin/sh\n"):
        raise ValueError("注册脚本格式异常")
    return files


def check_elf(binary: bytes, arch: str) -> None:
    if (len(binary) < 64 or not binary.startswith(b"\x7fELF\x02\x01\x01")
            or int.from_bytes(binary[18:20], "little") != _MACHINES.get(arch)):
        raise ValueError(f"服务程序不是 {arch} 的 64 位 Linux ELF 文件")


def obtain(destination: Path, arch: str, source: Optional[Path] = None) -> str:
    """Stage verified files in a caller-owned empty directory, returning x.y.z."""
    if arch not in _MACHINES:
        raise ValueError("仅支持 amd64、arm64")
    try:
        if destination.is_symlink() or not destination.is_dir() or any(destination.iterdir()):
            raise ValueError("安装暂存目录必须是已存在的空目录")
        if source is None:
            version, root, data = _zip(_online(), arch)
        elif source.is_dir():
            version, root, data = _package(lambda name, n: read_file(source / name, n), arch)
        elif source.suffix.lower() == ".zip":
            version, root, data = _zip(read_file(source, _ZIP_LIMIT), arch)
        else:
            version, root, data = _package(
                lambda name, n: read_file(source.parent / name, n), arch, source.name
            )
        for name, content in _executables(root, data, arch).items():
            with (destination / name).open("xb") as target:
                target.write(content)
                os.fchmod(target.fileno(), 0o755)
        return version
    except (EOFError, OverflowError, tarfile.TarError, zipfile.BadZipFile, zlib.error):
        raise ValueError("信令压缩包损坏") from None
    except OSError as exc:
        raise RuntimeError(f"信令包读写失败，{exc.strerror or '请检查压缩包和目录权限'}") from None
