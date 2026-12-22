//! Small, bounded, in-memory message windows and separate live activity namespaces.
use super::{Api, id, identifier, internal, session, settings};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Value, json};

pub(super) fn schema(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch("
 CREATE TABLE IF NOT EXISTS squad_limits(
 room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,seats INTEGER NOT NULL CHECK(seats BETWEEN 2 AND 80));
 CREATE TEMP TABLE IF NOT EXISTS hall_instance(token TEXT);
 INSERT INTO hall_instance SELECT lower(hex(randomblob(16))) WHERE NOT EXISTS(SELECT 1 FROM hall_instance);
 CREATE TABLE IF NOT EXISTS squad_badges(
   room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE, badge TEXT NOT NULL);
 CREATE TEMP TABLE IF NOT EXISTS hall_posts(
   seq INTEGER PRIMARY KEY AUTOINCREMENT, parent TEXT NOT NULL, author TEXT NOT NULL,
   nonce TEXT NOT NULL, content TEXT NOT NULL, sent INTEGER NOT NULL, media_meta TEXT,
   UNIQUE(parent,author,nonce));
 CREATE TEMP TRIGGER IF NOT EXISTS expire_post AFTER DELETE ON hall_posts WHEN old.media_meta IS NOT NULL
 BEGIN DELETE FROM media WHERE id=json_extract(old.media_meta,'$.id'); END;
 CREATE INDEX IF NOT EXISTS temp.hall_order ON hall_posts(parent,seq);
 CREATE INDEX IF NOT EXISTS temp.hall_age ON hall_posts(sent);
 CREATE INDEX IF NOT EXISTS temp.hall_sender ON hall_posts(author,sent);
 CREATE TEMP TABLE IF NOT EXISTS hall_reads(
   parent TEXT NOT NULL, reader TEXT NOT NULL, seq INTEGER NOT NULL, seen INTEGER NOT NULL,
   PRIMARY KEY(parent,reader));
 CREATE INDEX IF NOT EXISTS temp.hall_reads_age ON hall_reads(seen);
 CREATE TEMP TRIGGER IF NOT EXISTS leave_hall AFTER DELETE ON main.room_members
 BEGIN DELETE FROM hall_reads WHERE parent=old.room_id AND reader=old.user_id; END;
 CREATE TEMP TRIGGER IF NOT EXISTS ban_hall AFTER UPDATE OF status ON main.room_members WHEN new.status='banned'
 BEGIN DELETE FROM hall_reads WHERE parent=new.room_id AND reader=new.user_id; END;
 CREATE TEMP TABLE IF NOT EXISTS activities(
   id TEXT PRIMARY KEY, parent TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
   seats INTEGER NOT NULL, creator TEXT NOT NULL, created INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0, occupancy INTEGER NOT NULL DEFAULT 1);
 CREATE INDEX IF NOT EXISTS temp.by_squad ON activities(parent);
 CREATE TEMP VIEW IF NOT EXISTS activity_members AS
 SELECT room_id,user_id,status,muted FROM main.room_members
 UNION ALL SELECT a.id,m.user_id,m.status,m.muted FROM activities a JOIN main.room_members m ON m.room_id=a.parent;
 CREATE TEMP TRIGGER IF NOT EXISTS end_activity AFTER DELETE ON live_rooms
 BEGIN DELETE FROM activities WHERE id=old.room_id; END;
 CREATE TEMP TRIGGER IF NOT EXISTS remove_squad AFTER DELETE ON main.rooms
 BEGIN
 DELETE FROM live_rooms WHERE room_id IN (SELECT id FROM activities WHERE parent=old.id);
 DELETE FROM hall_posts WHERE parent=old.id;
 DELETE FROM media WHERE dm=0 AND target=old.id;
 END;
 CREATE TEMP TRIGGER IF NOT EXISTS remove_author AFTER DELETE ON main.users
 BEGIN DELETE FROM hall_posts WHERE author=old.id; END;")
}

pub(super) fn badge(tx: &Transaction<'_>, room: &str, body: &Value) -> Api<()> {
    let Some(value) = body.get("badge") else {
        return Ok(());
    };
    let v = value.as_str().ok_or("invalid_request")?;
    let valid = if let Some(img) = v.strip_prefix("data:image/webp;base64,") {
        use base64::{Engine, engine::general_purpose::STANDARD};
        img.len() <= 20000
            && STANDARD
                .decode(img)
                .is_ok_and(|bytes| bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"))
    } else {
        v.len() <= 5
            && v.split_once(':').is_some_and(|(i, c)| {
                i.bytes().all(|x| x.is_ascii_digit())
                    && c.len() == 1
                    && c.bytes().all(|x| x.is_ascii_digit())
                    && i.len() <= 2
                    && (i.len() == 1 || !i.starts_with('0'))
                    && i.parse::<u8>().is_ok_and(|x| x < 72)
                    && c.parse::<u8>().is_ok_and(|x| x < 6)
            })
    };
    if !valid {
        return Err("invalid_request");
    }
    tx.execute("INSERT INTO squad_badges VALUES(?1,?2) ON CONFLICT(room_id) DO UPDATE SET badge=excluded.badge",[room,v]).map_err(internal)?;
    Ok(())
}

pub(super) fn evict(tx: &Transaction<'_>, parent: &str, user: &str) -> Api<()> {
    let mut q = tx
        .prepare("SELECT id FROM activities WHERE parent=?1")
        .map_err(internal)?;
    let ids = q
        .query_map([parent], |r| r.get::<_, String>(0))
        .map_err(internal)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(internal)?;
    for room in ids {
        session::evict(tx, &room, user)?;
    }
    Ok(())
}

pub(super) fn open(
    tx: &Transaction<'_>,
    parent: &str,
    me: &str,
    login: &str,
    body: &Value,
    now: i64,
) -> Api {
    let kind = body["kind"]
        .as_str()
        .filter(|k| matches!(*k, "voice" | "game"))
        .ok_or("invalid_request")?;
    let (name, cap) = settings(body)?;
    if cap > 8 {
        return Err("invalid_request");
    }
    let room = id()?;
    let changed=tx.execute("INSERT INTO activities(id,parent,kind,title,seats,creator,created)
 SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE (SELECT count(*) FROM activities WHERE parent=?2)<24 AND
 (SELECT count(*) FROM activities WHERE creator=?6)<4 AND NOT EXISTS(SELECT 1 FROM room_members WHERE room_id=?2 AND user_id=?6 AND muted=1)",
 params![room,parent,kind,name,cap,me,now]).map_err(internal)?;
    if changed == 0 {
        return Err("busy");
    }
    let lease = id()?;
    let expires = now + 60_000;
    tx.execute("UPDATE activities SET generation=1 WHERE id=?1", [&room])
        .map_err(internal)?;
    tx.execute("INSERT INTO live_rooms(room_id,epoch,host,lease_hash,expires,host_session) VALUES(?1,1,?2,?3,?4,?5)",params![room,me,super::digest(&lease),expires,login]).map_err(internal)?;
    let claim = json!({"hosting":true,"epoch":1,"hostId":me,"lease":lease,"expiresAt":expires});
    Ok(json!({"id":room,"claim":claim}))
}

pub(super) fn activity(tx: &Transaction<'_>, room: &str) -> Api<Option<String>> {
    tx.query_row("SELECT parent FROM activities WHERE id=?1", [room], |r| {
        r.get(0)
    })
    .optional()
    .map_err(internal)
}
pub(super) fn details(tx: &Transaction<'_>, room: &str, me: &str, parent: &str, now: i64) -> Api {
    let mut summary = super::summaries(tx, me, Some(parent), now)?
        .pop()
        .ok_or("forbidden")?;
    tx.query_row("SELECT a.title,a.seats,l.epoch,l.host,l.invite<>'' AND l.expires>?2,a.kind FROM activities a JOIN live_rooms l ON l.room_id=a.id WHERE a.id=?1",params![room,now],|r|{
 summary["id"]=json!(room);
 summary["parentId"]=json!(parent);
 summary["parentName"]=summary["name"].take();
 summary["name"]=json!(r.get::<_,String>(0)?);
 summary["max"]=json!(r.get::<_,i64>(1)?);
 summary["epoch"]=json!(r.get::<_,i64>(2)?);
 summary["hostId"]=json!(r.get::<_,String>(3)?);
 summary["online"]=json!(r.get::<_,bool>(4)?);
 summary["kind"]=json!(r.get::<_,String>(5)?);
 Ok(())
 }).map_err(internal)?;
    summary.as_object_mut().ok_or("internal")?.remove("badge");
    Ok(json!({"room":summary,"members":super::members(tx,parent)?,"pending":[],"banned":[]}))
}
// The UI acknowledges only visible messages. Never advance to an unseen
// concurrent post or reuse a cursor after the in-memory server restarts.
pub(super) fn read(tx: &Transaction<'_>, parent: &str, me: &str, body: &Value, now: i64) -> Api {
    let instance = identifier(body, "instance")?;
    let seq = body["seq"]
        .as_i64()
        .filter(|n| *n > 0)
        .ok_or("invalid_request")?;
    tx.execute("DELETE FROM hall_reads WHERE seen<=?1", [now - 3_600_000])
        .map_err(internal)?;
    tx.execute(
        "INSERT INTO hall_reads(parent,reader,seq,seen)
         SELECT ?1,?2,p.seq,?3 FROM hall_posts p
         WHERE p.parent=?1 AND p.seq=?4 AND p.sent>?3-3600000
           AND EXISTS(SELECT 1 FROM hall_instance WHERE token=?5)
         ON CONFLICT(parent,reader) DO UPDATE SET seq=excluded.seq,seen=excluded.seen
         WHERE hall_reads.seq<excluded.seq",
        params![parent, me, now, seq, instance],
    )
    .map_err(internal)?;
    Ok(json!({"ok":true}))
}

pub(super) fn hall(
    tx: &Transaction<'_>,
    parent: &str,
    me: &str,
    login: &str,
    manager: bool,
    body: &Value,
    now: i64,
) -> Api {
    tx.execute("DELETE FROM hall_posts WHERE sent<=?1", [now - 3_600_000])
        .map_err(internal)?;
    if let Some(value) = body.get("text") {
        let nonce = identifier(body, "nonce")?;
        let text = value.as_str().ok_or("invalid_request")?.trim();
        if (text.is_empty() && body.get("attachmentId").is_none())
            || text.encode_utf16().count() > 500
            || text.chars().any(|c| c.is_control() && c != '\n')
        {
            return Err("invalid_request");
        }
        let muted: bool = tx
            .query_row(
                "SELECT muted FROM room_members WHERE room_id=?1 AND user_id=?2",
                [parent, me],
                |r| r.get(0),
            )
            .map_err(internal)?;
        if muted {
            return Err("forbidden");
        }
        let duplicate:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM hall_posts WHERE parent=?1 AND author=?2 AND nonce=?3)",params![parent,me,nonce],|r|r.get(0)).map_err(internal)?;
        if !duplicate {
            let recent: i64 = tx
                .query_row(
                    "SELECT count(*) FROM hall_posts WHERE author=?1 AND sent>?2",
                    params![me, now - 10000],
                    |r| r.get(0),
                )
                .map_err(internal)?;
            let burst: i64 = tx
                .query_row(
                    "SELECT count(*) FROM hall_posts WHERE parent=?1 AND sent>?2",
                    params![parent, now - 10000],
                    |r| r.get(0),
                )
                .map_err(internal)?;
            if recent >= 12 || burst >= 30 {
                return Err("busy");
            }
            let meta = crate::attachments::publish(tx, me, parent, false, body, now)?;
            tx.execute("INSERT INTO hall_posts(parent,author,nonce,content,sent,media_meta) VALUES(?1,?2,?3,?4,?5,?6)",params![parent,me,nonce,text,now,meta]).map_err(internal)?;
            tx.execute("DELETE FROM hall_posts WHERE parent=?1 AND seq<=(SELECT seq FROM hall_posts WHERE parent=?1 ORDER BY seq DESC LIMIT 1 OFFSET 100)",[parent]).map_err(internal)?;
            tx.execute("DELETE FROM hall_posts WHERE seq<=(SELECT seq FROM hall_posts ORDER BY seq DESC LIMIT 1 OFFSET 5000)",[]).map_err(internal)?;
        }
    }
    let instance: String = tx
        .query_row("SELECT token FROM hall_instance", [], |r| r.get(0))
        .map_err(internal)?;
    let after = body["after"].as_i64().unwrap_or(0);
    let reset = body["instance"].as_str() != Some(instance.as_str())
        || !tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM hall_posts WHERE parent=?1 AND seq=?2)",
                params![parent, after],
                |r| r.get::<_, bool>(0),
            )
            .map_err(internal)?;
    let after = if reset { 0 } else { after };
    // A cold open returns a small recent window. Live readers keep their
    // cursor and receive every retained post after it, even across bursts.
    let mut q=tx.prepare("SELECT p.seq,p.author,u.name,p.content,p.sent,p.media_meta,u.player_id FROM hall_posts p JOIN players u ON u.id=p.author
 WHERE p.parent=?1 AND p.seq>?2 ORDER BY p.seq DESC LIMIT ?3").map_err(internal)?;
    let mut posts=q.query_map(params![parent,after,if reset {10} else {100}],|r|crate::attachments::message(json!({"seq":r.get::<_,i64>(0)?,"from":r.get::<_,String>(1)?,"name":r.get::<_,String>(2)?,"playerId":r.get::<_,String>(6)?,"text":r.get::<_,String>(3)?,"time":r.get::<_,i64>(4)?}),r.get(5)?)).map_err(internal)?.collect::<rusqlite::Result<Vec<_>>>().map_err(internal)?;
    posts.reverse();
    // Only tell this login whether it can try to recover a previously
    // verified seat. Never expose the roster, session IDs or device keys.
    let mut q = tx.prepare(
        "SELECT a.id,a.kind,a.title,a.seats,l.host,u.name,a.created,l.invite<>'',a.occupancy,
                a.occupancy>=a.seats AND l.invite<>'' AND l.host_session<>?3 AND EXISTS(
                    SELECT 1 FROM verified_peers v WHERE v.room_id=a.id AND v.session_id=?3 AND v.user_id=?4 AND v.seated=1
                )
         FROM activities a JOIN live_rooms l ON l.room_id=a.id JOIN users u ON u.id=l.host
         WHERE a.parent=?1 AND l.expires>?2 ORDER BY a.created DESC",
    ).map_err(internal)?;
    let activities = q
        .query_map(params![parent, now, login, me], |r| {
            let mut item = json!({
                "id":r.get::<_,String>(0)?, "kind":r.get::<_,String>(1)?,
                "name":r.get::<_,String>(2)?, "max":r.get::<_,i64>(3)?,
                "hostId":r.get::<_,String>(4)?, "host":r.get::<_,String>(5)?,
                "time":r.get::<_,i64>(6)?, "ready":r.get::<_,bool>(7)?, "count":r.get::<_,i64>(8)?
            });
            if r.get::<_, bool>(9)? {
                item["canRetry"] = json!(true);
            }
            Ok(item)
        })
        .map_err(internal)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(internal)?;
    let first: Option<i64> = tx
        .query_row(
            "SELECT min(seq) FROM hall_posts WHERE parent=?1",
            [parent],
            |r| r.get(0),
        )
        .map_err(internal)?;
    let mut result = json!({"instance":instance,"reset":reset,"posts":posts,"first":first,"activities":activities});
    if manager {
        let count: i64 = tx
            .query_row(
                "SELECT count(*) FROM room_members WHERE room_id=?1 AND status='pending'",
                [parent],
                |row| row.get(0),
            )
            .map_err(internal)?;
        result["pendingCount"] = json!(count);
    }
    Ok(result)
}
