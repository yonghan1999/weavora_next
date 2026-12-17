//! Public node directory. Only the owner of the local Unix socket can approve
//! changes. The trusted proxy handles TLS on secure endpoints. No request to
//! an applicant-supplied URL originates here.
use axum::{
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode, uri::Authority},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, Read, Write},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown},
    os::unix::{
        fs::{DirBuilderExt, FileTypeExt, OpenOptionsExt, PermissionsExt},
        net::UnixStream,
    },
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixListener,
    task::spawn_blocking,
    time::{Instant, timeout},
};

pub const USAGE: &str = "usage: weavora-signald [-listen 127.0.0.1:8765] [-trusted-proxy 127.0.0.1] \
    [-registry DIR -public URL [-alias URL]] or weavora-signald -registry DIR list|approve ID|reject ID|revoke ID\n\
    URL: ws://host[:port]/ws or wss://host[:port]/ws";
const LIVE: Duration = Duration::from_secs(90);
const ADMIN: &str = "admin.sock";
const DATA: &str = "nodes.json";
const MAX_DIRECTORY_SIZE: usize = 65;
const MAX_PENDING: usize = 128;

#[derive(Clone, Deserialize, Serialize)]
struct Entry {
    id: String,
    url: String,
    token_sha256: [u8; 32],
    approved: bool,
    applied: u64,
    #[serde(skip)]
    last: Option<Instant>,
    #[serde(skip)]
    lease: u64,
}

impl Entry {
    fn online(&self, now: Instant) -> bool {
        self.approved && self.last.is_some_and(|t| now.duration_since(t) < LIVE)
    }
    fn expired(&self, now: u64) -> bool {
        !self.approved && now.saturating_sub(self.applied) >= 7 * 24 * 3600
    }
}

#[derive(Serialize)]
struct Node<'a> {
    url: &'a str,
    name: &'a str,
    official: bool,
}

fn node(url: &str, official: bool) -> Node<'_> {
    let (name, _) = split_endpoint(url).expect("validated registry URL");
    Node {
        url,
        name,
        official,
    }
}

fn split_endpoint(url: &str) -> Option<(&str, u16)> {
    let (scheme, address) = url.strip_suffix("/ws")?.split_once("://")?;
    let default_port = match scheme {
        "ws" => 80,
        "wss" => 443,
        _ => return None,
    };
    Some((address, default_port))
}

// Reject aliases such as integer IPv4, octal, non-canonical ports and
// trailing dots. The URL must round-trip unchanged through a browser.
fn valid(url: &str) -> bool {
    let Some((s, default_port)) = split_endpoint(url) else {
        return false;
    };
    let Ok(addr) = s.parse::<Authority>() else {
        return false;
    };
    let host = addr.host();
    match addr.port_u16() {
        Some(port) if port == 0 || port == default_port || s != format!("{host}:{port}") => {
            return false;
        }
        None if s != host => return false,
        _ => {}
    }
    if let Ok(ip) = host.parse::<Ipv4Addr>() {
        let [a, b, c, _] = ip.octets();
        return a != 0
            && a < 224
            && !ip.is_private()
            && !ip.is_loopback()
            && !ip.is_link_local()
            && !ip.is_documentation()
            && !matches!(
                (a, b, c),
                (100, 64..=127, _) | (192, 0, 0) | (192, 88, 99) | (198, 18..=19, _)
            );
    }
    if let Some(v6) = host.strip_prefix('[').and_then(|v| v.strip_suffix(']')) {
        return v6.parse::<Ipv6Addr>().is_ok_and(|ip| {
            let [a, b, ..] = ip.segments();
            (0x2000..0x4000).contains(&a)
                && !matches!(
                    (a, b),
                    (0x2001, 0..=0x1ff | 0xdb8) | (0x2002, _) | (0x3fff, 0..=0xfff)
                )
                && ip.to_string() == v6
        });
    }
    host.len() <= 253
        && host.contains('.')
        && ![".localhost", ".local", ".lan", ".home.arpa"]
            .iter()
            .any(|suffix| host.ends_with(suffix))
        && host
            .rsplit('.')
            .next()
            .unwrap()
            .bytes()
            .all(|c| c.is_ascii_lowercase())
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        })
}

// Same canonical endpoint rules as the directory, but a test site may not
// be reached through a domain or use an encrypted entry as its plain alias.
pub(crate) fn ip_test_authority(url: &str) -> Option<&str> {
    let authority = url.strip_prefix("ws://")?.strip_suffix("/ws")?;
    if !valid(url) {
        return None;
    }
    let host = authority.parse::<Authority>().ok()?;
    host.host()
        .trim_matches(['[', ']'])
        .parse::<IpAddr>()
        .ok()?;
    Some(authority)
}

fn random<const N: usize>() -> String {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).expect("OS entropy unavailable");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn epoch() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[derive(Default)]
struct Limits {
    start: Option<Instant>,
    clients: HashMap<IpAddr, [u16; 3]>,
}
impl Limits {
    fn admit(&mut self, ip: IpAddr, route: usize) -> bool {
        let now = Instant::now();
        if self
            .start
            .is_none_or(|t| now.duration_since(t) >= Duration::from_secs(60))
        {
            self.clients.clear();
            self.start = Some(now);
        }
        let key = match ip.to_canonical() {
            IpAddr::V6(v6) => IpAddr::V6((u128::from(v6) & (u128::MAX << 64)).into()),
            v4 => v4,
        };
        if self.clients.len() >= 4096 && !self.clients.contains_key(&key) {
            return false;
        }
        let count = &mut self.clients.entry(key).or_default()[route];
        *count = count.saturating_add(1);
        *count <= [240, 6, 120][route]
    }
}

pub struct Registry {
    // Directory order is always primary first, then the optional alias.
    official: Vec<String>,
    dir: PathBuf,
    dir_lock: File,
    limits: Mutex<Limits>,
    entries: Mutex<Vec<Entry>>,
    mutating: Mutex<()>,
}

impl Registry {
    pub fn start(dir: PathBuf, public: String, alias: Option<String>) -> io::Result<Arc<Self>> {
        if alias.as_ref() == Some(&public) {
            return Err(io::Error::other("-alias must differ from -public"));
        }
        let official: Vec<_> = std::iter::once(public).chain(alias).collect();
        if official.iter().any(|url| !valid(url)) {
            return Err(io::Error::other(
                "expected canonical public ws://host/ws or wss://host/ws",
            ));
        }
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)?;
        let meta = dir.symlink_metadata()?;
        if !meta.is_dir() || meta.permissions().mode() & 0o077 != 0 {
            return Err(io::Error::other(
                "use a private directory (mode 0700) for the registry",
            ));
        }
        let lock = File::open(&dir)?;
        lock.try_lock()
            .map_err(|_| io::Error::other("registry already in use"))?;
        let path = dir.join(DATA);
        if path.try_exists()? {
            let file = path.symlink_metadata()?;
            if !file.is_file() || file.permissions().mode() & 0o077 != 0 {
                return Err(io::Error::other(
                    "expected private registry file (mode 0600)",
                ));
            }
        }
        let entries: Vec<Entry> = match fs::read(&path) {
            Ok(data) => serde_json::from_slice(&data)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e),
        };
        let approved = entries.iter().filter(|n| n.approved).count();
        if approved + official.len() > MAX_DIRECTORY_SIZE {
            return Err(io::Error::other(format!(
                "official and approved nodes exceed the directory limit of {MAX_DIRECTORY_SIZE}"
            )));
        }
        if entries.iter().any(|n| official.contains(&n.url)) {
            return Err(io::Error::other(
                "official URL conflicts with an existing registration",
            ));
        }
        if entries.len() - approved > MAX_PENDING || entries.iter().any(|n| !valid(&n.url)) {
            return Err(io::Error::other("invalid registry data"));
        }
        let path = dir.join(ADMIN);
        if path.try_exists()? {
            if !path.symlink_metadata()?.file_type().is_socket() {
                return Err(io::Error::other("expected a local control socket"));
            }
            fs::remove_file(&path)?;
        }
        let admin = UnixListener::bind(&path)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        let registry = Arc::new(Self {
            dir,
            official,
            entries: Mutex::new(entries),
            dir_lock: lock,
            limits: Mutex::default(),
            mutating: Mutex::new(()),
        });
        tokio::spawn(registry.clone().control(admin));
        Ok(registry)
    }

    // File I/O runs on blocking workers. Reads and heartbeats continue during
    // fsync, and only committed changes become visible to /numbers.
    fn change(
        &self,
        update: impl FnOnce(&mut Vec<Entry>) -> Result<(), &'static str>,
    ) -> Result<(), &'static str> {
        let _guard = self.mutating.lock().unwrap();
        let mut next = self.entries.lock().unwrap().clone();
        let now = epoch();
        next.retain(|entry| !entry.expired(now));
        update(&mut next)?;
        self.save(&next).map_err(|_| "cannot persist registry")?;
        let mut entries = self.entries.lock().unwrap();
        for entry in &mut next {
            if let Some(old) = entries.iter().find(|old| old.id == entry.id) {
                entry.last = old.last;
                entry.lease = old.lease;
            }
        }
        *entries = next;
        Ok(())
    }

    fn save(&self, entries: &[Entry]) -> io::Result<()> {
        let temp = self.dir.join("nodes.tmp");
        if temp.try_exists()? {
            let meta = temp.symlink_metadata()?;
            if !meta.is_file() || meta.permissions().mode() & 0o077 != 0 {
                return Err(io::Error::other("unexpected temporary file"));
            }
            fs::remove_file(&temp)?;
        }
        let mut file = File::options()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&temp)?;
        file.write_all(&serde_json::to_vec(&entries)?)?;
        file.sync_all()?;
        fs::rename(temp, self.dir.join(DATA))?;
        self.dir_lock.sync_all()
    }

    pub(crate) fn is_official(&self, url: &str) -> bool {
        self.official.iter().any(|endpoint| endpoint == url)
    }

    // Bind a published number to one continuously online registration. A
    // new operator reusing a revoked endpoint cannot inherit pending joins.
    pub fn lease(&self, url: &str) -> Option<u64> {
        if self.is_official(url) {
            return Some(0);
        }
        let now = Instant::now();
        self.entries
            .lock()
            .unwrap()
            .iter()
            .find(|e| e.url == url && e.online(now))
            .map(|e| e.lease)
    }
    fn directory(&self) -> Response {
        let now = Instant::now();
        let entries = self.entries.lock().unwrap();
        let mut nodes: Vec<_> = self.official.iter().map(|url| node(url, true)).collect();
        nodes.extend(
            entries
                .iter()
                .filter(|e| e.online(now))
                .map(|e| node(&e.url, false)),
        );
        let mut response = json(StatusCode::OK, serde_json::json!({"nodes":nodes}));
        response
            .headers_mut()
            .insert("access-control-allow-origin", "*".parse().unwrap());
        response
    }

    fn heartbeat(&self, auth: &str) -> StatusCode {
        let Some(token) = auth.strip_prefix("Bearer ").filter(|s| s.len() == 64) else {
            return StatusCode::FORBIDDEN;
        };
        let now = epoch();
        let digest = Sha256::digest(token.as_bytes());
        for e in self.entries.lock().unwrap().iter_mut() {
            if bool::from(e.token_sha256.ct_eq(&digest)) && !e.expired(now) {
                let tick = Instant::now();
                if !e.online(tick) {
                    e.lease = getrandom::u64().expect("OS entropy unavailable");
                }
                e.last = Some(tick);
                return if e.approved {
                    StatusCode::NO_CONTENT
                } else {
                    StatusCode::ACCEPTED
                };
            }
        }
        StatusCode::FORBIDDEN
    }

    fn register(&self, url: String) -> Response {
        let id = random::<8>();
        let token = random::<32>();
        let saved = self.change(|entries| {
            if entries
                .iter()
                .any(|e| e.id == id || (e.approved && e.url == url))
            {
                return Err("duplicate");
            }
            if entries.iter().filter(|e| !e.approved).count() >= MAX_PENDING {
                return Err("busy");
            }
            entries.push(Entry {
                id: id.clone(),
                token_sha256: Sha256::digest(token.as_bytes()).into(),
                url,
                approved: false,
                applied: epoch(),
                last: None,
                lease: 0,
            });
            Ok(())
        });
        match saved {
            Ok(()) => json(
                StatusCode::CREATED,
                serde_json::json!({"id":id,"token":token}),
            ),
            Err("duplicate") => StatusCode::CONFLICT.into_response(),
            Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
        }
    }

    pub async fn request(
        self: &Arc<Self>,
        ip: IpAddr,
        req: Request<hyper::body::Incoming>,
    ) -> Response {
        if req.uri().query().is_some() {
            return StatusCode::BAD_REQUEST.into_response();
        }
        let route = match (req.method(), req.uri().path()) {
            (&Method::GET | &Method::HEAD, "/v1/nodes") => 0,
            (&Method::POST, "/v1/register") => 1,
            (&Method::POST, "/v1/heartbeat") => 2,
            _ => return StatusCode::NOT_FOUND.into_response(),
        };
        if !self.limits.lock().unwrap().admit(ip, route) {
            return StatusCode::TOO_MANY_REQUESTS.into_response();
        }
        if route == 0 {
            return self.directory();
        }
        if req.headers().contains_key("origin") {
            return StatusCode::FORBIDDEN.into_response();
        }
        if route == 2 {
            return self
                .heartbeat(
                    req.headers()
                        .get("authorization")
                        .and_then(|h| h.to_str().ok())
                        .unwrap_or(""),
                )
                .into_response();
        }
        let Ok(Ok(body)) = timeout(
            Duration::from_secs(5),
            to_bytes(Body::new(req.into_body()), 300),
        )
        .await
        else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        let Ok(url) = String::from_utf8(body.to_vec()) else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        if !valid(&url) || self.official.contains(&url) {
            return StatusCode::BAD_REQUEST.into_response();
        }
        let registry = self.clone();
        spawn_blocking(move || registry.register(url))
            .await
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
    }

    fn command(&self, cmd: &str) -> Result<String, &'static str> {
        if cmd == "list" {
            let mut list = String::from("ID               STATUS    NODE\n");
            let now = Instant::now();
            for n in self.entries.lock().unwrap().iter() {
                let status = if n.expired(epoch()) {
                    "expired"
                } else if !n.approved {
                    "pending"
                } else if n.online(now) {
                    "online"
                } else {
                    "offline"
                };
                list.push_str(&format!("{} {status:9} {}\n", n.id, n.url));
            }
            return Ok(list);
        }
        let (action, id) = cmd.split_once(' ').ok_or(USAGE)?;
        self.change(|entries| {
            let i = entries
                .iter()
                .position(|e| e.id == id)
                .ok_or("unknown or expired ID")?;
            match (action, entries[i].approved) {
                ("approve", false) => {
                    if entries
                        .iter()
                        .any(|e| e.approved && e.url == entries[i].url)
                    {
                        return Err("URL already approved");
                    }
                    if entries.iter().filter(|e| e.approved).count() + self.official.len()
                        >= MAX_DIRECTORY_SIZE
                    {
                        return Err("public pool full");
                    }
                    entries[i].approved = true;
                }
                ("reject", false) | ("revoke", true) => {
                    entries.remove(i);
                }
                _ => return Err("invalid command for current node status"),
            }
            Ok(())
        })?;
        Ok("ok\n".into())
    }

    async fn control(self: Arc<Self>, listener: UnixListener) {
        while let Ok((mut stream, _)) = listener.accept().await {
            let mut cmd = String::new();
            let mut read = (&mut stream).take(80);
            if !matches!(
                timeout(Duration::from_secs(3), read.read_to_string(&mut cmd)).await,
                Ok(Ok(_))
            ) {
                continue;
            }
            let r = self.clone();
            let reply = spawn_blocking(move || r.command(&cmd))
                .await
                .unwrap_or(Err("admin task failed"))
                .unwrap_or_else(|e| format!("error: {e}\n"));
            let _ = timeout(Duration::from_secs(3), stream.write_all(reply.as_bytes())).await;
        }
    }
}

fn json(status: StatusCode, value: serde_json::Value) -> Response {
    (
        status,
        [
            ("content-type", "application/json"),
            ("cache-control", "no-store"),
            ("x-content-type-options", "nosniff"),
        ],
        value.to_string(),
    )
        .into_response()
}

pub fn admin(dir: &Path, action: &str, id: Option<&str>) -> io::Result<()> {
    let cmd = match (action, id) {
        ("list", None) => action.to_string(),
        ("approve" | "reject" | "revoke", Some(id))
            if id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit()) =>
        {
            format!("{action} {id}")
        }
        _ => return Err(io::Error::other(USAGE)),
    };
    let mut stream = UnixStream::connect(dir.join(ADMIN))?;
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    stream.write_all(cmd.as_bytes())?;
    stream.shutdown(Shutdown::Write)?;
    let mut reply = String::new();
    stream.read_to_string(&mut reply)?;
    if reply.is_empty() || reply.starts_with("error:") {
        return Err(io::Error::other(reply));
    }
    print!("{reply}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_public_websocket_endpoints() {
        for scheme in ["ws", "wss"] {
            for address in [
                "join.weavora.test",
                "signal.example.org:8443",
                "101.42.1.164",
                "101.42.1.164:65535",
                "[2606:4700:4700::1111]",
                "[2606:4700:4700::1111]:8080",
            ] {
                let url = format!("{scheme}://{address}/ws");
                assert!(valid(&url), "{url}");
                assert_eq!(node(&url, true).name, address);
            }
        }
        assert!(valid("ws://join.example.org:443/ws"));
        assert!(valid("wss://join.example.org:80/ws"));
        assert!(!valid("ws://join.example.org:80/ws"));
        assert!(!valid("wss://join.example.org:443/ws"));
        assert!(!valid("https://join.example.org/ws"));
        assert!(!valid("WS://join.example.org/ws"));
    }

    #[test]
    fn test_authority_only_accepts_plain_canonical_ip_entries() {
        for address in [
            "101.42.1.164",
            "101.42.1.164:18080",
            "[2606:4700:4700::1111]:8080",
        ] {
            assert_eq!(
                ip_test_authority(&format!("ws://{address}/ws")),
                Some(address)
            );
            assert_eq!(ip_test_authority(&format!("wss://{address}/ws")), None);
        }
        for address in [
            "signal.example.org",
            "signal.example.org:8080",
            "101.42.1.164:80",
        ] {
            assert_eq!(ip_test_authority(&format!("ws://{address}/ws")), None);
        }
    }

    #[test]
    fn reject_aliases_and_private_addresses_for_both_schemes() {
        for url in [
            "wss://example.org/other",
            "wss://JOIN.example.org/ws",
            "wss://host:443/ws",
            "wss://host.example.:222/ws",
            "wss://host.example:0/ws",
            "wss://host.example:99999/ws",
            "wss://host.example:0123/ws",
            "wss://user@example.org/ws",
            "wss://user@example.org:8443/ws",
            "wss://example.org/?next=/ws",
            "wss://localhost/ws",
            "wss://123.0.1/ws",
            "wss://0x7f.1/ws",
            "wss://example.local/ws",
            "wss://127.0.0.1/ws",
            "wss://100.64.0.1/ws",
            "wss://192.168.0.1/ws",
            "wss://[::1]/ws",
            "wss://[fd00::1]:8080/ws",
            "wss://[2001:db8::1]/ws",
            "wss://[::ffff:192.168.1.2]/ws",
            "wss://[2606:4700:4700:0::1111]/ws",
        ] {
            assert!(!valid(url), "{url}");
            let plain = url.replacen("wss:", "ws:", 1);
            assert!(!valid(&plain), "{url}");
            assert_eq!(ip_test_authority(&plain), None);
        }
    }

    #[test]
    fn expiration_requires_an_approved_node_and_recent_heartbeat() {
        let now = Instant::now();
        let mut entry = Entry {
            id: String::new(),
            url: String::new(),
            token_sha256: [0; 32],
            approved: false,
            applied: epoch(),
            last: Some(now),
            lease: 1,
        };
        assert!(!entry.online(now));
        assert!(entry.expired(entry.applied + 7 * 24 * 3600));
        entry.approved = true;
        assert!(!entry.expired(entry.applied + 7 * 24 * 3600));
        assert!(entry.online(now + Duration::from_secs(89)));
        assert!(!entry.online(now + Duration::from_secs(90)));
        entry.last = None;
        assert!(!entry.online(now));
    }
}
