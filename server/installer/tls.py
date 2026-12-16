"""Private Caddy installation and the systemd Certbot renewal entry point."""

import grp
import hashlib
import ipaddress
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from urllib.request import urlopen


_OPT = Path("/opt/weavora")
_ETC = Path("/etc/weavora")
_ACME = _ETC / "acme"
_TLS = _ETC / "tls"
_PROXY = "weavora-proxy"
_SOCKET = "unix//var/lib/weavora-proxy/admin.sock"
_VERSION = "2.11.9"
_SHA256 = {
    "amd64": "5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb",
    "arm64": "5e377cff994fc9362a6fcf695c53f226cfca3a3ef85bd3a3687cf252d6310165",
}


def _install_caddy(arch):
    if arch not in _SHA256:
        raise ValueError("Caddy 不支持此架构")
    url = (f"https://github.com/caddyserver/caddy/releases/download/v{_VERSION}/"
           f"caddy_{_VERSION}_linux_{arch}.tar.gz")
    with tempfile.TemporaryDirectory(dir=_OPT) as tmp:
        archive = Path(tmp) / "release.tar.gz"
        digest = hashlib.sha256()
        with urlopen(url, timeout=60) as response, archive.open("xb") as out:
            while block := response.read(1 << 20):
                if out.tell() + len(block) > 64 << 20:
                    raise ValueError("Caddy 压缩包过大")
                digest.update(block)
                out.write(block)
        if digest.hexdigest() != _SHA256[arch]:
            raise ValueError("Caddy 压缩包 SHA-256 不符")
        binary = Path(tmp) / "caddy"
        with tarfile.open(archive, "r:gz") as tar:
            member = tar.getmember("caddy")
            if not member.isfile():
                raise ValueError("Caddy 不是普通文件")
            with tar.extractfile(member) as source, binary.open("xb") as out:
                shutil.copyfileobj(source, out)
        binary.chmod(0o755)
        binary.replace(_OPT / "caddy")


def install_tools(arch: str) -> None:
    _install_caddy(arch)
    venv = _OPT / "certbot"
    if venv.is_symlink():
        raise ValueError("Certbot 目录不能是符号链接")
    subprocess.run(["/usr/bin/python3", "-I", "-m", "venv", venv], check=True)
    subprocess.run([
        venv / "bin/python", "-I", "-m", "pip", "--isolated", "install",
        "--disable-pip-version-check", "--no-cache-dir", "--only-binary=:all:",
        "certbot==5.4.0",
    ], check=True, env={**os.environ, "PIP_CONFIG_FILE": os.devnull})


def _directory(path, mode, gid=-1):
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if path.is_symlink() or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise ValueError(f"目录所有者或权限不安全：{path}")
    os.chown(path, -1, gid)
    path.chmod(mode)


def _certname(host):
    # Reuse a retained lineage for this host only, even after a reinstall.
    return "weavora-" + hashlib.sha256(host.encode("ascii")).hexdigest()[:24]


def _certbot(host, action, *args):
    _directory(_ACME, 0o700)
    # Also check retained state before allowing Certbot to write logs or keys.
    for path in _ACME.rglob("*"):
        if path.is_symlink() and not path.resolve().is_relative_to(_ACME):
            raise ValueError("Certbot 数据目录中的符号链接指向目录外")
    # Certbot 5.4 reads system and user cli.ini even with --config-dir. Those
    # files may specify other servers, plugins or hooks for unrelated sites.
    entry = (
        "from certbot._internal import constants\n"
        "constants.CLI_DEFAULTS['config_files'] = []\n"
        "from certbot.main import main\n"
        "raise SystemExit(main())"
    )
    command = [
        _OPT / "certbot/bin/python", "-I", "-c", entry, action,
        "--config-dir", _ACME, "--work-dir", _ACME / "work",
        "--logs-dir", _ACME / "logs", "--no-directory-hooks",
        "--non-interactive", "--cert-name", _certname(host), *args,
    ]
    try:
        subprocess.run(command, check=True)
    except subprocess.CalledProcessError:
        # Avoid echoing the full command line including the contact address.
        raise RuntimeError(f"Certbot 执行失败，请检查 {_ACME}/logs/letsencrypt.log") from None


def _is_ip(host):
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def _config(host, folder):
    address = f"[{host}]" if ":" in host else host
    sni = f"\n\tdefault_sni {host}" if _is_ip(host) else ""
    return f"""{{
	admin {_SOCKET}|0600
	auto_https off{sni}
	servers {{
		protocols h1 h2
	}}
}}

https://{address} {{
	tls {folder}/fullchain.pem {folder}/privkey.pem
	reverse_proxy 127.0.0.1:8765 {{
		stream_close_delay 24h
	}}
}}
"""


def _pem(host, stem):
    # Certbot's live/*.pem links must point to this lineage's numbered files.
    name = _certname(host)
    path = (_ACME / "live" / name / f"{stem}.pem").resolve(strict=True)
    if (path.parent != _ACME / "archive" / name
            or not re.fullmatch(stem + r"[0-9]+\.pem", path.name)
            or not path.is_file() or path.stat().st_nlink != 1):
        raise ValueError("Certbot 证书路径异常")
    return path.read_bytes()


def _current():
    link = _ETC / "Caddyfile"
    if not link.is_symlink() and not link.exists():
        return None
    config = link.readlink()
    if (config.parent.parent != _TLS or config.name != "Caddyfile"
            or not config.parent.name.startswith("cert-") or config.resolve(strict=True) != config):
        raise ValueError("拒绝覆盖非织界的代理配置")
    return config.parent


def _activate(folder):
    # Switch the config and both PEM files with a single rename.
    link = folder / "next"
    link.symlink_to(folder / "Caddyfile")
    link.replace(_ETC / "Caddyfile")


def _deploy(host):
    gid = grp.getgrnam(_PROXY).gr_gid
    _directory(_TLS, 0o750, gid)
    old = _current()
    files = {
        "host": host.encode("ascii"),
        "fullchain.pem": _pem(host, "fullchain"),
        "privkey.pem": _pem(host, "privkey"),
    }
    if (old and (old / "Caddyfile").read_text() == _config(host, old)
            and all((old / name).read_bytes() == data for name, data in files.items())):
        return

    folder = Path(tempfile.mkdtemp(prefix="cert-", dir=_TLS))
    try:
        files["Caddyfile"] = _config(host, folder).encode("ascii")
        for name, data in files.items():
            path = folder / name
            path.write_bytes(data)
            os.chown(path, -1, gid)
            path.chmod(0o640)
        chain = folder / "fullchain.pem"
        # Verify the identity, validity period and trust chain. Caddy then
        # checks its configuration and matching private key as the actual user.
        subprocess.run([
            "openssl", "verify", "-purpose", "sslserver",
            "-verify_ip" if _is_ip(host) else "-verify_hostname", host,
            "-untrusted", chain, chain,
        ], check=True)
        _directory(folder, 0o750, gid)
        subprocess.run([
            "runuser", "-u", _PROXY, "--", _OPT / "caddy", "validate",
            "--config", folder / "Caddyfile",
        ], cwd="/", check=True, env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin"})
        _activate(folder)
    except BaseException:
        shutil.rmtree(folder)
        raise
    # The first deployment precedes unit installation. Only the renewal
    # service should signal the proxy, and never start a stopped service.
    if old:
        try:
            status = subprocess.run(["systemctl", "is-active", "--quiet", _PROXY + ".service"])
            if status.returncode == 0:
                subprocess.run(["systemctl", "reload", _PROXY + ".service"], check=True)
            elif status.returncode != 3:  # inactive
                status.check_returncode()
        except BaseException:
            _activate(old)
            shutil.rmtree(folder)
            raise
        shutil.rmtree(old)


def provision(host: str, email: str) -> None:
    names = (["--preferred-profile", "shortlived", "--ip-address", host]
             if _is_ip(host) else ["-d", host])
    _certbot(host, "certonly", "--standalone", "--agree-tos", "--no-eff-email",
             "--email", email, "--keep-until-expiring", *names)
    _deploy(host)


def _renew(dry_run):
    folder = _current()
    if not folder:
        raise ValueError("尚未部署织界证书")
    host = (folder / "host").read_text("ascii")
    args = ["--no-random-sleep-on-renew"]
    if dry_run:
        args.append("--dry-run")
    _certbot(host, "renew", *args)
    if not dry_run:
        # Certbot logs hook failures but still exits successfully. Deploy here
        # so systemd sees failures and the next run can retry without reissuing.
        _deploy(host)


def units() -> dict[str, str]:
    return {
        "weavora-proxy.service": f"""[Unit]
Description=Weavora HTTPS proxy
After=network.target

[Service]
Type=notify
User={_PROXY}
Group={_PROXY}
StateDirectory={_PROXY}
StateDirectoryMode=0700
WorkingDirectory=/var/lib/{_PROXY}
Environment=HOME=/var/lib/{_PROXY}
UMask=0077
ExecStart={_OPT}/caddy run --config {_ETC}/Caddyfile
ExecReload={_OPT}/caddy reload --force --address {_SOCKET} --config {_ETC}/Caddyfile
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
LimitNOFILE=4096
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
""",
        "weavora-renew.service": f"""[Unit]
Description=Renew and deploy the Weavora TLS certificate
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I {_OPT}/tls.py renew
UMask=0077
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths={_ETC}
""",
        "weavora-renew.timer": """[Unit]
Description=Check the Weavora TLS certificate every six hours

[Timer]
OnCalendar=*-*-* 00,06,12,18:00:00 UTC
RandomizedDelaySec=30m
Persistent=true

[Install]
WantedBy=timers.target
""",
    }


if __name__ == "__main__":
    if sys.argv[1:] not in (["renew"], ["dry-run"]):
        raise SystemExit("用法：tls.py renew | dry-run")
    _renew(sys.argv[1] == "dry-run")
