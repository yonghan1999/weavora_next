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
const MAX_MESH_REQUESTS: usize = 32;
const MESH_WAIT: Duration = Duration::from_secs(5);
const OWNER_GRACE: Duration = Duration::from_secs(120);
const DAY: Duration = Duration::from_secs(86400);

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Inbound<'a> {
    #[serde(rename = "type", borrow)]
    pub kind: Cow<'a, str>,
    #[serde(borrow)]
    pub room: Cow<'a, str>,
    #[serde(borrow)]
    owner: Cow<'a, str>,
    #[serde(borrow)]
    pub id: Cow<'a, str>,
    #[serde(borrow)]
    pub data: Cow<'a, str>,
    #[serde(rename = "guestTurn")]
    guest_turn: bool,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Outbound<'a> {
    Created {
        room: &'a str,
        owner: &'a str,
        link: bool,
        #[serde(rename = "guestTurn", skip_serializing_if = "std::ops::Not::not")]
        guest_turn: bool,
        #[serde(rename = "meshTurn", skip_serializing_if = "std::ops::Not::not")]
        mesh_turn: bool,
    },
    Joined {
        room: &'a str,
        id: &'a str,
        #[serde(rename = "guestTurn", skip_serializing_if = "std::ops::Not::not")]
        guest_turn: bool,
        #[serde(rename = "meshTurn", skip_serializing_if = "std::ops::Not::not")]
        mesh_turn: bool,
    },
    #[serde(rename = "meshChallenge")]
    MeshChallenge {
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
    fn live(&self) -> bool {
        self.stop.is_some() && !self.out.is_closed()
    }
}

// A guest socket lasts at most 90 seconds. Reset eligibility together with
// that socket, including when a host reconnects and replaces its generation.
#[derive(Default)]
struct GuestTurn {
    host_sent: bool,
    guest_sent: bool,
    host_issued: bool,
    guest_issued: bool,
}

struct Guest {
    peer: Peer,
    until: Instant,
    turn: Option<GuestTurn>,
}

// A guest's original signaling socket is gone once it enters the room.
// The only path from a fresh challenge back to the signaling host is via
// the admitted member's authenticated room channel.
struct PendingMesh {
    until: Instant,
    notify: Option<oneshot::Sender<()>>,
}

pub struct MeshRequest {
    pub id: String,
    pub until: Instant,
    pub approved: oneshot::Receiver<()>,
    generation: u64,
}

struct Room {
    owner: String,
    generation: u64,
    host: Option<Peer>,
    guest_turn: bool,
    guests: HashMap<String, Guest>,
    mesh: HashMap<String, PendingMesh>,
    expires: Instant,
    reserved_until: Option<Instant>,
}

impl Session {
    pub fn is_host(&self) -> bool {
        self.guest.is_none()
    }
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
    attempts: Limits<60, 60>,
    grants: Limits<288, 600>,
    players: HashMap<String, (Instant, u32)>,
    guest_turn: bool,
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

#[derive(Default)]
struct Limits<const COUNT: u32, const SECONDS: u64> {
    buckets: HashMap<IpAddr, (Instant, u32)>,
}

impl<const COUNT: u32, const SECONDS: u64> Limits<COUNT, SECONDS> {
    // Bound the number of IP prefixes as well as requests per prefix.
    fn take(&mut self, ip: IpAddr, now: Instant) -> Option<IpAddr> {
        let key = crate::account::network(ip);
        if self.buckets.len() >= 4096 && !self.buckets.contains_key(&key) {
            return None;
        }
        let a = self.buckets.entry(key).or_insert((now, 0));
        if now.duration_since(a.0) >= Duration::from_secs(SECONDS) {
            *a = (now, 0);
        }
        if a.1 >= COUNT {
            return None;
        }
        a.1 += 1;
        Some(key)
    }

    fn sweep(&mut self, now: Instant) {
        self.buckets
            .retain(|_, (t, _)| now.duration_since(*t) < Duration::from_secs(SECONDS));
    }
}

impl Hub {
    pub fn new(guest_turn: bool) -> Self {
        Self {
            guest_turn,
            ..Self::default()
        }
    }

    pub fn admit(&mut self, ip: IpAddr, now: Instant) -> bool {
        self.attempts.take(ip, now).is_some()
    }

    // Refund only a completed login in the same accounting window. A slow
    // handshake from the previous window cannot offset a later rejection.
    pub fn authenticated(&mut self, ip: IpAddr, started: Instant) {
        let key = crate::account::network(ip);
        if let Some((start, count)) = self.attempts.buckets.get_mut(&key)
            && *start <= started
        {
            *count = count.saturating_sub(1);
        }
    }

    pub fn sweep(&mut self, now: Instant) {
        self.attempts.sweep(now);
        self.grants.sweep(now);
        self.players
            .retain(|_, (start, _)| now.duration_since(*start) < Duration::from_secs(600));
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
                    guest_turn: false,
                    guests: HashMap::new(),
                    mesh: HashMap::new(),
                    generation: 0,
                    expires: now + DAY,
                    reserved_until: None,
                });
                r.guests.clear();
                r.mesh.clear();
                r.generation = self.generation;
                r.reserved_until = None;
                r.guest_turn = self.guest_turn && first.guest_turn;
                peer.push(Outbound::Created {
                    room: &name,
                    owner: &r.owner,
                    link: true,
                    guest_turn: r.guest_turn,
                    mesh_turn: r.guest_turn,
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
                let until = r.expires.min(now + Duration::from_secs(90));
                let guest_turn = first.guest_turn && r.guest_turn;
                peer.push(Outbound::Joined {
                    room: &name,
                    id: &id,
                    guest_turn,
                    mesh_turn: guest_turn,
                });
                host.push(Outbound::Peer { id: &id });
                r.guests.insert(
                    id.clone(),
                    Guest {
                        peer,
                        until,
                        turn: guest_turn.then(GuestTurn::default),
                    },
                );
                Ok(Session {
                    room: name,
                    generation: r.generation,
                    guest: Some(id),
                    until,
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
                && let Some(guest) = r.guests.get_mut(id)
                && let Some(host) = &mut r.host
            {
                host.push(Outbound::Signal { id, data });
                if let Some(turn) = &mut guest.turn {
                    turn.guest_sent = host.live();
                }
            }
        } else if let Some(guest) = r.guests.get_mut(msg.id.as_ref()) {
            guest.peer.push(Outbound::Signal { id: &msg.id, data });
            if let Some(turn) = &mut guest.turn {
                turn.host_sent = guest.peer.live();
            }
        }
    }

    // Independently bound one account across networks and twelve players
    // sharing an egress. Neither a login refresh nor changing rooms resets this.
    fn grant(&mut self, ip: IpAddr, player: &str, now: Instant) -> bool {
        if self.players.len() >= 4096 && !self.players.contains_key(player) {
            return false;
        }
        if let Some((start, count)) = self.players.get_mut(player) {
            if now.duration_since(*start) >= Duration::from_secs(600) {
                *start = now;
                *count = 0;
            }
            if *count >= 24 {
                return false;
            }
        }
        if self.grants.take(ip, now).is_none() {
            return false;
        }
        self.players.entry(player.to_owned()).or_insert((now, 0)).1 += 1;
        true
    }

    // The hub cannot inspect encrypted ICE messages. Require an actual
    // exchange on this pair and bound issuance independently of room IDs.
    pub fn authorize_turn(
        &mut self,
        session: &Session,
        id: &str,
        ip: IpAddr,
        player: &str,
        now: Instant,
    ) -> Option<()> {
        let r = self.active(session)?;
        let guest = r.guests.get_mut(id)?;
        let turn = guest.turn.as_mut()?;
        if now >= guest.until
            || !r.host.as_ref()?.live()
            || !guest.peer.live()
            || !turn.host_sent
            || !turn.guest_sent
        {
            return None;
        }
        let issued = match session.guest.as_deref() {
            Some(own) if own == id => &mut turn.guest_issued,
            Some(_) => return None,
            None => &mut turn.host_issued,
        };
        if *issued {
            return None;
        }
        *issued = true;
        self.grant(ip, player, now).then_some(())
    }

    pub fn mesh_challenge(&mut self, room: &str, now: Instant) -> Option<MeshRequest> {
        let r = self.rooms.get_mut(room)?;
        if !r.guest_turn || now >= r.expires || !r.host.as_ref()?.live() {
            return None;
        }
        // Pending challenges never create guests or trigger new offers.
        r.mesh.retain(|_, p| now < p.until);
        if r.mesh.len() >= MAX_MESH_REQUESTS {
            return None;
        }
        let id = random_text(26);
        let until = r.expires.min(now + MESH_WAIT);
        let (notify, approved) = oneshot::channel();
        r.mesh.insert(
            id.clone(),
            PendingMesh {
                until,
                notify: Some(notify),
            },
        );
        Some(MeshRequest {
            id,
            until,
            approved,
            generation: r.generation,
        })
    }

    pub fn approve_mesh(&mut self, session: &Session, id: &str, now: Instant) {
        if session.guest.is_none()
            && let Some(r) = self.active(session)
            && r.host.as_ref().is_some_and(Peer::live)
            && let Some(pending) = r.mesh.get_mut(id)
            && now < pending.until
            && let Some(notify) = pending.notify.take()
        {
            let _ = notify.send(());
        }
    }

    // Consume on every outcome, including timeouts and early disconnects.
    // A host may have left or rotated between approval and this socket waking.
    pub fn finish_mesh(
        &mut self,
        room: &str,
        request: &MeshRequest,
        requester: Option<(IpAddr, &str)>,
        now: Instant,
    ) -> Option<()> {
        let r = self.rooms.get_mut(room)?;
        if r.generation != request.generation {
            return None;
        }
        let pending = r.mesh.remove(&request.id)?;
        if pending.notify.is_some() || now >= pending.until || !r.host.as_ref()?.live() {
            return None;
        }
        let (ip, player) = requester?;
        self.grant(ip, player, now).then_some(())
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
            r.mesh.clear();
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
        assert!(hub.attempts.buckets.is_empty());
    }

    #[test]
    fn shared_network_refunds_only_authenticated_upgrades_in_the_same_window() {
        let now = Instant::now();
        let mut hub = Hub::default();
        let ip = "2001:db8::1".parse().unwrap();
        let nearby = "2001:db8::2".parse().unwrap();
        for _ in 0..144 {
            assert!(hub.admit(ip, now));
            hub.authenticated(ip, now);
        }
        for _ in 0..60 {
            assert!(hub.admit(ip, now));
        }
        assert!(!hub.admit(nearby, now));
        hub.authenticated(nearby, now);
        assert!(hub.admit(ip, now));
        let later = now + Duration::from_secs(60);
        for _ in 0..60 {
            assert!(hub.admit(nearby, later));
        }
        hub.authenticated(ip, now);
        assert!(!hub.admit(ip, later));
    }

    #[test]
    fn guest_turn_requires_a_live_pair_and_does_not_survive_host_replacement() {
        let mut hub = Hub::new(true);
        let now = Instant::now();
        let ip = "192.0.2.1".parse().unwrap();
        let create = || Inbound {
            kind: "create".into(),
            room: "ABC123".into(),
            guest_turn: true,
            ..Default::default()
        };
        let (host, mut messages, _host_stop) = new_peer();
        let host = hub.attach(host, create(), now).unwrap();
        let created: serde_json::Value =
            serde_json::from_str(&messages.try_recv().unwrap()).unwrap();
        let (guest, _guest_rx, _guest_stop) = new_peer();
        let guest = hub
            .attach(
                guest,
                Inbound {
                    kind: "join".into(),
                    ..create()
                },
                now,
            )
            .unwrap();
        let id = guest.guest.as_deref().unwrap();
        let signal = || Inbound {
            kind: "signal".into(),
            id: id.into(),
            data: "sealed".into(),
            ..Default::default()
        };
        hub.forward(&host, signal());
        assert_eq!(hub.authorize_turn(&guest, id, ip, "player", now), None);
        hub.forward(&guest, signal());
        assert_eq!(hub.authorize_turn(&guest, id, ip, "player", now), Some(()));
        assert_eq!(hub.authorize_turn(&guest, id, ip, "player", now), None);
        assert_eq!(
            hub.authorize_turn(&host, id, ip, "player", guest.until),
            None
        );
        let (next, _next_rx, _next_stop) = new_peer();
        let restored = hub
            .attach(
                next,
                Inbound {
                    owner: created["owner"].as_str().unwrap().into(),
                    ..create()
                },
                now,
            )
            .unwrap();
        assert_eq!(hub.authorize_turn(&host, id, ip, "player", now), None);
        assert_eq!(hub.authorize_turn(&restored, id, ip, "player", now), None);
        assert_eq!(hub.grants.buckets[&ip].1, 1);
    }

    #[test]
    fn only_current_room_host_can_release_a_single_mesh_request() {
        use oneshot::error::TryRecvError::Empty;
        let now = Instant::now();
        let mut hub = Hub::new(true);
        let ip = "192.0.2.9".parse().unwrap();
        let create = || Inbound {
            kind: "create".into(),
            guest_turn: true,
            ..Default::default()
        };
        let (host, mut rx, _stop) = new_peer();
        let host = hub.attach(host, create(), now).unwrap();
        let created: serde_json::Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        let (other, _other_rx, _other_stop) = new_peer();
        let other = hub.attach(other, create(), now).unwrap();
        let (guest, _guest_rx, _guest_stop) = new_peer();
        let guest = hub
            .attach(
                guest,
                Inbound {
                    kind: "join".into(),
                    room: host.room.clone().into(),
                    ..create()
                },
                now,
            )
            .unwrap();
        let mut pending = hub.mesh_challenge(&host.room, now).unwrap();
        hub.approve_mesh(&other, &pending.id, now);
        hub.approve_mesh(&guest, &pending.id, now);
        assert_eq!(pending.approved.try_recv(), Err(Empty));
        hub.approve_mesh(&host, &pending.id, now);
        hub.approve_mesh(&host, &pending.id, now);
        assert_eq!(pending.approved.try_recv(), Ok(()));
        assert_eq!(
            hub.finish_mesh(&host.room, &pending, Some((ip, "player")), now),
            Some(())
        );
        assert_eq!(
            hub.finish_mesh(&host.room, &pending, Some((ip, "player")), now),
            None
        );

        // Replacing the host invalidates even approved but not yet consumed grants.
        let before = hub.mesh_challenge(&host.room, now).unwrap();
        hub.approve_mesh(&host, &before.id, now);
        let (next, _next_rx, _next_stop) = new_peer();
        let next = hub
            .attach(
                next,
                Inbound {
                    room: host.room.clone().into(),
                    owner: created["owner"].as_str().unwrap().into(),
                    ..create()
                },
                now,
            )
            .unwrap();
        assert_eq!(
            hub.finish_mesh(&host.room, &before, Some((ip, "player")), now),
            None
        );
        let mut after = hub.mesh_challenge(&host.room, now).unwrap();
        hub.approve_mesh(&host, &after.id, now);
        assert_eq!(after.approved.try_recv(), Err(Empty));
        hub.approve_mesh(&next, &after.id, now);
        assert_eq!(after.approved.try_recv(), Ok(()));
        hub.detach(&next, now);
        assert_eq!(
            hub.finish_mesh(&host.room, &after, Some((ip, "player")), now),
            None
        );
        assert!(hub.mesh_challenge(&host.room, now).is_none());
        assert_eq!(hub.grants.buckets[&ip].1, 1);
    }

    #[test]
    fn mesh_waits_are_bounded_and_do_not_reserve_admission_or_grant_slots() {
        let now = Instant::now();
        let mut hub = Hub::new(true);
        let (host, _rx, _stop) = new_peer();
        let host = hub
            .attach(
                host,
                Inbound {
                    kind: "create".into(),
                    guest_turn: true,
                    ..Default::default()
                },
                now,
            )
            .unwrap();
        let ip = "192.0.2.9".parse().unwrap();
        let mut requests: Vec<_> = (0..MAX_MESH_REQUESTS)
            .map(|_| hub.mesh_challenge(&host.room, now).unwrap())
            .collect();
        assert!(hub.mesh_challenge(&host.room, now).is_none());
        assert!(hub.rooms[&host.room].guests.is_empty());
        let aborted = requests.pop().unwrap();
        hub.approve_mesh(&host, &aborted.id, now);
        assert_eq!(hub.finish_mesh(&host.room, &aborted, None, now), None);
        let pending = hub.mesh_challenge(&host.room, now).unwrap();
        assert_eq!(
            hub.finish_mesh(&host.room, &pending, Some((ip, "player")), now),
            None
        );
        let late = now + MESH_WAIT;
        hub.approve_mesh(&host, &requests[0].id, now);
        assert_eq!(
            hub.finish_mesh(&host.room, &requests[0], Some((ip, "player")), late),
            None
        );
        hub.approve_mesh(&host, &requests[1].id, late);
        assert_eq!(
            requests[1].approved.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        );
        assert!(hub.mesh_challenge(&host.room, late).is_some());
        assert_eq!(hub.rooms[&host.room].mesh.len(), 1);
        assert!(hub.grants.buckets.is_empty());
    }

    #[test]
    fn guest_turn_quota_is_independent_of_signaling_and_expires() {
        let now = Instant::now();
        let mut hub = Hub::new(true);
        let ip = "192.0.2.2".parse().unwrap();
        let mapped = "::ffff:192.0.2.2".parse().unwrap();
        for i in 0..12 {
            let player = format!("player{i}");
            for _ in 0..24 {
                assert!(hub.grant(mapped, &player, now));
            }
            assert!(!hub.grant("192.0.2.4".parse().unwrap(), &player, now));
        }
        assert!(!hub.grant(ip, "extra", now + Duration::from_secs(599)));
        assert!(hub.grant("192.0.2.4".parse().unwrap(), "extra", now));
        assert!(hub.admit(ip, now));
        let later = now + Duration::from_secs(600);
        hub.sweep(later);
        assert!(hub.grants.buckets.is_empty());
        assert!(hub.players.is_empty());
        assert!(hub.grant(ip, "player0", later));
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
