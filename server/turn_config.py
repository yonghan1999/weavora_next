"""Generate or check private coturn files. Never install, restart or modify a service."""

import argparse
from contextlib import ExitStack
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import socket
import ssl
import stat
import sys

# Only IPv4 relay sockets are configured. Block v6 (including mapped addresses)
# and non-public v4 destinations, regardless of the host's route table.
PRIVATE = ("10.0.0.0/8", "100.64.0.0/10", "172.16.0.0/12", "192.168.0.0/16")
BLOCK = PRIVATE + (
    "0.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16", "192.0.0.0/24",
    "192.0.2.0/24", "192.88.99.0/24", "198.18.0.0/15", "198.51.100.0/24",
    "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4", "::/0",
)
LIMITS = {
    "port": (3478, 1024, 65535), "tls_port": (5349, 1024, 65535),
    "min_port": (49160, 1024, 65535), "max_port": (49359, 1024, 65535),
    "user_quota": (24, 1, 4096), "total_quota": (160, 1, 4096),
    "max_bps": (1_000_000, 1, 2_147_483_647), "bps_capacity": (10_000_000, 1, 2_147_483_647),
}


class ConfigError(ValueError):
    """Safe diagnostic, without echoed values."""


def require(condition, message):
    if not condition:
        raise ConfigError(message)


def private(path):
    s = path.lstat()
    require(stat.S_ISREG(s.st_mode) and stat.S_IMODE(s.st_mode) == 0o600 and
            s.st_uid == os.geteuid() and s.st_nlink == 1 and s.st_size <= 16384,
            "配置须是当前用户所有、权限 0600 的独立普通文件")
    return path.read_bytes()


def secret_from(path):
    # Only accept a dedicated fragment. Never copy the center's SMTP settings.
    match = re.fullmatch(rb"WEAVORA_TURN_URLS=[^\n]+\nWEAVORA_TURN_SECRET=([0-9a-f]{64})\n", private(path))
    require(match is not None, "请提供本工具生成的 turn.env，勿使用主站账号文件")
    return match[1].decode("ascii")


def render(p, secret):
    for key, (_, low, high) in LIMITS.items():
        require(type(p[key]) is int and low <= p[key] <= high, "端口、配额或带宽超出范围")
    ports = [p["port"], p["tls_port"]]
    require(p["min_port"] <= p["max_port"] and len(set(ports)) == 2 and
            all(not p["min_port"] <= port <= p["max_port"] for port in ports),
            "监听端口和中转端口范围必须彼此独立")
    require(p["user_quota"] <= p["total_quota"] <= p["max_port"] - p["min_port"] + 1 and
            p["max_bps"] <= p["bps_capacity"], "配额、端口数或带宽上限不匹配")

    public = ipaddress.IPv4Address(p["public_ip"])
    listen = ipaddress.IPv4Address(p["listen_ip"] or public)
    require(public.is_global and not any(public in ipaddress.ip_network(s) for s in BLOCK),
            "请指定真实公网 IPv4")
    require(listen == public or any(listen in ipaddress.ip_network(s) for s in PRIVATE),
            "监听地址须为该公网 IPv4，或一一映射的私网 IPv4")
    host = p["host"] or str(public)
    require(host == str(public) or (len(host) <= 253 and re.fullmatch(
        r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", host)),
        "请使用小写公网域名或省略 --host 直接使用公网 IP")
    require(bool(p["cert"]) == bool(p["key"]), "证书与私钥必须同时指定")
    require(isinstance(p["deny"], list) and len(p["deny"]) <= 64, "最多添加 64 个管理网段")
    lines = [
        f"realm={host}", f"listening-ip={listen}", f"relay-ip={listen}",
        f"listening-port={ports[0]}", "fingerprint", "use-auth-secret",
        f"static-auth-secret={secret}", "no-cli", "no-stun", "no-dtls",
        "no-multicast-peers", "no-tcp-relay", "no-dynamic-ip-list", "no-software-attribute",
        "userdb=:memory:", "log-file=stdout", "relay-threads=2",
    ]
    if listen != public:
        lines.append(f"external-ip={public}/{listen}")
    urls = [f"turn:{host}:{ports[0]}?transport={mode}" for mode in ("udp", "tcp")]
    if p["cert"]:
        for name in ("cert", "key"):
            require(re.fullmatch(r"/[a-zA-Z0-9/._-]{1,512}", p[name]) and ".." not in Path(p[name]).parts,
                    "证书和私钥须使用无空格的绝对路径")
        lines += [f"tls-listening-port={ports[1]}", f'cert={p["cert"]}', f'pkey={p["key"]}',
                  "no-tlsv1", "no-tlsv1_1"]
        urls.append(f"turns:{host}:{ports[1]}?transport=tcp")
    else:
        lines.append("no-tls")
    for key in LIMITS:
        if key not in ("port", "tls_port"):
            lines.append(f'{key.replace("_", "-")}={p[key]}')
    for cidr in (*BLOCK, *p["deny"]):
        require(isinstance(cidr, str) and "%" not in cidr, "管理网段格式错误")
        network = ipaddress.ip_network(cidr)
        require(public not in network, "封禁中转机的公网地址会阻止两端共用此中转机")
        lines.append(f"denied-peer-ip={network.network_address}-{network.broadcast_address}")
    return {
        "settings.json": json.dumps(p, sort_keys=True, indent=2) + "\n",
        "turnserver.conf": "\n".join(lines) + "\n",
        "turn.env": f'WEAVORA_TURN_URLS={",".join(urls)}\nWEAVORA_TURN_SECRET={secret}\n',
    }


def create(directory, config, share):
    files = render(config, secret_from(share) if share else secrets.token_hex(32))
    parent = directory.parent.lstat()
    require(stat.S_ISDIR(parent.st_mode) and parent.st_uid == os.geteuid() and
            not parent.st_mode & 0o022, "请使用当前用户所有、其他用户不可写的父目录")
    directory.mkdir(mode=0o700)
    for name, value in files.items():
        with (directory / name).open("x", encoding="ascii") as handle:
            os.fchmod(handle.fileno(), 0o600)
            handle.write(value)


def check(directory, probe):
    s = directory.lstat()
    require(stat.S_ISDIR(s.st_mode) and stat.S_IMODE(s.st_mode) == 0o700 and s.st_uid == os.geteuid(),
            "配置目录须为当前用户所有、权限 0700 的真实目录")
    p = json.loads(private(directory / "settings.json"))
    for name, value in render(p, secret_from(directory / "turn.env")).items():
        require(secrets.compare_digest(private(directory / name), value.encode("ascii")),
                "文件不一致或已修改，请重新生成并核对配置")
    if probe:
        if p["cert"]:
            try:
                ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(p["cert"], p["key"], password=b"")
            except OSError:
                raise ConfigError("无法读取或配对 TLS 证书和私钥，请检查路径、格式与权限") from None
        address = p["listen_ip"] or p["public_ip"]

        def bind(sock, port):
            try:
                sock.bind((address, port))
            except OSError:
                protocol = "UDP" if sock.type == socket.SOCK_DGRAM else "TCP"
                raise ConfigError(f"无法绑定 {protocol} {port}，请检查本机监听 IP 和端口占用") from None

        with ExitStack() as stack:
            endpoints = [(socket.SOCK_STREAM, p["port"]), (socket.SOCK_DGRAM, p["port"])]
            if p["cert"]:
                endpoints.append((socket.SOCK_STREAM, p["tls_port"]))
            for kind, port in endpoints:
                bind(stack.enter_context(socket.socket(socket.AF_INET, kind)), port)
            for port in range(p["min_port"], p["max_port"] + 1):
                with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
                    bind(udp, port)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    commands = parser.add_subparsers(dest="command", required=True)
    new = commands.add_parser("create", help="输出到全新目录，拒绝覆盖", allow_abbrev=False)
    new.add_argument("directory", type=Path)
    new.add_argument("--public-ip", required=True)
    new.add_argument("--host", help="可选公网域名，默认使用公网 IPv4")
    new.add_argument("--listen-ip", help="云主机映射的私网 IPv4，默认使用公网 IPv4")
    new.add_argument("--share", type=Path, help="复用可信中转机的私有 turn.env 中的随机密钥")
    new.add_argument("--deny", action="append", default=[], help="额外禁止访问的管理网段，可多次传入")
    new.add_argument("--cert")
    new.add_argument("--key")
    for key, (default, low, high) in LIMITS.items():
        new.add_argument("--" + key.replace("_", "-"), type=int, default=default,
                         help=f"{low}..{high}，默认 {default}")
    verify = commands.add_parser("check", help="校验私有目录和文件一致性", allow_abbrev=False)
    verify.add_argument("directory", type=Path)
    verify.add_argument("--probe", action="store_true", help="另在目标机启动前检查证书密钥配对和端口占用")
    args = vars(parser.parse_args())
    directory = args.pop("directory")
    try:
        if args.pop("command") == "create":
            share = args.pop("share")
            create(directory, args, share)
        check(directory, args.get("probe", False))
        print("配置校验通过，未启动或修改任何服务。请按 TURN.md 手动部署。")
    except FileExistsError:
        sys.exit("目录已存在，为避免覆盖密钥，请选择新目录。")
    except ConfigError as err:
        sys.exit(str(err))
    except (OSError, TypeError, KeyError, ValueError, RecursionError):
        sys.exit("校验失败，请检查配置格式、文件权限、网卡、端口占用及证书密钥。")


if __name__ == "__main__":
    os.umask(0o077)
    main()
