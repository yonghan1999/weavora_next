"""Weavora single-host deployment. Run through install.sh or /usr/local/sbin/weavora."""
import argparse
import contextlib
import fcntl
import grp
import hashlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import platform
import pwd
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import bundle
import containers
import tls

VERSION = "0.6.0"
OFFICIAL = "api.weavora.nullptr.work"
APP = Path("/opt/weavora")
ETC = Path("/etc/weavora")
STATE = Path("/var/lib/weavora")
PROXY_STATE = Path("/var/lib/weavora-proxy")
UNITS = Path("/etc/systemd/system")
COMMAND = Path("/usr/local/sbin/weavora")
SIGNAL = "weavora-signald.service"
PROXY = "weavora-proxy.service"
RENEW = "weavora-renew.timer"
HEART = "weavora-heartbeat.service"
SERVICES = [HEART, RENEW, "weavora-renew.service", PROXY, SIGNAL]
ACTIONS = {
    "install-center": "安装中心服务器",
    "install-node": "安装普通信令节点",
    "register": "向中心注册并启用心跳",
    "update": "更新信令服务",
    "rollback": "回滚信令服务",
    "status": "查看状态和检查连接",
    "logs": "查看最近日志",
    "uninstall": "卸载并保留数据与证书",
}


def arch_name():
    arch = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}
    if platform.system() != "Linux" or platform.machine().lower() not in arch:
        raise ValueError("请使用 x86_64 或 ARM64 Linux")
    return arch[platform.machine().lower()]


def public_host(value):
    """Canonical host for Caddy, ACME and the registry. No paths or ports."""
    value = value.strip().lower()
    if value.startswith("[") and value.endswith("]") and ":" in value:
        value = value[1:-1]
    if ":" in value or re.fullmatch(r"[0-9.]+", value):
        ip = ipaddress.ip_address(value)
        if (not ip.is_global or ip.is_multicast or "%" in value
                or (ip.version == 6 and ip not in ipaddress.ip_network("2000::/3"))
                or (ip.version == 6 and any(ip in ipaddress.ip_network(net)
                                             for net in ("2001::/23", "2002::/16", "3fff::/20")))
                or (ip.version == 4 and ip in ipaddress.ip_network("192.0.0.0/24"))
                or (ip.version == 4 and ip in ipaddress.ip_network("192.88.99.0/24"))):
            raise ValueError("需要公网 IP 地址")
        return str(ip)
    if (len(value) > 253 or not re.search(r"\.[a-z]+$", value)
            or value.endswith((".localhost", ".local", ".lan", ".home.arpa"))
            or not all(re.fullmatch("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", s)
                       for s in value.split("."))):
        raise ValueError("请填写公网 IP 或域名，不含协议、路径和端口")
    return value


def authority(host):
    return f"[{host}]" if ":" in host else host


def endpoint(host, insecure=False):
    return ("ws://" if insecure else "wss://") + authority(host) + "/ws"


def primary(cfg):
    return endpoint(cfg["host"], cfg.get("insecure", False))


def public_authority(value, default_port):
    match = re.fullmatch(r"(\[[a-fA-F0-9:]+\]|[a-zA-Z0-9.-]+)(?::([1-9][0-9]{0,4}))?", value)
    if not match or (match[2] and int(match[2]) > 65535):
        raise ValueError("请输入公网 IP 或域名，可带端口，不含路径或其他参数")
    host, port = match.groups()
    return authority(public_host(host)) + (":" + port if port and port != default_port else "")


def center_origin(value):
    if not value.startswith("https://"):
        raise ValueError("中心管理地址必须以 https:// 开头")
    return "https://" + public_authority(value.removeprefix("https://"), "443")


def check_alias(value, main):
    """The registry accepts only canonical public ws(s)://host[:port]/ws."""
    match = re.fullmatch(r"(wss?)://(.+)/ws", value)
    if not match:
        raise ValueError("副入口应为 ws://公网地址/ws 或 wss://公网地址/ws")
    scheme, address = match.groups()
    if public_authority(address, "80" if scheme == "ws" else "443") != address:
        raise ValueError("副入口请使用规范公网地址，省略默认端口")
    if value == main:
        raise ValueError("副入口不能与主入口相同")


def run(*args, **kwargs):
    return subprocess.run(args, check=True, stdin=subprocess.DEVNULL, **kwargs)


def system(*args):
    run("systemctl", *args)


def unit(host, role, heartbeat=False):
    start = f"{APP}/current/weavora-signald -listen 127.0.0.1:8765 -trusted-proxy 127.0.0.1"
    credentials = ""
    if role == "center" and not heartbeat:
        credentials = f"LoadCredential=accounts.env:{ETC}/credentials/accounts.env\nEnvironment=WEAVORA_ACCOUNT_FILE=%d/accounts.env\n"
        start += f" -registry {STATE} -public {endpoint(host)}"
    if heartbeat:
        start = f"{APP}/current/register-node.sh run {STATE}/registration"
    return f"""[Unit]
Description=Weavora {'node heartbeat' if heartbeat else 'signaling ' + role}
After={'network-online.target ' + SIGNAL if heartbeat else 'network.target'}

[Service]
User=weavora
Group=weavora
StateDirectory=weavora
StateDirectoryMode=0700
UMask=0077
{credentials}ExecStart={start}
Restart={'on-abnormal' if heartbeat else 'on-failure'}
RestartSec=3
LimitNOFILE=4096
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
CapabilityBoundingSet=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6

[Install]
WantedBy=multi-user.target
"""


def write(path, content, mode=0o644):
    """Atomic publication in a root-controlled directory."""
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        f.write(content.encode())
        os.fchmod(f.fileno(), mode)
    try:
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def save(cfg):
    write(ETC / "install.json", json.dumps(cfg, sort_keys=True) + "\n", 0o600)


def config():
    path = ETC / "install.json"
    if ETC.is_symlink() or path.is_symlink() or (ETC.exists() and (
            ETC.stat().st_uid != os.geteuid() or ETC.stat().st_mode & 0o022)):
        raise RuntimeError("安装目录权限不安全，请检查 /etc/weavora")
    if not path.exists():
        return None
    cfg = json.loads(path.read_text())
    if (cfg.get("role") not in ("center", "node") or public_host(cfg["host"]) != cfg["host"]
            or cfg.get("proxy") not in (None, "host-nginx")
            or (cfg.get("proxy") and not cfg.get("project"))
            or not isinstance(cfg.get("insecure", False), bool)
            or (cfg.get("insecure") and not cfg.get("proxy"))
            or (cfg.get("alias") and (not cfg.get("proxy") or cfg["role"] != "center"))
            or cfg.get("status") not in ("installing", "installed", "removed")):
        raise ValueError("安装记录损坏，请检查 /etc/weavora/install.json")
    if cfg.get("alias"):
        check_alias(cfg["alias"], primary(cfg))
    return cfg


def check_ports(docker=False, nginx=False):
    ports = (80, 443) if docker else (80, 443, 8765)
    addresses = [(socket.AF_INET, "0.0.0.0"), (socket.AF_INET6, "::")]
    if nginx:
        ports, addresses = (8765,), [(socket.AF_INET, "127.0.0.1")]
    for port in ports:
        for family, host in addresses:
            try:
                with socket.socket(family) as sock:
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                    sock.bind((host, port))
            except OSError as exc:
                if family == socket.AF_INET6 and exc.errno in (97, 99):
                    continue
                raise RuntimeError(f"无法监听 TCP {port}，请检查是否已有其他服务占用。不会停用现有服务。") from exc


def probe(cfg, port, directory):
    """Always connect to loopback, preserving the public Host and TLS SNI."""
    backend = port == 8765
    headers = {"X-Forwarded-For": "127.0.0.1"} if backend else {"Host": authority(cfg["host"])}
    for path in (["/healthz", "/v1/nodes"] if directory else ["/healthz"]):
        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", port, timeout=3)) as conn:
            if port == 443:
                conn.connect()
                conn.sock = ssl.create_default_context().wrap_socket(conn.sock, server_hostname=cfg["host"])
            conn.request("GET", path, headers=headers)
            res = conn.getresponse()
            if path == "/healthz":
                if res.status != 204:
                    raise ValueError(f"本机 {port} 健康接口未返回 204")
                continue
            if res.status != 200:
                raise ValueError(f"本机 {port} 中心目录未返回 200")
            nodes = json.loads(res.read(65536))["nodes"]
            expected = [primary(cfg)] + ([cfg["alias"]] if cfg.get("alias") else [])
            if len(nodes) < len(expected) or any(
                    not node["official"] or node["url"] != url for node, url in zip(nodes, expected)):
                raise ValueError("中心目录与配置不匹配")


def health(cfg, attempts=1, *, proxy=False):
    """On host Nginx the operator adds the include after installation.
    Probe that external configuration only for status and registration.
    """
    nginx = cfg.get("proxy") == "host-nginx"
    center = cfg["role"] == "center"
    for n in range(attempts):
        try:
            if nginx or not cfg.get("project"):
                probe(cfg, 8765, nginx and center)
            if not nginx or proxy:
                port = 80 if cfg.get("insecure") else 443
                probe(cfg, port, center)
                protocol = "HTTP" if port == 80 else "HTTPS"
                print(f"本机 {protocol} 主入口检查通过，公网可达性请从外网另行验证。")
            else:
                print("本机 127.0.0.1:8765 后端检查通过，尚未检查宿主机 Nginx。")
            return
        except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError) as exc:
            if n + 1 == attempts:
                raise RuntimeError(f"健康检查失败，{exc}") from exc
            time.sleep(1)


def preflight(cfg, host, role, docker=False, nginx=False):
    docker = docker or nginx
    if cfg and cfg["status"] != "removed":
        raise RuntimeError("已安装或上次安装中断。请查看状态，使用 update 或先执行 uninstall。")
    if cfg and not cfg.get("failed") and (cfg["host"], cfg["role"]) != (host, role):
        raise RuntimeError("保留的数据属于其他角色或地址，请先检查并备份 /etc/weavora 和 /var/lib/weavora。")
    if cfg and not cfg.get("failed") and (bool(cfg.get("project")) != docker
            or (cfg.get("proxy") == "host-nginx") != nginx):
        raise RuntimeError("保留的数据属于另一种安装方式，请使用原方式重装，避免丢失审核记录和证书。")
    paths = [APP, COMMAND, ETC / "Caddyfile", ETC / "tls"]
    for directory in [UNITS, Path("/run/systemd/system"), Path("/usr/lib/systemd/system"),
                      Path("/usr/local/lib/systemd/system"), Path("/lib/systemd/system")]:
        for name in SERVICES:
            paths.extend([directory / name, directory / (name + ".d")])
    if not cfg:
        paths.extend([ETC, STATE, PROXY_STATE])
    elif STATE.is_symlink() or PROXY_STATE.is_symlink():
        raise RuntimeError("服务数据目录不能是符号链接")
    for path in paths:
        if os.path.lexists(path):
            raise RuntimeError(f"已有文件或服务 {path}，不会覆盖，请先核对。")
    if docker:
        containers.check_engine()
        check_ports(docker=True, nginx=nginx)
        return
    for user in ["weavora", "weavora-proxy"]:
        try:
            group = grp.getgrnam(user)
        except KeyError:
            group = None
        try:
            item = pwd.getpwnam(user)
        except KeyError:
            if group is not None or Path("/var/lib", user).exists():
                raise RuntimeError(f"已有同名用户组或数据 {user}，请先核对。")
            continue
        if (not cfg or item.pw_uid == 0 or item.pw_dir != f"/var/lib/{user}"
                or item.pw_shell != "/usr/sbin/nologin" or not group
                or group.gr_gid != item.pw_gid or group.gr_mem):
            raise RuntimeError(f"已有同名账号 {user}，请先核对。")
    check_ports()


def prepare():
    env = dict(os.environ, DEBIAN_FRONTEND="noninteractive")
    run("apt-get", "update", env=env)
    run("apt-get", "install", "-y", "--no-install-recommends",
        "ca-certificates", "python3-venv", "curl", "openssl", "util-linux", "passwd", env=env)
    for user in ["weavora", "weavora-proxy"]:
        try:
            pwd.getpwnam(user)
        except KeyError:
            run("useradd", "--system", "--user-group", "--no-create-home", "--home-dir",
                f"/var/lib/{user}", "--shell", "/usr/sbin/nologin", user)


def staged_files(dest, arch, source):
    # A single extracted Linux tarball also includes an inner manifest.
    if source and source.is_dir() and (source / "SIGNAL-SHA256SUMS.txt").is_file():
        manifest = bundle.read_file(source / "SIGNAL-SHA256SUMS.txt", 16384).decode("ascii").splitlines()
        for name in ("VERSION", "weavora-signald", "register-node.sh"):
            data = bundle.read_file(source / name, 128 if name == "VERSION" else 8 << 20)
            if f"{hashlib.sha256(data).hexdigest()}  {name}" not in manifest:
                raise ValueError(f"{name} SHA-256 校验失败")
            if name == "VERSION":
                version = data.decode("ascii").strip()
                if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
                    raise ValueError("服务版本号无效")
                continue
            if name == "weavora-signald":
                bundle.check_elf(data, arch)
            elif not data.startswith(b"#!/bin/sh\n"):
                raise ValueError("注册脚本格式异常")
            (dest / name).write_bytes(data)
            (dest / name).chmod(0o755)
        return version
    return bundle.obtain(dest, arch, source)


def build_id(directory, version):
    digest = hashlib.sha256()
    for name in ("weavora-signald", "register-node.sh"):
        data = bundle.read_file(directory / name, 8 << 20)
        digest.update(hashlib.sha256(data).digest())
    return f"{version}-{digest.hexdigest()[:16]}"


@contextlib.contextmanager
def verified(arch, source, current=VERSION):
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        version = staged_files(directory, arch, source)
        os.environ.pop("GH_TOKEN", None)
        if not source:
            # Alpha6 restarted numbering at 0.6.0. Old 1.x artifacts can
            # still be listed as the latest successful build on main.
            candidate = tuple(map(int, version.split(".")))
            installed = tuple(map(int, current.split("-")[0].split(".")))
            if candidate[0] != int(VERSION.split(".")[0]) or candidate < installed:
                raise ValueError("最新成功构建的版本偏旧或编号系列不符，已停止自动安装。请用 --bundle 指定同版构建。")
        build = build_id(directory, version)
        print(f"已验证信令服务 {build} ({arch})")
        yield directory, build


def store(directory, build):
    releases = APP / "releases"
    releases.mkdir(mode=0o755, exist_ok=True)
    releases.chmod(0o755)
    if not (releases / build).exists():
        with tempfile.TemporaryDirectory(dir=releases) as tmp:
            release = Path(tmp) / build
            shutil.copytree(directory, release)
            release.chmod(0o755)
            release.rename(releases / build)


def check_build(build):
    if not re.fullmatch(r"\d+\.\d+\.\d+-[0-9a-f]{16}", build):
        raise ValueError("构建编号无效")
    release = APP / "releases" / build
    if release.is_symlink() or build_id(release, build.split("-")[0]) != build:
        raise ValueError("已保存的构建校验失败")
    return release


def activate(build):
    release = check_build(build)
    tmp = APP / ".next"
    tmp.unlink(missing_ok=True)
    tmp.symlink_to(release)
    tmp.replace(APP / "current")


def uninstall(cfg):
    # The ACME account and registration state are intentionally left intact.
    if cfg.get("project"):
        containers.Stack(APP, cfg).down()
    else:
        for name in SERVICES:
            if (UNITS / name).is_file():
                if name != "weavora-renew.service":
                    system("disable", "--now", name)
                else:
                    system("stop", name)
                (UNITS / name).unlink()
        system("daemon-reload")
    COMMAND.unlink(missing_ok=True)
    (ETC / "Caddyfile").unlink(missing_ok=True)
    for path in (ETC / "tls", APP):
        if path.exists():
            shutil.rmtree(path)
    retained = {"status": "removed", "host": cfg["host"], "role": cfg["role"],
                "failed": cfg["status"] == "installing" and cfg.get("first", False)}
    if cfg.get("project"):
        retained["project"] = cfg["project"]
        print("保留 Docker 项目标识和已有的数据卷", cfg["project"])
    if cfg.get("proxy") == "host-nginx":
        retained["proxy"] = "host-nginx"
        if cfg["status"] == "installed":
            print("保留 Nginx 片段。请从宿主机站点移除织界 include，检查配置后重载 Nginx。")
    save(retained)
    if cfg["status"] == "installing":
        print("已清理本次未完成的安装，保留已有数据。排除故障后可直接重新安装。")
    else:
        print("已停用并删除托管程序。保留证书、审核和注册数据，重新注册前请先核对原申请。")


def account_file(docker):
    # /etc/weavora must remain traversable to read the public proxy settings.
    # Only root can traverse this private subdirectory on the host. A single
    # file is bind-mounted read-only for container group 65532.
    directory = ETC / "credentials"
    directory.mkdir(mode=0o700, exist_ok=True)
    if (directory.is_symlink() or not directory.is_dir() or directory.stat().st_uid != os.geteuid()
            or directory.stat().st_mode & 0o077):
        raise RuntimeError("中心凭据目录必须由 root 私有，权限 0700")
    path = directory / "accounts.env"
    if not os.path.lexists(path):
        write(path, """# Weavora central settings. Values are literal. Do not quote them.
# WEAVORA_SMTP_HOST=smtp.example.org
# WEAVORA_SMTP_PORT=465
# WEAVORA_SMTP_TLS=tls
# WEAVORA_SMTP_USER=mailer@example.org
# WEAVORA_SMTP_PASSWORD=
# WEAVORA_SMTP_FROM=mailer@example.org
# WEAVORA_TURN_URLS=turn:relay.example.org:3478?transport=udp
# WEAVORA_TURN_SECRET=
# Optional temporary rooms on this center's /ws. Requires TURN above.
# Set relay quotas and restrict egress before enabling. See TURN.md.
# WEAVORA_GUEST_TURN=1
# WEAVORA_ACCOUNT_ORIGINS=https://play.example.org
# Optional isolated IP test. Requires nginx-ip-test.conf on the matching HTTP site.
# Plain HTTP can expose email codes and session tokens. Use test accounts only.
# WEAVORA_IP_TEST_CENTER=ws://<public-ip>:18080/ws
""", 0o600)
    info = path.lstat()
    if (path.is_symlink() or not path.is_file() or info.st_nlink != 1
            or info.st_uid != os.geteuid() or info.st_mode & 0o037 or info.st_size > 16384):
        raise RuntimeError("请核对中心凭据文件，须由 root 管理，不允许软链接或其他用户写入")
    if docker and os.geteuid() == 0:
        os.chown(path, 0, 65532)
    path.chmod(0o640 if docker else 0o600)
    return path


def nginx_snippets(role):
    # Never replace an operator's edits or leave a server block with a
    # dangling include on uninstall. Identical files can be reused.
    missing = {}
    for name, insecure in [("nginx-ws.conf", True), ("nginx-wss.conf", False)]:
        path = ETC / name
        text = containers.snippet(role == "center", insecure)
        if not os.path.lexists(path):
            missing[path] = text
        elif bundle.read_file(path, 65536) != text.encode():
            raise RuntimeError(f"已有不同配置 {path}，请先检查并备份，不会覆盖。")
    return missing


def prepare_ip_test_snippet():
    # Leave both existing server blocks untouched. Administrators must opt in
    # separately in accounts.env and in the matching IP site's server block.
    path = ETC / "nginx-ip-test.conf"
    text = containers.ip_test_snippet()
    if not os.path.lexists(path):
        write(path, text)
        print(f"已生成可选的 IP 测试片段 {path}，未修改站点。明文可能泄露验证码和登录凭据。")
    elif bundle.read_file(path, 65536) != text.encode():
        print(f"保留自定义片段 {path}，如需 IP 测试请手动核对。")


def check_ip_test_center(path, command):
    # Reject typos before recreating a working container. Compare against the
    # actual Compose entries, including any previously configured port alias.
    key = b"WEAVORA_IP_TEST_CENTER"
    lines = [line.strip() for line in bundle.read_file(path, 16384).splitlines()
             if line.strip().startswith(key)]
    if not lines:
        return
    allowed = [key + b"=" + url.encode() for flag, url in zip(command, command[1:])
               if flag in ("-public", "-alias")
               and re.fullmatch(r"ws://(?:[0-9.]+|\[[0-9a-f:]+\])(?::[0-9]+)?/ws", url)]
    if len(lines) != 1 or lines[0] not in allowed:
        raise RuntimeError("WEAVORA_IP_TEST_CENTER 只能设置一次，且必须匹配已声明的公网 WS IP 入口及端口。")


def install(host, role, email, arch, source, docker=False, *, nginx=False, insecure=False, alias=None):
    prior = config()
    cfg = {"status": "installing", "host": host, "role": role,
           "first": not prior or prior.get("failed", False)}
    if docker or nginx:
        cfg["project"] = (prior or {}).get("project") or containers.new_project()
    if nginx:
        cfg.update(proxy="host-nginx", insecure=insecure)
        if alias:
            cfg["alias"] = alias
    with verified(arch, source) as (folder, build):
        deploy(cfg, email, arch, folder, build)


def deploy(cfg, email, arch, folder, build):
    host, role = cfg["host"], cfg["role"]
    docker = bool(cfg.get("project"))
    nginx = cfg.get("proxy") == "host-nginx"
    snippets = nginx_snippets(role) if nginx else {}
    ETC.mkdir(mode=0o755, exist_ok=True)
    ETC.chmod(0o755)
    credentials = account_file(docker) if role == "center" else None
    save(cfg)
    try:
        APP.mkdir()
        APP.chmod(0o700 if docker else 0o755)
        store(folder, build)
        activate(build)
        for name in ("tls.py", "bundle.py", "manage.py", "containers.py"):
            write(APP / name, (HERE / name).read_text())
        if docker:
            print("Docker Compose 项目", cfg["project"])
            if not nginx:
                # The mounted file must also work under Docker user remapping.
                write(APP / "Caddyfile", containers.caddyfile(host, email))
            spec = containers.spec(APP, primary(cfg) if role == "center" else None,
                                   nginx, cfg.get("alias"), project=cfg["project"], credentials=credentials)
            if credentials:
                check_ip_test_center(credentials, spec["services"]["signal"]["command"])
            spec["name"] = cfg["project"]
            write(APP / "compose.yaml", json.dumps(spec, indent=2) + "\n", 0o600)
            containers.Stack(APP, cfg).start()
            if nginx:
                health(cfg, 12)
                for path, text in snippets.items():
                    write(path, text)
                if role == "center":
                    prepare_ip_test_snippet()
            else:
                print("等待 Caddy 获取证书并验证 HTTPS，首次签发可能需要几分钟。", flush=True)
                health(cfg, 120)
        else:
            prepare()
            tls.install_tools(arch)
            tls.provision(host, email)
            units = tls.units()
            units[SIGNAL] = unit(host, role)
            if role == "node":
                units[HEART] = unit(host, role, True)
            for name, contents in units.items():
                write(UNITS / name, contents)
            system("daemon-reload")
            system("enable", "--now", SIGNAL, PROXY, RENEW)
            health(cfg, 12)
        COMMAND.parent.mkdir(parents=True, exist_ok=True)
        write(COMMAND, f'#!/bin/sh\nexec /usr/bin/python3 -IB {APP}/manage.py "$@"\n', 0o755)
        cfg.pop("first")
        cfg.update(status="installed", active=build)
        save(cfg)
    except (Exception, KeyboardInterrupt):
        print("安装未完成，正在清理本次托管的服务。", file=sys.stderr)
        if docker and (APP / "compose.yaml").exists():
            with contextlib.suppress(subprocess.SubprocessError, OSError):
                containers.Stack(APP, cfg).logs()
        uninstall(cfg)
        raise
    print(f"安装完成。信令地址 {primary(cfg)}，以后运行 sudo weavora 管理。")
    if role == "center":
        print(f"日常登录需 HTTPS，注册和重设密码还需 SMTP，请用 sudoedit {credentials} 配置，保存后运行 sudo weavora reload-accounts。")
    if nginx:
        print("在宿主机对应的 Nginx server 块内按需添加以下配置。HTTP 与 HTTPS 应使用不同的 server 块。")
        print(f"  include {ETC}/nginx-wss.conf;  # HTTPS，含邀请页")
        print(f"  include {ETC}/nginx-ws.conf;   # HTTP，保留原站首页")
        if role == "center":
            print("临时 IP 测试需额外设置 WEAVORA_IP_TEST_CENTER 和引用 nginx-ip-test.conf。仅限测试账号。")
        print("请检查路径冲突，运行 sudo nginx -t，通过后重载 Nginx 并运行 sudo weavora status。")
    if role == "node":
        print("如需加入公共目录，请执行 sudo weavora register。管理员批准后才会上线。")


def register(cfg, center="https://" + OFFICIAL):
    # Read the saved addresses as the unprivileged service user. Never
    # process its writable credential files as root.
    folder = STATE / "registration"
    center = center_origin(center)
    if cfg.get("center", center) != center:
        raise RuntimeError("已有其他中心的注册记录，请使用原 --center 地址，保留原凭据。")
    node = primary(cfg)
    if cfg.get("project"):
        containers.Stack(APP, cfg).register(center, node)
        save(dict(cfg, registered=True, center=center))
        print("已启用容器心跳。请向管理员提供申请 ID 和公开地址，不要发送凭据文件。")
        return
    prefix = ("runuser", "-u", "weavora", "--")
    if os.path.lexists(folder):
        for name, expected in [("center", center), ("node", node)]:
            result = run(*prefix, "head", "-c", "512", folder / name, capture_output=True)
            if result.stdout != (expected + "\n").encode():
                raise RuntimeError("注册目录与当前节点不匹配，保留原凭据，请核对。")
        ident = run(*prefix, "head", "-c", "32", folder / "id", capture_output=True).stdout
        if not re.fullmatch(rb"[a-f0-9]{16}\n", ident):
            raise RuntimeError("申请记录损坏，请核对原凭据。")
        run(*prefix, "test", "-s", folder / "header")
        print("复用已有凭据，申请 ID", ident.decode("ascii").strip())
    else:
        run(*prefix, APP / "current/register-node.sh", "apply", center, node, folder)
    system("enable", "--now", HEART)
    save(dict(cfg, center=center))
    print("已启用心跳。请向中心管理员提供申请 ID 和公开地址，不要发送凭据文件。")


def heartbeat_enabled(cfg):
    return (cfg["role"] == "node" and subprocess.run(
        ["systemctl", "is-enabled", "--quiet", HEART]).returncode == 0)


def restart(cfg):
    if cfg.get("project"):
        containers.Stack(APP, cfg).restart()
        health(cfg, 12)
        return
    system("restart", SIGNAL)
    health(cfg, 12)
    if heartbeat_enabled(cfg):
        system("try-restart", HEART)


def restore(cfg):
    print("切换未完成，正在恢复原程序。", file=sys.stderr)
    activate(cfg["active"])
    restart(cfg)
    save({k: v for k, v in cfg.items() if k != "pending"})


def refresh_center(cfg):
    """Add credential mounting to an older managed installation, retaining operator settings."""
    if cfg["role"] != "center":
        return False
    docker = bool(cfg.get("project"))
    path = account_file(docker)
    changed = False
    if docker:
        compose = APP / "compose.yaml"
        original = bundle.read_file(compose, 1 << 20)
        spec = json.loads(original)
        if spec.get("name") != cfg["project"]:
            raise RuntimeError("Docker 项目与安装记录不符")
        check_ip_test_center(path, spec["services"]["signal"]["command"])
        containers.attach_credentials(spec["services"]["signal"], path)
        if spec != json.loads(original):
            write(compose, json.dumps(spec, indent=2) + "\n", 0o600)
            changed = True
        if cfg.get("proxy") == "host-nginx":
            prepare_ip_test_snippet()
            conf = ETC / "nginx-wss.conf"
            previous = containers.snippet(True, False, accounts=False)
            current = containers.snippet(True, False)
            existing = bundle.read_file(conf, 65536).decode() if os.path.lexists(conf) else ""
            if existing in ("", previous):
                write(conf, current)
                print("已更新 HTTPS 片段，请在宿主机检查 nginx -t 并重载 Nginx。")
            elif existing != current:
                print("保留自定义 Nginx 片段，请手动添加中心 HTTPS 账号、房间、好友接口。")
    else:
        service = UNITS / SIGNAL
        text = bundle.read_file(service, 65536).decode()
        current = unit(cfg["host"], "center")
        previous = "".join(line for line in current.splitlines(True)
                           if not line.startswith(("LoadCredential=", "Environment=WEAVORA_ACCOUNT_FILE=")))
        if text == previous:
            write(service, current)
            system("daemon-reload")
            changed = True
        elif text != current and "WEAVORA_ACCOUNT_FILE" not in text:
            raise RuntimeError("保留自定义 systemd 配置，需先按 ACCOUNTS.md 配置 LoadCredential")
    return changed


def update(cfg, folder, build):
    store(folder, build)
    changed = refresh_center(cfg)
    if changed and build == cfg["active"]:
        restart(cfg)
    else:
        switch(cfg, build)
    # Refresh the management command even when the old updater already
    # installed the same executable. Read from the verified bootstrap only.
    if HERE != APP:
        for name in ("tls.py", "bundle.py", "manage.py", "containers.py"):
            write(APP / name, (HERE / name).read_text())


def switch(cfg, build):
    old = cfg["active"]
    check_build(old)
    if (APP / "current").resolve(strict=True) != APP / "releases" / old:
        raise RuntimeError("当前程序与安装记录不一致，请先检查 /opt/weavora/current")
    if build == old:
        print("当前已是同一构建，无需重启。")
        return
    check_build(build)
    # If interrupted between rename and health verification, rollback can
    # always restore the last known-good target from the durable record.
    save(dict(cfg, pending=build))
    try:
        activate(build)
        restart(cfg)
        save(dict(cfg, active=build, previous=old))
    except (Exception, KeyboardInterrupt):
        restore(cfg)
        raise
    print(f"已切换到 {build}，回滚目标 {old}。请房主重新分享邀请。")


def status(cfg):
    print(cfg["role"], primary(cfg), cfg["active"])
    if cfg.get("alias"):
        print("官方副入口", cfg["alias"])
    if cfg.get("center"):
        print("注册中心", cfg["center"])
    if cfg.get("previous"):
        print("备选版本", cfg["previous"])
    if (APP / "current").resolve(strict=True) != check_build(cfg["active"]):
        raise RuntimeError("当前程序与安装记录不一致，请检查 /opt/weavora/current")
    if cfg.get("project"):
        print("Docker Compose 项目", cfg["project"])
        containers.Stack(APP, cfg).status()
        health(cfg, proxy=True)
        return
    required = [SIGNAL, PROXY, RENEW]
    if heartbeat_enabled(cfg):
        required.append(HEART)
    failed = []
    for name in required:
        print(name, flush=True)
        if subprocess.run(["systemctl", "is-active", name]).returncode != 0:
            failed.append(name)
    if subprocess.run(["systemctl", "is-failed", "--quiet", "weavora-renew.service"]).returncode == 0:
        failed.append("weavora-renew.service")
    if failed:
        raise RuntimeError("服务异常 " + ", ".join(failed))
    health(cfg)


def options():
    p = argparse.ArgumentParser(description="织界信令服务 · systemd 或 Docker Compose 部署和管理，省略命令进入菜单")
    p.add_argument("action", nargs="?", choices=[*ACTIONS, "reload-accounts"])
    p.add_argument("--docker", action="store_true", help="通过本机 Docker Compose 安装中心或普通节点")
    p.add_argument("--nginx", action="store_true", help="通过 Docker Compose 安装，复用宿主机 Nginx")
    p.add_argument("--insecure", action="store_true", help="仅 --nginx，主入口使用明文 HTTP/WS")
    p.add_argument("--alias", help="仅 Nginx 中心，添加官方副入口 ws(s)://公网地址/ws")
    p.add_argument("--center", help="仅 register，中心管理地址，默认 https://" + OFFICIAL)
    p.add_argument("--host", help="本机公网 IP 或域名，中心默认 " + OFFICIAL)
    p.add_argument("--email", help="Let's Encrypt 账户联系邮箱")
    p.add_argument("--bundle", type=Path, help="本地 Linux 附件 ZIP、带校验清单的目录或 tar.gz")
    p.add_argument("--dry-run", action="store_true", help="预览操作和校验本地包，不联网、不修改系统")
    p.add_argument("--yes", action="store_true", help="确认操作，自动申请证书时同时同意 Let's Encrypt 服务条款")
    args = p.parse_args()
    if not args.action:
        for i, label in enumerate(ACTIONS.values(), 1):
            print(f"  {i}. {label}")
        print("  9. 使用 Docker Compose 和 Caddy 安装中心或普通节点")
        print(" 10. 使用 Docker Compose 安装并复用宿主机 Nginx")
        number = input("请选择操作 [0 退出] ").strip()
        if number in ("", "0"):
            sys.exit(0)
        if number in ("9", "10"):
            args.nginx = args.nginx or number == "10"
            args.docker = True
            number = input("Docker 安装角色 [1 中心 / 2 普通节点] ").strip()
            if number not in ("1", "2"):
                p.error("Docker 角色选项无效")
            if args.nginx and not args.insecure:
                choice = input("主入口 [1 HTTPS/WSS（默认） / 2 HTTP/WS 明文] ").strip() or "1"
                if choice not in ("1", "2"):
                    p.error("主入口选项无效")
                args.insecure = choice == "2"
            if args.nginx and number == "1" and args.alias is None:
                args.alias = input("官方副入口 ws(s)://公网地址/ws [可留空] ").strip() or None
        elif number not in [str(i) for i in range(1, len(ACTIONS) + 1)]:
            p.error("菜单选项无效")
        args.action = list(ACTIONS)[int(number) - 1]
    installing = args.action.startswith("install-")
    args.docker = args.docker or args.nginx
    if not installing and (args.email or args.host or args.docker):
        p.error("--host、--email、--docker 和 --nginx 仅用于安装")
    if args.insecure and not args.nginx:
        p.error("--insecure 仅用于 --nginx 安装")
    if args.nginx and args.email is not None:
        p.error("宿主机 Nginx 自行管理证书，请去掉 --email")
    if args.alias is not None and not (args.nginx and args.action == "install-center"):
        p.error("--alias 仅用于 install-center --nginx")
    if args.center is not None and args.action != "register":
        p.error("--center 仅用于 register")
    if args.bundle and not installing and args.action != "update":
        p.error("--bundle 仅用于安装或更新")
    return args


def main():
    args = options()
    action = args.action
    arch = arch_name()
    source = args.bundle
    if source or action not in ("install-center", "install-node", "update"):
        os.environ.pop("GH_TOKEN", None)
    installing = action.startswith("install-")
    label = "重载中心配置" if action == "reload-accounts" else ACTIONS[action]
    print(f"织界 {VERSION} Alpha6 · {label} · Linux {arch}")
    if installing:
        role = action.split("-")[1]
        default = OFFICIAL if role == "center" else ""
        host = args.host or default
        if not args.host and not args.yes and not args.dry_run:
            host = input(f"公网 IP 或域名 [{default}] ").strip() or default
        host = public_host(host)
        email = args.email
        if args.alias is not None:
            check_alias(args.alias, endpoint(host, args.insecure))
        if not args.nginx:
            if not email and not args.yes and not args.dry_run:
                email = input("证书联系邮箱 ").strip()
            if (email or not args.dry_run) and not re.fullmatch(
                    r"[a-zA-Z0-9._+%-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]+", email or ""):
                raise ValueError("请用 --email 填写有效的联系邮箱")
        if source is None and os.environ.get("WEAVORA_INPUT_DIR"):
            directory = Path(os.environ["WEAVORA_INPUT_DIR"])
            if any((directory / n).is_file() for n in ("SHA256SUMS.txt", "SIGNAL-SHA256SUMS.txt")):
                if not args.dry_run and directory.stat().st_mode & 0o022:
                    raise ValueError("请将附件解压到私有目录或用 --bundle 指定可信文件")
                source = directory
        print("服务地址", endpoint(host, args.insecure))
        if args.nginx:
            print("Docker Compose 使用宿主机网络，仅监听 127.0.0.1:8765。不会占用 80、443 或改动宿主机 Nginx。")
            print("使用本地最小镜像运行信令程序，安装时无需访问 Docker Hub。")
            if role == "node":
                print("如后续选择注册和心跳，需另备工具镜像或允许 Docker 拉取。")
            print(f"将生成 {ETC}/nginx-wss.conf 和 {ETC}/nginx-ws.conf，需自行配置站点与证书。")
            if args.alias:
                print("官方副入口", args.alias)
            if args.insecure or (args.alias and args.alias.startswith("ws://")):
                print("警告：HTTP/WS 流量可能被窃听或篡改。邀请页、注册与心跳接口只通过 HTTPS 提供。")
        else:
            print("使用专用主机，公网需放通 TCP 80、443，8765 仅供回环访问。")
            if args.docker:
                print("将使用本机 Docker Compose 启动信令和 Caddy，自动签发、续期，证书和数据保存在独立卷中。")
            else:
                print("将安装依赖和专用代理，申请可信证书并启用自动续期，创建 systemd 服务。")
            print("继续安装表示同意 Let's Encrypt 服务条款 https://letsencrypt.org/repository/")
    elif action == "register":
        center = center_origin(args.center if args.center is not None else "https://" + OFFICIAL)
        print(f"将向中心 {center} 公开本节点地址、提交申请并启用持续心跳。")
    elif action == "uninstall":
        print("将停用托管服务并删除程序，保留证书、账号和注册数据。")
    elif action in ("update", "rollback", "reload-accounts"):
        print("切换服务会中断信令并使房间号失效，保留审核与注册记录。")
    if installing or action == "update":
        print("服务包来源", source or "GitHub Actions 最近成功的 main 构建")
    if args.dry_run:
        if source:
            with tempfile.TemporaryDirectory() as dest:
                print("信令包校验通过", staged_files(Path(dest), arch, source))
        print("预览结束，未安装、申请证书或修改系统。")
        return
    if os.geteuid() != 0:
        raise RuntimeError("请使用 sudo 执行，或用 --dry-run 预览")
    if installing and sys.version_info < (3, 10):
        raise RuntimeError("自动安装需要 Python 3.10+")
    if installing and not args.docker and not shutil.which("apt-get"):
        raise RuntimeError("直接安装需要 apt，推荐 Debian 12/13 或 Ubuntu 22.04/24.04")
    if action not in ("status", "logs") and not args.yes:
        prompt = "确认执行并同意上述条款" if installing and not args.nginx else "确认执行"
        if input(f"{prompt}？[y/N] ").strip().lower() not in ("y", "yes"):
            print("已取消。")
            return

    with open("/run/weavora-install.lock", "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("已有管理操作在进行") from None
        cfg = config()
        docker = args.docker if installing else bool(cfg and cfg.get("project"))
        if not docker and not Path("/run/systemd/system").is_dir():
            raise RuntimeError("直接安装需要运行 systemd 的 Linux 主机，也可选择 Docker 部署")
        if installing:
            preflight(cfg, host, role, docker, args.nginx)
            install(host, role, email, arch, source, docker,
                    nginx=args.nginx, insecure=args.insecure, alias=args.alias)
            return
        if not cfg or cfg["status"] == "removed":
            raise RuntimeError("未安装由本脚本管理的服务")
        if docker:
            containers.check_engine()
        if action == "uninstall":
            uninstall(cfg)
        elif action == "logs":
            if docker:
                containers.Stack(APP, cfg).logs()
            else:
                run("journalctl", "--no-pager", "-n", "100", *[v for s in SERVICES for v in ("-u", s)])
        elif cfg["status"] != "installed":
            raise RuntimeError("安装中断，请先核对日志并运行卸载")
        elif cfg.get("pending"):
            if action != "rollback":
                raise RuntimeError("上次切换中断，请用 sudo weavora rollback 恢复原程序")
            restore(cfg)
        elif action == "update":
            with verified(arch, source, cfg["active"]) as (folder, build):
                update(cfg, folder, build)
        elif action == "reload-accounts":
            if cfg["role"] != "center":
                raise RuntimeError("只有中心支持账号配置")
            refresh_center(cfg)
            restart(cfg)
            print("中心已重启，请核对邮件投递和入房状态。")
        elif action == "rollback":
            if not cfg.get("previous"):
                raise RuntimeError("没有可回滚的版本")
            switch(cfg, cfg["previous"])
        elif action == "register":
            if cfg["role"] != "node":
                raise RuntimeError("只有普通节点需要申请注册")
            health(cfg, proxy=True)
            register(cfg, center)
        elif action == "status":
            status(cfg)


if __name__ == "__main__":
    os.umask(0o077)
    os.environ.update(PATH="/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/bin", LC_ALL="C.UTF-8")
    try:
        main()
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError, KeyError, http.client.HTTPException) as error:
        sys.exit(f"操作失败，{error}")
    except (EOFError, KeyboardInterrupt):
        sys.exit("操作已取消。")
