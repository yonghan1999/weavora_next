"""Private Compose project for the Linux installer. No Docker socket in containers."""
import io
import ipaddress
import re
import secrets
import shutil
import subprocess
import tarfile

# Caddy 2.11.9 Alpine multi-architecture index. Includes curl for the node helper.
IMAGE = "caddy@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0"
DOCKER = ("docker", "--host", "unix:///var/run/docker.sock")


def check_engine():
    if not shutil.which("docker"):
        raise RuntimeError("Docker 模式需要已安装的 Docker Engine 和 Compose v2。")
    try:
        for command in [("compose", "version"), ("info", "--format", "{{.OSType}}")]:
            result = subprocess.run([*DOCKER, *command], check=True, text=True, stdout=subprocess.PIPE)
        if result.stdout.strip() != "linux":
            raise RuntimeError("需要本机 Linux Docker 引擎")
    except subprocess.CalledProcessError:
        raise RuntimeError("请确认本机 Docker 已启动，且 docker compose version 可用。") from None


def new_project():
    # Keep the same name on reinstall so down/up reuses only our named volumes.
    return "weavora-" + secrets.token_hex(8)


def local_image(project):
    if not re.fullmatch(r"weavora-[a-f0-9]{16}", project):
        raise ValueError("Docker 项目标识无效")
    return f"localhost/{project}:signal-v1"


def ensure_local_image(project):
    """Import a minimal rootfs for the bind-mounted static signal binary."""
    tag = local_image(project)
    found = subprocess.run([*DOCKER, "image", "inspect", tag], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
    if found.returncode == 0:
        return
    # Docker initializes an empty named volume from its image directory,
    # including ownership. Existing non-empty registry volumes are left alone.
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w") as archive:
        state = tarfile.TarInfo("state")
        state.type = tarfile.DIRTYPE
        state.uid = state.gid = 65532
        state.mode = 0o700
        archive.addfile(state)
        target = tarfile.TarInfo("weavora-signald")
        target.mode = 0o755
        archive.addfile(target)
    subprocess.run([*DOCKER, "image", "import", "-", tag], input=data.getvalue(),
                   stdout=subprocess.DEVNULL, check=True)


def caddyfile(host, email):
    try:
        ipaddress.ip_address(host)
        ip = True
    except ValueError:
        ip = False
    address = f"[{host}]" if ":" in host else host
    sni = f"\n    default_sni {host}" if ip else ""
    profile = "\n            profile shortlived" if ip else ""
    # Explicit public issuer prevents Caddy's default internal CA for IPs.
    return f"""{{
    admin off{sni}
    servers {{
        protocols h1 h2
    }}
}}

https://{address} {{
    tls {{
        issuer acme https://acme-v02.api.letsencrypt.org/directory {{
            email {email}{profile}
            disable_tlsalpn_challenge
        }}
    }}
    reverse_proxy 127.0.0.1:8765 {{
        stream_close_delay 24h
    }}
}}
"""


def snippet(center, insecure, *, accounts=True):
    """The standard HTTP site never exposes account or test APIs."""
    paths = ["/healthz", "/ws"]
    if center:
        paths += ["/numbers", "/v1/nodes"]
    if not insecure:
        paths += ["/"]
        if center:
            paths += ["/v1/register", "/v1/heartbeat"]
    private = ["/v1/account/", "/v1/rooms/", "/v1/social/"] if accounts and center and not insecure else []
    protocol = "HTTP" if insecure else "HTTPS"
    return _nginx_locations(f"include inside the {protocol} server block.", paths + private, private, insecure=insecure)


def ip_test_snippet():
    """Optional companion to nginx-ws.conf. Only the isolated test API is visible."""
    paths = ["/v1/ip-test/account/", "/v1/ip-test/rooms/", "/v1/ip-test/social/"]
    return _nginx_locations("temporary IP test only. Plain HTTP exposes credentials.", paths, paths,
                            ip_test=True)


def _nginx_locations(note, paths, private, *, ip_test=False, insecure=False):
    lines = [f"# Weavora: {note}"]
    for path in paths:
        match = "^~" if path in private else "="
        lines.extend(["", f"location {match} {path} {{"])
        socket = path in ("/ws", "/numbers")
        if socket and insecure:
            lines.extend([
                '    set $weavora_authority "$host:$server_port";',
                "    if ($server_port = 80) { set $weavora_authority $host; }",
                "    if ($http_host != $weavora_authority) { return 403; }",
            ])
        if ip_test:
            # Host includes the external port. Don't let a forged Host make a
            # different listener look like the configured test endpoint.
            lines.extend([
                "    if ($scheme != http) { return 403; }",
                '    if ($request_method !~ "^(POST|OPTIONS)$") { return 405; }',
                '    set $weavora_authority "$host:$server_port";',
                "    if ($server_port = 80) { set $weavora_authority $host; }",
                "    if ($http_host != $weavora_authority) { return 403; }",
                "    client_body_buffer_size 32k;",
            ])
        elif path in private or path in ("/", "/v1/register", "/v1/heartbeat"):
            # Also fail closed if a site accidentally handles both ports.
            lines.append("    if ($scheme != https) { return 403; }")
        lines.extend([
            f"    proxy_pass http://127.0.0.1:8765{path if ip_test else ''};",
            "    proxy_http_version 1.1;",
            "    proxy_set_header Host " + ("$http_host;" if ip_test or socket else "$host;"),
            "    proxy_set_header X-Forwarded-For $remote_addr;",
            "    proxy_set_header X-Forwarded-Proto $scheme;",
            '    proxy_set_header Forwarded "";',
            '    proxy_set_header Cookie "";',
            "    proxy_cache off;",
            "    proxy_buffering off;",
            "    access_log off;",
        ])
        if path in private:
            lines.extend(["    proxy_set_header Authorization $http_authorization;",
                          "    client_max_body_size 32k;"])
        elif path != "/v1/heartbeat":
            lines.append('    proxy_set_header Authorization "";')
        if socket:
            lines.extend([
                "    proxy_set_header Upgrade $http_upgrade;",
                '    proxy_set_header Connection "upgrade";',
                "    proxy_read_timeout 3600s;",
                "    proxy_send_timeout 3600s;",
            ])
        else:
            lines.append('    proxy_set_header Connection "";')
        lines.append("}")
    return "\n".join(lines) + "\n"


def attach_credentials(service, path):
    # Never copy passwords into Compose variables, Docker inspect or arguments.
    target = "/weavora-accounts.env"
    volume = {"type": "bind", "source": str(path), "target": target,
              "read_only": True, "bind": {"create_host_path": False}}
    mounts = service["volumes"]
    env = service.setdefault("environment", {})
    if not isinstance(env, dict) or env.get("WEAVORA_ACCOUNT_FILE", target) != target:
        raise ValueError("中心容器已有不同的账号配置，未覆盖")
    if volume not in mounts:
        if any(isinstance(m, dict) and m.get("target") == target for m in mounts):
            raise ValueError("中心容器已有不同的账号挂载，未覆盖")
        mounts.append(volume)
    env["WEAVORA_ACCOUNT_FILE"] = target


def spec(app, public, nginx=False, alias=None, *, project=None, credentials=None):
    """Render Compose as JSON (a YAML subset); never interpolate operator text as YAML."""
    base = {
        "image": IMAGE, "read_only": True, "cap_drop": ["ALL"],
        "security_opt": ["no-new-privileges:true"],
        "logging": {"driver": "local", "options": {"max-size": "10m", "max-file": "3"}},
    }
    user = {**base, "user": "65532:65532"}
    # Bind the version selected by the atomic 'current' link. Recreating the
    # signal and heartbeat containers picks up the new inodes after a switch.
    def mount(source, target):
        return {"type": "bind", "source": str(app / source), "target": target,
                "read_only": True, "bind": {"create_host_path": False}}

    services = {
        "signal": {
            **user, "restart": "unless-stopped", "network_mode": "host" if nginx else "service:caddy",
            "entrypoint": ["/weavora-signald"], "stop_signal": "SIGINT",
            "command": ["-listen", "127.0.0.1:8765", "-trusted-proxy", "127.0.0.1"],
            "volumes": [mount("current/weavora-signald", "/weavora-signald")],
        },
    }
    volumes = {"state": {}}
    if nginx:
        services["signal"].update(image=local_image(project), pull_policy="never")
    else:
        services["caddy"] = {
            **base, "restart": "unless-stopped", "cap_add": ["NET_BIND_SERVICE"],
            "ports": ["80:80", "443:443"],
            "volumes": [mount("Caddyfile", "/etc/caddy/Caddyfile"), "certs:/data", "config:/config"],
        }
        volumes.update(certs={}, config={})
    if not nginx or not public:
        # On host Nginx a standalone node needs this only when it enrolls.
        services["init"] = {
            **base, "profiles": ["setup"], "network_mode": "none",
            "entrypoint": ["sh", "-ec", "chmod 700 /state && chown 65532:65532 /state"],
            "cap_add": ["CHOWN", "FOWNER"], "volumes": ["state:/state"],
        }
    if public:
        services["signal"]["command"] += ["-registry", "/state", "-public", public]
        if alias:
            services["signal"]["command"] += ["-alias", alias]
        services["signal"]["volumes"].append("state:/state")
        if credentials is not None:
            attach_credentials(services["signal"], credentials)
    else:
        script = mount("current/register-node.sh", "/register-node.sh")
        services["enroll"] = {
            **user, "profiles": ["setup"], "volumes": [script, "state:/state"],
            "entrypoint": ["sh", "/register-node.sh"],
        }
        services["heartbeat"] = {
            **user, "profiles": ["registered"], "restart": "unless-stopped", "init": True,
            "volumes": [script, "state:/state:ro"], "tmpfs": ["/tmp"],
            # The helper itself retries transient failures. On a permanent
            # rejection stay unhealthy instead of resubmitting every restart.
            "entrypoint": ["sh", "-c", "sh /register-node.sh run /state/registration || "
                           "{ touch /tmp/stopped && exec sleep 2147483647; }"],
            "healthcheck": {"test": ["CMD", "test", "!", "-e", "/tmp/stopped"],
                            "interval": "10s", "retries": 1},
        }
    return {"services": services, "volumes": volumes}


class Stack:
    def __init__(self, app, cfg):
        project = cfg["project"]
        if not re.fullmatch(r"weavora-[a-f0-9]{16}", project):
            raise ValueError("Docker 项目标识无效")
        self.app = app
        self.cfg = cfg
        self.file = app / "compose.yaml"
        self.command = (*DOCKER, "compose", "--env-file", "/dev/null",
                        "--project-name", project, "--file", str(self.file))

    def run(self, *args, **kwargs):
        return subprocess.run([*self.command, *args], check=True, cwd=self.app,
                              stdin=subprocess.DEVNULL, **kwargs)

    def start(self):
        self.run("config", "--quiet")
        if self.cfg.get("proxy") == "host-nginx":
            ensure_local_image(self.cfg["project"])
            self.run("up", "-d", "signal")
        else:
            self.run("run", "--rm", "--no-deps", "-T", "init")
            self.run("up", "-d", "caddy", "signal")

    def restart(self):
        if self.cfg.get("proxy") == "host-nginx":
            ensure_local_image(self.cfg["project"])
        self.run("up", "-d", "--no-deps", "--force-recreate", "signal")
        if self.cfg.get("registered"):
            self.start_heartbeat()

    def start_heartbeat(self):
        self.run("up", "-d", "--no-deps", "--force-recreate", "heartbeat")

    def register(self, center, node):
        if self.cfg.get("proxy") == "host-nginx":
            self.run("run", "--rm", "--no-deps", "-T", "init")
        self.run("run", "--rm", "--no-deps", "-T", "enroll",
                 "ensure", center, node, "/state/registration")
        self.start_heartbeat()

    def status(self):
        self.run("--profile", "*", "ps", "--all")
        if self.cfg.get("registered"):
            self.run("exec", "-T", "heartbeat", "test", "!", "-e", "/tmp/stopped")
        if self.cfg.get("proxy") == "host-nginx":
            # manage.health checks the loopback HTTP endpoint from the host.
            running = self.run("ps", "--status", "running", "-q", "signal", stdout=subprocess.PIPE)
            if not running.stdout.strip():
                raise RuntimeError("信令容器未运行，请查看 sudo weavora logs")
        else:
            self.run("exec", "-T", "signal", "curl", "-fsS", "--max-time", "3",
                     "http://127.0.0.1:8765/healthz")

    def logs(self):
        self.run("--profile", "*", "logs", "--tail", "100", "--no-color")

    def down(self):
        if self.file.exists():
            # No --volumes, --remove-orphans, or global prune.
            self.run("--profile", "*", "down")
