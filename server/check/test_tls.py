"""Offline tests. CADDY and CERTBOT can point to local binaries for extra checks."""

import grp
import hashlib
import io
import os
from pathlib import Path
import socket
import ssl
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from installer import tls


EMAIL = "ops@example.org"
IP = "127.0.0.1"
DOMAIN = "node.example.org"
IP6 = "2001:db8::1"
run = subprocess.run


class TlsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        etc = self.root / "etc"
        etc.mkdir()
        paths = patch.multiple(tls, _OPT=self.root, _ETC=etc, _ACME=etc / "acme",
                               _TLS=etc / "tls", _SOCKET=f"unix/{self.root}/admin.sock")
        paths.start()
        self.addCleanup(paths.stop)
        for target, attr, value in [
            (tls.grp, "getgrnam", grp.getgrgid(os.getgid())),
            (tls, "urlopen", None),
            (tls.subprocess, "run", subprocess.CompletedProcess([], 0)),
        ]:
            mock = patch.object(target, attr, return_value=value)
            mock.start()
            self.addCleanup(mock.stop)

    def lineage(self, host, serial=1):
        archive = tls._ACME / "archive" / tls._certname(host)
        live = tls._ACME / "live" / tls._certname(host)
        archive.mkdir(parents=True, exist_ok=True)
        live.mkdir(parents=True, exist_ok=True)
        for stem in ("privkey", "fullchain"):
            path = archive / f"{stem}{serial}.pem"
            path.write_text(path.name)
            link = live / f"{stem}.pem"
            link.unlink(missing_ok=True)
            link.symlink_to(os.path.relpath(path, live))
        return live

    def commands(self):
        return [call.args[0] for call in tls.subprocess.run.call_args_list]

    def test_verified_caddy_and_private_python(self):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            for name in ("caddy", "../outside", "other/caddy"):
                item = tarfile.TarInfo(name)
                item.size = len(name)
                tar.addfile(item, io.BytesIO(name.encode()))
        data = buf.getvalue()
        tls.urlopen.return_value = io.BytesIO(data)
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            tls.install_tools("amd64")
        self.assertFalse((self.root / "caddy").exists())
        self.assertFalse(self.commands())
        for arch in ("amd64", "arm64"):
            tls.urlopen.return_value = io.BytesIO(data)
            with patch.dict(tls._SHA256, {arch: hashlib.sha256(data).hexdigest()}):
                tls.install_tools(arch)
            self.assertEqual(tls.urlopen.call_args.args[0],
                             "https://github.com/caddyserver/caddy/releases/download/"
                             f"v2.11.9/caddy_2.11.9_linux_{arch}.tar.gz")
            self.assertEqual((self.root / "caddy").read_bytes(), b"caddy")
            self.assertEqual((self.root / "caddy").stat().st_mode & 0o777, 0o755)
            self.assertFalse((self.root / "outside").exists())
            self.assertEqual(self.commands()[-1][0], self.root / "certbot/bin/python")
            self.assertIn("certbot==5.4.0", self.commands()[-1])

    def test_private_lineages_and_https_only(self):
        names = set()
        for host in [IP, IP6, DOMAIN]:
            self.lineage(host)
            tls.subprocess.run.reset_mock()
            tls.provision(host, EMAIL)
            request, verify, validate, *service = self.commands()
            for flag in ["certonly", "--standalone", "--no-directory-hooks", "--non-interactive",
                         "--agree-tos", "--keep-until-expiring", EMAIL]:
                self.assertIn(flag, request)
            for flag, path in [("--config-dir", tls._ACME), ("--work-dir", tls._ACME / "work"),
                               ("--logs-dir", tls._ACME / "logs")]:
                self.assertEqual(request[request.index(flag) + 1], path)
            names.add(request[request.index("--cert-name") + 1])
            cfg = (tls._ETC / "Caddyfile").read_text()
            if host == DOMAIN:
                self.assertEqual(request[-2:], ["-d", host])
                self.assertNotIn("default_sni", cfg)
                self.assertIn("-verify_hostname", verify)
            else:
                self.assertEqual(request[-4:], ["--preferred-profile", "shortlived", "--ip-address", host])
                self.assertIn("default_sni " + host, cfg)
                self.assertIn("-verify_ip", verify)
            target = f"[{host}]" if host == IP6 else host
            for directive in ["auto_https off", f"https://{target} {{", "protocols h1 h2",
                              "reverse_proxy 127.0.0.1:8765", "stream_close_delay 24h",
                              f"admin {tls._SOCKET}|0600"]:
                self.assertIn(directive, cfg)
            self.assertEqual(validate[:4], ["runuser", "-u", "weavora-proxy", "--"])
            if host == IP:
                self.assertFalse(service)
            else:
                self.assertEqual(service[0][-1], "weavora-proxy.service")
                self.assertEqual(service[1], ["systemctl", "reload", "weavora-proxy.service"])
            for path, mode in [(tls._ACME, 0o700), (tls._TLS, 0o750), (tls._current(), 0o750),
                               (tls._current() / "privkey.pem", 0o640)]:
                self.assertEqual(path.stat().st_mode & 0o777, mode)
        self.assertEqual(len(names), 3)

    def test_renew_retries_failed_reload_and_leaves_old_files_in_place(self):
        self.lineage(IP)
        tls.provision(IP, EMAIL)
        old = tls._current()
        self.assertEqual(self.commands()[-1][0], "runuser")
        self.lineage(IP, 2)
        tls._renew(True)
        self.assertIn("--dry-run", self.commands()[-1])
        self.assertEqual(tls._current(), old)

        def fail_reload(args, **kwargs):
            if args[1] == "reload":
                raise subprocess.CalledProcessError(1, args)
            return subprocess.CompletedProcess(args, 0)

        tls.subprocess.run.side_effect = fail_reload
        with self.assertRaises(subprocess.CalledProcessError):
            tls._renew(False)
        self.assertEqual([old], list(tls._TLS.iterdir()))
        self.assertEqual(tls._current(), old)
        self.assertEqual((old / "privkey.pem").read_text(), "privkey1.pem")

        tls.subprocess.run.side_effect = None
        tls._renew(False)
        self.assertFalse(old.exists())
        self.assertEqual((tls._current() / "privkey.pem").read_text(), "privkey2.pem")
        tls.subprocess.run.reset_mock()
        tls._renew(False)
        [renew] = self.commands()
        self.assertIn("renew", renew)
        self.assertIn(tls._certname(IP), renew)
        self.assertNotIn("--ip-address", renew)

    def test_reject_symlink_escape(self):
        tls._ACME.symlink_to(self.root)
        with self.assertRaises(ValueError):
            tls.provision(IP, EMAIL)
        self.assertFalse(self.commands())
        tls._ACME.unlink()
        live = self.lineage(IP)
        (tls._ACME / "logs").symlink_to(self.root)
        with self.assertRaises(ValueError):
            tls.provision(IP, EMAIL)
        (tls._ACME / "logs").unlink()
        other = self.lineage(DOMAIN)
        (live / "privkey.pem").unlink()
        (live / "privkey.pem").symlink_to(other / "privkey.pem")
        with self.assertRaises(ValueError):
            tls._deploy(IP)
        self.assertIsNone(tls._current())
        self.assertFalse(self.commands())

    def test_units(self):
        units = tls.units()
        proxy = units["weavora-proxy.service"]
        self.assertIn("User=weavora-proxy", proxy)
        self.assertIn("StateDirectory=weavora-proxy", proxy)
        self.assertIn("StateDirectoryMode=0700", proxy)
        self.assertIn("AmbientCapabilities=CAP_NET_BIND_SERVICE", proxy)
        self.assertIn(f"reload --force --address {tls._SOCKET}", proxy)
        self.assertIn(f"/usr/bin/python3 -I {self.root}/tls.py renew", units["weavora-renew.service"])
        self.assertIn("00,06,12,18", units["weavora-renew.timer"])

    @unittest.skipUnless(os.environ.get("CERTBOT"), "set CERTBOT to a Certbot 5.4 venv executable")
    def test_real_certbot_parser_only(self):
        # Parse the actual command line, but never call main or an ACME handler.
        for host in (DOMAIN, IP, IP6):
            self.lineage(host)
            tls.provision(host, EMAIL)
            tls._renew(False)
            tls._renew(True)
        config = self.root / "letsencrypt"
        config.mkdir()
        (config / "cli.ini").write_text("invalid-option-weavora = true\n")
        for args in self.commands():
            if args[0] != self.root / "certbot/bin/python":
                continue
            code = args[3].split("from certbot.main")[0] + """
from certbot._internal.main import cli, plugins_disco
import sys
config = cli.prepare_and_parse_args(plugins_disco.PluginsRegistry.find_all(), sys.argv[1:])
assert config.noninteractive_mode and not config.directory_hooks
if config.verb == "certonly":
    assert config.standalone and config.tos and not config.eff_email
else:
    assert config.verb == "renew" and not config.random_sleep_on_renew
"""
            run([Path(os.environ["CERTBOT"]).with_name("python"), "-I", "-c", code, *args[4:]],
                env={**os.environ, "XDG_CONFIG_HOME": str(self.root), "HOME": str(self.root)},
                check=True, capture_output=True)

    @unittest.skipUnless(os.environ.get("CADDY"), "set CADDY for a loopback TLS reload")
    def test_real_caddy_validate_no_sni_and_reload(self):
        (self.root / "caddy").symlink_to(Path(os.environ["CADDY"]).resolve())
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        env = dict(os.environ, HOME=str(self.root), XDG_DATA_HOME=str(self.root),
                   XDG_CONFIG_HOME=str(self.root))
        protected = self.root / "readonly"
        protected.mkdir(mode=0o500)
        config = tls._config

        def local(host, folder):
            return config(host, folder).replace(f"https://{IP} {{", f"https://{IP}:{port} {{\n\tbind {IP}")

        def unit_command(key):
            unit = tls.units()["weavora-proxy.service"]
            return unit.split(key + "=")[1].splitlines()[0].split()

        def execute(args, **kwargs):
            if args[0] == "runuser":
                isolated = dict(kwargs["env"], HOME=str(protected / "missing"))
                return run(args[4:], check=True, env=isolated, cwd="/", capture_output=True)
            if args[:2] == ["openssl", "verify"]:
                return run(args, check=True, env=env, capture_output=True)
            if args[:2] == ["systemctl", "is-active"]:
                return subprocess.CompletedProcess(args, 0 if proc else 4)
            if args[:2] == ["systemctl", "reload"]:
                return run(unit_command("ExecReload"), check=True, env=env, capture_output=True)
            raise AssertionError(args)

        def issue(serial):
            live = self.lineage(IP, serial)
            chain = live / "fullchain.pem"
            run(["openssl", "req", "-x509", "-nodes", "-newkey", "ec", "-pkeyopt",
                 "ec_paramgen_curve:P-256", "-subj", "/CN=localhost", "-addext",
                 f"subjectAltName=IP:{IP}", "-days", "1", "-keyout", live / "privkey.pem",
                 "-out", chain], env=env, check=True, capture_output=True)
            env["SSL_CERT_FILE"] = str(chain)
            return ssl.PEM_cert_to_DER_cert(chain.read_text())

        def peer():
            ctx = ssl.create_default_context(cafile=env["SSL_CERT_FILE"])
            with socket.create_connection((IP, port), timeout=3) as sock:
                with ctx.wrap_socket(sock, server_hostname=IP) as conn:
                    return conn.getpeercert(binary_form=True)

        proc = None
        tls.subprocess.run.side_effect = execute
        with patch.object(tls, "_config", local):
            first = issue(1)
            tls._deploy(IP)
            with subprocess.Popen(unit_command("ExecStart"), env=env, stderr=subprocess.PIPE) as proc:
                try:
                    for _ in range(100):
                        if proc.poll() is not None:
                            self.fail(proc.stderr.read().decode())
                        try:
                            self.assertEqual(peer(), first)
                            break
                        except ConnectionRefusedError:
                            time.sleep(0.03)
                    else:
                        self.fail("Caddy never started")
                    second = issue(2)
                    tls._deploy(IP)
                    self.assertNotEqual(first, second)
                    self.assertEqual(peer(), second)
                    old = tls._current()
                    issue(3)
                    chain = tls._ACME / "live" / tls._certname(IP) / "fullchain.pem"
                    chain.write_bytes((old / "fullchain.pem").read_bytes())
                    with self.assertRaises(subprocess.CalledProcessError):
                        tls._deploy(IP)
                    self.assertEqual(tls._current(), old)
                    self.assertEqual(peer(), second)
                finally:
                    proc.terminate()


if __name__ == "__main__":
    unittest.main()
