use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use std::sync::{Barrier, Mutex};

const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const C: &str = "cccccccccccccccccccccccccccccccc";
const D: &str = "dddddddddddddddddddddddddddddddd";
const URL: &str = "wss://node.weavora.test/ws#1234567890123456789012";
const TIME: i64 = 1_850_000_000_000;

fn init(mut db: Connection) -> Connection {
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
    crate::account::player_id::schema(&mut db).unwrap();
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
        assert_eq!(
            ok(db, me, "join", invite.clone()),
            json!({"ok":true,"roomId":room,"status":"member"})
        );
    }
    room
}

fn legacy_request(db: &Connection, room: &Value, user: &str, stamp: i64) {
    db.execute(
        "INSERT INTO room_members(room_id,user_id,status,joined) VALUES(?1,?2,'pending',?3)",
        params![room.as_str().unwrap(), user, stamp],
    )
    .unwrap();
}

#[test]
fn preview_requires_a_valid_invitation_and_never_applies() {
    let mut db = database();
    let r = ok(
        &mut db,
        A,
        "create",
        json!({"name":"小队","badge":"1:2","notice":"内部公告"}),
    )["room"]["id"]
        .clone();
    let base = json!({"roomId":r});
    let first = ok(&mut db, A, "invite", base.clone());
    let expected = json!({"name":"小队","badge":"1:2"});
    assert_eq!(ok(&mut db, B, "preview", first.clone()), expected);
    assert_eq!(ok(&mut db, B, "list", json!({}))["pending"], json!([]));
    assert_eq!(ok(&mut db, A, "hall", base.clone())["pendingCount"], 0);
    let fresh = ok(&mut db, A, "invite", base.clone());
    assert_eq!(call(&mut db, B, "preview", first, 0), Err("not_found"));
    ok(&mut db, B, "join", fresh.clone());
    assert_eq!(ok(&mut db, A, "hall", base.clone())["pendingCount"], 0);
    let target = json!({"roomId":r,"userId":B});
    assert!(
        ok(&mut db, B, "hall", base.clone())
            .get("pendingCount")
            .is_none()
    );
    ok(
        &mut db,
        A,
        "role",
        json!({"roomId":r,"userId":B,"role":"admin"}),
    );
    let delegated = ok(&mut db, B, "invite", base.clone());
    assert_eq!(ok(&mut db, C, "preview", delegated.clone()), expected);
    ok(
        &mut db,
        A,
        "role",
        json!({"roomId":r,"userId":B,"role":"member"}),
    );
    assert_eq!(call(&mut db, C, "preview", delegated, 0), Err("not_found"));
    ok(&mut db, A, "ban", target);
    assert_eq!(
        call(&mut db, B, "preview", fresh.clone(), 0),
        Err("forbidden")
    );
    assert_eq!(call(&mut db, C, "preview", fresh, DAY), Err("not_found"));
}

#[test]
fn an_invite_loses_authority_when_its_issuer_leaves_or_ownership_changes() {
    for change in ["leave", "transfer", "revoke", "dissolve"] {
        let mut db = database();
        let squad = room(&mut db, &[B]);
        let base = json!({"roomId":squad});
        let target = json!({"roomId":squad,"userId":B,"role":"admin"});
        assert_eq!(
            call(&mut db, B, "invite", base.clone(), 0),
            Err("forbidden")
        );
        ok(&mut db, A, "role", target.clone());
        let code = ok(&mut db, B, "invite", base.clone());
        let owner_code = ok(&mut db, A, "invite", base.clone());
        ok(&mut db, C, "preview", code.clone());
        ok(
            &mut db,
            if change == "leave" { B } else { A },
            change,
            target,
        );
        assert_eq!(call(&mut db, C, "join", code, 0), Err("not_found"));
        assert_eq!(
            ok(&mut db, C, "list", json!({})),
            json!({"rooms":[],"pending":[]})
        );
        if change == "leave" {
            // The departing admin's capability is gone, but the owner's is valid.
            assert_eq!(ok(&mut db, C, "join", owner_code)["status"], "member");
        } else {
            assert_eq!(call(&mut db, C, "join", owner_code, 0), Err("not_found"));
        }
    }
}

#[test]
fn invitation_replays_cannot_change_a_role_a_mute_or_the_roster_version() {
    let mut db = database();
    let squad = room(&mut db, &[B, C]);
    let base = json!({"roomId":squad});
    ok(
        &mut db,
        A,
        "role",
        json!({"roomId":squad,"userId":B,"role":"admin"}),
    );
    ok(
        &mut db,
        A,
        "mute",
        json!({"roomId":squad,"userId":C,"muted":true}),
    );
    let before = ok(&mut db, A, "get", base.clone());
    let code = ok(&mut db, B, "invite", base.clone());
    for member in [A, B, C] {
        assert_eq!(
            ok(&mut db, member, "join", code.clone())["status"],
            "member"
        );
    }
    assert_eq!(ok(&mut db, A, "get", base), before);
}

#[test]
fn hall_unread_is_per_squad_reader_and_instance_and_only_advances_to_seen_messages() {
    let mut db = database();
    let a = room(&mut db, &[B, C]);
    let b = room(&mut db, &[B, C]);
    let post = |room: &Value, nonce: &str| json!({"roomId":room,"nonce":nonce,"text":"测试"});
    let unread = |db: &mut Connection, me: &str, r: &Value| {
        ok(db, me, "get", json!({"roomId":r}))["room"]["hallUnread"].clone()
    };
    let feed = ok(&mut db, A, "hall", post(&a, A));
    let seen = json!({"roomId":a,"instance":feed["instance"],"seq":feed["posts"][0]["seq"]});
    assert_eq!(unread(&mut db, A, &a), false);
    assert_eq!(unread(&mut db, B, &a), true);
    assert_eq!(unread(&mut db, B, &b), false);
    assert_eq!(call(&mut db, D, "read", seen.clone(), 0), Err("forbidden"));
    let foreign = ok(&mut db, A, "hall", post(&b, B));
    for (instance, seq) in [
        (json!(B), seen["seq"].clone()),
        (seen["instance"].clone(), foreign["posts"][0]["seq"].clone()),
        (seen["instance"].clone(), json!(99999)),
    ] {
        ok(
            &mut db,
            B,
            "read",
            json!({"roomId":a,"instance":instance,"seq":seq}),
        );
        assert_eq!(unread(&mut db, B, &a), true);
    }
    let later = ok(&mut db, A, "hall", post(&a, C));
    ok(&mut db, B, "read", seen.clone());
    assert_eq!(unread(&mut db, B, &a), true);
    ok(
        &mut db,
        B,
        "read",
        json!({"roomId":a,"instance":feed["instance"],"seq":later["posts"][1]["seq"]}),
    );
    ok(&mut db, B, "read", seen);
    assert_eq!(unread(&mut db, B, &a), false);
    assert_eq!(unread(&mut db, C, &a), true);
    assert_eq!(unread(&mut db, B, &b), true);
    let list = call(&mut db, C, "list", json!({}), 3_600_001).unwrap();
    assert!(
        list["rooms"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["hallUnread"] == false)
    );
    ok(&mut db, A, "ban", json!({"roomId":a,"userId":B}));
    assert_eq!(
        db.query_row("SELECT count(*) FROM hall_reads", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn roster_order_survives_clock_rollback_and_same_tick_writes() {
    let mut db = database();
    let r = room(&mut db, &[]);
    let body = json!({"roomId":r,"userId":B,"name":"联机","max":4});
    let invite = ok(&mut db, A, "invite", body.clone());
    for (step, action) in ["claim", "join", "update"].into_iter().enumerate() {
        if action == "join" {
            call(&mut db, B, action, invite.clone(), -400).unwrap();
        } else {
            call(&mut db, A, action, body.clone(), -400).unwrap();
        }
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
    let joined = ok(&mut db, D, "join", code.clone());
    assert_eq!(joined["status"], "member");
    assert_eq!(ok(&mut db, D, "join", code.clone()), joined);
    let info = ok(&mut db, B, "get", action.clone());
    assert_eq!(info["room"]["pendingCount"], 0);
    assert_eq!(info["room"]["memberCount"], 4);
    assert_eq!(info["pending"], json!([]));
    assert!(info["members"][0].get("email").is_none());
    let member = ok(&mut db, C, "get", action.clone());
    assert_eq!(member["pending"], json!([]));
    assert!(member["room"].get("pendingCount").is_none());
    assert_eq!(
        ok(&mut db, D, "get", action.clone())["room"]["role"],
        "member"
    );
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
    ok(&mut db, B, "remove", json!({"roomId":r,"userId":D}));
    assert_eq!(call(&mut db, D, "get", action.clone(), 0), Err("forbidden"));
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
fn direct_join_respects_capacity_and_invites_expire_or_rotate() {
    let mut db = database();
    for bad in [
        json!({"name":" "}),
        json!({"name":"A","max":81}),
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
    assert_eq!(call(&mut db, C, "join", fresh.clone(), 0), Err("room_full"));
    assert_eq!(
        ok(&mut db, C, "list", json!({})),
        json!({"rooms":[],"pending":[]})
    );
    assert_eq!(ok(&mut db, B, "join", fresh.clone())["status"], "member");
    legacy_request(&db, &r, C, TIME);
    assert_eq!(call(&mut db, C, "join", fresh.clone(), 0), Err("room_full"));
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
    assert_eq!(ok(&mut db, C, "join", fresh.clone())["status"], "member");
    assert_eq!(ok(&mut db, A, "get", body.clone())["pending"], json!([]));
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
    assert_eq!(ok(&mut db, C, "join", invite)["status"], "member");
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
fn ordinary_and_activity_rooms_issue_the_same_exclusive_lease_and_follow_shapes() {
    for kind in [None, Some("voice"), Some("game")] {
        let mut db = database();
        let parent = room(&mut db, &[B, C]);
        let (room, claim) = if let Some(kind) = kind {
            let open = ok(
                &mut db,
                A,
                "open",
                json!({"roomId":parent,"kind":kind,"name":"练习","max":4}),
            );
            assert_eq!(open, json!({"id":open["id"],"claim":open["claim"]}));
            (open["id"].clone(), open["claim"].clone())
        } else {
            let claim = ok(&mut db, A, "claim", json!({"roomId":parent}));
            (parent, claim)
        };
        let lease = identifier(&claim, "lease").unwrap();
        assert_eq!(
            claim,
            json!({"hosting":true,"epoch":1,"hostId":A,"lease":lease,"expiresAt":TIME+60_000})
        );
        let publish = json!({"roomId":room,"lease":lease,"invite":URL});
        assert_eq!(
            ok(&mut db, A, "publish", publish.clone()),
            json!({"epoch":1,"expiresAt":TIME+60_000})
        );
        for viewer in [A, B] {
            assert_eq!(
                ok(&mut db, viewer, "claim", json!({"roomId":room,"epoch":1})),
                json!({"hosting":false,"epoch":1,"hostId":A,"invite":URL,"expiresAt":TIME+60_000})
            );
        }
        let b = authenticated(&mut db, &room, A, B, 5);
        let c = authenticated(&mut db, &room, A, C, 6);
        let release =
            json!({"roomId":room,"lease":lease,"successorId":B,"deviceKey":b["deviceKey"]});
        assert_eq!(
            call(&mut db, A, "release", release, 100).unwrap(),
            json!({"ok":true,"epoch":2,"expiresAt":TIME+15_100})
        );
        assert_eq!(
            call(&mut db, A, "publish", publish, 101),
            Err("lease_expired")
        );
        assert_eq!(call(&mut db, B, "follow", c.clone(), 102), Err("forbidden"));
        let next = call(&mut db, B, "follow", b.clone(), 103).unwrap();
        let replacement = identifier(&next, "lease").unwrap();
        assert_ne!(lease, replacement);
        let peers = json!([
            {"userId":B,"deviceKey":b["deviceKey"],"muted":false},
            {"userId":C,"deviceKey":c["deviceKey"],"muted":false}
        ]);
        assert_eq!(
            next,
            json!({"hosting":true,"epoch":2,"hostId":B,"lease":replacement,
                   "expiresAt":TIME+60_103,"hostKey":b["deviceKey"],"members":peers})
        );
        for (viewer, body) in [(B, b.clone()), (C, c)] {
            assert_eq!(
                call(&mut db, viewer, "follow", body, 104).unwrap(),
                json!({"hosting":false,"epoch":2,"hostId":B,"invite":"",
                       "expiresAt":TIME+60_103,"hostKey":b["deviceKey"],"members":peers})
            );
        }
    }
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
fn existing_applicants_see_only_their_own_request_and_cannot_undo_an_approval() {
    let mut db = database();
    let id = room(&mut db, &[]);
    let base = json!({"roomId":id});
    legacy_request(&db, &id, B, TIME);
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

    // An earlier pending request survives an unrelated delayed withdrawal.
    legacy_request(&db, &id, B, TIME + 1);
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
    legacy_request(&db, &one, B, TIME);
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
    assert_eq!(ok(&mut db, B, "join", second)["status"], "member");
    let later = call(&mut db, B, "list", json!({}), 2 * DAY).unwrap();
    assert_eq!(later["pending"].as_array().unwrap().len(), 255);
    assert_eq!(later["rooms"][0]["id"], two);
}

#[test]
fn room_notice_and_theme_require_owner_and_one_valid_gift() {
    let mut db = database();
    let r = room(&mut db, &[B]);
    let other = room(&mut db, &[]);
    let code = "abcdef0123456789abcdef0123456789";
    let gift = json!({"roomId":r,"code":code});
    let mut data =
        json!({"roomId":r,"name":"彩虹","max":5,"notice":"  周五开黑  ","theme":"aurora"});
    assert_eq!(
        call(&mut db, A, "update", data.clone(), 0),
        Err("forbidden")
    );
    assert_eq!(
        ok(&mut db, B, "get", json!({"roomId":r}))["room"]["notice"],
        ""
    );
    let add = |db: &Connection, expires: i64| {
        db.execute(
            "INSERT OR REPLACE INTO room_gifts VALUES(?,?)",
            params![digest(code), expires],
        )
        .unwrap()
    };
    add(&db, TIME);
    assert_eq!(
        call(&mut db, A, "redeem", gift.clone(), 0),
        Err("invalid_gift")
    );
    add(&db, TIME + DAY);
    assert_eq!(
        call(&mut db, B, "redeem", gift.clone(), 0),
        Err("forbidden")
    );
    ok(&mut db, A, "redeem", gift.clone());
    let next = json!({"roomId":other,"code":code});
    assert_eq!(
        call(&mut db, A, "redeem", next.clone(), 0),
        Err("invalid_gift")
    );
    add(&db, TIME + DAY);
    assert_eq!(call(&mut db, A, "redeem", gift, 0), Err("already_unlocked"));
    ok(&mut db, A, "redeem", next);
    assert_eq!(
        call(&mut db, B, "update", data.clone(), 0),
        Err("forbidden")
    );
    ok(&mut db, A, "update", data.clone());
    let view = ok(&mut db, B, "list", json!({}))["rooms"][0].clone();
    assert_eq!(view["notice"], "周五开黑");
    assert_eq!(view["theme"], "aurora");
    for invalid in [json!("a".repeat(101)), json!("a\nb"), json!({})] {
        data["notice"] = invalid;
        assert_eq!(
            call(&mut db, A, "update", data.clone(), 0),
            Err("invalid_request")
        );
    }
    ok(&mut db, A, "dissolve", json!({"roomId":r}));
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM room_style WHERE room_id=?",
            [r.as_str().unwrap()],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
}

#[test]
fn squads_isolate_messages_and_live_rooms() {
    let mut db = database();
    let r = room(&mut db, &[B, C]);
    let update = json!({"roomId":r,"name":"Squad","max":80,"badge":"71:5"});
    let squad = ok(&mut db, A, "update", update);
    assert_eq!(squad["room"]["max"], 80);
    assert_eq!(squad["room"]["badge"], "71:5");
    let body = json!({"roomId":r,"nonce":A,"text":" hi "});
    assert_eq!(call(&mut db, D, "hall", body.clone(), 0), Err("forbidden"));
    ok(&mut db, B, "hall", body.clone());
    let feed = ok(&mut db, B, "hall", body.clone());
    assert_eq!(feed["posts"].as_array().unwrap().len(), 1);
    assert_eq!(feed["posts"][0]["text"], "hi");
    let read = json!({"roomId":r,"after":feed["first"],"instance":feed["instance"]});
    let delta = ok(&mut db, C, "hall", read.clone());
    assert_eq!(delta["reset"], false);
    assert_eq!(delta["posts"], json!([]));
    let open = json!({"roomId":r,"kind":"voice","name":"Voice","max":8});
    let v = ok(&mut db, B, "open", open.clone());
    let g = ok(
        &mut db,
        A,
        "open",
        json!({"roomId":r,"kind":"game","name":"Game","max":4}),
    );
    let vr = json!({"roomId":v["id"]});
    assert_eq!(ok(&mut db, C, "get", vr.clone())["room"]["parentId"], r);
    assert_eq!(call(&mut db, D, "claim", vr.clone(), 0), Err("forbidden"));
    assert_eq!(ok(&mut db, C, "claim", vr.clone())["hostId"], B);
    assert_eq!(
        ok(&mut db, C, "hall", read.clone())["activities"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    ok(
        &mut db,
        A,
        "mute",
        json!({"roomId":r,"userId":B,"muted":true}),
    );
    assert_eq!(call(&mut db, B, "hall", body, 0), Err("forbidden"));
    assert!(call(&mut db, B, "open", open, 0).is_err());
    ok(&mut db, A, "remove", json!({"roomId":r,"userId":B}));
    assert_eq!(call(&mut db, B, "get", vr, 0), Err("forbidden"));
    let left = ok(&mut db, C, "hall", read.clone());
    assert_eq!(left["activities"].as_array().unwrap().len(), 1);
    ok(
        &mut db,
        A,
        "release",
        json!({"roomId":g["id"],"lease":g["claim"]["lease"]}),
    );
    let empty = call(&mut db, C, "hall", read, 3600001).unwrap();
    assert_eq!(empty["activities"], json!([]));
    assert_eq!(empty["first"], Value::Null);
}

#[test]
fn squad_activity_survives_a_handoff_without_advertising_a_joinable_room() {
    for kind in ["game", "voice"] {
        for timeout in [false, true] {
            let mut db = database();
            let squad = room(&mut db, &[B, C]);
            let parent = json!({"roomId":squad});
            let opened = ok(
                &mut db,
                A,
                "open",
                json!({"roomId":squad,"kind":kind,"name":"练习","max":4}),
            );
            let child = &opened["id"];
            let active = |db: &mut Connection, at| {
                call(db, C, "list", json!({}), at).unwrap()["rooms"][0]["online"].clone()
            };
            assert_eq!(active(&mut db, 0), false);
            let mut host = json!({"roomId":child,"lease":opened["claim"]["lease"],"invite":URL});
            ok(&mut db, A, "publish", host.clone());
            assert_eq!(active(&mut db, 0), true);
            let guest = authenticated(&mut db, child, A, B, 5);
            // A second guest may leave just before the handoff. The new
            // host's publication supersedes the departing host's estimate.
            let old_count = if kind == "game" { 2 } else { 3 };
            ok(
                &mut db,
                A,
                "renew",
                json!({"roomId":child, "lease":host["lease"], "count":old_count, "connected":true}),
            );
            assert_eq!(
                ok(&mut db, C, "hall", parent.clone())["activities"][0]["count"],
                old_count
            );
            host["successorId"] = json!(B);
            host["deviceKey"] = guest["deviceKey"].clone();
            ok(&mut db, A, "release", host);
            assert_eq!(active(&mut db, 0), true);
            let waiting = ok(&mut db, C, "hall", parent.clone());
            assert_eq!(waiting["activities"][0]["ready"], false);
            assert_eq!(waiting["activities"][0]["count"], old_count - 1);
            assert_eq!(
                ok(&mut db, C, "get", json!({"roomId":child}))["room"]["online"],
                false
            );
            if timeout {
                assert_eq!(active(&mut db, 14_999), true);
                assert_eq!(active(&mut db, 15_000), false);
                assert_eq!(
                    call(&mut db, C, "hall", parent, 15_001).unwrap()["activities"],
                    json!([])
                );
                continue;
            }
            let next = ok(&mut db, B, "follow", guest);
            assert_eq!(active(&mut db, 0), true);
            let token = json!({"roomId":child,"lease":next["lease"],"invite":URL,"count":1});
            ok(&mut db, B, "publish", token.clone());
            let resumed = ok(&mut db, C, "hall", parent);
            assert_eq!(resumed["activities"][0]["ready"], true);
            assert_eq!(resumed["activities"][0]["count"], 1);
            ok(
                &mut db,
                B,
                "renew",
                json!({"roomId":child,"lease":next["lease"],"available":false,"connected":true}),
            );
            assert_eq!(active(&mut db, 0), true);
            ok(&mut db, B, "release", token);
            assert_eq!(active(&mut db, 0), false);
        }
    }
}

#[test]
fn cold_hall_reads_are_small_but_live_cursors_do_not_skip_bursts() {
    let mut db = database();
    let r = room(&mut db, &[B]);
    let msg = |n| json!({"roomId":r,"text":"message","nonce":format!("{n:032x}")});
    let initial = ok(&mut db, A, "hall", msg(0));
    for n in 1..=11 {
        ok(&mut db, A, "hall", msg(n));
    }
    assert_eq!(call(&mut db, A, "hall", msg(12), 0), Err("busy"));
    ok(&mut db, A, "hall", msg(11));
    let cold = ok(&mut db, B, "hall", json!({"roomId":r}));
    assert_eq!(cold["posts"].as_array().unwrap().len(), 10);
    let live = ok(
        &mut db,
        B,
        "hall",
        json!({"roomId":r,"instance":initial["instance"],"after":initial["first"]}),
    );
    assert_eq!(live["posts"].as_array().unwrap().len(), 11);
    assert_eq!(live["posts"][0]["seq"], 2);
    let update = json!({"roomId":r,"name":"Squad","max":80,"badge":"72:5"});
    assert_eq!(
        call(&mut db, A, "update", update, 0),
        Err("invalid_request")
    );
    assert_eq!(
        call(
            &mut db,
            A,
            "open",
            json!({"roomId":r,"kind":"voice","name":"Squad","max":80}),
            0
        ),
        Err("invalid_request")
    );
}

#[test]
fn hall_files_require_complete_upload_and_current_membership() {
    let mut db = database();
    let r = room(&mut db, &[B, C]);
    let other = room(&mut db, &[B]);
    let meta = json!({"roomId":r,"size":3,"name":"map.bin","sha256":"a".repeat(64)});
    let key = ok(&mut db, B, "prepare", meta.clone())["id"].clone();
    let mut chunk = json!({"roomId":r,"attachmentId":key,"offset":0,"data":"AAEC"});
    let post = json!({"roomId":r,"attachmentId":key,"nonce":B,"text":""});
    assert!(call(&mut db, B, "hall", post.clone(), 0).is_err());
    assert!(call(&mut db, C, "upload", chunk.clone(), 0).is_err());
    ok(&mut db, B, "upload", chunk.clone());
    ok(&mut db, B, "upload", chunk.clone());
    let mut changed = chunk.clone();
    changed["data"] = json!("AwIB");
    assert_eq!(
        call(&mut db, B, "upload", changed, 0),
        Err("attachment_gone")
    );
    assert!(call(&mut db, C, "upload", chunk.clone(), 0).is_err());
    assert!(call(&mut db, C, "download", chunk.clone(), 0).is_err());
    assert!(call(&mut db, A, "hall", post.clone(), 0).is_err());
    let response = ok(&mut db, B, "hall", post.clone());
    assert_eq!(response["posts"][0]["attachment"]["id"], key);
    assert_eq!(response["posts"][0]["attachment"]["sha256"], meta["sha256"]);
    assert!(call(&mut db, B, "upload", chunk.clone(), 0).is_err());
    ok(&mut db, B, "discard", chunk.clone());
    assert_eq!(
        ok(&mut db, B, "hall", post.clone())["posts"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(ok(&mut db, C, "download", chunk.clone())["data"], "AAEC");
    chunk["roomId"] = other;
    assert!(call(&mut db, A, "download", chunk.clone(), 0).is_err());
    chunk["roomId"] = r.clone();
    ok(&mut db, A, "remove", json!({"roomId":r,"userId":C}));
    assert_eq!(
        call(&mut db, C, "download", chunk.clone(), 0),
        Err("forbidden")
    );
    ok(
        &mut db,
        A,
        "mute",
        json!({"roomId":r,"userId":B,"muted":true}),
    );
    assert_eq!(call(&mut db, B, "prepare", meta, 0), Err("forbidden"));
    assert_eq!(
        call(&mut db, A, "download", chunk, 3600000),
        Err("attachment_gone")
    );
    call(&mut db, A, "hall", json!({"roomId":r}), 3600000).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM media_parts", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn hall_staging_checks_blocks_limits_and_cancellation() {
    use base64::engine::general_purpose::STANDARD;
    let mut db = database();
    let r = room(&mut db, &[B, C]);
    let mut meta = json!({"roomId":r,"size":22529,"name":"map.bin","sha256":"a".repeat(64)});
    for (field, value) in [
        ("size", json!(0)),
        ("size", json!(5 * 1024 * 1024 + 1)),
        ("thumb", json!("https://example.invalid/preview")),
        ("sha256", json!("not-a-hash")),
    ] {
        let mut invalid = meta.clone();
        invalid[field] = value;
        assert_eq!(
            call(&mut db, B, "prepare", invalid, 0),
            Err("invalid_request")
        );
    }
    let key = ok(&mut db, B, "prepare", meta.clone())["id"].clone();
    let part =
        json!({"roomId":r,"attachmentId":key,"offset":0,"data":STANDARD.encode([137;22528])});
    let tail = json!({"roomId":r,"attachmentId":key,"offset":22528,"data":"AQ=="});
    assert!(call(&mut db, B, "upload", tail.clone(), 0).is_err());
    ok(&mut db, B, "upload", part.clone());
    ok(&mut db, C, "discard", part.clone());
    ok(&mut db, B, "upload", tail);
    ok(&mut db, B, "discard", part.clone());
    assert!(call(&mut db, B, "upload", part, 0).is_err());
    assert_eq!(
        db.query_row("SELECT count(*) FROM media_parts", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    meta["size"] = json!(5 * 1024 * 1024);
    for _ in 0..3 {
        ok(&mut db, B, "prepare", meta.clone());
    }
    assert_eq!(
        call(&mut db, B, "prepare", meta.clone(), 0),
        Err("attachment_full")
    );
    ok(&mut db, C, "prepare", meta.clone());
    assert!(call(&mut db, B, "prepare", meta, 300_000).is_ok());
    let persistent: i64 = db.query_row(
        "SELECT count(*) FROM main.sqlite_schema WHERE name IN ('media','media_parts','hall_posts')",
        [], |r| r.get(0),
    ).unwrap();
    assert_eq!(persistent, 0);
}

#[test]
fn full_activity_offers_retry_only_to_the_verified_guest_login() {
    let mut db = database();
    let squad = room(&mut db, &[B, C]);
    let parent = json!({"roomId":squad});
    let entry = ok(
        &mut db,
        A,
        "open",
        json!({"roomId":squad,"kind":"voice","name":"练习","max":2}),
    );
    let room = &entry["id"];
    let lease = &entry["claim"]["lease"];
    ok(
        &mut db,
        A,
        "publish",
        json!({"roomId":room,"lease":lease,"invite":URL,"count":2}),
    );
    let list = |db: &mut Connection, user, login| {
        logged_in(db, user, login, "hall", parent.clone(), 0).unwrap()["activities"][0].clone()
    };
    let ordinary = list(&mut db, B, B);
    assert_eq!(ordinary["count"], 2);
    assert!(ordinary.get("canRetry").is_none());
    let guest = authenticated(&mut db, room, A, B, 5);
    assert_eq!(list(&mut db, B, B), ordinary);
    ok(
        &mut db,
        A,
        "renew",
        json!({"roomId":room,"lease":lease,"count":2,"occupied":[guest["deviceKey"]]}),
    );
    let mut expected = ordinary.clone();
    expected["canRetry"] = json!(true);
    assert_eq!(list(&mut db, B, B), expected);
    // In-place reconnection repeats admission without a roster change.
    authenticated(&mut db, room, A, B, 5);
    assert_eq!(list(&mut db, B, B), expected);
    db.execute(
        "INSERT INTO sessions VALUES('second',?1,?2,NULL)",
        params![B, TIME + DAY],
    )
    .unwrap();
    assert_eq!(list(&mut db, B, "second"), ordinary);
    assert_eq!(list(&mut db, C, C), ordinary);
    assert_eq!(list(&mut db, A, A), ordinary);
    let substitute = authenticated(&mut db, room, A, C, 6);
    ok(
        &mut db,
        A,
        "renew",
        json!({"roomId":room,"lease":lease,"count":2,"occupied":[substitute["deviceKey"]]}),
    );
    assert_eq!(list(&mut db, B, B), ordinary);
    assert_eq!(list(&mut db, C, C), expected);
    ok(
        &mut db,
        A,
        "renew",
        json!({"roomId":room,"lease":lease,"available":false,"connected":true}),
    );
    assert!(list(&mut db, C, C).get("canRetry").is_none());
}
