//! A short-lived, in-memory directory of room numbers. Only ephemeral public
//! keys and opaque approval envelopes pass through the central WebSocket.
use super::{HEARTBEAT, Message, READ, Server, WRITE, WebSocket};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    net::IpAddr,
    sync::Mutex,
    time::Duration,
};
use tokio::{
    sync::mpsc,
    time::{Instant, interval, sleep_until, timeout},
};

const LIFETIME: Duration = Duration::from_secs(6 * 3600);
const WAIT: Duration = Duration::from_secs(60);
const COOLDOWN: Duration = Duration::from_secs(3600);
const MAX_RETIRED: usize = 65_536;
const MAX_HOSTS: usize = 256;
const MAX_PENDING: usize = 4;
// 12 bytes of nonce, a 22-byte capability and 16 bytes of AES-GCM tag,
// encoded as unpadded base64url. Do not accept a bare capability here.
const ENVELOPE_CHARS: usize = 67;
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Hello {
    Publish { url: String, key: String },
    Request { number: String, key: String },
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Decision {
    Accept { id: String, data: String },
    Reject { id: String },
}

fn encoded(value: &str) -> bool {
    value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

// Raw uncompressed P-256, base64url without padding. Both WebCrypto endpoints
// validate the actual point and derive a fresh key bound to this request.
fn public_key(key: &str) -> bool {
    key.len() == 87
        && key.starts_with('B')
        && matches!(key.as_bytes()[1], b'A'..=b'P')
        && encoded(key)
}

fn text(value: Value) -> Message {
    Message::Text(value.to_string().into())
}

#[derive(Default)]
pub(super) struct Numbers {
    directory: Mutex<Directory>,
}

#[derive(Default)]
struct Directory {
    rooms: HashMap<u32, Room>,
    retired: HashSet<u32>,
    recycle: VecDeque<(Instant, u32)>,
    sources: HashMap<IpAddr, Window>,
    next_cleanup: Option<Instant>,
}

struct Window {
    start: Instant,
    count: usize,
}

impl Window {
    fn new(now: Instant) -> Self {
        Self {
            start: now,
            count: 0,
        }
    }

    fn check(&mut self, now: Instant, max: usize) -> Result<()> {
        if now >= self.start + Duration::from_secs(60) {
            *self = Self::new(now);
        }
        if self.count >= max {
            return Err("busy");
        }
        self.count += 1;
        Ok(())
    }
}

struct Room {
    key: String,
    url: String,
    lease: u64,
    expires: Instant,
    out: mpsc::Sender<Message>,
    attempts: Window,
    pending: HashMap<String, (Instant, mpsc::Sender<Message>)>,
}

struct Session {
    number: u32,
    guest_id: Option<String>,
    url: String,
    lease: u64,
    until: Instant,
    welcome: Message,
    inbox: mpsc::Receiver<Message>,
}

impl Directory {
    fn admit(&mut self, ip: IpAddr, now: Instant) -> Result<()> {
        // Count all lookups including misses, grouping IPv6 clients by /64.
        let key = match ip.to_canonical() {
            IpAddr::V6(v6) => IpAddr::V6((u128::from(v6) & (u128::MAX << 64)).into()),
            v4 => v4,
        };
        if self.next_cleanup.is_none_or(|next| now >= next) {
            self.sources
                .retain(|_, w| now < w.start + Duration::from_secs(60));
            self.next_cleanup = Some(now + Duration::from_secs(5));
            self.recycle(now);
        }
        if self.sources.len() >= 4096 && !self.sources.contains_key(&key) {
            return Err("busy");
        }
        self.sources
            .entry(key)
            .or_insert_with(|| Window::new(now))
            .check(now, 20)
    }

    fn recycle(&mut self, now: Instant) {
        while let Some(&(until, n)) = self.recycle.front() {
            if now < until && self.recycle.len() <= MAX_RETIRED {
                break;
            }
            self.recycle.pop_front();
            self.retired.remove(&n);
        }
    }

    fn allocate(&mut self, now: Instant) -> Result<u32> {
        if self.rooms.len() >= MAX_HOSTS {
            return Err("busy");
        }
        self.recycle(now);
        for _ in 0..32 {
            let raw = getrandom::u32().map_err(|_| "busy")?;
            // Rejection sampling keeps all 900 million numbers equally likely.
            if raw >= 3_600_000_000 {
                continue;
            }
            let n = 100_000_000 + raw % 900_000_000;
            if !self.rooms.contains_key(&n) && !self.retired.contains(&n) {
                return Ok(n);
            }
        }
        Err("busy")
    }

    fn attach(
        &mut self,
        first: Hello,
        now: Instant,
        lease_for: impl Fn(&str) -> Option<u64>,
    ) -> Result<Session> {
        match first {
            Hello::Publish { url, key } if public_key(&key) => {
                let lease = lease_for(&url).ok_or("offline")?;
                let number = self.allocate(now)?;
                let (out, inbox) = mpsc::channel(16);
                let until = now + LIFETIME;
                self.rooms.insert(
                    number,
                    Room {
                        key,
                        url: url.clone(),
                        lease,
                        expires: until,
                        out,
                        attempts: Window::new(now),
                        pending: HashMap::new(),
                    },
                );
                Ok(Session {
                    number,
                    guest_id: None,
                    url,
                    lease,
                    until,
                    inbox,
                    welcome: text(json!({"type":"published", "number":number.to_string()})),
                })
            }
            Hello::Request { number, key }
                if public_key(&key)
                    && number.len() == 9
                    && !number.starts_with('0')
                    && number.bytes().all(|c| c.is_ascii_digit()) =>
            {
                let number = number.parse().map_err(|_| "invalid")?;
                let room = self
                    .rooms
                    .get_mut(&number)
                    .filter(|r| r.expires > now)
                    .ok_or("expired")?;
                if lease_for(&room.url) != Some(room.lease) {
                    return Err("offline");
                }
                room.attempts.check(now, 12)?;
                if room.pending.len() >= MAX_PENDING {
                    return Err("busy");
                }
                let mut random = [0u8; 16];
                getrandom::fill(&mut random).map_err(|_| "busy")?;
                let id = format!("{:032x}", u128::from_le_bytes(random));
                let until = room.expires.min(now + WAIT);
                let (out, inbox) = mpsc::channel(1);
                room.out
                    .try_send(text(json!({"type":"request","id":id,"key":key})))
                    .map_err(|_| "busy")?;
                room.pending.insert(id.clone(), (until, out));
                Ok(Session {
                    number,
                    url: room.url.clone(),
                    lease: room.lease,
                    until,
                    inbox,
                    welcome: text(json!({"type":"waiting","id":id,"key":room.key,"url":room.url})),
                    guest_id: Some(id),
                })
            }
            _ => Err("invalid"),
        }
    }

    // Only the host socket owning this number can deliver an approval. Taking
    // the sender consumes the request and makes delayed/duplicate replies inert.
    fn decide(&mut self, number: u32, choice: Decision, now: Instant) -> Result<()> {
        let (id, reply) = match choice {
            Decision::Accept { id, data } if data.len() == ENVELOPE_CHARS && encoded(&data) => {
                let reply = text(json!({"type":"accept","id":id,"data":data}));
                (id, reply)
            }
            Decision::Reject { id } => {
                let reply = text(json!({"type":"reject","id":id}));
                (id, reply)
            }
            _ => return Err("invalid"),
        };
        if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err("invalid");
        }
        let room = self.rooms.get_mut(&number).ok_or("expired")?;
        if let Some((until, out)) = room.pending.remove(&id) {
            if now < until {
                let _ = out.try_send(reply);
            } else {
                let _ = room.out.try_send(text(json!({"type":"left","id":id})));
            }
        }
        Ok(())
    }

    fn detach(&mut self, s: &Session, now: Instant) {
        if let Some(id) = &s.guest_id {
            if let Some(room) = self.rooms.get_mut(&s.number)
                && room.pending.remove(id).is_some()
            {
                let _ = room.out.try_send(text(json!({"type":"left","id":id})));
            }
        } else if self.rooms.remove(&s.number).is_some() {
            // Dropping all pending senders wakes waiting guests immediately.
            self.retired.insert(s.number);
            self.recycle.push_back((now + COOLDOWN, s.number));
            self.recycle(now);
        }
    }
}

fn lease(server: &Server, url: &str) -> Option<u64> {
    server.registry.as_ref()?.lease(url)
}

async fn send(ws: &mut WebSocket, msg: Message) -> Result<()> {
    timeout(WRITE, ws.send(msg))
        .await
        .map_err(|_| "timeout")?
        .map_err(|_| "offline")
}

async fn exchange(
    ws: &mut WebSocket,
    server: &Server,
    rooms: &super::Rooms,
    access: Option<&crate::account::Access>,
    session: &mut Session,
) -> Result<()> {
    let check = || {
        if lease(server, &session.url) == Some(session.lease) {
            Ok(())
        } else {
            Err("offline")
        }
    };
    check()?;
    send(ws, session.welcome.clone()).await?;
    let mut commands = Window::new(Instant::now());
    let mut heartbeat = interval(HEARTBEAT);
    heartbeat.tick().await;
    let mut read_until = Instant::now() + READ;
    loop {
        tokio::select! {
            biased;
            _ = sleep_until(session.until) => {
                return Err(if session.guest_id.is_some() { "timeout" } else { "expired" });
            }
            _ = sleep_until(read_until) => return Err("timeout"),
            _ = heartbeat.tick() => {
                if !super::current(access).await { return Err("expired"); }
                check()?;
                send(ws, Message::Ping(Default::default())).await?;
            }
            msg = session.inbox.recv() => {
                if !super::current(access).await { return Err("expired"); }
                check()?;
                send(ws, msg.ok_or("expired")?).await?;
                if session.guest_id.is_some() {
                    return Ok(());
                }
            }
            frame = ws.recv() => match frame {
                Some(Ok(Message::Pong(_))) => read_until = Instant::now() + READ,
                Some(Ok(Message::Ping(_))) => {},
                Some(Ok(Message::Text(data))) if session.guest_id.is_none() => {
                    commands.check(Instant::now(), 48)?;
                    if !super::current(access).await { return Err("expired"); }
                    let command = serde_json::from_str(&data).map_err(|_| "invalid")?;
                    check()?;
                    rooms.numbers.directory.lock().unwrap().decide(session.number, command, Instant::now())?;
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return Ok(()),
                _ => return Err("invalid"),
            }
        }
    }
}

async fn run(
    ws: &mut WebSocket,
    server: &Server,
    rooms: &super::Rooms,
    ip: IpAddr,
    access: Option<&crate::account::Access>,
) -> Result<()> {
    let directory = &rooms.numbers.directory;
    directory.lock().unwrap().admit(ip, Instant::now())?;
    let Some(Ok(Message::Text(raw))) = timeout(Duration::from_secs(10), ws.recv())
        .await
        .map_err(|_| "timeout")?
    else {
        return Err("invalid");
    };
    if !super::current(access).await {
        return Err("expired");
    }
    let first = serde_json::from_str(&raw).map_err(|_| "invalid")?;
    let mut session = directory
        .lock()
        .unwrap()
        .attach(first, Instant::now(), |url| lease(server, url))?;
    let result = exchange(ws, server, rooms, access, &mut session).await;
    directory.lock().unwrap().detach(&session, Instant::now());
    result
}

pub(super) async fn client(
    mut ws: WebSocket,
    server: &Server,
    rooms: &super::Rooms,
    ip: IpAddr,
    access: Option<&crate::account::Access>,
) {
    if let Err(reason) = run(&mut ws, server, rooms, ip, access).await {
        let _ = send(&mut ws, text(json!({"type":"error","reason":reason}))).await;
    }
    let _ = send(&mut ws, Message::Close(None)).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn publish() -> Hello {
        Hello::Publish {
            key: "B".repeat(87),
            url: "wss://join.weavora.test/ws".into(),
        }
    }

    fn request(number: u32) -> Hello {
        Hello::Request {
            key: format!("B{}", "A".repeat(86)),
            number: number.to_string(),
        }
    }

    #[test]
    fn registration_requires_online_node_and_expires_with_cooldown() {
        let mut directory = Directory::default();
        let now = Instant::now();
        assert_eq!(
            directory.attach(publish(), now, |_| None).err(),
            Some("offline")
        );
        let host = directory.attach(publish(), now, |_| Some(1)).unwrap();
        let n = host.number;
        assert_eq!(
            directory.attach(request(n), now, |_| None).err(),
            Some("offline")
        );
        assert_eq!(
            directory.attach(request(n), now, |_| Some(2)).err(),
            Some("offline")
        );
        assert_eq!(
            directory.attach(request(n), host.until, |_| Some(1)).err(),
            Some("expired")
        );
        let mut guest = directory
            .attach(request(n), host.until - Duration::from_secs(1), |_| Some(1))
            .unwrap();
        assert_eq!(guest.until, host.until);
        directory.detach(&host, host.until);
        assert!(guest.inbox.is_closed());
        assert!(guest.inbox.try_recv().is_err());
        assert!(directory.rooms.is_empty());
        directory.recycle(host.until + COOLDOWN - Duration::from_secs(1));
        assert!(directory.retired.contains(&n));
        directory.recycle(host.until + COOLDOWN);
        assert!(directory.retired.is_empty());
    }

    #[test]
    fn late_replies_and_reused_numbers_cannot_revive_requests() {
        let mut directory = Directory::default();
        let now = Instant::now();
        let mut host = directory.attach(publish(), now, |_| Some(1)).unwrap();
        let n = host.number;
        let guest = directory.attach(request(n), now, |_| Some(1)).unwrap();
        let id = guest.guest_id.clone().unwrap();
        assert_eq!(guest.until, now + WAIT);
        let _ = host.inbox.try_recv().unwrap();
        let choice = || Decision::Accept {
            id: id.clone(),
            data: "A".repeat(67),
        };
        directory.decide(n, choice(), guest.until).unwrap();
        assert!(guest.inbox.is_closed());
        assert_eq!(
            host.inbox.try_recv().unwrap(),
            text(json!({"type":"left","id":id}))
        );
        directory.detach(&host, guest.until);
        // Simulate the same nine digits being reallocated after cooldown.
        let later = guest.until + COOLDOWN;
        let replacement = directory.attach(publish(), later, |_| Some(1)).unwrap();
        let room = directory.rooms.remove(&replacement.number).unwrap();
        directory.rooms.insert(n, room);
        let mut new_guest = directory.attach(request(n), later, |_| Some(1)).unwrap();
        directory.decide(n, choice(), later).unwrap();
        directory.detach(&guest, later);
        assert_eq!(directory.rooms[&n].pending.len(), 1);
        assert!(new_guest.inbox.try_recv().is_err());
        assert!(!new_guest.inbox.is_closed());
    }

    #[test]
    fn requests_are_limited_per_room_and_per_source_prefix() {
        let mut directory = Directory::default();
        let now = Instant::now();
        for _ in 0..20 {
            directory
                .admit("2001:db8::1".parse().unwrap(), now)
                .unwrap();
        }
        let nearby = "2001:db8::2".parse().unwrap();
        assert_eq!(directory.admit(nearby, now), Err("busy"));
        directory
            .admit(nearby, now + Duration::from_secs(60))
            .unwrap();
        let mut host = directory.attach(publish(), now, |_| Some(1)).unwrap();
        for _ in 0..12 {
            let guest = directory
                .attach(request(host.number), now, |_| Some(1))
                .unwrap();
            directory.detach(&guest, now);
            assert!(host.inbox.try_recv().is_ok());
            assert!(host.inbox.try_recv().is_ok());
        }
        assert_eq!(
            directory
                .attach(request(host.number), now, |_| Some(1))
                .err(),
            Some("busy")
        );
        let later = now + Duration::from_secs(60);
        assert!(
            directory
                .attach(request(host.number), later, |_| Some(1))
                .is_ok()
        );
    }
}
