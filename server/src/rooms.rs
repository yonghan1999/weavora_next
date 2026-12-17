//! Permanent rooms belong to accounts. A short-lived P2P host is independent
//! of room ownership and never acquires management privileges. All checks and
//! writes for one action run inside the account service's transaction.
use crate::account::{digest, id};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use serde_json::{Value, json};

#[path = "rooms_session.rs"]
mod session;
#[cfg(test)]
#[path = "rooms_test.rs"]
mod tests;

pub(crate) use session::{assert_active, validate_publish};

type Api<T = Value> = Result<T, &'static str>;
const DAY: i64 = 86_400_000;

pub(crate) fn schema(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS rooms (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            capacity INTEGER NOT NULL CHECK (capacity BETWEEN 2 AND 12),
            updated INTEGER NOT NULL,
            epoch INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS owned_rooms ON rooms(owner_id);
        CREATE TABLE IF NOT EXISTS room_members (
            room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            status TEXT NOT NULL CHECK (status IN ('admin','member','banned','pending')),
            muted INTEGER NOT NULL DEFAULT 0,
            joined INTEGER NOT NULL,
            PRIMARY KEY (room_id,user_id)
        );
        CREATE INDEX IF NOT EXISTS user_rooms ON room_members(user_id,status);
        CREATE VIEW IF NOT EXISTS room_roster AS
            SELECT m.room_id,m.user_id,m.muted,m.joined,
                   CASE WHEN r.owner_id=m.user_id THEN 'owner' ELSE m.status END AS role
            FROM room_members m JOIN rooms r ON r.id=m.room_id;
        CREATE TABLE IF NOT EXISTS room_invites (
            room_id TEXT NOT NULL,
            issuer TEXT NOT NULL,
            token_hash BLOB NOT NULL UNIQUE,
            expires INTEGER NOT NULL,
            PRIMARY KEY (room_id,issuer),
            FOREIGN KEY (room_id,issuer) REFERENCES room_members(room_id,user_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS expired_invites ON room_invites(expires);
        CREATE TABLE IF NOT EXISTS room_request_clock(
            id INTEGER PRIMARY KEY CHECK(id=1), stamp INTEGER NOT NULL
        );",
    )?;
    session::schema(db)
}

pub(crate) fn internal(_: rusqlite::Error) -> &'static str {
    "internal"
}

pub(crate) fn identifier<'a>(body: &'a Value, key: &str) -> Api<&'a str> {
    body[key]
        .as_str()
        .filter(|s| {
            s.len() == 32
                && s.bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        })
        .ok_or("invalid_request")
}

fn role(tx: &Transaction<'_>, room: &str, user: &str) -> Api<Option<String>> {
    tx.query_row(
        "SELECT role FROM room_roster WHERE room_id=?1 AND user_id=?2",
        [room, user],
        |r| r.get(0),
    )
    .optional()
    .map_err(internal)
}

fn summary(r: &Row<'_>) -> rusqlite::Result<Value> {
    let mut room = json!({
        "id":r.get::<_,String>(0)?,
        "name":r.get::<_,String>(1)?,
        "max":r.get::<_,i64>(2)?,
        "ownerId":r.get::<_,String>(3)?,
        "role":r.get::<_,String>(4)?,
        "memberCount":r.get::<_,i64>(5)?,
        "online":r.get::<_,bool>(6)?,
        "updatedAt":r.get::<_,i64>(7)?,
        "epoch":r.get::<_,Option<i64>>(8)?,
        "hostId":r.get::<_,Option<String>>(9)?,
    });
    if let Some(count) = r.get::<_, Option<i64>>(10)? {
        room["pendingCount"] = json!(count);
    }
    Ok(room)
}

fn summaries(tx: &Transaction<'_>, me: &str, room: Option<&str>, now: i64) -> Api<Vec<Value>> {
    let mut q = tx
        .prepare(
            "SELECT r.id,r.name,r.capacity,r.owner_id,m.role,
            (SELECT count(*) FROM room_members WHERE room_id=r.id AND status IN ('admin','member')),
            coalesce(l.invite<>'',0),r.updated,l.epoch,l.host,
            CASE WHEN m.role IN ('owner','admin') THEN
              (SELECT count(*) FROM room_members WHERE room_id=r.id AND status='pending') END
        FROM room_roster m JOIN rooms r ON r.id=m.room_id
        LEFT JOIN live_rooms l ON l.room_id=r.id AND l.expires>?3
        WHERE m.user_id=?1 AND m.role IN ('owner','admin','member') AND (?2 IS NULL OR r.id=?2)
        ORDER BY r.updated DESC, r.id",
        )
        .map_err(internal)?;
    q.query_map(params![me, room, now], summary)
        .map_err(internal)?
        .collect::<rusqlite::Result<_>>()
        .map_err(internal)
}

// Applicants can inspect their own request without access to the room's
// membership, live entrance, owner or other applicants.
fn applications(tx: &Transaction<'_>, me: &str) -> Api<Vec<Value>> {
    let mut q = tx
        .prepare(
            "SELECT r.id,r.name,m.joined FROM room_members m JOIN rooms r ON r.id=m.room_id
             WHERE m.user_id=?1 AND m.status='pending' ORDER BY m.joined DESC,r.id",
        )
        .map_err(internal)?;
    q.query_map([me], |row| {
        Ok(
            json!({"id":row.get::<_,String>(0)?, "name":row.get::<_,String>(1)?,
                  "requestedAt":row.get::<_,i64>(2)?}),
        )
    })
    .map_err(internal)?
    .collect::<rusqlite::Result<_>>()
    .map_err(internal)
}

fn withdraw(tx: &Transaction<'_>, me: &str, body: &Value) -> Api {
    let room = identifier(body, "roomId")?;
    let stamp = body["requestedAt"]
        .as_i64()
        .filter(|t| *t > 0)
        .ok_or("invalid_request")?;
    // A delayed request from another device must neither evict an approved
    // member nor cancel a new application for the same room.
    let removed = tx
        .execute(
            "DELETE FROM room_members WHERE room_id=?1 AND user_id=?2
             AND status='pending' AND joined=?3",
            params![room, me, stamp],
        )
        .map_err(internal)?;
    if removed == 0
        && matches!(
            role(tx, room, me)?.as_deref(),
            Some("owner" | "admin" | "member")
        )
    {
        return Ok(json!({"ok":true, "status":"member"}));
    }
    Ok(json!({"ok":true}))
}

fn details(tx: &Transaction<'_>, me: &str, room: &str, manager: bool, now: i64) -> Api {
    let summary = summaries(tx, me, Some(room), now)?
        .pop()
        .ok_or("not_found")?;
    let mut pending = Vec::new();
    let mut banned = Vec::new();
    if manager {
        let mut q = tx
            .prepare(
                "SELECT u.id,u.name,m.status FROM room_members m JOIN users u ON u.id=m.user_id
            WHERE m.room_id=?1 AND m.status IN ('pending','banned') ORDER BY m.joined,u.id",
            )
            .map_err(internal)?;
        let mut rows = q.query([room]).map_err(internal)?;
        while let Some(row) = rows.next().map_err(internal)? {
            let user = json!({"id":row.get::<_,String>(0).map_err(internal)?,
                              "name":row.get::<_,String>(1).map_err(internal)?});
            if row.get::<_, String>(2).map_err(internal)? == "pending" {
                pending.push(user);
            } else {
                banned.push(user);
            }
        }
    }
    Ok(json!({"room":summary,"members":members(tx,room)?,"pending":pending,"banned":banned}))
}

fn members(tx: &Transaction<'_>, room: &str) -> Api<Vec<Value>> {
    let mut q = tx
        .prepare(
            "SELECT u.id,u.name,m.role,m.muted FROM room_roster m JOIN users u ON u.id=m.user_id
        WHERE m.room_id=?1 AND m.role IN ('owner','admin','member')
        ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,m.joined,u.id",
        )
        .map_err(internal)?;
    q.query_map([room], |r| {
        Ok(
            json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,
                  "role":r.get::<_,String>(2)?,"muted":r.get::<_,bool>(3)?}),
        )
    })
    .map_err(internal)?
    .collect::<rusqlite::Result<_>>()
    .map_err(internal)
}

fn settings(body: &Value) -> Api<(&str, i64)> {
    let name = body["name"].as_str().ok_or("invalid_request")?.trim();
    let max = match body.get("max") {
        Some(v) => v.as_i64().ok_or("invalid_request")?,
        None => 12,
    };
    if name.is_empty() || name.encode_utf16().count() > 48 || !(2..=12).contains(&max)
        || name.chars().any(|c| c.is_control() || matches!(c,'\u{061c}'|'\u{200e}'|'\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
    {
        return Err("invalid_request");
    }
    Ok((name, max))
}

fn update(tx: &Transaction<'_>, me: &str, room: &str, body: &Value, now: i64) -> Api {
    if body.get("max").is_none() {
        return Err("invalid_request");
    }
    let (name, max) = settings(body)?;
    let changed=tx.execute(
        "UPDATE rooms SET name=?2,capacity=?3,updated=max(updated+1,?4) WHERE id=?1 AND
           (SELECT count(*) FROM room_members WHERE room_id=?1 AND status IN ('admin','member'))<=?3",
        params![room,name,max,now],
    ).map_err(internal)?;
    if changed == 0 {
        return Err("room_full");
    }
    Ok(json!({"room":summaries(tx,me,Some(room),now)?.pop().ok_or("internal")?}))
}

fn create(tx: &Transaction<'_>, me: &str, body: &Value, now: i64) -> Api {
    let (name, max) = settings(body)?;
    let room = id()?;
    let made = tx
        .execute(
            "INSERT INTO rooms(id,owner_id,name,capacity,updated)
        SELECT ?1,?2,?3,?4,?5 WHERE (SELECT count(*) FROM rooms WHERE owner_id=?2)<64",
            params![room, me, name, max, now],
        )
        .map_err(internal)?;
    if made == 0 {
        return Err("busy");
    }
    tx.execute(
        "INSERT INTO room_members(room_id,user_id,status,joined) VALUES(?1,?2,'member',?3)",
        params![room, me, now],
    )
    .map_err(internal)?;
    Ok(json!({"room":summaries(tx,me,Some(&room),now)?.pop().ok_or("internal")?}))
}

fn invite(tx: &Transaction<'_>, room: &str, issuer: &str, now: i64) -> Api {
    let invite = id()?;
    let expires = now + DAY;
    tx.execute(
        "INSERT INTO room_invites(room_id,issuer,token_hash,expires) VALUES(?1,?2,?3,?4)
        ON CONFLICT(room_id,issuer) DO UPDATE SET token_hash=excluded.token_hash,expires=excluded.expires",
        params![room,issuer,digest(&invite),expires],
    ).map_err(internal)?;
    Ok(json!({"invite":invite,"expiresAt":expires}))
}

fn join(tx: &Transaction<'_>, me: &str, body: &Value, now: i64) -> Api {
    let token = identifier(body, "invite")?;
    // An invite is only an application route. Recheck the issuer's current
    // authority, even if the token predates demotion or ownership transfer.
    let room: String = tx
        .query_row(
            "SELECT i.room_id FROM room_invites i JOIN room_roster m
          ON m.room_id=i.room_id AND m.user_id=i.issuer
        WHERE i.token_hash=?1 AND i.expires>?2 AND m.role IN ('owner','admin')",
            params![digest(token), now],
            |r| r.get(0),
        )
        .optional()
        .map_err(internal)?
        .ok_or("not_found")?;
    let status = match role(tx, &room, me)?.as_deref() {
        Some("banned") => return Err("forbidden"),
        Some("pending") => "pending",
        Some(_) => "member",
        None => {
            // requestedAt also identifies this application. Even two joins
            // in the same millisecond must get different values. Keep only
            // one high-water mark, with no per-user withdrawal history.
            let stamp: i64 = tx
                .query_row(
                    "INSERT INTO room_request_clock(id,stamp) VALUES(1,?1)
                 ON CONFLICT(id) DO UPDATE SET stamp=max(stamp+1,?1) RETURNING stamp",
                    [now],
                    |row| row.get(0),
                )
                .map_err(internal)?;
            let added = tx.execute(
                "INSERT INTO room_members(room_id,user_id,status,joined)
                SELECT ?1,?2,'pending',?3
                WHERE (SELECT count(*) FROM room_members WHERE room_id=?1 AND status='pending')<64
                  AND (SELECT count(*) FROM room_members WHERE user_id=?2 AND status<>'banned')<256",
                params![room,me,stamp],
            ).map_err(internal)?;
            if added == 0 {
                return Err("busy");
            }
            "pending"
        }
    };
    Ok(json!({"roomId":room,"status":status}))
}

fn touch(tx: &Transaction<'_>, room: &str, now: i64) -> Api {
    // Clients reject older rosters. A wall-clock adjustment or two writes
    // in one millisecond must not roll back a room's ordering timestamp.
    tx.execute(
        "UPDATE rooms SET updated=max(updated+1,?2) WHERE id=?1",
        params![room, now],
    )
    .map_err(internal)?;
    Ok(json!({"ok":true}))
}

fn manage(
    tx: &Transaction<'_>,
    room: &str,
    owner: bool,
    action: &str,
    body: &Value,
    now: i64,
) -> Api {
    let user = identifier(body, "userId")?;
    let current = role(tx, room, user)?;
    let target = current.as_deref();
    match action {
        "transfer" if owner && matches!(target, Some("member" | "admin")) => {
            let changed=tx.execute(
                "UPDATE rooms SET owner_id=?2 WHERE id=?1 AND (SELECT count(*) FROM rooms WHERE owner_id=?2)<64",
                [room,user],
            ).map_err(internal)?;
            if changed == 0 {
                return Err("busy");
            }
            tx.execute(
                "UPDATE room_members SET status='member',muted=0 WHERE room_id=?1 AND user_id=?2",
                [room, user],
            )
            .map_err(internal)?;
            tx.execute("DELETE FROM room_invites WHERE room_id=?1", [room])
                .map_err(internal)?;
        }
        "role" if owner && matches!(target, Some("member" | "admin")) => {
            let next = match body["role"].as_str() {
                Some(x @ ("member" | "admin")) => x,
                _ => return Err("invalid_request"),
            };
            if target != Some(next) {
                tx.execute(
                    "UPDATE room_members SET status=?3,muted=0 WHERE room_id=?1 AND user_id=?2",
                    [room, user, next],
                )
                .map_err(internal)?;
                tx.execute(
                    "DELETE FROM room_invites WHERE room_id=?1 AND issuer=?2",
                    [room, user],
                )
                .map_err(internal)?;
            }
        }
        "approve" if target == Some("pending") => {
            let changed=tx.execute(
                "UPDATE room_members SET status='member',joined=?3 WHERE room_id=?1 AND user_id=?2
                 AND (SELECT count(*) FROM room_members WHERE room_id=?1 AND status IN ('admin','member'))
                  <(SELECT capacity FROM rooms WHERE id=?1)",
                params![room,user,now],
            ).map_err(internal)?;
            if changed == 0 {
                return Err("room_full");
            }
        }
        "reject" if target == Some("pending") => {
            tx.execute(
                "DELETE FROM room_members WHERE room_id=?1 AND user_id=?2",
                [room, user],
            )
            .map_err(internal)?;
        }
        "mute" if target == Some("member") => {
            let muted = body["muted"].as_bool().ok_or("invalid_request")?;
            tx.execute(
                "UPDATE room_members SET muted=?3 WHERE room_id=?1 AND user_id=?2",
                params![room, user, muted],
            )
            .map_err(internal)?;
        }
        "remove" | "ban" if target == Some("member") => {
            session::evict(tx, room, user)?;
            tx.execute(
                if action=="ban" {
                    "UPDATE room_members SET status='banned',muted=0 WHERE room_id=?1 AND user_id=?2"
                } else {
                    "DELETE FROM room_members WHERE room_id=?1 AND user_id=?2"
                }, [room,user],
            ).map_err(internal)?;
        }
        "unban" if target == Some("banned") => {
            tx.execute(
                "DELETE FROM room_members WHERE room_id=?1 AND user_id=?2",
                [room, user],
            )
            .map_err(internal)?;
        }
        // Repeating an already-applied decision does not change membership.
        "approve" if target == Some("member") => return Ok(json!({"ok":true})),
        "ban" if target == Some("banned") => return Ok(json!({"ok":true})),
        "unban" | "reject" | "remove" if target.is_none() => return Ok(json!({"ok":true})),
        _ => return Err("forbidden"),
    }
    touch(tx, room, now)
}

// Called in the account deletion transaction, before persistent rows cascade.
// SQLite TEMP tables cannot reference a foreign key in the main database.
pub(crate) fn delete_user(tx: &Transaction<'_>, me: &str) -> Api<()> {
    tx.execute(
        "DELETE FROM live_rooms WHERE room_id IN (SELECT id FROM rooms WHERE owner_id=?1)",
        [me],
    )
    .map_err(internal)?;
    let mut q = tx
        .prepare(
            "SELECT room_id FROM room_members WHERE user_id=?1 AND status IN ('member','admin')",
        )
        .map_err(internal)?;
    let joined = q
        .query_map([me], |r| r.get::<_, String>(0))
        .map_err(internal)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(internal)?;
    for room in joined {
        session::evict(tx, &room, me)?;
    }
    Ok(())
}

pub(crate) fn dispatch(
    tx: &Transaction<'_>,
    me: &str,
    session_id: &str,
    action: &str,
    body: &Value,
    now: i64,
) -> Api {
    if !body.is_object() {
        return Err("invalid_request");
    }
    tx.execute("DELETE FROM room_invites WHERE expires<=?1", [now])
        .map_err(internal)?;
    session::expire(tx, now)?;
    match action {
        "list" => {
            return Ok(json!({"rooms":summaries(tx,me,None,now)?, "pending":applications(tx,me)?}));
        }
        "withdraw" => return withdraw(tx, me, body),
        "create" => return create(tx, me, body, now),
        "join" => return join(tx, me, body, now),
        _ => {}
    }
    let room = identifier(body, "roomId")?;
    let (owner, manager) = match role(tx, room, me)?.as_deref() {
        Some("owner") => (true, true),
        Some("admin") => (false, true),
        Some("member") => (false, false),
        _ => return Err("forbidden"),
    };
    match action {
        "get" => session::participant_details(
            tx,
            session_id,
            room,
            body,
            now,
            details(tx, me, room, manager, now)?,
        ),
        "update" if owner => update(tx, me, room, body, now),
        "claim" | "publish" | "renew" | "release" | "proof" | "verify" | "follow" => {
            session::dispatch(tx, me, session_id, room, action, body, now)
        }
        "leave" if !owner => {
            session::evict(tx, room, me)?;
            tx.execute(
                "DELETE FROM room_members WHERE room_id=?1 AND user_id=?2",
                [room, me],
            )
            .map_err(internal)?;
            touch(tx, room, now)
        }
        "dissolve" if owner => {
            tx.execute("DELETE FROM live_rooms WHERE room_id=?1", [room])
                .map_err(internal)?;
            tx.execute("DELETE FROM rooms WHERE id=?1", [room])
                .map_err(internal)?;
            Ok(json!({"ok":true}))
        }
        "invite" if manager => invite(tx, room, me, now),
        "revoke" if manager => {
            tx.execute("DELETE FROM room_invites WHERE room_id=?1", [room])
                .map_err(internal)?;
            Ok(json!({"ok":true}))
        }
        "transfer" | "role" | "approve" | "reject" | "mute" | "remove" | "ban" | "unban"
            if manager =>
        {
            manage(tx, room, owner, action, body, now)
        }
        _ => Err("forbidden"),
    }
}
