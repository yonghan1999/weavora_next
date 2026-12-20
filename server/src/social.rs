//! Friend relationships persist only on the center. Presence, delivery queues
//! and rate limits use the account connection's memory-only TEMP database.
use crate::{
    account::id,
    rooms::{identifier, internal},
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Value, json};

#[cfg(test)]
#[path = "social_test.rs"]
mod tests;

type Api<T = Value> = Result<T, &'static str>;
const ONLINE: i64 = 60_000;
const DELIVERY: i64 = 120_000;

pub(crate) fn schema(db: &Connection) -> rusqlite::Result<()> {
    crate::attachments::schema(db)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS friendships(
            a TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            b TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            sender TEXT NOT NULL,
            accepted INTEGER NOT NULL DEFAULT 0,
            CHECK (a<b AND (sender=a OR sender=b)),
            PRIMARY KEY(a,b)
        );
        CREATE INDEX IF NOT EXISTS second_friend ON friendships(b);
        CREATE INDEX IF NOT EXISTS pending_senders ON friendships(sender) WHERE accepted=0;
        CREATE TABLE IF NOT EXISTS blocks(
            owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            target TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            CHECK (owner<>target), PRIMARY KEY(owner,target)
        );
        CREATE TEMP TABLE IF NOT EXISTS presence(
            user_id TEXT PRIMARY KEY, status TEXT NOT NULL, expires INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS temp.presence_expiry ON presence(expires);
        CREATE TEMP TABLE IF NOT EXISTS whispers(
            id TEXT PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL,
            text TEXT NOT NULL, sent INTEGER NOT NULL, expires INTEGER NOT NULL,media_meta TEXT
        );
        CREATE INDEX IF NOT EXISTS temp.delivery_expiry ON whispers(expires);
        CREATE INDEX IF NOT EXISTS temp.inboxes ON whispers(recipient);
        CREATE TEMP TABLE IF NOT EXISTS send_budgets(
            sender TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS temp.send_budget_expiry ON send_budgets(expires);",
    )
}

fn presence(tx: &Transaction<'_>, me: &str, body: &Value, now: i64) -> Api<()> {
    let status = match body.get("status") {
        None => None,
        Some(v) => Some(
            v.as_str()
                .filter(|s| matches!(*s, "online" | "away" | "busy" | "invisible"))
                .ok_or("invalid_request")?,
        ),
    };
    tx.execute(
        "INSERT INTO presence(user_id,status,expires) VALUES(?1,coalesce(?2,'online'),?3)
         ON CONFLICT(user_id) DO UPDATE SET status=coalesce(?2,status),expires=?3",
        params![me, status, now + ONLINE],
    )
    .map_err(internal)?;
    Ok(())
}

fn list(tx: &Transaction<'_>, me: &str) -> Api {
    let mut friends = Vec::new();
    let mut incoming = Vec::new();
    let mut outgoing = Vec::new();
    let mut blocked = Vec::new();
    let mut q = tx
        .prepare(
            "SELECT u.id,u.name,f.accepted,f.sender,
            CASE WHEN p.status IN ('online','away','busy') THEN p.status ELSE 'offline' END,u.player_id
        FROM friendships f JOIN players u ON u.id=CASE WHEN f.a=?1 THEN f.b ELSE f.a END
        LEFT JOIN presence p ON p.user_id=u.id
        WHERE f.a=?1 OR f.b=?1 ORDER BY u.name,u.id",
        )
        .map_err(internal)?;
    let mut rows = q.query([me]).map_err(internal)?;
    while let Some(row) = rows.next().map_err(internal)? {
        let mut user = json!({"id":row.get::<_,String>(0).map_err(internal)?,
                            "playerId":row.get::<_,String>(5).map_err(internal)?,
                            "name":row.get::<_,String>(1).map_err(internal)?});
        if row.get::<_, bool>(2).map_err(internal)? {
            let status = row.get::<_, String>(4).map_err(internal)?;
            user["online"] = json!(status != "offline");
            user["status"] = json!(status);
            friends.push(user);
        } else if row.get::<_, String>(3).map_err(internal)? == me {
            outgoing.push(user);
        } else {
            incoming.push(user);
        }
    }
    let mut q=tx.prepare(
        "SELECT u.id,u.name,u.player_id FROM blocks b JOIN players u ON u.id=b.target WHERE b.owner=?1 ORDER BY u.name,u.id",
    ).map_err(internal)?;
    let mut rows = q.query([me]).map_err(internal)?;
    while let Some(row) = rows.next().map_err(internal)? {
        blocked.push(json!({"id":row.get::<_,String>(0).map_err(internal)?,
                            "playerId":row.get::<_,String>(2).map_err(internal)?,
                            "name":row.get::<_,String>(1).map_err(internal)?}));
    }
    Ok(json!({"friends":friends,"incoming":incoming,"outgoing":outgoing,"blocked":blocked}))
}

fn require_online(tx: &Transaction<'_>, other: &str, now: i64) -> Api<()> {
    let online: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM presence WHERE user_id=?1 AND status<>'invisible' AND expires>?2)",
        params![other, now],
        |r| r.get(0),
    ).map_err(internal)?;
    if !online {
        return Err("offline");
    }
    Ok(())
}

fn send(tx: &Transaction<'_>, me: &str, other: &str, body: &Value, now: i64) -> Api {
    let text = body["text"].as_str().ok_or("invalid_request")?.trim();
    if (text.is_empty() && body.get("attachmentId").is_none())
        || text.chars().count() > 500
        || text
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err("invalid_request");
    }
    if body.get("attachmentId").is_some() && crate::attachments::sent_dm(tx, me, other, body, now)?
    {
        return Ok(json!({"ok":true}));
    }
    require_online(tx, other, now)?;
    // Rate-limit independently of consumption so a fast reader cannot bypass
    // the budget. Store at most 64 per inbox and 2048 across the process.
    let allowed = tx
        .execute(
            "INSERT INTO send_budgets(sender,count,expires) VALUES(?1,1,?2)
         ON CONFLICT(sender) DO UPDATE SET count=count+1 WHERE count<20",
            params![me, now + 10_000],
        )
        .map_err(internal)?;
    if allowed == 0 {
        return Err("busy");
    }
    let meta = crate::attachments::publish(tx, me, other, true, body, now)?;
    let sent = tx
        .execute(
            "INSERT INTO whispers(id,sender,recipient,text,sent,expires,media_meta)
        SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE (SELECT count(*) FROM whispers)<2048
        AND (SELECT count(*) FROM whispers WHERE recipient=?3)<64",
            params![id()?, me, other, text, now, now + DELIVERY, meta],
        )
        .map_err(internal)?;
    if sent == 0 {
        return Err("busy");
    }
    Ok(json!({"ok":true}))
}

fn inbox(tx: &Transaction<'_>, me: &str) -> Api {
    let mut q = tx
        .prepare(
            "SELECT w.id,w.sender,w.text,w.sent,w.media_meta FROM whispers w JOIN friendships f
          ON f.a=min(w.sender,?1) AND f.b=max(w.sender,?1)
         WHERE w.recipient=?1 AND f.accepted=1 ORDER BY w.sent,w.rowid",
        )
        .map_err(internal)?;
    let messages = q
        .query_map([me], |r| {
            crate::attachments::message(
                json!({"id":r.get::<_,String>(0)?,"from":r.get::<_,String>(1)?,
                  "text":r.get::<_,String>(2)?,"time":r.get::<_,i64>(3)?}),
                r.get(4)?,
            )
        })
        .map_err(internal)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(internal)?;
    tx.execute("DELETE FROM whispers WHERE recipient=?1", [me])
        .map_err(internal)?;
    Ok(json!({"messages":messages}))
}

fn clear_pair(tx: &Transaction<'_>, a: &str, b: &str) -> Api<()> {
    tx.execute(
        "DELETE FROM media WHERE dm=1 AND ((author=?1 AND target=?2) OR (author=?2 AND target=?1))",
        [a, b],
    )
    .map_err(internal)?;
    tx.execute("DELETE FROM friendships WHERE a=?1 AND b=?2", [a, b])
        .map_err(internal)?;
    tx.execute(
        "DELETE FROM whispers WHERE (sender=?1 AND recipient=?2) OR (sender=?2 AND recipient=?1)",
        [a, b],
    )
    .map_err(internal)?;
    Ok(())
}

pub(crate) fn delete_user(tx: &Transaction<'_>, me: &str) -> Api<()> {
    tx.execute("DELETE FROM presence WHERE user_id=?1", [me])
        .map_err(internal)?;
    tx.execute("DELETE FROM whispers WHERE sender=?1 OR recipient=?1", [me])
        .map_err(internal)?;
    tx.execute("DELETE FROM send_budgets WHERE sender=?1", [me])
        .map_err(internal)?;
    Ok(())
}

pub(crate) fn dispatch(
    tx: &Transaction<'_>,
    me: &str,
    action: &str,
    body: &Value,
    now: i64,
) -> Api {
    if !body.is_object() {
        return Err("invalid_request");
    }
    tx.execute("DELETE FROM presence WHERE expires<=?1", [now])
        .map_err(internal)?;
    tx.execute("DELETE FROM whispers WHERE expires<=?1", [now])
        .map_err(internal)?;
    tx.execute("DELETE FROM send_budgets WHERE expires<=?1", [now])
        .map_err(internal)?;
    match action {
        "list" | "ping" => {
            presence(tx, me, body, now)?;
            return if action == "list" {
                list(tx, me)
            } else {
                Ok(json!({"ok":true}))
            };
        }
        "inbox" => return inbox(tx, me),
        _ => {}
    }
    // Only exact friend searches and requests accept public player numbers.
    // Resolve to the account key before checking self, blocks and consent.
    let resolved: String;
    let other = if matches!(action, "search" | "request")
        && let Some(number) = body["userId"].as_str()
        && number.len() == 8
        && !number.starts_with('0')
        && number.bytes().all(|n| n.is_ascii_digit())
    {
        resolved = tx
            .query_row(
                "SELECT user_id FROM player_ids WHERE player_id=?1 AND user_id IS NOT NULL",
                [number],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?
            .ok_or("not_found")?;
        resolved.as_str()
    } else {
        identifier(body, "userId")?
    };
    if other == me {
        return Err("invalid_request");
    }
    let (a, b) = (me.min(other), me.max(other));
    if action == "unblock" {
        tx.execute(
            "DELETE FROM blocks WHERE owner=?1 AND target=?2",
            [me, other],
        )
        .map_err(internal)?;
        return Ok(json!({"ok":true}));
    }
    let (name, player_id): (String, String) = tx
        .query_row(
            "SELECT name,player_id FROM players WHERE id=?1",
            [other],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(internal)?
        .ok_or("not_found")?;
    if action == "block" {
        clear_pair(tx, a, b)?;
        tx.execute(
            "INSERT OR IGNORE INTO blocks(owner,target) VALUES(?1,?2)",
            [me, other],
        )
        .map_err(internal)?;
        return Ok(json!({"ok":true}));
    }
    let blocked:bool=tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM blocks WHERE (owner=?1 AND target=?2) OR (owner=?2 AND target=?1))",
        [me,other],|r|r.get(0),
    ).map_err(internal)?;
    if blocked {
        return Err("not_found");
    }
    if action == "search" {
        return Ok(json!({"user":{"id":other,"name":name,"playerId":player_id}}));
    }
    let pair = tx
        .query_row(
            "SELECT accepted,sender FROM friendships WHERE a=?1 AND b=?2",
            [a, b],
            |r| Ok((r.get::<_, bool>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(internal)?;
    match (action, pair) {
        ("request", None) => {
            let sent = tx
                .execute(
                    "INSERT INTO friendships(a,b,sender) SELECT ?1,?2,?3
                   WHERE (SELECT count(*) FROM friendships WHERE a=?1 OR b=?1)<512
                     AND (SELECT count(*) FROM friendships WHERE a=?2 OR b=?2)<512
                     AND (SELECT count(*) FROM friendships WHERE sender=?3 AND accepted=0)<64",
                    [a, b, me],
                )
                .map_err(internal)?;
            if sent == 0 {
                return Err("busy");
            }
        }
        ("request" | "accept", Some((true, _))) => {}
        ("request", Some((false, sender))) if sender == me => {}
        ("accept", Some((false, sender))) if sender == other => {
            tx.execute(
                "UPDATE friendships SET accepted=1 WHERE a=?1 AND b=?2",
                [a, b],
            )
            .map_err(internal)?;
        }
        ("cancel", Some((false, sender))) if sender == me => clear_pair(tx, a, b)?,
        ("reject", Some((false, sender))) if sender == other => clear_pair(tx, a, b)?,
        ("remove", Some((true, _))) => clear_pair(tx, a, b)?,
        ("remove" | "cancel" | "reject", None) => {}
        ("prepare" | "upload" | "discard" | "download", Some((true, _))) => {
            if action == "prepare" {
                require_online(tx, other, now)?;
            }
            return crate::attachments::transfer(tx, me, other, true, action, body, now);
        }
        ("send", Some((true, _))) => return send(tx, me, other, body, now),
        _ => return Err("forbidden"),
    }
    Ok(json!({"ok":true}))
}
