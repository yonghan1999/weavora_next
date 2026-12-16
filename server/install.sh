#!/usr/bin/env bash
# Linux builds embed the Python installer modules. Refresh source digests with
# node scripts/package-server.mjs --refresh-installer after changing a module.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
if [[ $(uname -s) != Linux ]]; then
  echo "仅支持 Linux 服务器" >&2
  exit 1
fi
if [[ ! -x /usr/bin/python3 || ! -s /etc/ssl/certs/ca-certificates.crt ]]; then
  if [[ $EUID != 0 || ! -x /usr/bin/apt-get || " $* " == *" --dry-run "* || " $* " == *" --help "* || " $* " == *" -h "* ]]; then
    echo "需要 Python 3.10+ 和系统 CA。请在 Debian 12/13 或 Ubuntu 22.04/24.04 上执行。" >&2
    exit 1
  fi
  if [[ " $* " != *" --yes "* || " $* " != *" install-"* ]]; then
    read -r -p "缺少启动依赖，是否用 apt 安装 Python 3 和 CA 证书？[y/N] " answer
    [[ $answer =~ ^[Yy]([Ee][Ss])?$ ]] || exit 1
  fi
  env -u GH_TOKEN apt-get update
  env -u GH_TOKEN apt-get install -y --no-install-recommends python3 ca-certificates
fi
work=$(mktemp -d /tmp/weavora-install.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
unset WEAVORA_INPUT_DIR
directory=$(cd -- "$(dirname -- "$0")" && pwd -P)
payload=''
if [[ -n $payload ]]; then
  printf '%s' "$payload" | base64 -d | tar -xz -C "$work"
  export WEAVORA_INPUT_DIR="$directory"
else
  # Copy even a local checkout to private storage after verifying its contents.
  /usr/bin/python3 -I - "$work" "$directory/installer" "$@" <<'PY'
import hashlib, pathlib, sys, urllib.request
base = 'https://raw.githubusercontent.com/yonghan1999/weavora_next/main/server/installer/'
local = pathlib.Path(sys.argv[2])
if not local.is_dir() and '--dry-run' in sys.argv[3:]:
    sys.exit('离线预览需完整源码或 Linux 附件中的独立安装脚本。')
for name, digest in {
    'manage.py': '532c6fb9b7f08e920f9697ed3b273ba100553542c0c6edc87fe3ac915c6ec409',
    'bundle.py': '08734db9ff584c995418d006cec0ee668c749022b2fc377987167d21cab244c5',
    'tls.py': 'a2b00c5a148f310cb30b0ba8e7280baad96506a7676a71bb11105e67d1e9a169',
    'containers.py': '0d260fb7f82f4ebd21f7403eea10dc15be96455cb4870aa04590eae578621787',
}.items():
    try:
        with ((local / name).open('rb') if local.is_dir()
              else urllib.request.urlopen(base + name, timeout=30)) as response:
            data = response.read(262144)
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError()
    except (ValueError, OSError):
        sys.exit('无法读取或校验部署模块，请重新下载当前构建的完整 Linux 附件。')
    (pathlib.Path(sys.argv[1]) / name).write_bytes(data)
PY
fi
/usr/bin/python3 -IB "$work/manage.py" "$@"
