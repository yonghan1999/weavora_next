use super::*;

const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const C: &str = "cccccccccccccccccccccccccccccccc";

fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY;
        CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT NOT NULL,email TEXT UNIQUE NOT NULL);",
    )
    .unwrap();
    schema(&db).unwrap();
    for (uid, name) in [(A, "甲"), (B, "乙"), (C, "丙")] {
        db.execute(
            "INSERT INTO users VALUES(?1,?2,?3)",
            params![uid, name, format!("{uid}@example.test")],
        )
        .unwrap();
    }
    db
}

fn call(db: &mut Connection, me: &str, action: &str, body: Value, delta: i64) -> Api {
    let tx = db.transaction().unwrap();
    let response = dispatch(&tx, me, action, &body, 1_800_000_000_000 + delta)?;
    tx.commit().unwrap();
    Ok(response)
}

fn ok(db: &mut Connection, me: &str, action: &str, body: Value) -> Value {
    call(db, me, action, body, 0).unwrap()
}

fn connect(db: &mut Connection) {
    ok(db, A, "request", json!({"userId":B}));
    ok(db, B, "accept", json!({"userId":A}));
    ok(db, B, "ping", json!({}));
}

#[test]
fn contacts_require_consent_and_do_not_expose_email_or_stranger_presence() {
    let mut db = database();
    let a = json!({"userId":A});
    let b = json!({"userId":B});
    assert_eq!(
        ok(&mut db, A, "search", b.clone()),
        json!({"user":{"id":B,"name":"乙"}})
    );
    assert_eq!(
        call(&mut db, A, "search", json!({"userId":"bbbb"}), 0),
        Err("invalid_request")
    );
    assert_eq!(
        call(&mut db, A, "request", a.clone(), 0),
        Err("invalid_request")
    );
    ok(&mut db, A, "request", b.clone());
    ok(&mut db, A, "request", b.clone());
    let sent = ok(&mut db, A, "list", json!({}));
    assert_eq!(sent["outgoing"], json!([{"id":B,"name":"乙"}]));
    let pending = ok(&mut db, B, "list", json!({}));
    assert_eq!(pending["incoming"], json!([{"id":A,"name":"甲"}]));
    assert_eq!(call(&mut db, A, "accept", b.clone(), 0), Err("forbidden"));
    assert_eq!(call(&mut db, A, "reject", b.clone(), 0), Err("forbidden"));
    assert_eq!(call(&mut db, B, "cancel", a.clone(), 0), Err("forbidden"));
    ok(&mut db, B, "reject", a.clone());
    assert_eq!(ok(&mut db, A, "list", json!({}))["outgoing"], json!([]));
    ok(&mut db, B, "request", a.clone());
    ok(&mut db, B, "cancel", a.clone());
    assert_eq!(ok(&mut db, A, "list", json!({}))["incoming"], json!([]));
    connect(&mut db);
    ok(&mut db, B, "accept", a.clone());
    assert_eq!(
        ok(&mut db, A, "list", json!({}))["friends"],
        json!([{"id":B,"name":"乙","status":"online","online":true}])
    );
    ok(&mut db, A, "block", b.clone());
    assert_eq!(
        ok(&mut db, A, "list", json!({}))["blocked"],
        json!([{"id":B,"name":"乙"}])
    );
    assert_eq!(ok(&mut db, B, "list", json!({}))["friends"], json!([]));
    assert_eq!(call(&mut db, B, "request", a.clone(), 0), Err("not_found"));
    assert_eq!(call(&mut db, B, "search", a.clone(), 0), Err("not_found"));
    ok(&mut db, B, "block", a.clone());
    ok(&mut db, A, "unblock", b.clone());
    assert_eq!(call(&mut db, A, "request", b, 0), Err("not_found"));
    ok(&mut db, B, "unblock", a);
    assert_eq!(ok(&mut db, A, "list", json!({}))["friends"], json!([]));
}

#[test]
fn invisible_and_expired_presence_are_indistinguishable_from_offline() {
    let mut db = database();
    connect(&mut db);
    let status = |db: &mut Connection, t| {
        call(db, A, "list", json!({}), t).unwrap()["friends"][0]["status"].clone()
    };
    for state in ["busy", "away", "online"] {
        ok(&mut db, B, "ping", json!({"status":state}));
        assert_eq!(status(&mut db, 0), state);
    }
    ok(&mut db, B, "list", json!({"status":"invisible"}));
    ok(&mut db, B, "ping", json!({}));
    assert_eq!(status(&mut db, 0), "offline");
    let msg = json!({"userId":B,"text":"晚上一起打游戏"});
    assert_eq!(call(&mut db, A, "send", msg.clone(), 0), Err("offline"));
    ok(&mut db, B, "ping", json!({"status":"online"}));
    assert_eq!(status(&mut db, ONLINE - 1), "online");
    assert_eq!(status(&mut db, ONLINE), "offline");
    assert_eq!(call(&mut db, A, "send", msg, ONLINE), Err("offline"));
}

#[test]
fn temporary_messages_are_private_limited_and_consumed_once() {
    let mut db = database();
    let msg = json!({"userId":B,"text":"上线啦"});
    assert_eq!(call(&mut db, C, "send", msg.clone(), 0), Err("forbidden"));
    connect(&mut db);
    for text in [String::new(), " ".into(), "字".repeat(501)] {
        assert_eq!(
            call(&mut db, A, "send", json!({"userId":B,"text":text}), 0),
            Err("invalid_request")
        );
    }
    ok(&mut db, A, "send", msg.clone());
    assert_eq!(ok(&mut db, C, "inbox", json!({}))["messages"], json!([]));
    assert_eq!(ok(&mut db, A, "inbox", json!({}))["messages"], json!([]));
    let first = ok(&mut db, B, "inbox", json!({}));
    assert_eq!(first["messages"][0]["from"], A);
    assert_eq!(first["messages"][0]["text"], "上线啦");
    assert_eq!(ok(&mut db, B, "inbox", json!({}))["messages"], json!([]));
    for _ in 0..19 {
        ok(&mut db, A, "send", msg.clone());
    }
    assert_eq!(call(&mut db, A, "send", msg.clone(), 0), Err("busy"));
    assert_eq!(
        ok(&mut db, B, "inbox", json!({}))["messages"]
            .as_array()
            .unwrap()
            .len(),
        19
    );
    assert_eq!(call(&mut db, A, "send", msg.clone(), 1), Err("busy"));
    call(&mut db, A, "send", msg, 10_000).unwrap();
    assert_eq!(
        call(&mut db, B, "inbox", json!({}), 10_000 + DELIVERY).unwrap()["messages"],
        json!([])
    );
    let persisted:i64=db.query_row("SELECT count(*) FROM main.sqlite_schema WHERE name IN ('whispers','presence','send_budgets')",[],|row|row.get(0)).unwrap();
    assert_eq!(persisted, 0);
}

#[test]
fn revoke_and_delete_purge_pending_messages_and_friendships() {
    for action in ["remove", "block", "delete"] {
        let mut db = database();
        connect(&mut db);
        ok(&mut db, A, "send", json!({"userId":B,"text":"hello"}));
        if action == "delete" {
            let tx = db.transaction().unwrap();
            delete_user(&tx, A).unwrap();
            tx.execute("DELETE FROM users WHERE id=?1", [A]).unwrap();
            tx.commit().unwrap();
        } else {
            ok(&mut db, A, action, json!({"userId":B}));
        }
        let queued: i64 = db
            .query_row("SELECT count(*) FROM whispers", [], |r| r.get(0))
            .unwrap();
        assert_eq!(queued, 0);
        assert_eq!(ok(&mut db, B, "inbox", json!({}))["messages"], json!([]));
        assert_eq!(ok(&mut db, B, "list", json!({}))["friends"], json!([]));
    }
}

#[test]
fn pending_request_limit_ignores_existing_friends_and_uses_a_sender_lookup() {
    let mut db = database();
    connect(&mut db);
    for n in 0..64 {
        let target = format!("{n:032x}");
        db.execute("INSERT INTO users VALUES(?1,'Player',?1)", [&target])
            .unwrap();
        ok(&mut db, A, "request", json!({"userId":target}));
    }
    let next = json!({"userId":C});
    assert_eq!(call(&mut db, A, "request", next.clone(), 0), Err("busy"));
    ok(
        &mut db,
        &format!("{:032x}", 0),
        "accept",
        json!({"userId":A}),
    );
    ok(&mut db, A, "request", next);
    // A schema refresh on a populated account DB must preserve both states.
    schema(&db).unwrap();
    let mut stmt = db
        .prepare("SELECT count(*) FROM friendships WHERE sender=?1 AND accepted=0")
        .unwrap();
    let count: i64 = stmt.query_row([A], |row| row.get(0)).unwrap();
    assert_eq!(count, 64);
    assert_eq!(stmt.get_status(rusqlite::StatementStatus::FullscanStep), 0);
    drop(stmt);
    let list = ok(&mut db, A, "list", json!({}));
    assert_eq!(list["friends"].as_array().unwrap().len(), 2);
    assert_eq!(list["outgoing"].as_array().unwrap().len(), 64);
}

#[test]
fn a_poll_can_expire_old_rows_without_scanning_online_players() {
    let db = database();
    for n in 1..=128 {
        db.execute("INSERT INTO presence VALUES(?1,'online',?1)", [n])
            .unwrap();
        db.execute("INSERT INTO send_budgets VALUES(?1,1,?1)", [n])
            .unwrap();
    }
    for sql in [
        "DELETE FROM presence WHERE expires<=?1",
        "DELETE FROM send_budgets WHERE expires<=?1",
    ] {
        let mut stmt = db.prepare(sql).unwrap();
        assert_eq!(stmt.execute([4]).unwrap(), 4);
        assert_eq!(stmt.get_status(rusqlite::StatementStatus::FullscanStep), 0);
    }
}
