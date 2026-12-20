//! Ephemeral chat media. Callers check current friendship or squad membership
//! on every request. Only a published message makes its bytes readable.
use crate::{
    account::id,
    rooms::{identifier, internal},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Value, json};
type Api<T = Value> = Result<T, &'static str>;
const BAD: &str = "invalid_request";
const GONE: &str = "attachment_gone";
// 22 KiB still fits the account API's 32 KiB JSON body after base64.
const CHUNK: i64 = 22 * 1024;
const MIB: i64 = 1024 * 1024;
const UPLOAD_TTL: i64 = 5 * 60_000;
const POST_TTL: i64 = 60 * 60_000;

pub(crate) fn schema(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "
 CREATE TEMP TABLE IF NOT EXISTS media(
 id TEXT PRIMARY KEY, author TEXT NOT NULL,target TEXT NOT NULL,dm INTEGER NOT NULL,
 size INTEGER NOT NULL,meta TEXT NOT NULL,received INTEGER NOT NULL DEFAULT 0,
 post_nonce TEXT,expires INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS temp.media_age ON media(expires);
 CREATE TEMP TABLE IF NOT EXISTS media_parts(
 media_id TEXT REFERENCES media(id) ON DELETE CASCADE,offset INTEGER NOT NULL,
 data BLOB NOT NULL,PRIMARY KEY(media_id,offset));
 CREATE TEMP TRIGGER IF NOT EXISTS media_user AFTER DELETE ON main.users
 BEGIN DELETE FROM media WHERE author=old.id OR (dm=1 AND target=old.id); END;",
    )
}

pub(crate) fn sweep(tx: &Transaction<'_>, now: i64) -> Api<()> {
    tx.execute("DELETE FROM media WHERE expires<=?1", [now])
        .map_err(internal)?;
    Ok(())
}

pub(crate) fn transfer(
    tx: &Transaction<'_>,
    me: &str,
    target: &str,
    dm: bool,
    action: &str,
    body: &Value,
    now: i64,
) -> Api {
    sweep(tx, now)?;
    if action == "prepare" {
        let name = body["name"]
            .as_str()
            .filter(|s| {
                !s.is_empty()
                    && s.encode_utf16().count() <= 255
                    && s.trim() == *s
                    && !s.ends_with('.')
                    && !s.chars().any(|c| {
                        c.is_control()
                            || r#"<>:"/\|?*"#.contains(c)
                            || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
                    })
            })
            .ok_or(BAD)?;
        let size = body["size"]
            .as_i64()
            .filter(|s| (1..=5 * MIB).contains(s))
            .ok_or(BAD)?;
        let sha256 = body["sha256"]
            .as_str()
            .filter(|s| s.len() == 64 && s.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f')))
            .ok_or(BAD)?;
        let key = id()?;
        let mut meta = json!({"id":key,"name":name,"size":size,"sha256":sha256});
        if let Some(v) = body.get("thumb") {
            let thumb = v
                .as_str()
                .and_then(|s| s.strip_prefix("data:image/jpeg;base64,"))
                .filter(|s| s.len() <= 2400 && size <= 512 * 1024 && name.ends_with(".jpg"))
                .ok_or(BAD)?;
            if !STANDARD
                .decode(thumb)
                .is_ok_and(|b| b.starts_with(&[255, 216]) && b.ends_with(&[255, 217]))
            {
                return Err(BAD);
            }
            meta["thumb"] = v.clone();
        }
        let n = tx
            .execute(
                "INSERT INTO media(id,author,target,dm,size,meta,expires)
 SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE
 (SELECT count(*)<1024 AND coalesce(sum(size),0)+?5<=?8 FROM media)
 AND (SELECT count(*)<64 AND coalesce(sum(size),0)+?5<=?9 FROM media WHERE author=?2)",
                params![
                    key,
                    me,
                    target,
                    dm,
                    size,
                    meta.to_string(),
                    now + UPLOAD_TTL,
                    96 * MIB,
                    16 * MIB
                ],
            )
            .map_err(internal)?;
        if n == 0 {
            return Err("attachment_full");
        }
        return Ok(json!({"id":key}));
    }
    let key = identifier(body, "attachmentId")?;
    if action == "discard" {
        tx.execute(
            "DELETE FROM media WHERE id=?1 AND author=?2 AND target=?3 AND dm=?4 AND post_nonce IS NULL",
            params![key, me, target, dm],
        )
        .map_err(internal)?;
        return Ok(json!({"ok":true}));
    }
    let offset = body["offset"]
        .as_i64()
        .filter(|x| *x >= 0 && *x % CHUNK == 0)
        .ok_or(BAD)?;
    if action == "download" {
        let data: Vec<u8> = tx
            .query_row(
                "SELECT p.data FROM media m JOIN media_parts p ON p.media_id=m.id
                 WHERE m.id=?1 AND m.dm=?2 AND m.post_nonce IS NOT NULL AND p.offset=?3
                 AND ((?2=0 AND m.target=?4) OR
                      (?2=1 AND ((m.author=?5 AND m.target=?4) OR (m.author=?4 AND m.target=?5))))",
                params![key, dm, offset, target, me],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?
            .ok_or(GONE)?;
        return Ok(json!({"data":STANDARD.encode(data)}));
    }
    if action != "upload" {
        return Err(BAD);
    }
    let data = STANDARD
        .decode(body["data"].as_str().ok_or(BAD)?)
        .map_err(|_| BAD)?;
    let n = tx
        .execute(
            "UPDATE media SET received=received+?1
             WHERE id=?2 AND author=?3 AND target=?4 AND dm=?5 AND post_nonce IS NULL
             AND received=?6 AND ?1=min(size-received,?7) AND received<size",
            params![data.len() as i64, key, me, target, dm, offset, CHUNK],
        )
        .map_err(internal)?;
    if n != 1 {
        // The previous acknowledgement may have been lost. Never overwrite a
        // stored part, advance the offset twice, or extend the staging lease.
        let replay: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM media m JOIN media_parts p ON p.media_id=m.id
             WHERE m.id=?1 AND m.author=?2 AND m.target=?3 AND m.dm=?4
             AND m.post_nonce IS NULL AND p.offset=?5 AND p.data=?6)",
                params![key, me, target, dm, offset, data],
                |r| r.get(0),
            )
            .map_err(internal)?;
        if replay {
            return Ok(json!({"ok":true}));
        }
        return Err(GONE);
    }
    tx.execute(
        "INSERT INTO media_parts VALUES(?1,?2,?3)",
        params![key, offset, data],
    )
    .map_err(internal)?;
    Ok(json!({"ok":true}))
}

// Inbox entries are consumed on delivery. Keep the sender's random nonce on
// the file so a lost reply can be acknowledged without queuing a second DM.
pub(crate) fn sent_dm(
    tx: &Transaction<'_>,
    me: &str,
    other: &str,
    body: &Value,
    now: i64,
) -> Api<bool> {
    let key = identifier(body, "attachmentId")?;
    let nonce = identifier(body, "nonce")?;
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM media WHERE id=?1 AND author=?2 AND target=?3
         AND dm=1 AND post_nonce=?4 AND expires>?5)",
        params![key, me, other, nonce, now],
        |r| r.get(0),
    )
    .map_err(internal)
}

pub(crate) fn publish(
    tx: &Transaction<'_>,
    me: &str,
    target: &str,
    dm: bool,
    body: &Value,
    now: i64,
) -> Api<Option<String>> {
    if body.get("attachmentId").is_none() {
        return Ok(None);
    }
    let key = identifier(body, "attachmentId")?;
    let nonce = identifier(body, "nonce")?;
    let meta = tx
        .query_row(
            "UPDATE media SET post_nonce=?5,expires=?6
         WHERE id=?1 AND author=?2 AND target=?3 AND dm=?4
         AND received=size AND post_nonce IS NULL AND expires>?7 RETURNING meta",
            params![key, me, target, dm, nonce, now + POST_TTL, now],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(internal)?
        .ok_or(GONE)?;
    Ok(Some(meta))
}

pub(crate) fn message(mut msg: Value, meta: Option<String>) -> rusqlite::Result<Value> {
    if let Some(meta) = meta {
        msg["attachment"] =
            serde_json::from_str(&meta).map_err(|_| rusqlite::Error::InvalidQuery)?;
    }
    Ok(msg)
}
