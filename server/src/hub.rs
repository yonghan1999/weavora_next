//! Room state is touched under a short lock. No network I/O while holding it.
use serde::{Deserialize, Serialize};
use std::{borrow::Cow, collections::HashMap, net::IpAddr, time::Duration};
use subtle::ConstantTimeEq;
use tokio::{
    sync::{mpsc, oneshot},
    time::Instant,
};

const MAX_ROOMS: usize = 128;
const MAX_GUESTS: usize = 16;
const OWNER_GRACE: Duration = Duration::from_secs(120);
const DAY: Duration = Duration::from_secs(86400);

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Inbound<'a> {
    #[serde(rename = "type", borrow)]
    pub kind: Cow<'a, str>,
    #[serde(borrow)]
    room: Cow<'a, str>,
    #[serde(borrow)]
    owner: Cow<'a, str>,
    #[serde(borrow)]
    pub id: Cow<'a, str>,
    #[serde(borrow)]
    pub data: Cow<'a, str>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Outbound<'a> {
    Created {
        room: &'a str,
        owner: &'a str,
        link: bool,
    },
    Joined {
        room: &'a str,
        id: &'a str,
    },
    Peer {
        id: &'a str,
    },
    Left {
        id: &'a str,
    },
    Signal {
        id: &'a str,
        data: &'a str,
    },
    Error {
        message: &'a str,
    },
}

impl Outbound<'_> {
    pub fn encode(&self) -> String {
        serde_json::to_string(self).expect("infallible string fields")
    }
}

pub struct Peer {
    pub out: mpsc::Sender<String>,
    // Dropping this sender cancels a displaced or overloaded connection.
    pub stop: Option<oneshot::Sender<()>>,
}

impl Peer {
    fn push(&mut self, msg: Outbound<'_>) {
        if self.out.try_send(msg.encode()).is_err() {
            self.stop.take();
        }
    }
}

struct Room {
    owner: String,
    generation: u64,
    host: Option<Peer>,
    guests: HashMap<String, Peer>,
    expires: Instant,
    reserved_until: Option<Instant>,
}

pub struct Session {
    room: String,
    generation: u64,
    guest: Option<String>,
    pub until: Instant,
}

#[derive(Default)]
pub struct Hub {
    rooms: HashMap<String, Room>,
    attempts: HashMap<IpAddr, (Instant, u32)>,
    generation: u64,
}

fn random_text(n: usize) -> String {
    let mut buf = [0u8; 26];
    getrandom::fill(&mut buf[..n]).expect("OS entropy unavailable");
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    buf[..n]
        .iter()
        .map(|b| ALPHABET[(b & 31) as usize] as char)
        .collect()
}

impl Hub {
    pub fn admit(&mut self, ip: IpAddr, now: Instant) -> bool {
        let key = match ip.to_canonical() {
            IpAddr::V6(v6) => IpAddr::V6((u128::from(v6) & (u128::MAX << 64)).into()),
            v4 => v4,
        };
        if self.attempts.len() >= 4096 && !self.attempts.contains_key(&key) {
            return false;
        }
        let a = self.attempts.entry(key).or_insert((now, 0));
        if now.duration_since(a.0) >= Duration::from_secs(60) {
            *a = (now, 0);
        }
        a.1 = a.1.saturating_add(1);
        a.1 <= 60
    }

    pub fn sweep(&mut self, now: Instant) {
        self.attempts
            .retain(|_, (t, _)| now.duration_since(*t) < Duration::from_secs(60));
        self.rooms
            .retain(|_, r| now < r.expires && r.reserved_until.is_none_or(|t| now < t));
    }

    pub fn attach(
        &mut self,
        mut peer: Peer,
        first: Inbound<'_>,
        now: Instant,
    ) -> Result<Session, &'static str> {
        let name = if first.kind == "create" && first.room.is_empty() {
            random_text(12)
        } else {
            first.room.into_owned()
        };
        if !(6..=12).contains(&name.len())
            || !name
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        {
            return Err("无效的房间编号");
        }
        if self
            .rooms
            .get(&name)
            .is_some_and(|r| now >= r.expires || r.reserved_until.is_some_and(|t| now >= t))
        {
            self.rooms.remove(&name);
        }
        match first.kind.as_ref() {
            "create" => {
                if let Some(room) = self.rooms.get(&name) {
                    if !bool::from(room.owner.as_bytes().ct_eq(first.owner.as_bytes())) {
                        return Err("房间已存在，凭据不匹配");
                    }
                } else if self.rooms.len() >= MAX_ROOMS {
                    return Err("房间已满，请稍后再试");
                }
                self.generation += 1;
                let r = self.rooms.entry(name.clone()).or_insert_with(|| Room {
                    owner: random_text(26),
                    host: None,
                    guests: HashMap::new(),
                    generation: 0,
                    expires: now + DAY,
                    reserved_until: None,
                });
                r.guests.clear();
                r.generation = self.generation;
                r.reserved_until = None;
                peer.push(Outbound::Created {
                    room: &name,
                    owner: &r.owner,
                    link: true,
                });
                r.host = Some(peer);
                Ok(Session {
                    room: name,
                    generation: r.generation,
                    guest: None,
                    until: r.expires,
                })
            }
            "join" => {
                let err = "房间不存在或邀请已过期";
                let r = self.rooms.get_mut(&name).ok_or(err)?;
                let host = r.host.as_mut().ok_or(err)?;
                if r.guests.len() >= MAX_GUESTS {
                    return Err("房间已满，请稍后再试");
                }
                let id = random_text(26);
                peer.push(Outbound::Joined {
                    room: &name,
                    id: &id,
                });
                host.push(Outbound::Peer { id: &id });
                r.guests.insert(id.clone(), peer);
                Ok(Session {
                    room: name,
                    generation: r.generation,
                    guest: Some(id),
                    until: r.expires.min(now + Duration::from_secs(90)),
                })
            }
            _ => Err("不支持的信令请求"),
        }
    }

    fn active(&mut self, session: &Session) -> Option<&mut Room> {
        self.rooms
            .get_mut(&session.room)
            .filter(|r| r.generation == session.generation && r.host.is_some())
    }

    pub fn forward(&mut self, session: &Session, msg: Inbound<'_>) {
        let Some(r) = self.active(session) else {
            return;
        };
        let data = msg.data.as_ref();
        if let Some(id) = &session.guest {
            if (msg.id.is_empty() || msg.id == *id)
                && r.guests.contains_key(id)
                && let Some(host) = &mut r.host
            {
                host.push(Outbound::Signal { id, data });
            }
        } else if let Some(guest) = r.guests.get_mut(msg.id.as_ref()) {
            guest.push(Outbound::Signal { id: &msg.id, data });
        }
    }

    pub fn detach(&mut self, session: &Session, now: Instant) {
        let Some(r) = self.active(session) else {
            return;
        };
        if let Some(id) = &session.guest {
            if r.guests.remove(id).is_some()
                && let Some(host) = &mut r.host
            {
                host.push(Outbound::Left { id });
            }
        } else {
            r.host = None;
            r.guests.clear();
            r.reserved_until = Some(now + OWNER_GRACE);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn new_peer() -> (Peer, mpsc::Receiver<String>, oneshot::Receiver<()>) {
        let (out, rx) = mpsc::channel(24);
        let (stop, done) = oneshot::channel();
        (
            Peer {
                out,
                stop: Some(stop),
            },
            rx,
            done,
        )
    }

    #[test]
    fn owner_grace_is_bounded_and_stale_connections_cannot_evict_a_replacement() {
        let mut hub = Hub::default();
        let start = Instant::now();
        let first = || Inbound {
            kind: "create".into(),
            room: "ABC123".into(),
            ..Default::default()
        };
        let (host, mut messages, mut closed) = new_peer();
        let original = hub.attach(host, first(), start).unwrap();
        let created: serde_json::Value =
            serde_json::from_str(&messages.try_recv().unwrap()).unwrap();
        let (next, _rx, _closed) = new_peer();
        let restored = hub
            .attach(
                next,
                Inbound {
                    owner: created["owner"].as_str().unwrap().into(),
                    ..first()
                },
                start,
            )
            .unwrap();
        assert!(matches!(
            closed.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        hub.detach(&original, start);
        assert!(hub.active(&restored).is_some());
        hub.detach(&restored, start);
        assert!(
            hub.attach(
                new_peer().0,
                first(),
                start + OWNER_GRACE - Duration::from_millis(1)
            )
            .is_err()
        );
        hub.sweep(start + OWNER_GRACE);
        assert!(hub.rooms.is_empty());
        assert!(
            hub.attach(new_peer().0, first(), start + OWNER_GRACE)
                .is_ok()
        );
    }

    #[test]
    fn room_limits_and_expiry_also_bound_a_guest_joining_late() {
        let mut hub = Hub::default();
        let start = Instant::now();
        let create = |n: usize| Inbound {
            kind: "create".into(),
            room: format!("ROOM{n:03}").into(),
            ..Default::default()
        };
        let mut peers = Vec::new();
        for i in 0..MAX_ROOMS {
            let (peer, mut rx, done) = new_peer();
            hub.attach(peer, create(i), start).unwrap();
            let created: serde_json::Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
            assert_eq!(created["link"], true);
            peers.push((rx, done));
        }
        assert!(hub.attach(new_peer().0, create(MAX_ROOMS), start).is_err());
        let expires = start + DAY;
        for now in [start, expires - Duration::from_secs(1)] {
            let join = Inbound {
                kind: "join".into(),
                ..create(0)
            };
            let (peer, rx, done) = new_peer();
            let guest = hub.attach(peer, join, now).unwrap();
            assert_eq!(guest.until, expires.min(now + Duration::from_secs(90)));
            peers.push((rx, done));
        }
        hub.sweep(expires);
        assert!(hub.rooms.is_empty());
        for (_, mut closed) in peers {
            assert!(matches!(
                closed.try_recv(),
                Err(oneshot::error::TryRecvError::Closed)
            ));
        }
    }

    #[test]
    fn ipv6_prefix_quota_and_expiry() {
        let now = Instant::now();
        let mut hub = Hub::default();
        for _ in 0..60 {
            assert!(hub.admit("2001:db8::1".parse().unwrap(), now));
        }
        assert!(!hub.admit("2001:db8::2".parse().unwrap(), now));
        assert!(hub.admit("2001:db8:0:1::2".parse().unwrap(), now));
        hub.sweep(now + Duration::from_secs(60));
        assert!(hub.attempts.is_empty());
    }

    #[test]
    fn queue_full_cancels_slow_client() {
        let (mut peer, _rx, mut stopped) = new_peer();
        for _ in 0..24 {
            peer.push(Outbound::Left { id: "id" })
        }
        assert!(matches!(
            stopped.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        peer.push(Outbound::Left { id: "id" });
        assert!(matches!(
            stopped.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
    }
}
