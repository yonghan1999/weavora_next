use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use std::sync::{Barrier, Mutex};

const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const C: &str = "cccccccccccccccccccccccccccccccc";
const D: &str = "dddddddddddddddddddddddddddddddd";
const URL: &str = "wss://node.weavora.test/ws#1234567890123456789012";
const TIME: i64 = 1_850_000_000_000;

fn init(db: Connection) -> Connection {
    db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY;
        CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,expires_at INTEGER NOT NULL,idle_until INTEGER);
        CREATE TEMP TABLE IF NOT EXISTS session_activity(id TEXT PRIMARY KEY,deadline INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,name TEXT NOT NULL,email TEXT UNIQUE NOT NULL);").unwrap();
    schema(&db).unwrap();
    for (user, name) in [(A, "房主"), (B, "乙"), (C, "丙"), (D, "丁")] {
        db.execute(
            "INSERT OR IGNORE INTO sessions VALUES(?1,?1,?2,NULL)",
            params![user, TIME + 90 * DAY],
        )
        .unwrap();
        db.execute(
            "INSERT OR IGNORE INTO users VALUES(?1,?2,?3)",
            params![user, name, format!("{user}@weavora.test")],
        )
        .unwrap();
    }
    db
}

fn database() -> Connection {
    init(Connection::open_in_memory().unwrap())
}

fn call(db: &mut Connection, me: &str, action: &str, body: Value, at: i64) -> Api {
    logged_in(db, me, me, action, body, at)
}

fn logged_in(
    db: &mut Connection,
    me: &str,
    session: &str,
    action: &str,
    body: Value,
    at: i64,
) -> Api {
    let tx = db.transaction().unwrap();
    let result = dispatch(&tx, me, session, action, &body, TIME + at)?;
    tx.commit().unwrap();
    Ok(result)
}

fn ok(db: &mut Connection, me: &str, action: &str, body: Value) -> Value {
    call(db, me, action, body, 0).unwrap()
}

fn room(db: &mut Connection, people: &[&str]) -> Value {
    let room = ok(db, A, "create", json!({"name":"新房间"}))["room"]["id"].clone();
    let invite = ok(db, A, "invite", json!({"roomId":room}));
    for me in people {
        assert_eq!(ok(db, me, "join", invite.clone())["status"], "pending");
        ok(db, A, "approve", json!({"roomId":room,"userId":me}));
    }
    room
}

#[test]
fn roster_order_survives_clock_rollback_and_same_tick_writes() {
    let mut db = database();
    let r = room(&mut db, &[]);
    let body = json!({"roomId":r,"userId":B,"name":"联机","max":4});
    let invite = ok(&mut db, A, "invite", body.clone());
    ok(&mut db, B, "join", invite);
    for (step, action) in ["claim", "approve", "update"].into_iter().enumerate() {
        call(&mut db, A, action, body.clone(), -400).unwrap();
        let latest = ok(&mut db, A, "get", body.clone());
        assert_eq!(latest["room"]["updatedAt"], TIME + step as i64 + 1);
        if step > 0 {
            assert_eq!(latest["members"].as_array().unwrap().len(), 2);
        }
    }
}

#[test]
fn authority_is_derived_from_membership_even_after_transfer() {
    let mut db = database();
    let r = room(&mut db, &[B, C]);
    let action = json!({"roomId":r,"userId":B,"role":"admin"});
    assert_eq!(
        call(&mut db, B, "role", action.clone(), 0),
        Err("forbidden")
    );
    ok(&mut db, A, "role", action.clone());
    let code = ok(&mut db, B, "invite", action.clone());
    let pending = ok(&mut db, D, "join", code.clone());
    assert_eq!(ok(&mut db, D, "join", code.clone()), pending);
    let info = ok(&mut db, B, "get", action.clone());
    assert_eq!(info["room"]["pendingCount"], 1);
    assert_eq!(info["pending"][0]["id"], D);
    assert!(info["members"][0].get("email").is_none());
    let member = ok(&mut db, C, "get", action.clone());
    assert_eq!(member["pending"], json!([]));
    assert!(member["room"].get("pendingCount").is_none());
    assert_eq!(call(&mut db, D, "get", action.clone(), 0), Err("forbidden"));
    for act in ["update", "role", "transfer", "dissolve"] {
        assert_eq!(
            call(
                &mut db,
                B,
                act,
                json!({"roomId":r,"userId":C,"role":"admin","name":"偷改","max":12}),
                0
            ),
            Err("forbidden")
        );
    }
    for actor in [A, B, C] {
        for target in [A, B] {
            for act in ["ban", "remove", "mute"] {
                assert_eq!(
                    call(
                        &mut db,
                        actor,
                        act,
                        json!({"roomId":r,"userId":target,"muted":true}),
                        0
                    ),
                    Err("forbidden")
                );
            }
        }
    }
    ok(&mut db, B, "reject", json!({"roomId":r,"userId":D}));
    ok(
        &mut db,
        A,
        "role",
        json!({"roomId":r,"userId":B,"role":"member"}),
    );
    assert_eq!(call(&mut db, D, "join", code, 0), Err("not_found"));
    assert_eq!(
        call(&mut db, A, "leave", action.clone(), 0),
        Err("forbidden")
    );
    ok(&mut db, A, "transfer", action.clone());
    let info = ok(&mut db, A, "get", action.clone());
    assert_eq!(info["room"]["role"], "member");
    assert_eq!(info["room"]["ownerId"], B);
    assert_eq!(info["members"][0]["role"], "owner");
    assert_eq!(
        call(&mut db, A, "dissolve", action.clone(), 0),
        Err("forbidden")
    );
    ok(&mut db, A, "leave", action.clone());
    ok(&mut db, B, "dissolve", action);
    assert_eq!(
        ok(&mut db, C, "list", json!({})),
        json!({"rooms":[],"pending":[]})
    );
}

#[test]
fn approval_respects_capacity_and_invites_expire_or_rotate() {
    let mut db = database();
    for bad in [
        json!({"name":" "}),
        json!({"name":"A","max":13}),
        json!({"name":"A","max":1}),
        json!({"name":"😀".repeat(25)}),
        json!({"name":"\u{202e}spoof"}),
    ] {
        assert_eq!(call(&mut db, A, "create", bad, 0), Err("invalid_request"));
    }
    let r = room(&mut db, &[B]);
    let body = json!({"roomId":r});
    let small = json!({"roomId":r,"max":2,"name":"调整人数"});
    ok(&mut db, A, "update", small.clone());
    let stale = ok(&mut db, A, "invite", body.clone());
    let fresh = ok(&mut db, A, "invite", body.clone());
    assert_eq!(call(&mut db, C, "join", stale, 0), Err("not_found"));
    assert_eq!(
        call(&mut db, C, "join", fresh.clone(), DAY),
        Err("not_found")
    );
    ok(&mut db, C, "join", fresh.clone());
    let accept = json!({"roomId":r,"userId":C});
    assert_eq!(
        call(&mut db, A, "approve", accept.clone(), 0),
        Err("room_full")
    );
    ok(
        &mut db,
        A,
        "update",
        json!({"roomId":r,"name":"新名字","max":3}),
    );
    ok(&mut db, A, "approve", accept.clone());
    ok(&mut db, A, "approve", accept.clone());
    assert_eq!(call(&mut db, A, "update", small, 0), Err("room_full"));
    assert_eq!(ok(&mut db, C, "join", fresh.clone())["status"], "member");
    ok(&mut db, A, "revoke", body);
    assert_eq!(call(&mut db, D, "join", fresh, 0), Err("not_found"));
    ok(&mut db, A, "remove", accept.clone());
    ok(&mut db, A, "remove", accept);
}

#[test]
fn simultaneous_claims_elect_one_host_and_reject_stale_leases() {
    let mut db = database();
    let r = room(&mut db, &[B, C]);
    let locked = Mutex::new(db);
    let start = Barrier::new(3);
    let body = json!({"roomId":r});
    let claims = std::thread::scope(|s| {
        let joins: Vec<_> = [A, B, C]
            .into_iter()
            .map(|me| {
                let work = || {
                    start.wait();
                    ok(&mut locked.lock().unwrap(), me, "claim", body.clone())
                };
                s.spawn(work)
            })
            .collect();
        joins
            .into_iter()
            .map(|h| h.join().unwrap())
            .collect::<Vec<_>>()
    });
    assert_eq!(claims.iter().filter(|r| r["hosting"] == true).count(), 1);
    assert_eq!(
        claims.iter().filter(|r| r.get("lease").is_some()).count(),
        1
    );
    let live = claims.iter().find(|r| r["hosting"] == true).unwrap();
    let host = live["hostId"].as_str().unwrap();
    let auth = json!({"roomId":r,"lease":live["lease"],"invite":URL});
    let mut db = locked.into_inner().unwrap();
    ok(&mut db, host, "publish", auth.clone());
    let repeat = ok(&mut db, host, "claim", body.clone());
    assert_eq!(repeat["hosting"], false);
    assert!(repeat.get("lease").is_none());
    assert_eq!(repeat["invite"], URL);
    let summary = ok(&mut db, A, "get", body.clone());
    assert_eq!(summary["room"]["hostId"], host);
    assert_eq!(summary["room"]["epoch"], 1);
    assert!(!summary.to_string().contains(URL));
    let takeover = call(&mut db, B, "claim", body.clone(), 60_000).unwrap();
    assert_eq!(takeover["epoch"], 2);
    assert_eq!(takeover["hosting"], true);
    for act in ["renew", "release", "publish"] {
        assert_eq!(
            call(&mut db, host, act, auth.clone(), 60_001),
            Err("lease_expired")
        );
    }
    let end = json!({"roomId":r,"lease":takeover["lease"]});
    call(&mut db, B, "release", end, 60_002).unwrap();
    let empty = call(&mut db, C, "get", body, 60_003).unwrap();
    assert!(empty["room"]["hostId"].is_null());
    assert_eq!(empty["room"]["online"], false);
}

#[test]
fn proof_is_single_use_with_current_host_device_epoch_and_member_checks() {
    let mut db = database();
    let r = room(&mut db, &[B, C]);
    let base = json!({"roomId":r});
    let lease = ok(&mut db, B, "claim", base.clone());
    let host = json!({"roomId":r,"lease":lease["lease"],"invite":URL});
    ok(&mut db, B, "publish", host.clone());
    let key = URL_SAFE_NO_PAD.encode([4u8; 65]);
    let proof_body = json!({"roomId":r,"epoch":1,"deviceKey":key});
    let mut verify = proof_body.clone();
    verify["proof"] = ok(&mut db, C, "proof", proof_body.clone())["proof"].clone();
    let mut wrong = verify.clone();
    let mut bytes = [4u8; 65];
    bytes[1] = 5;
    wrong["deviceKey"] = json!(URL_SAFE_NO_PAD.encode(bytes));
    assert_eq!(call(&mut db, B, "verify", wrong, 0), Err("invalid_proof"));
    assert_eq!(
        call(&mut db, A, "verify", verify.clone(), 0),
        Err("forbidden")
    );
    assert_eq!(
        call(&mut db, D, "proof", proof_body.clone(), 0),
        Err("forbidden")
    );
    let target = json!({"roomId":r,"userId":C,"muted":true});
    ok(&mut db, A, "mute", target.clone());
    assert_eq!(
        ok(&mut db, B, "verify", verify.clone()),
        json!({"userId":C,"muted":true})
    );
    assert_eq!(
        call(&mut db, B, "verify", verify.clone(), 0),
        Err("invalid_proof")
    );
    verify["proof"] = ok(&mut db, C, "proof", proof_body.clone())["proof"].clone();
    let invite = ok(&mut db, A, "invite", base.clone());
    ok(&mut db, A, "ban", target.clone());
    assert_eq!(
        call(&mut db, C, "join", invite.clone(), 0),
        Err("forbidden")
    );
    assert_eq!(call(&mut db, C, "claim", base.clone(), 0), Err("forbidden"));
    assert_eq!(
        call(&mut db, B, "verify", verify.clone(), 0),
        Err("invalid_proof")
    );
    assert_eq!(ok(&mut db, A, "claim", base.clone())["invite"], "");
    assert_eq!(ok(&mut db, B, "renew", host.clone())["rotateInvite"], true);
    assert_eq!(
        call(&mut db, B, "publish", host.clone(), 0),
        Err("invalid_request")
    );
    let mut rotated = host.clone();
    rotated["invite"] = json!(URL.replace("123456", "123457"));
    ok(&mut db, B, "publish", rotated);
    assert_eq!(ok(&mut db, B, "renew", host.clone())["rotateInvite"], false);
    {
        let tx = db.transaction().unwrap();
        assert_active(&tx, A, &proof_body, TIME).unwrap();
        assert_eq!(assert_active(&tx, C, &proof_body, TIME), Err("forbidden"));
        assert_eq!(
            assert_active(&tx, A, &proof_body, TIME + 60_000),
            Err("lease_expired")
        );
    }
    ok(&mut db, A, "unban", target.clone());
    assert_eq!(ok(&mut db, C, "join", invite)["status"], "pending");
    ok(&mut db, A, "approve", target);
    assert_eq!(call(&mut db, B, "verify", verify, 0), Err("invalid_proof"));
    ok(&mut db, A, "remove", json!({"roomId":r,"userId":B}));
    assert_eq!(call(&mut db, B, "renew", host, 0), Err("forbidden"));
    assert_eq!(ok(&mut db, C, "claim", base)["epoch"], 2);
    assert_eq!(
        call(&mut db, C, "proof", proof_body, 0),
        Err("lease_expired")
    );
}

#[test]
fn restart_keeps_permanent_members_not_invites_for_the_live_game() {
    let path = std::env::temp_dir().join(format!("wv-rooms-{}.sqlite", id().unwrap()));
    let mut db = init(Connection::open(&path).unwrap());
    let r = room(&mut db, &[B]);
    let body = json!({"roomId":r});
    let lease = ok(&mut db, B, "claim", body.clone());
    ok(
        &mut db,
        B,
        "publish",
        json!({"roomId":r,"lease":lease["lease"],"invite":URL}),
    );
    drop(db);
    let bytes = std::fs::read(&path).unwrap();
    assert!(
        !bytes
            .windows(URL.len())
            .any(|window| window == URL.as_bytes())
    );
    let mut db = init(Connection::open(&path).unwrap());
    let detail = ok(&mut db, A, "get", body.clone());
    assert_eq!(detail["room"]["memberCount"], 2);
    assert_eq!(detail["room"]["online"], false);
    assert_eq!(ok(&mut db, B, "claim", body.clone())["epoch"], 2);
    let tx = db.transaction().unwrap();
    delete_user(&tx, A).unwrap();
    tx.execute("DELETE FROM users WHERE id=?1", [A]).unwrap();
    assert_eq!(
        tx.query_row("SELECT count(*) FROM live_rooms", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    tx.commit().unwrap();
    assert_eq!(call(&mut db, B, "claim", body, 0), Err("forbidden"));
    drop(db);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn permanent_rooms_restrict_the_published_signal_node() {
    let allowed = |url: &str| url == "wss://node.weavora.test/ws";
    assert!(validate_publish(URL, allowed));
    assert!(!validate_publish(URL, |_| false));
    let v6 = "wss://[2001:db8::1]:9000/ws#1234567890123456789012";
    assert!(!validate_publish(v6, allowed));
    assert!(validate_publish(v6, |url| url == "wss://[2001:db8::1]:9000/ws"));
    for bad in [
        "ws://node.weavora.test/ws",
        "wss://a@node.weavora.test/ws",
        "wss://node.weavora.test/ws?redirect",
        "wss://node.weavora.test/ws/other",
        "wss://bad:65536/ws",
        "https://node.weavora.test/ws",
    ] {
        assert!(!validate_publish(
            &format!("{bad}#1234567890123456789012"),
            |_| true
        ));
    }
    let local = "ws://127.0.0.1:8765/ws#1234567890123456789012";
    assert!(validate_publish(local, |_| true));
    assert!(!validate_publish(local, allowed));
}

#[test]
fn unpublished_host_expires_and_renewing_a_live_host_does_not_extend_old_proofs() {
    let mut db = database();
    let r = room(&mut db, &[B]);
    let body = json!({"roomId":r});
    let pending = ok(&mut db, A, "claim", body.clone());
    let auth = json!({"roomId":r,"lease":pending["lease"]});
    let heartbeat = call(&mut db, A, "renew", auth, 59_000).unwrap();
    assert_eq!(heartbeat["expiresAt"], pending["expiresAt"]);
    let live = call(&mut db, B, "claim", body, 60_000).unwrap();
    assert_eq!(live["hosting"], true);
    let auth = json!({"roomId":r,"lease":live["lease"],"invite":URL});
    call(&mut db, B, "publish", auth.clone(), 60_001).unwrap();
    let mut proof =
        json!({"roomId":r,"epoch":live["epoch"],"deviceKey":URL_SAFE_NO_PAD.encode([4u8;65])});
    proof["proof"] = call(&mut db, A, "proof", proof.clone(), 60_002).unwrap()["proof"].clone();
    for at in [100_000, 140_000, 180_000] {
        let renew = call(&mut db, B, "renew", auth.clone(), at).unwrap();
        assert_eq!(renew["expiresAt"], TIME + at + 60_000);
    }
    assert_eq!(
        call(&mut db, B, "verify", proof, 180_002),
        Err("invalid_proof")
    );
}

#[test]
fn a_temporary_signaling_outage_keeps_the_game_but_hides_the_entrance() {
    let mut db = database();
    let r = room(&mut db, &[B]);
    let body = json!({"roomId":r});
    let lookup = json!({"roomId":r,"epoch":1});
    assert_eq!(
        call(&mut db, B, "claim", lookup.clone(), 0),
        Err("lease_expired")
    );
    let claim = ok(&mut db, A, "claim", body.clone());
    assert_eq!(claim["epoch"], 1);
    let publish = json!({"roomId":r,"lease":claim["lease"],"invite":URL});
    let outage = json!({"roomId":r,"lease":claim["lease"],"available":false,"connected":true});
    assert_eq!(ok(&mut db, A, "get", body.clone())["room"]["online"], false);
    ok(&mut db, A, "publish", publish.clone());
    assert_eq!(ok(&mut db, B, "claim", lookup.clone())["invite"], URL);
    call(&mut db, A, "renew", outage, 45_000).unwrap();
    let info = call(&mut db, B, "get", body.clone(), 64_000).unwrap();
    assert_eq!(info["room"]["online"], false);
    assert_eq!(info["room"]["hostId"], A);
    assert_eq!(
        call(&mut db, B, "claim", lookup.clone(), 64_001).unwrap()["invite"],
        ""
    );
    call(&mut db, A, "publish", publish, 64_002).unwrap();
    assert_eq!(
        call(&mut db, B, "claim", lookup.clone(), 64_003).unwrap()["invite"],
        URL
    );
    assert_eq!(
        call(&mut db, B, "claim", lookup, 130_000),
        Err("lease_expired")
    );
    let new = call(&mut db, B, "claim", body, 130_001).unwrap();
    assert_eq!(new["epoch"], 2);
    assert_eq!(new["hosting"], true);
}

#[test]
fn active_device_roster_excludes_revoked_login_but_keeps_its_other_device() {
    let mut db = database();
    let room = room(&mut db, &[B, C, D]);
    let base = json!({"roomId":room});
    let claim = ok(&mut db, A, "claim", base.clone());
    let host = json!({"roomId":room,"lease":claim["lease"],"invite":URL});
    ok(&mut db, A, "publish", host.clone());
    let old = authenticated(&mut db, &room, A, B, 5);
    let guest = authenticated(&mut db, &room, A, C, 6);
    db.execute(
        "INSERT INTO sessions VALUES('other',?1,?2,NULL)",
        params![B, TIME + DAY],
    )
    .unwrap();
    let mut key = [9; 65];
    key[0] = 4;
    let mut other = json!({"roomId":room,"epoch":1,"deviceKey":URL_SAFE_NO_PAD.encode(key)});
    other["proof"] =
        logged_in(&mut db, B, "other", "proof", other.clone(), 0).unwrap()["proof"].clone();
    ok(&mut db, A, "verify", other.clone());
    assert!(ok(&mut db, B, "get", base.clone()).get("devices").is_none());
    assert_eq!(call(&mut db, D, "get", guest.clone(), 0), Err("forbidden"));
    assert_eq!(call(&mut db, B, "get", other.clone(), 0), Err("forbidden"));
    let before = ok(&mut db, B, "get", old.clone());
    assert_eq!(before["devices"].as_array().unwrap().len(), 3);
    assert_eq!(
        before["devices"],
        ok(&mut db, A, "renew", host.clone())["devices"]
    );
    // Force the roster read to handle a missing session even without the
    // account service's normal deletion trigger.
    db.execute("DELETE FROM sessions WHERE id=?1", [B]).unwrap();
    let latest = ok(&mut db, A, "renew", host);
    assert_eq!(latest["members"].as_array().unwrap().len(), 4);
    assert_eq!(
        latest["devices"],
        json!([
            {"userId":B,"deviceKey":other["deviceKey"],"muted":false},
            {"userId":C,"deviceKey":guest["deviceKey"],"muted":false},
        ])
    );
    assert_eq!(ok(&mut db, C, "get", guest)["devices"], latest["devices"]);
    assert_eq!(
        logged_in(&mut db, B, "other", "get", other, 0).unwrap()["devices"],
        latest["devices"]
    );
    assert_eq!(call(&mut db, B, "get", old, 0), Err("forbidden"));
}

#[test]
fn current_session_activity_controls_peer_renewal_and_successor_authority() {
    let mut db = database();
    let room = room(&mut db, &[B, C]);
    let base = json!({"roomId":room});
    let claim = ok(&mut db, A, "claim", base.clone());
    let mut host = json!({"roomId":room,"lease":claim["lease"],"invite":URL});
    ok(&mut db, A, "publish", host.clone());
    let next = authenticated(&mut db, &room, A, B, 5);
    let guest = authenticated(&mut db, &room, A, C, 6);
    for (user, deadline) in [(B, 200), (C, 100)] {
        db.execute(
            "UPDATE sessions SET idle_until=?1 WHERE id=?2",
            params![TIME + 50, user],
        )
        .unwrap();
        db.execute(
            "INSERT INTO session_activity VALUES(?1,?2)",
            params![user, TIME + deadline],
        )
        .unwrap();
    }
    let current = call(&mut db, A, "renew", host.clone(), 90).unwrap();
    assert_eq!(current["devices"].as_array().unwrap().len(), 2);
    host["successorId"] = json!(B);
    host["deviceKey"] = next["deviceKey"].clone();
    call(&mut db, A, "release", host, 95).unwrap();
    let promoted = call(&mut db, B, "follow", next, 100).unwrap();
    assert_eq!(promoted["members"].as_array().unwrap().len(), 1);
    assert_eq!(promoted["members"][0]["userId"], B);
    assert_eq!(
        call(&mut db, C, "follow", guest.clone(), 110),
        Err("forbidden")
    );
    let body = json!({"roomId":room,"lease":promoted["lease"],"invite":URL});
    call(&mut db, B, "publish", body.clone(), 120).unwrap();
    let stale = call(&mut db, A, "get", guest, 130).unwrap();
    assert_eq!(stale["room"]["epoch"], 2);
    assert!(stale.get("devices").is_none());
    let token = json!({"roomId":room,"epoch":2});
    let tx = db.transaction().unwrap();
    assert_eq!(assert_active(&tx, A, &token, TIME + 199), Ok(()));
    assert_eq!(
        assert_active(&tx, A, &token, TIME + 200),
        Err("lease_expired")
    );
    tx.commit().unwrap();
    assert!(call(&mut db, A, "get", base, 200).unwrap()["room"]["hostId"].is_null());
    assert_eq!(call(&mut db, B, "renew", body, 201), Err("lease_expired"));
}

fn authenticated(db: &mut Connection, room: &Value, host: &str, guest: &str, n: u8) -> Value {
    let mut bytes = [n; 65];
    bytes[0] = 4;
    let request = json!({"roomId":room,"epoch":1,"deviceKey":URL_SAFE_NO_PAD.encode(bytes)});
    let mut proof = request.clone();
    proof["proof"] = ok(db, guest, "proof", request.clone())["proof"].clone();
    assert_eq!(ok(db, host, "verify", proof)["userId"], guest);
    request
}

#[test]
fn handoff_binds_account_login_and_device_without_elevating_members() {
    let mut db = database();
    let room = room(&mut db, &[B, C, D]);
    let base = json!({"roomId":room});
    let lease = ok(&mut db, A, "claim", base.clone());
    let host = json!({"roomId":room,"lease":lease["lease"],"invite":URL});
    ok(&mut db, A, "publish", host.clone());
    let follow_b = authenticated(&mut db, &room, A, B, 5);
    let follow_c = authenticated(&mut db, &room, A, C, 6);
    let unused = ok(&mut db, C, "proof", follow_c.clone());
    let mut release = json!({"roomId":room,"lease":lease["lease"],"successorId":B,"deviceKey":follow_c["deviceKey"]});
    assert_eq!(
        call(&mut db, A, "release", release.clone(), 0),
        Err("forbidden")
    );
    release["deviceKey"] = follow_b["deviceKey"].clone();
    let transfer = ok(&mut db, A, "release", release.clone());
    assert_eq!(transfer["expiresAt"], TIME + 15_000);
    assert_eq!(transfer["epoch"], 2);
    assert!(transfer.get("lease").is_none());
    assert_eq!(
        call(&mut db, A, "release", release, 0),
        Err("lease_expired")
    );
    assert_eq!(call(&mut db, A, "publish", host, 0), Err("lease_expired"));
    let info = ok(&mut db, A, "get", base.clone());
    assert_eq!(info["room"]["hostId"], B);
    assert_eq!(info["room"]["online"], false);
    assert_eq!(ok(&mut db, D, "claim", base.clone())["invite"], "");
    assert_eq!(
        call(&mut db, D, "follow", follow_b.clone(), 0),
        Err("forbidden")
    );
    assert_eq!(
        call(&mut db, B, "follow", follow_c.clone(), 0),
        Err("forbidden")
    );
    db.execute(
        "INSERT INTO sessions VALUES('second',?1,?2,NULL)",
        params![B, TIME + DAY],
    )
    .unwrap();
    assert_eq!(
        logged_in(&mut db, B, "second", "follow", follow_b.clone(), 0),
        Err("forbidden")
    );
    ok(
        &mut db,
        A,
        "mute",
        json!({"roomId":room,"userId":C,"muted":true}),
    );
    let participant = ok(&mut db, C, "follow", follow_c.clone());
    assert_eq!(participant["hosting"], false);
    assert_eq!(participant["hostKey"], follow_b["deviceKey"]);
    assert!(participant.get("lease").is_none());
    assert_eq!(
        participant["members"],
        json!([
            {"userId":B,"deviceKey":follow_b["deviceKey"],"muted":false},
            {"userId":C,"deviceKey":follow_c["deviceKey"],"muted":true}
        ])
    );
    let next = ok(&mut db, B, "follow", follow_b.clone());
    assert_eq!(next["hosting"], true);
    assert!(next.get("invite").is_none());
    assert_eq!(next["expiresAt"], TIME + 60_000);
    assert!(
        ok(&mut db, B, "follow", follow_b.clone())
            .get("lease")
            .is_none()
    );
    let auth = json!({"roomId":room,"lease":next["lease"],"invite":URL.replace("123456","234567")});
    assert_eq!(
        logged_in(&mut db, B, "second", "publish", auth.clone(), 0),
        Err("lease_expired")
    );
    ok(&mut db, B, "publish", auth.clone());
    assert_eq!(
        ok(&mut db, C, "follow", follow_c.clone())["invite"],
        auth["invite"]
    );
    let old =
        json!({"roomId":room,"epoch":2,"proof":unused["proof"],"deviceKey":follow_c["deviceKey"]});
    assert_eq!(call(&mut db, B, "verify", old, 0), Err("invalid_proof"));
    assert_eq!(
        call(&mut db, B, "invite", base.clone(), 0),
        Err("forbidden")
    );
    assert_eq!(
        ok(&mut db, B, "get", base.clone())["room"]["role"],
        "member"
    );
    let chained = json!({"roomId":room,"lease":next["lease"],"successorId":C,"deviceKey":follow_c["deviceKey"]});
    assert_eq!(ok(&mut db, B, "release", chained)["epoch"], 3);
    assert_eq!(
        call(&mut db, C, "follow", follow_c.clone(), 0),
        Err("lease_expired")
    );
    let mut follow_latest = follow_c;
    follow_latest["epoch"] = json!(2);
    let final_host = ok(&mut db, C, "follow", follow_latest);
    assert_eq!(final_host["hosting"], true);
    assert_eq!(final_host["members"].as_array().unwrap().len(), 1);
    assert_eq!(ok(&mut db, A, "get", base)["room"]["ownerId"], A);
}

#[test]
fn handoff_reservation_clears_on_timeout_ban_or_login_expiry() {
    for reason in ["timeout", "ban", "expired_login"] {
        let mut db = database();
        let room = room(&mut db, &[B, C]);
        let base = json!({"roomId":room});
        let claim = ok(&mut db, A, "claim", base.clone());
        let key = authenticated(&mut db, &room, A, B, 6);
        ok(
            &mut db,
            A,
            "release",
            json!({"roomId":room,"lease":claim["lease"],"successorId":B,"deviceKey":key["deviceKey"]}),
        );
        assert_eq!(
            call(&mut db, C, "claim", base.clone(), 1000).unwrap()["hosting"],
            false
        );
        let at = match reason {
            "timeout" => 15_000,
            "ban" => {
                call(&mut db, A, "ban", json!({"roomId":room,"userId":B}), 2000).unwrap();
                2001
            }
            _ => {
                db.execute(
                    "UPDATE sessions SET expires_at=?1 WHERE id=?2",
                    params![TIME + 2000, B],
                )
                .unwrap();
                2001
            }
        };
        let fresh = call(&mut db, C, "claim", base, at).unwrap();
        assert_eq!(fresh["hosting"], true);
        assert_eq!(fresh["epoch"], 3);
        assert!(call(&mut db, B, "follow", key, at + 1).is_err());
    }
}

#[test]
fn only_authenticated_peers_can_resume_an_expired_published_game() {
    for path in ["follow", "fresh_claim", "too_late", "unpublished"] {
        let mut db = database();
        let room = room(&mut db, &[B, C, D]);
        let base = json!({"roomId":room});
        let claim = ok(&mut db, A, "claim", base.clone());
        let auth = json!({"roomId":room,"lease":claim["lease"],"invite":URL});
        if path != "unpublished" {
            ok(&mut db, A, "publish", auth.clone());
        }
        let follow_b = authenticated(&mut db, &room, A, B, 5);
        let follow_c = authenticated(&mut db, &room, A, C, 6);
        assert_eq!(
            call(&mut db, B, "follow", follow_b.clone(), 59_999),
            Err("lease_expired")
        );
        let offline = call(&mut db, C, "get", base.clone(), 60_000).unwrap();
        assert_eq!(offline["room"]["online"], false);
        assert!(offline["room"]["hostId"].is_null());
        assert!(offline["room"]["epoch"].is_null());
        assert_eq!(
            call(&mut db, A, "renew", auth, 60_000),
            Err("lease_expired")
        );
        assert!(call(&mut db, D, "follow", follow_b.clone(), 60_000).is_err());
        assert!(logged_in(&mut db, B, "second", "follow", follow_b.clone(), 60_000).is_err());
        match path {
            "fresh_claim" => {
                let fresh = call(&mut db, D, "claim", base.clone(), 60_000).unwrap();
                assert_eq!(fresh["hosting"], true);
                assert_eq!(fresh["epoch"], 2);
                assert_eq!(
                    call(&mut db, B, "follow", follow_b, 60_001),
                    Err("lease_expired")
                );
            }
            "follow" => {
                let chosen = call(&mut db, B, "follow", follow_b, 79_999).unwrap();
                assert_eq!(chosen["hosting"], true);
                assert_eq!(chosen["epoch"], 2);
                let other = call(&mut db, C, "follow", follow_c, 80_001).unwrap();
                assert_eq!(other["hosting"], false);
                assert_eq!(other["hostId"], B);
                assert_eq!(other["invite"], "");
                assert!(other.get("lease").is_none());
                assert_eq!(
                    call(&mut db, A, "claim", base, 80_001).unwrap()["hosting"],
                    false
                );
            }
            _ => {
                let at = if path == "too_late" { 80_000 } else { 60_000 };
                assert_eq!(
                    call(&mut db, B, "follow", follow_b, at),
                    Err("lease_expired")
                );
                assert_eq!(
                    call(&mut db, C, "claim", base, at).unwrap()["hosting"],
                    true
                );
            }
        }
    }
}

#[test]
fn applicants_see_only_their_own_request_and_cannot_undo_an_approval() {
    let mut db = database();
    let id = room(&mut db, &[]);
    let base = json!({"roomId":id});
    let invite = ok(&mut db, A, "invite", base.clone());
    ok(&mut db, B, "join", invite.clone());
    let first = ok(&mut db, B, "list", json!({}));
    assert_eq!(
        first,
        json!({"rooms":[], "pending":[{"id":id,"name":"新房间","requestedAt":TIME}]})
    );
    let old = json!({"roomId":id,"requestedAt":TIME});
    assert_eq!(
        call(&mut db, B, "withdraw", base.clone(), 0),
        Err("invalid_request")
    );
    let forged = json!({"roomId":id,"requestedAt":TIME,"userId":B});
    ok(&mut db, C, "withdraw", forged.clone());
    assert_eq!(
        ok(&mut db, C, "list", forged),
        json!({"rooms":[],"pending":[]})
    );
    assert_eq!(ok(&mut db, B, "list", json!({})), first);
    assert_eq!(call(&mut db, B, "get", base.clone(), 0), Err("forbidden"));
    ok(&mut db, B, "withdraw", old.clone());
    ok(&mut db, B, "withdraw", old.clone());
    let approve = json!({"roomId":id,"userId":B});
    assert_eq!(
        call(&mut db, A, "approve", approve.clone(), 0),
        Err("forbidden")
    );
    assert_eq!(ok(&mut db, A, "get", base.clone())["pending"], json!([]));

    // Issue the next request in the same millisecond, then replay an old
    // withdrawal. A delayed action must not remove this new application.
    ok(&mut db, B, "join", invite);
    let latest = ok(&mut db, B, "list", json!({}));
    let stamp = latest["pending"][0]["requestedAt"].as_i64().unwrap();
    assert!(stamp > TIME);
    ok(&mut db, B, "withdraw", old);
    assert_eq!(ok(&mut db, B, "list", json!({})), latest);
    ok(&mut db, A, "approve", approve.clone());
    let withdraw = json!({"roomId":id,"requestedAt":stamp});
    assert_eq!(
        ok(&mut db, B, "withdraw", withdraw.clone()),
        json!({"ok":true,"status":"member"})
    );
    assert_eq!(ok(&mut db, B, "get", base)["room"]["role"], "member");
    ok(&mut db, A, "ban", approve);
    ok(&mut db, B, "withdraw", withdraw);
    assert_eq!(
        ok(&mut db, A, "get", json!({"roomId":id}))["banned"][0]["id"],
        B
    );
}

#[test]
fn withdrawing_at_the_application_limit_frees_a_slot_without_expiring_other_requests() {
    let mut db = database();
    let one = room(&mut db, &[]);
    let two = room(&mut db, &[]);
    let first = ok(&mut db, A, "invite", json!({"roomId":one}));
    let second = ok(&mut db, A, "invite", json!({"roomId":two}));
    // A large backlog of unanswered applications, older than their invites.
    db.execute_batch(
        "WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<255)
         INSERT INTO users SELECT printf('%032x',i),'Owner',printf('%d@example.test',i) FROM ids;
         INSERT INTO rooms(id,owner_id,name,capacity,updated)
           SELECT id,id,'Room',12,1 FROM users WHERE name='Owner';
         INSERT INTO room_members(room_id,user_id,status,joined)
           SELECT id,id,'member',1 FROM users WHERE name='Owner';",
    )
    .unwrap();
    db.execute(
        "INSERT INTO room_members(room_id,user_id,status,joined)
        SELECT id,?1,'pending',2 FROM users WHERE name='Owner'",
        [B],
    )
    .unwrap();
    ok(&mut db, B, "join", first);
    assert_eq!(call(&mut db, B, "join", second.clone(), 0), Err("busy"));
    let pending = ok(&mut db, B, "list", json!({}))["pending"].clone();
    assert_eq!(pending.as_array().unwrap().len(), 256);
    assert_eq!(pending[0]["id"], one);
    ok(
        &mut db,
        B,
        "withdraw",
        json!({"roomId":one,"requestedAt":pending[0]["requestedAt"]}),
    );
    assert_eq!(ok(&mut db, B, "join", second)["status"], "pending");
    let later = call(&mut db, B, "list", json!({}), 2 * DAY).unwrap();
    assert_eq!(later["pending"].as_array().unwrap().len(), 256);
    assert_eq!(later["pending"][0]["id"], two);
}
