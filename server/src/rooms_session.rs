//! The account connection sets temp_store=MEMORY before creating these tables.
//! Only the monotonic generation counter survives a restart.
use super::{Api, digest, hall, id, identifier, internal, members, role};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Value, json};

pub(super) const LEASE: i64 = 60_000;
const PROOF: i64 = 120_000;
const RESERVATION: i64 = 15_000;
const RECOVERY: i64 = 20_000;

pub(super) fn schema(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS live_rooms(
            room_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, host TEXT NOT NULL,
            host_session TEXT NOT NULL, host_key TEXT, previous_epoch INTEGER,
            lease_hash BLOB, expires INTEGER NOT NULL, invite TEXT NOT NULL DEFAULT '',
            published INTEGER NOT NULL DEFAULT 0, revoked BLOB
        );
        CREATE INDEX IF NOT EXISTS temp.live_room_expiry ON live_rooms(expires);
        CREATE INDEX IF NOT EXISTS temp.live_room_host_login ON live_rooms(host_session);
        CREATE TEMP TABLE IF NOT EXISTS entry_proofs(
            token_hash BLOB PRIMARY KEY,
            room_id TEXT NOT NULL REFERENCES live_rooms(room_id) ON DELETE CASCADE,
            epoch INTEGER NOT NULL, user_id TEXT NOT NULL, device_key TEXT NOT NULL, session_id TEXT NOT NULL,
            expires INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS temp.proof_expiry ON entry_proofs(expires);
        CREATE INDEX IF NOT EXISTS temp.member_proofs ON entry_proofs(room_id,user_id);
        CREATE INDEX IF NOT EXISTS temp.member_proof_login ON entry_proofs(session_id);
        CREATE TEMP TABLE IF NOT EXISTS verified_peers(
            room_id TEXT NOT NULL REFERENCES live_rooms(room_id) ON DELETE CASCADE,
            device_key TEXT NOT NULL, user_id TEXT NOT NULL, session_id TEXT NOT NULL,
            follow_epoch INTEGER, seated INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(room_id,device_key), UNIQUE(room_id,session_id)
        );
        CREATE INDEX IF NOT EXISTS temp.verified_peer_login ON verified_peers(session_id);",
    )
}

pub(super) fn expire(tx: &Transaction<'_>, now: i64) -> Api<()> {
    tx.execute(
        "DELETE FROM live_rooms WHERE expires<=?2 OR (expires<=?1 AND published=0)
          OR host_session IN (
            SELECT s.id FROM sessions s LEFT JOIN session_activity a ON a.id=s.id
            WHERE s.expires_at<=?1 OR (s.idle_until<=?1 AND coalesce(a.deadline,s.idle_until)<=?1)
          )",
        params![now, now - RECOVERY],
    )
    .map_err(internal)?;
    // A published game may still have peer links when its host crashes.
    // Retain only identities for recovery, never an active lease or invite.
    tx.execute(
        "UPDATE live_rooms SET lease_hash=NULL,invite='',revoked=NULL
         WHERE expires<=?1 AND lease_hash IS NOT NULL",
        [now],
    )
    .map_err(internal)?;
    tx.execute("DELETE FROM entry_proofs WHERE expires<=?1", [now])
        .map_err(internal)?;
    Ok(())
}

pub(super) fn evict(tx: &Transaction<'_>, room: &str, user: &str) -> Api<()> {
    tx.execute(
        "DELETE FROM live_rooms WHERE room_id=?1 AND host=?2",
        [room, user],
    )
    .map_err(internal)?;
    tx.execute(
        "DELETE FROM entry_proofs WHERE room_id=?1 AND user_id=?2",
        [room, user],
    )
    .map_err(internal)?;
    tx.execute(
        "DELETE FROM verified_peers WHERE room_id=?1 AND user_id=?2",
        [room, user],
    )
    .map_err(internal)?;
    // Never distribute the old entrance to a new joiner while the host
    // rotates its code. Remember only its hash to reject a stale publish.
    let invite: Option<String> = tx
        .query_row(
            "SELECT invite FROM live_rooms WHERE room_id=?1 AND invite<>''",
            [room],
            |r| r.get(0),
        )
        .optional()
        .map_err(internal)?;
    if let Some(old) = invite {
        tx.execute(
            "UPDATE live_rooms SET invite='',revoked=?2 WHERE room_id=?1",
            params![room, digest(&old)],
        )
        .map_err(internal)?;
    }
    Ok(())
}

fn advance(tx: &Transaction<'_>, room: &str, now: i64) -> Api<i64> {
    if hall::activity(tx, room)?.is_some() {
        // Activities start in hall::open. A new generation here replaces
        // the departing host with an existing guest. Remove that seat until
        // the successor publishes a fresh headcount.
        return tx
            .query_row(
                "UPDATE activities SET generation=generation+1,occupancy=max(1,occupancy-1)
                 WHERE id=?1 RETURNING generation",
                [room],
                |r| r.get(0),
            )
            .map_err(internal);
    }
    tx.query_row(
        "UPDATE rooms SET epoch=epoch+1,updated=max(updated+1,?2) WHERE id=?1 RETURNING epoch",
        params![room, now],
        |r| r.get(0),
    )
    .map_err(internal)
}

// Only a successful acquisition may return a lease. Even its owner sees
// the guest entrance when reading an existing claim a second time.
enum Access {
    Host(String),
    Guest(String),
}

struct Claim {
    epoch: i64,
    host: String,
    expires: i64,
    access: Access,
}

impl Claim {
    fn response(self) -> Value {
        let Self {
            epoch,
            host,
            expires,
            access,
        } = self;
        match access {
            Access::Host(lease) => json!({
                "hosting":true,"epoch":epoch,"hostId":host,"expiresAt":expires,"lease":lease
            }),
            Access::Guest(invite) => json!({
                "hosting":false,"epoch":epoch,"hostId":host,"expiresAt":expires,"invite":invite
            }),
        }
    }
}

pub(super) fn host_claim(epoch: i64, host: &str, lease: String, expires: i64) -> Value {
    Claim {
        epoch,
        host: host.to_owned(),
        expires,
        access: Access::Host(lease),
    }
    .response()
}

fn claim(tx: &Transaction<'_>, me: &str, session: &str, room: &str, body: &Value, now: i64) -> Api {
    // The caller's transaction serializes the entire lookup and claim. Never
    // return the hosting lease twice, even for two devices of the same user.
    let live = tx
        .query_row(
            "SELECT epoch,expires,invite,host FROM live_rooms WHERE room_id=?1 AND expires>?2",
            params![room, now],
            |r| {
                Ok(Claim {
                    epoch: r.get(0)?,
                    expires: r.get(1)?,
                    access: Access::Guest(r.get(2)?),
                    host: r.get(3)?,
                })
            },
        )
        .optional()
        .map_err(internal)?;
    // Reconnecting members must never accidentally claim a replacement
    // session if the host disappeared after the most recent roster read.
    if body.get("epoch").is_some() {
        let expected = epoch(body)?;
        return live
            .filter(|claim| claim.epoch == expected)
            .map(Claim::response)
            .ok_or("lease_expired");
    }
    if let Some(claim) = live {
        return Ok(claim.response());
    }
    if hall::activity(tx, room)?.is_some() {
        return Err("lease_expired");
    }
    // A normal claim can always start a fresh game after expiry. Removing
    // the expired row also drops its device bindings via ON DELETE CASCADE.
    tx.execute(
        "DELETE FROM live_rooms WHERE room_id=?1 AND expires<=?2",
        params![room, now],
    )
    .map_err(internal)?;
    let lease = id()?;
    let expires = now + LEASE;
    let epoch = advance(tx, room, now)?;
    tx.execute(
        "INSERT INTO live_rooms(room_id,epoch,host,lease_hash,expires,host_session) VALUES(?1,?2,?3,?4,?5,?6)",
        params![room, epoch, me, digest(&lease), expires,session],
    )
    .map_err(internal)?;
    Ok(host_claim(epoch, me, lease, expires))
}

// Validate the shape at storage as well as at the HTTP boundary. The latter
// also binds each invite to its deployment: HTTPS, local, or the exact
// single public WS endpoint of a separately enabled IP test database.
pub(crate) fn validate_publish(invite: &str, permitted: impl Fn(&str) -> bool) -> bool {
    let Some((url, code)) = invite.split_once('#') else {
        return false;
    };
    if url.len() > 320
        || code.len() != 22
        || !code
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return false;
    }
    let Ok(uri) = url.parse::<hyper::Uri>() else {
        return false;
    };
    let Some(auth) = uri.authority() else {
        return false;
    };
    let host = auth.host();
    if host.is_empty()
        || auth.as_str().contains('@')
        || uri.path() != "/ws"
        || uri.query().is_some()
        || (auth.as_str() != host && !matches!(uri.port_u16(), Some(1..)))
    {
        return false;
    }
    let valid = match uri.scheme_str() {
        Some("ws") => host == "127.0.0.1" || crate::registry::ip_test_authority(url).is_some(),
        Some("wss") => {
            if let Some(v6) = host.strip_prefix('[').and_then(|v| v.strip_suffix(']')) {
                v6.parse::<std::net::Ipv6Addr>().is_ok()
            } else {
                host.len() <= 253
                    && host.split('.').all(|label| {
                        !label.is_empty()
                            && label.len() <= 63
                            && !label.starts_with('-')
                            && !label.ends_with('-')
                            && label
                                .bytes()
                                .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-')
                    })
            }
        }
        _ => false,
    };
    valid && permitted(url)
}

// The host reports a display count only. Never use it for access decisions.
fn report_count(tx: &Transaction<'_>, room: &str, body: &Value) -> Api<()> {
    // Verification can outlive a normal departure. A same-count
    // substitution must clear that login's retry hint. Never change
    // admission or the device binding on the strength of this report.
    if let Some(occupied) = body.get("occupied") {
        let keys = occupied.as_array().ok_or("invalid_request")?;
        if keys.len() > 7
            || !keys
                .iter()
                .all(|v| v.as_str().is_some_and(|key| key.len() == 87))
        {
            return Err("invalid_request");
        }
        tx.execute(
            "UPDATE verified_peers SET seated=device_key IN (SELECT value FROM json_each(?2))
             WHERE room_id=?1",
            params![room, occupied.to_string()],
        )
        .map_err(internal)?;
    }
    if let Some(n) = body["count"].as_i64() {
        tx.execute(
            "UPDATE activities SET occupancy=min(seats,max(1,?2)) WHERE id=?1",
            params![room, n],
        )
        .map_err(internal)?;
    }
    Ok(())
}

fn host_action(
    tx: &Transaction<'_>,
    me: &str,
    session: &str,
    room: &str,
    action: &str,
    body: &Value,
    now: i64,
) -> Api {
    let lease = digest(identifier(body, "lease")?);
    let epoch:i64=tx.query_row(
        "SELECT epoch FROM live_rooms WHERE room_id=?1 AND host=?2 AND lease_hash=?3 AND expires>?4 AND host_session=?5",
        params![room,me,lease,now,session],|r|r.get(0),
    ).optional().map_err(internal)?.ok_or("lease_expired")?;
    if action == "release" {
        if body.get("successorId").is_some() || body.get("deviceKey").is_some() {
            return reserve(tx, me, room, epoch, body, now);
        }
        tx.execute("DELETE FROM live_rooms WHERE room_id=?1", [room])
            .map_err(internal)?;
        return Ok(json!({"ok":true}));
    }
    let expires = now + LEASE;
    if action == "publish" {
        let invite = body["invite"]
            .as_str()
            .filter(|v| validate_publish(v, |_| true))
            .ok_or("invalid_request")?;
        let written = tx
            .execute(
                "UPDATE live_rooms SET invite=?2,expires=?3,revoked=NULL,published=1 WHERE room_id=?1
            AND (revoked IS NULL OR revoked<>?4)",
                params![room, invite, expires, digest(invite)],
            )
            .map_err(internal)?;
        if written == 0 {
            return Err("invalid_request");
        }
        report_count(tx, room, body)?;
        return Ok(json!({"epoch":epoch,"expiresAt":expires}));
    }
    // A host that never publishes must not reserve the room forever by
    // sending heartbeats. Publication itself grants a fresh full lease.
    // If signaling fails after peers have connected, hide the broken
    // entrance but maintain the current game until the host republishes.
    let flag = |key: &str, default: bool| match body.get(key) {
        None => Ok(default),
        Some(value) => value.as_bool().ok_or("invalid_request"),
    };
    let available = flag("available", true)?;
    let connected = flag("connected", false)?;
    report_count(tx, room, body)?;
    let (rotate, expires): (bool, i64) = tx
        .query_row(
            "UPDATE live_rooms SET invite=CASE WHEN ?3 THEN invite ELSE '' END,
                expires=CASE WHEN (?3 AND invite<>'') OR (?4 AND published) THEN ?2 ELSE expires END
             WHERE room_id=?1 RETURNING revoked IS NOT NULL,expires",
            params![room, expires, available, connected],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(internal)?;
    discard_revoked(tx, room, now)?;
    Ok(
        json!({"epoch":epoch,"expiresAt":expires,"members":members(tx,hall::activity(tx,room)?.as_deref().unwrap_or(room))?,
        "devices":devices(tx,room,None)?,"rotateInvite":rotate}),
    )
}

fn epoch(body: &Value) -> Api<i64> {
    body["epoch"]
        .as_i64()
        .filter(|n| *n > 0)
        .ok_or("invalid_request")
}

fn active_host(tx: &Transaction<'_>, room: &str, epoch: i64, now: i64) -> Api<(String, String)> {
    tx.query_row(
        "SELECT host,host_session FROM live_rooms JOIN sessions s ON s.id=host_session AND s.user_id=host
         LEFT JOIN session_activity a ON a.id=s.id
         WHERE room_id=?1 AND epoch=?2 AND expires>?3 AND s.expires_at>?3 AND lease_hash IS NOT NULL
           AND (s.idle_until IS NULL OR coalesce(a.deadline,s.idle_until)>?3)",
        params![room, epoch, now],
        |r| Ok((r.get(0)?,r.get(1)?)),
    )
    .optional()
    .map_err(internal)?
    .ok_or("lease_expired")
}

// TURN authorization goes through the same current membership and epoch check.
pub(crate) fn assert_active(tx: &Transaction<'_>, me: &str, body: &Value, now: i64) -> Api<()> {
    let room = identifier(body, "roomId")?;
    if !matches!(
        role(tx, hall::activity(tx, room)?.as_deref().unwrap_or(room), me)?.as_deref(),
        Some("owner" | "admin" | "member")
    ) {
        return Err("forbidden");
    }
    active_host(tx, room, epoch(body)?, now)?;
    Ok(())
}

fn device(body: &Value) -> Api<&str> {
    body["deviceKey"]
        .as_str()
        .filter(|key| {
            key.len() == 87
                && URL_SAFE_NO_PAD
                    .decode(key)
                    .is_ok_and(|bytes| bytes.len() == 65 && bytes[0] == 4)
        })
        .ok_or("invalid_request")
}

fn admission(
    tx: &Transaction<'_>,
    me: &str,
    session: &str,
    room: &str,
    action: &str,
    body: &Value,
    now: i64,
) -> Api {
    let epoch = epoch(body)?;
    let (host, host_session) = active_host(tx, room, epoch, now)?;
    let key = device(body)?;
    if action == "proof" {
        let proof = id()?;
        let expires = now + PROOF;
        let issued = tx
            .execute(
                "INSERT INTO entry_proofs(token_hash,room_id,epoch,user_id,device_key,expires,session_id)
            SELECT ?1,?2,?3,?4,?5,?6,?7
            WHERE (SELECT count(*) FROM entry_proofs WHERE room_id=?2 AND user_id=?4)<16",
                params![digest(&proof), room, epoch, me, key, expires,session],
            )
            .map_err(internal)?;
        if issued == 0 {
            return Err("busy");
        }
        return Ok(json!({"proof":proof,"expiresAt":expires}));
    }
    if me != host || session != host_session {
        return Err("forbidden");
    }
    let proof = identifier(body, "proof")?;
    // The host must supply the device key from its verified SDP, not from
    // the peer's untrusted hello. Consume the proof atomically exactly once.
    let (user, login): (String, String) = tx
        .query_row(
            "DELETE FROM entry_proofs WHERE token_hash=?1 AND room_id=?2 AND epoch=?3
         AND device_key=?4 AND expires>?5 RETURNING user_id,session_id",
            params![digest(proof), room, epoch, key, now],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(internal)?
        .ok_or("invalid_proof")?;
    let muted: bool = tx
        .query_row(
            "SELECT m.muted FROM activity_members m JOIN sessions s ON s.user_id=m.user_id
        LEFT JOIN session_activity a ON a.id=s.id
        WHERE m.room_id=?1 AND m.user_id=?2 AND m.status IN ('member','admin')
          AND s.id=?3 AND s.expires_at>?4 AND (s.idle_until IS NULL OR coalesce(a.deadline,s.idle_until)>?4)",
            params![room, user, login, now],
            |r| r.get(0),
        )
        .optional()
        .map_err(internal)?
        .ok_or("invalid_proof")?;
    // Keep one identity per authenticated login. The public key by itself
    // must not let a second login of the same account take over a room.
    discard_revoked(tx, room, now)?;
    tx.execute(
        "DELETE FROM verified_peers WHERE room_id=?1 AND session_id=?2 AND device_key<>?3",
        params![room, login, key],
    )
    .map_err(internal)?;
    // A returning member can re-verify without changing seats. Preserve
    // only this login's display hint, never a prior handoff authorization.
    let inserted = tx
        .execute(
            "INSERT INTO verified_peers(room_id,device_key,user_id,session_id)
        VALUES(?1,?2,?3,?4) ON CONFLICT(room_id,device_key) DO UPDATE SET follow_epoch=NULL
        WHERE verified_peers.session_id=?4 AND verified_peers.user_id=?3",
            params![room, key, user, login],
        )
        .map_err(internal)?;
    if inserted == 0 {
        return Err("invalid_proof");
    }
    Ok(json!({"userId":user,"muted":muted}))
}

pub(super) fn dispatch(
    tx: &Transaction<'_>,
    me: &str,
    session: &str,
    room: &str,
    action: &str,
    body: &Value,
    now: i64,
) -> Api {
    match action {
        "claim" => claim(tx, me, session, room, body, now),
        "follow" => follow(tx, me, session, room, body, now),
        "publish" | "renew" | "release" => host_action(tx, me, session, room, action, body, now),
        "proof" | "verify" => admission(tx, me, session, room, action, body, now),
        _ => Err("invalid_request"),
    }
}

// Session revocation and room membership are persisted in the account DB.
// The device bindings live only in this process and cannot reference those
// tables via foreign keys. Recheck them before every transition.
fn discard_revoked(tx: &Transaction<'_>, room: &str, now: i64) -> Api<()> {
    tx.execute(
        "DELETE FROM verified_peers WHERE room_id=?1 AND NOT EXISTS (
            SELECT 1 FROM sessions s JOIN activity_members m ON m.user_id=s.user_id
            LEFT JOIN session_activity a ON a.id=s.id
            WHERE s.id=verified_peers.session_id AND s.user_id=verified_peers.user_id
              AND s.expires_at>?2 AND (s.idle_until IS NULL OR coalesce(a.deadline,s.idle_until)>?2)
              AND m.room_id=?1 AND m.status IN ('admin','member')
        )",
        params![room, now],
    )
    .map_err(internal)?;
    Ok(())
}

// Call only after discard_revoked in this transaction. A roster contains
// public keys already exchanged by the admitted peers, never login IDs.
fn devices(tx: &Transaction<'_>, room: &str, previous: Option<i64>) -> Api<Vec<Value>> {
    let mut q = tx
        .prepare(
            "SELECT v.user_id,v.device_key,m.muted FROM verified_peers v
         JOIN activity_members m ON m.room_id=v.room_id AND m.user_id=v.user_id
         WHERE v.room_id=?1 AND (?2 IS NULL OR v.follow_epoch=?2) ORDER BY v.user_id,v.device_key",
        )
        .map_err(internal)?;
    q.query_map(params![room,previous],|r|Ok(json!({
        "userId":r.get::<_,String>(0)?,"deviceKey":r.get::<_,String>(1)?,"muted":r.get::<_,bool>(2)?
    }))).map_err(internal)?.collect::<rusqlite::Result<Vec<_>>>().map_err(internal)
}

// An admitted guest can still reach the center if its coordinator cannot.
// Ordinary lobby reads never reveal any participant's public key. A stale
// epoch gets normal room details so the caller can attempt handoff instead.
pub(super) fn participant_details(
    tx: &Transaction<'_>,
    session: &str,
    room: &str,
    body: &Value,
    now: i64,
    mut details: Value,
) -> Api {
    if body.get("epoch").is_none() || details["room"]["epoch"] != epoch(body)? {
        return Ok(details);
    }
    let key = device(body)?;
    discard_revoked(tx, room, now)?;
    let verified: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM verified_peers WHERE room_id=?1 AND session_id=?2 AND device_key=?3)",
        params![room,session,key], |r|r.get(0),
    ).map_err(internal)?;
    if !verified {
        return Err("forbidden");
    }
    details["devices"] = Value::Array(devices(tx, room, None)?);
    Ok(details)
}

// Drop the departing host and invalidate all proof tokens before exposing
// the new epoch. A NULL lease_hash is a reservation, never a usable lease.
fn reserve(
    tx: &Transaction<'_>,
    me: &str,
    room: &str,
    previous: i64,
    body: &Value,
    now: i64,
) -> Api {
    let successor = identifier(body, "successorId")?;
    let key = device(body)?;
    if me == successor {
        return Err("forbidden");
    }
    discard_revoked(tx, room, now)?;
    let session:String=tx.query_row(
        "SELECT session_id FROM verified_peers WHERE room_id=?1 AND user_id=?2 AND device_key=?3",
        [room,successor,key], |r|r.get(0),
    ).optional().map_err(internal)?.ok_or("forbidden")?;
    let epoch = advance(tx, room, now)?;
    let expires = now + RESERVATION;
    tx.execute("DELETE FROM entry_proofs WHERE room_id=?1", [room])
        .map_err(internal)?;
    tx.execute(
        "DELETE FROM verified_peers WHERE room_id=?1 AND user_id=?2",
        [room, me],
    )
    .map_err(internal)?;
    tx.execute(
        "UPDATE verified_peers SET follow_epoch=?2 WHERE room_id=?1",
        params![room, previous],
    )
    .map_err(internal)?;
    tx.execute(
        "UPDATE live_rooms SET host=?2,host_session=?3,host_key=?4,previous_epoch=?5,
         epoch=?6,expires=?7,lease_hash=NULL,published=0,invite='',revoked=NULL WHERE room_id=?1",
        params![room, successor, session, key, previous, epoch, expires],
    )
    .map_err(internal)?;
    Ok(json!({"ok":true,"epoch":epoch,"expiresAt":expires}))
}

fn follow(
    tx: &Transaction<'_>,
    me: &str,
    session: &str,
    room: &str,
    body: &Value,
    now: i64,
) -> Api {
    let previous = epoch(body)?;
    let key = device(body)?;
    discard_revoked(tx, room, now)?;
    // Only a validated participant may replace an expired, published host.
    // The reservation and its acceptance share the same transaction. A
    // concurrent follow sees the winner, a prior claim erases all evidence.
    let departed: Option<String> = tx
        .query_row(
            "SELECT l.host FROM live_rooms l JOIN verified_peers v ON v.room_id=l.room_id
         WHERE l.room_id=?1 AND l.epoch=?2 AND l.expires<=?3 AND l.expires>?4
           AND l.published=1 AND v.user_id=?5 AND v.device_key=?6 AND v.session_id=?7",
            params![room, previous, now, now - RECOVERY, me, key, session],
            |r| r.get(0),
        )
        .optional()
        .map_err(internal)?;
    if let Some(departed) = departed {
        let replacement = json!({"successorId":me,"deviceKey":key});
        reserve(tx, &departed, room, previous, &replacement, now)?;
    }
    let (mut claim, host_key) = tx
        .query_row(
            "SELECT epoch,host,host_key,expires,invite FROM live_rooms
         WHERE room_id=?1 AND previous_epoch=?2 AND expires>?3",
            params![room, previous, now],
            |r| {
                let epoch = r.get(0)?;
                let host = r.get(1)?;
                let host_key: String = r.get(2)?;
                let expires = r.get(3)?;
                let access = Access::Guest(r.get(4)?);
                Ok((
                    Claim {
                        epoch,
                        host,
                        expires,
                        access,
                    },
                    host_key,
                ))
            },
        )
        .optional()
        .map_err(internal)?
        .ok_or("lease_expired")?;
    let eligible: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM verified_peers WHERE room_id=?1 AND user_id=?2
            AND device_key=?3 AND session_id=?4 AND follow_epoch=?5)",
            params![room, me, key, session, previous],
            |r| r.get(0),
        )
        .map_err(internal)?;
    if !eligible {
        return Err("forbidden");
    }
    let peers = devices(tx, room, Some(previous))?;
    if !peers
        .iter()
        .any(|p| p["userId"] == claim.host && p["deviceKey"] == host_key)
    {
        return Err("lease_expired");
    }
    if me == claim.host && key == host_key {
        let lease = id()?;
        let expires = now + LEASE;
        let won = tx
            .execute(
                "UPDATE live_rooms SET lease_hash=?2,expires=?3 WHERE room_id=?1
             AND host_session=?4 AND lease_hash IS NULL",
                params![room, digest(&lease), expires, session],
            )
            .map_err(internal)?;
        if won == 1 {
            claim.access = Access::Host(lease);
            claim.expires = expires;
        }
    }
    let mut reply = claim.response();
    reply["hostKey"] = json!(host_key);
    reply["members"] = Value::Array(peers);
    Ok(reply)
}
