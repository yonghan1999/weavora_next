//! Loopback signaling and optional central account services behind a trusted TLS proxy.
mod account;
mod account_mail;
mod hub;
mod numbers;
mod registry;
mod rooms;
mod social;
mod turn;

use axum::{
    extract::{
        FromRequestParts,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, Method, Request, StatusCode},
    response::{Html, IntoResponse, Response},
};
use hub::{Hub, Inbound, Outbound, Peer, Session};
use hyper::{server::conn::http1, service::service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use std::{
    convert::Infallible,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::{Semaphore, mpsc, oneshot},
    time::{Instant, interval, sleep_until, timeout, timeout_at},
};

const MAX_FRAME: usize = 128 * 1024;
const WRITE: Duration = Duration::from_secs(5);
const HEARTBEAT: Duration = Duration::from_secs(15);
const READ: Duration = Duration::from_secs(45);

struct Server {
    hub: Mutex<Hub>,
    sockets: Arc<Semaphore>,
    registry: Option<Arc<registry::Registry>>,
    accounts: Option<account::Accounts>,
    numbers: numbers::Numbers,
    number_sockets: Arc<Semaphore>,
    trusted_proxy: Option<IpAddr>,
}

#[derive(Default)]
struct Quota {
    start: Option<Instant>,
    count: usize,
    bytes: usize,
}

impl Quota {
    fn accept(&mut self, msg: &Inbound<'_>, size: usize, now: Instant) -> bool {
        if msg.id.len() > 64 {
            return false;
        }
        let bytes = match msg.kind.as_ref() {
            "turn" | "meshApprove" if size <= 256 && msg.data.is_empty() => size,
            "signal"
                if (1..=100_000).contains(&msg.data.len())
                    && msg
                        .data
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') =>
            {
                msg.data.len()
            }
            _ => return false,
        };
        if self
            .start
            .is_none_or(|t| now.duration_since(t) >= Duration::from_secs(10))
        {
            *self = Self {
                start: Some(now),
                ..Self::default()
            };
        }
        self.count += 1;
        self.bytes += bytes;
        self.count <= 100 && self.bytes <= 512 * 1024
    }
}

async fn exchange(
    ws: &mut WebSocket,
    server: &Server,
    session: &Session,
    ip: IpAddr,
    mut out: mpsc::Receiver<String>,
    mut stop: oneshot::Receiver<()>,
) {
    let mut quota = Quota::default();
    let mut tick = interval(HEARTBEAT);
    tick.tick().await;
    let mut deadline = session.until.min(Instant::now() + READ);
    loop {
        let send = tokio::select! {
            biased;
            _ = &mut stop => break,
            _ = sleep_until(deadline) => break,
            _ = tick.tick() => Message::Ping(Default::default()),
            packet = out.recv() => match packet {
                Some(data) => Message::Text(data.into()),
                None => break,
            },
            frame = ws.recv() => {
                match frame {
                    Some(Ok(Message::Text(raw))) => {
                        let Ok(msg) = serde_json::from_str::<Inbound>(&raw) else { break };
                        let now = Instant::now();
                        if !quota.accept(&msg, raw.len(), now) {
                            break;
                        }
                        if msg.kind == "signal" {
                            server.hub.lock().unwrap().forward(session, msg);
                            continue;
                        }
                        if msg.kind == "meshApprove" {
                            server.hub.lock().unwrap().approve_mesh(session, &msg.id, now);
                            continue;
                        }
                        // Sign outside the hub lock. Never forward the credential
                        // across the room, even if a peer supplies a different ID.
                        let grant = server.hub.lock().unwrap().authorize_turn(session, &msg.id, ip, now);
                        Message::Text(turn::guest_reply(&msg.id, grant).into())
                    }
                    Some(Ok(Message::Pong(_))) => {
                        deadline = session.until.min(Instant::now() + READ);
                        continue;
                    }
                    Some(Ok(Message::Ping(_))) => continue, // tungstenite automatically replies
                    _ => break,
                }
            }
        };
        if !matches!(timeout(WRITE, ws.send(send)).await, Ok(Ok(()))) {
            break;
        }
    }
}

// This one-shot socket can only receive its own challenge and credential.
// Never pass a credential through the host or accept approval on this socket.
async fn mesh_turn(ws: &mut WebSocket, server: &Server, ip: IpAddr, room: &str) {
    let pending = server
        .hub
        .lock()
        .unwrap()
        .mesh_challenge(room, Instant::now());
    let Some(mut request) = pending else {
        let error = Outbound::Error {
            message: "中转暂不可用",
        };
        let _ = timeout(WRITE, ws.send(Message::Text(error.encode().into()))).await;
        return;
    };
    let challenge = Outbound::MeshChallenge { id: &request.id };
    let approved = timeout_at(request.until, async {
        ws.send(Message::Text(challenge.encode().into()))
            .await
            .ok()?;
        tokio::select! {
            biased;
            _ = ws.recv() => None,
            approval = &mut request.approved => approval.ok(),
        }
    })
    .await
    .is_ok_and(|approval| approval.is_some());
    let grant = server.hub.lock().unwrap().finish_mesh(
        room,
        &request,
        approved.then_some(ip),
        Instant::now(),
    );
    if approved {
        let reply = turn::guest_reply(&request.id, grant);
        let _ = timeout(WRITE, ws.send(Message::Text(reply.into()))).await;
    }
}

async fn client(mut ws: WebSocket, server: Arc<Server>, ip: IpAddr) {
    let (tx, rx) = mpsc::channel(24);
    let (stop, cancel) = oneshot::channel();
    let peer = Peer {
        out: tx,
        stop: Some(stop),
    };
    let attached = {
        let Ok(Some(Ok(Message::Text(frame)))) = timeout(Duration::from_secs(10), ws.recv()).await
        else {
            return;
        };
        let Ok(first) = serde_json::from_str::<Inbound>(&frame) else {
            return;
        };
        if first.kind == "meshTurn" {
            if frame.len() <= 256 && first.id.is_empty() && first.data.is_empty() {
                mesh_turn(&mut ws, &server, ip, &first.room).await;
            }
            return;
        }
        server
            .hub
            .lock()
            .unwrap()
            .attach(peer, first, Instant::now())
    };
    match attached {
        Ok(session) => {
            exchange(&mut ws, &server, &session, ip, rx, cancel).await;
            server.hub.lock().unwrap().detach(&session, Instant::now());
        }
        Err(message) => {
            let frame = Message::Text(Outbound::Error { message }.encode().into());
            let _ = timeout(Duration::from_secs(2), ws.send(frame)).await;
        }
    }
}

// Trust only a configured immediate peer. Its reverse proxy must replace any
// forwarded address supplied by the Internet client, never append a chain.
fn client_ip(peer: IpAddr, trusted_proxy: Option<IpAddr>, headers: &HeaderMap) -> Option<IpAddr> {
    if trusted_proxy != Some(peer) {
        return Some(peer);
    }
    let mut values = headers.get_all("x-forwarded-for").iter();
    let ip = values.next()?.to_str().ok()?.parse().ok()?;
    values.next().is_none().then_some(ip)
}

fn landing() -> Response {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use sha2::{Digest, Sha256};
    const PAGE: &str = include_str!("../public/index.html");
    static CSP: OnceLock<String> = OnceLock::new();
    // The self-contained page needs only its own two inline blocks. Hash
    // the embedded source after the browser's newline normalization.
    let csp = CSP.get_or_init(|| {
        let hash = |start: &str, end: &str| {
            let block = PAGE.split_once(start).unwrap().1.split_once(end).unwrap().0;
            STANDARD.encode(Sha256::digest(block.replace("\r\n", "\n").as_bytes()))
        };
        format!(
            "default-src 'none'; script-src 'sha256-{}'; style-src 'sha256-{}'; \
            img-src data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
            hash("<script>", "</script>"),
            hash("<style>", "</style>")
        )
    });
    (
        [
            ("cache-control", "no-store"),
            ("referrer-policy", "no-referrer"),
            ("content-security-policy", csp.as_str()),
            ("x-content-type-options", "nosniff"),
        ],
        Html(PAGE),
    )
        .into_response()
}

async fn request(
    server: Arc<Server>,
    ip: IpAddr,
    req: Request<hyper::body::Incoming>,
) -> Result<Response, Infallible> {
    if let Some(accounts) = &server.accounts
        && account::route(req.uri().path())
    {
        return Ok(accounts.request(ip, server.trusted_proxy, req).await);
    }
    if let Some(registry) = &server.registry
        && req.uri().path().starts_with("/v1/")
    {
        let Some(ip) = client_ip(ip, server.trusted_proxy, req.headers()) else {
            return Ok(StatusCode::BAD_REQUEST.into_response());
        };
        return Ok(registry.request(ip, req).await);
    }
    if req.method() != Method::GET && req.method() != Method::HEAD {
        return Ok(StatusCode::NOT_FOUND.into_response());
    }
    let numbers = match req.uri().path() {
        "/" => return Ok(landing()),
        "/healthz" => return Ok(StatusCode::NO_CONTENT.into_response()),
        "/ws" if req.method() == Method::GET => false,
        "/numbers" if req.method() == Method::GET && server.registry.is_some() => true,
        _ => return Ok(StatusCode::NOT_FOUND.into_response()),
    };
    let Some(ip) = client_ip(ip, server.trusted_proxy, req.headers()) else {
        return Ok(StatusCode::BAD_REQUEST.into_response());
    };
    let (sockets, frame_limit) = if numbers {
        (&server.number_sockets, 4096)
    } else {
        (&server.sockets, MAX_FRAME)
    };
    let Ok(permit) = Arc::clone(sockets).try_acquire_owned() else {
        return Ok(StatusCode::TOO_MANY_REQUESTS.into_response());
    };
    if !server.hub.lock().unwrap().admit(ip, Instant::now()) {
        return Ok(StatusCode::TOO_MANY_REQUESTS.into_response());
    }
    let (mut parts, _) = req.into_parts();
    let upgrade = match WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
        Ok(upgrade) => upgrade,
        Err(error) => return Ok(error.into_response()),
    };
    Ok(upgrade
        .read_buffer_size(1024)
        .write_buffer_size(0)
        .max_write_buffer_size(2 * frame_limit)
        .max_message_size(frame_limit)
        .max_frame_size(frame_limit)
        .on_upgrade(move |ws| async move {
            let _permit = permit;
            if numbers {
                numbers::client(ws, server, ip).await;
            } else {
                client(ws, server, ip).await;
            }
        }))
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut addr: SocketAddr = "127.0.0.1:8765".parse()?;
    let mut trusted_proxy: Option<IpAddr> = None;
    let mut args = std::env::args().skip(1);
    let mut registry_dir = None;
    let mut public = None;
    let mut alias = None;
    while let Some(arg) = args.next() {
        match (arg.as_str(), args.next()) {
            ("-listen", Some(value)) => addr = value.parse()?,
            ("-trusted-proxy", Some(value)) => trusted_proxy = Some(value.parse()?),
            ("-registry", Some(value)) => registry_dir = Some(std::path::PathBuf::from(value)),
            ("-public", Some(value)) if public.is_none() => public = Some(value),
            ("-alias", Some(value)) if alias.is_none() => alias = Some(value),
            ("list" | "approve" | "reject" | "revoke", id) => {
                if args.next().is_some() || public.is_some() || alias.is_some() {
                    return Err(registry::USAGE.into());
                }
                registry::admin(&registry_dir.ok_or(registry::USAGE)?, &arg, id.as_deref())?;
                return Ok(());
            }
            _ => return Err(registry::USAGE.into()),
        }
    }
    if !addr.ip().is_loopback() || trusted_proxy.is_some_and(|ip| !ip.is_loopback()) {
        return Err("only loopback listeners and proxies are supported".into());
    }
    let (registry, accounts) = match (registry_dir, public, alias) {
        (Some(dir), Some(url), alias) => {
            // The registry verifies permissions and locks the state directory.
            let registry = registry::Registry::start(dir.clone(), url, alias)?;
            let accounts = account::Accounts::open(&dir, trusted_proxy, Arc::clone(&registry))?;
            (Some(registry), Some(accounts))
        }
        (None, None, None) => (None, None),
        _ => return Err(registry::USAGE.into()),
    };
    let listener = TcpListener::bind(addr).await?;
    eprintln!(
        "weavora-signald {} / /ws /healthz (loopback)",
        listener.local_addr()?
    );
    let server = Arc::new(Server {
        hub: Mutex::new(Hub::new(accounts.is_some() && turn::guest_enabled())),
        sockets: Arc::new(Semaphore::new(512)),
        registry,
        accounts,
        numbers: numbers::Numbers::default(),
        number_sockets: Arc::new(Semaphore::new(512)),
        trusted_proxy,
    });
    let handshakes = Arc::new(Semaphore::new(256));
    let mut sweep = interval(Duration::from_secs(5));
    loop {
        tokio::select! {
            _ = sweep.tick() => server.hub.lock().unwrap().sweep(Instant::now()),
            _ = tokio::signal::ctrl_c() => break,
            accepted = listener.accept() => {
                let (stream, peer) = match accepted {
                    Ok(pair) => pair,
                    Err(e) => {
                        // Temporary file descriptor exhaustion should not drop established sockets.
                        eprintln!("accept: {e}");
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                };
                let Ok(permit) = Arc::clone(&handshakes).try_acquire_owned() else { continue };
                let server = Arc::clone(&server);
                if stream.set_nodelay(true).is_err() { continue }
                tokio::spawn(async move {
                    let _permit = permit;
                    let handler = service_fn(move |req| request(Arc::clone(&server), peer.ip(), req));
                    let _ = http1::Builder::new()
                        .timer(TokioTimer::new())
                        .max_buf_size(8192)
                        .keep_alive(false)
                        .header_read_timeout(WRITE)
                        .serve_connection(TokioIo::new(stream), handler)
                        .with_upgrades()
                        .await;
                });
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guest_turn_shares_the_signaling_quota_and_cannot_carry_payloads() {
        let mut quota = Quota::default();
        let now = Instant::now();
        let turn = r#"{"type":"turn","id":"guest"}"#;
        let request = serde_json::from_str(turn).unwrap();
        let signal = r#"{"type":"signal","id":"guest","data":"x"}"#;
        let packet = serde_json::from_str(signal).unwrap();
        assert!(!quota.accept(&request, 257, now));
        let mixed = serde_json::from_str(r#"{"type":"turn","data":"x"}"#).unwrap();
        assert!(!quota.accept(&mixed, 26, now));
        let approval = serde_json::from_str(r#"{"type":"meshApprove","id":"guest"}"#).unwrap();
        let mixed = serde_json::from_str(r#"{"type":"meshApprove","data":"x"}"#).unwrap();
        assert!(!quota.accept(&approval, 257, now));
        assert!(!quota.accept(&mixed, 36, now));
        for _ in 0..50 {
            assert!(quota.accept(&request, turn.len(), now));
            assert!(quota.accept(&packet, signal.len(), now));
        }
        assert!(!quota.accept(&request, turn.len(), now));
        assert!(!quota.accept(&approval, 36, now));
        assert!(quota.accept(&request, turn.len(), now + Duration::from_secs(10)));
    }

    #[test]
    fn require_one_replaced_address_from_the_configured_proxy_only() {
        let proxy = "127.0.0.1".parse().unwrap();
        let other = "127.0.0.2".parse().unwrap();
        let key = "x-forwarded-for";
        let mut headers = HeaderMap::new();
        assert_eq!(client_ip(proxy, Some(proxy), &headers), None);
        headers.insert(key, "2001:db8::4".parse().unwrap());
        assert_eq!(
            client_ip(proxy, Some(proxy), &headers),
            "2001:db8::4".parse().ok()
        );
        assert_eq!(client_ip(other, Some(proxy), &headers), Some(other));
        assert_eq!(client_ip(proxy, None, &headers), Some(proxy));
        headers.append(key, "192.0.2.3".parse().unwrap());
        assert_eq!(client_ip(proxy, Some(proxy), &headers), None);
        headers.insert(key, "192.0.2.3, 192.0.2.4".parse().unwrap());
        assert_eq!(client_ip(proxy, Some(proxy), &headers), None);
    }
}
