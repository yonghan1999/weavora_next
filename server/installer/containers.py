"""Private Compose project for the Linux installer. No Docker socket in containers."""
import ipaddress
import re
import secrets
import shutil
import subprocess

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


def spec(app, public):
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
        "caddy": {
            **base, "restart": "unless-stopped", "cap_add": ["NET_BIND_SERVICE"],
            "ports": ["80:80", "443:443"],
            "volumes": [mount("Caddyfile", "/etc/caddy/Caddyfile"), "certs:/data", "config:/config"],
        },
        "init": {
            **base, "profiles": ["setup"], "network_mode": "none",
            "entrypoint": ["sh", "-ec", "chmod 700 /state && chown 65532:65532 /state"],
            "cap_add": ["CHOWN", "FOWNER"], "volumes": ["state:/state"],
        },
        "signal": {
            **user, "restart": "unless-stopped", "network_mode": "service:caddy",
            "entrypoint": ["/weavora-signald"], "stop_signal": "SIGINT",
            "command": ["-listen", "127.0.0.1:8765", "-trusted-proxy", "127.0.0.1"],
            "volumes": [mount("current/weavora-signald", "/weavora-signald")],
        },
    }
    if public:
        services["signal"]["command"] += ["-registry", "/state", "-public", public]
        services["signal"]["volumes"].append("state:/state")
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
    return {"services": services, "volumes": {"state": {}, "certs": {}, "config": {}}}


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
        self.run("run", "--rm", "--no-deps", "-T", "init")
        self.run("up", "-d", "caddy", "signal")

    def restart(self):
        self.run("up", "-d", "--no-deps", "--force-recreate", "signal")
        if self.cfg.get("registered"):
            self.start_heartbeat()

    def start_heartbeat(self):
        self.run("up", "-d", "--no-deps", "--force-recreate", "heartbeat")

    def register(self, center, node):
        self.run("run", "--rm", "--no-deps", "-T", "enroll",
                 "ensure", center, node, "/state/registration")
        self.start_heartbeat()

    def status(self):
        self.run("--profile", "*", "ps", "--all")
        if self.cfg.get("registered"):
            self.run("exec", "-T", "heartbeat", "test", "!", "-e", "/tmp/stopped")
        self.run("exec", "-T", "signal", "curl", "-fsS", "--max-time", "3",
                 "http://127.0.0.1:8765/healthz")

    def logs(self):
        self.run("--profile", "*", "logs", "--tail", "100", "--no-color")

    def down(self):
        if self.file.exists():
            # No --volumes, --remove-orphans, or global prune.
            self.run("--profile", "*", "down")
