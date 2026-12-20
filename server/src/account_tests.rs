use super::*;
const NOW: i64 = 1_800_000_000_000;
const MAIL: &str = "example@weavora.test";
const PASSWORD: &str = " 朋友🎮一起组队 ";

fn request(state: &mut State, action: &str, token: &str, body: Value, at: i64) -> Api<Value> {
    match state.dispatch(
        &format!("/v1/account/{action}"),
        token,
        &body,
        "127.0.0.1".parse().unwrap(),
        at,
    )? {
        Reply::Json(v) => Ok(v),
        Reply::Email(delivery) => {
            let code = delivery.code;
            assert!(code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit()));
            state
                .codes
                .delivered(delivery.email, delivery.purpose, digest(&code))?;
            Ok(json!(code))
        }
    }
}

fn issue(state: &mut State, purpose: &str, token: &str, address: &str, at: i64) -> Value {
    request(
        state,
        "code",
        token,
        json!({"email":address,"purpose":purpose}),
        at,
    )
    .unwrap()
}

fn signin(state: &mut State, action: &str, at: i64, remember: Option<bool>) -> Value {
    let mut body = json!({"email":MAIL,"password":PASSWORD,"device":"Desktop"});
    if action == "register" {
        body["code"] = issue(state, action, "", MAIL, at);
        body["name"] = json!("玩家");
    }
    if let Some(value) = remember {
        body["remember"] = json!(value);
    }
    request(state, action, "", body, at).unwrap()
}

#[test]
fn socket_tickets_are_single_use_scoped_short_lived_and_revocable() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let login = signin(&mut state, "register", NOW, Some(false));
    let token = login["token"].as_str().unwrap();
    let body = json!({"service":"room"});
    assert_eq!(
        request(&mut state, "ticket", "", body.clone(), NOW),
        Err(AUTH)
    );
    let ticket = |s: &mut State| {
        digest(
            request(s, "ticket", token, body.clone(), NOW).unwrap()["ticket"]
                .as_str()
                .unwrap(),
        )
    };
    let first = ticket(&mut state);
    assert!(state.redeem(first, true, NOW).is_none());
    let (id, player) = state.redeem(first, false, NOW).unwrap();
    assert_eq!(player, login["user"]["id"]);
    assert!(state.redeem(first, false, NOW).is_none());
    let stale = ticket(&mut state);
    assert!(state.redeem(stale, false, NOW + 20_000).is_none());
    assert!(state.active(&id, NOW + IDLE).is_none());
    let pending = ticket(&mut state);
    request(&mut state, "logout", token, json!({}), NOW + 1).unwrap();
    assert!(state.redeem(pending, false, NOW + 2).is_none());
    assert!(state.active(&id, NOW + 2).is_none());
}

#[test]
fn registration_and_recovery_require_one_code_for_the_correct_purpose() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let old = json!({"email":MAIL,"purpose":"login"});
    assert_eq!(request(&mut state, "code", "", old, NOW), Err(BAD));
    let reset = issue(&mut state, "reset", "", MAIL, NOW);
    let mut body = json!({"email":MAIL,"password":PASSWORD,"code":reset});
    assert_eq!(
        request(&mut state, "register", "", body.clone(), NOW),
        Err(WRONG)
    );
    assert_eq!(
        request(&mut state, "reset", "", body.clone(), NOW),
        Err("not_found")
    );

    let at = NOW + MINUTE;
    let stale = issue(&mut state, "reset", "", MAIL, at);
    body["code"] = issue(&mut state, "register", "", MAIL, at);
    assert_eq!(request(&mut state, "login", "", body.clone(), at), Err(BAD));
    let first = request(&mut state, "register", "", body.clone(), at).unwrap();
    assert_eq!(
        request(&mut state, "register", "", body.clone(), at),
        Err(WRONG)
    );
    body["code"] = stale;
    assert_eq!(
        request(&mut state, "reset", "", body.clone(), at),
        Err(WRONG)
    );

    let later = at + MINUTE;
    body["code"] = issue(&mut state, "register", "", MAIL, later);
    body["password"] = json!("different password");
    assert_eq!(
        request(&mut state, "reset", "", body.clone(), later),
        Err(WRONG)
    );
    assert_eq!(
        request(&mut state, "register", "", body, later),
        Err("email_taken")
    );
    let second = signin(&mut state, "login", later, Some(true));
    assert_eq!(first["user"], second["user"]);
}

#[test]
fn password_reset_replaces_credentials_and_revokes_all_other_sessions() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let one = signin(&mut state, "register", NOW, Some(true));
    let two = signin(&mut state, "login", NOW, Some(false));
    // Let a successful verification of the old password race with the reset.
    let old = json!({"email":MAIL,"password":PASSWORD});
    let Work::Password(attempt) = state
        .begin(
            "/v1/account/login",
            "",
            &old,
            "127.0.0.1".parse().unwrap(),
            NOW,
        )
        .unwrap()
    else {
        panic!("password login must run outside the account lock")
    };
    let in_flight = attempt.compute().unwrap();

    let code = issue(&mut state, "reset", "", MAIL, NOW);
    let password = "🔐".repeat(128);
    let body = json!({"email":MAIL,"code":code,"password":password,"remember":true});
    let reset = request(&mut state, "reset", "", body.clone(), NOW).unwrap();
    assert_eq!(reset["user"], one["user"]);
    assert_eq!(reset["expiresAt"], NOW + SESSION);
    assert_eq!(request(&mut state, "reset", "", body, NOW), Err(WRONG));
    for old in [one, two] {
        let token = old["token"].as_str().unwrap();
        assert_eq!(request(&mut state, "me", token, json!({}), NOW), Err(AUTH));
    }
    let current = reset["token"].as_str().unwrap();
    assert!(request(&mut state, "me", current, json!({}), NOW).is_ok());
    assert_eq!(
        in_flight.finish(&mut state, NOW).err(),
        Some("invalid_credentials")
    );
    assert_eq!(
        request(&mut state, "login", "", old, NOW),
        Err("invalid_credentials")
    );
    let new = json!({"email":MAIL,"password":password});
    let login = request(&mut state, "login", "", new, NOW).unwrap();
    assert_eq!(login["user"], reset["user"]);
}

#[test]
fn legacy_accounts_can_set_a_password_without_changing_identity() {
    let conn = Connection::open_in_memory().unwrap();
    let uid = id().unwrap();
    conn.execute_batch(
        "CREATE TABLE users(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
        created_at INTEGER NOT NULL);",
    )
    .unwrap();
    conn.execute(
        "INSERT INTO users VALUES(?, '玩家', ?, ?)",
        params![uid, MAIL, NOW],
    )
    .unwrap();
    let mut state = State::new(conn).unwrap();
    let body = json!({"email":MAIL,"password":PASSWORD});
    assert_eq!(
        request(&mut state, "login", "", body.clone(), NOW),
        Err("invalid_credentials")
    );
    let code = issue(&mut state, "reset", "", MAIL, NOW);
    let setup = json!({"email":MAIL,"password":PASSWORD,"code":code});
    let reset = request(&mut state, "reset", "", setup, NOW).unwrap();
    let number = reset["user"]["playerId"].as_str().unwrap();
    assert!(
        number
            .parse::<u32>()
            .is_ok_and(|n| (10_000_000..100_000_000).contains(&n))
    );
    assert_eq!(
        reset["user"],
        json!({"id":uid,"playerId":number,"name":"玩家","email":MAIL})
    );
    let second = request(&mut state, "login", "", body, NOW).unwrap();
    assert_eq!(second["user"], reset["user"]);
}

#[test]
fn passwords_keep_whitespace_and_use_unique_argon2id_salts() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let mut salts = HashSet::new();
    for email in [MAIL, "second@weavora.test"] {
        let code = issue(&mut state, "register", "", email, NOW);
        let mut body = json!({"email":email,"code":code});
        for invalid in ["        ".into(), "🎮".repeat(7), "x".repeat(129)] {
            body["password"] = json!(invalid);
            assert_eq!(
                request(&mut state, "register", "", body.clone(), NOW),
                Err("invalid_password")
            );
        }
        body["password"] = json!(PASSWORD);
        let auth = request(&mut state, "register", "", body, NOW).unwrap();
        let hash: String = state
            .conn
            .query_row(
                "SELECT hash FROM passwords WHERE user_id=?",
                [auth["user"]["id"].as_str().unwrap()],
                |row| row.get(0),
            )
            .unwrap();
        let parsed = argon2::PasswordHash::new(&hash).unwrap();
        assert_eq!(parsed.algorithm.as_str(), "argon2id");
        assert!(salts.insert(parsed.salt.unwrap().to_string()));
        let response = auth.to_string();
        assert!(!response.contains(PASSWORD) && !response.contains(&hash));
    }
    let modified = json!({"email":MAIL,"password":PASSWORD.trim_start()});
    assert_eq!(
        request(&mut state, "login", "", modified, NOW),
        Err("invalid_credentials")
    );
}

#[test]
fn failed_password_attempts_are_limited_by_normalized_email_across_ips() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    signin(&mut state, "register", NOW, None);
    let attempts = |state: &mut State, n, at| {
        let email = if n % 2 == 0 {
            MAIL.to_ascii_uppercase()
        } else {
            MAIL.to_owned()
        };
        state
            .dispatch(
                "/v1/account/login",
                "",
                &json!({"email":email,"password":"not correct"}),
                format!("192.0.2.{n}").parse().unwrap(),
                at,
            )
            .err()
    };
    for n in 1..=8 {
        assert_eq!(attempts(&mut state, n, NOW), Some("invalid_credentials"));
    }
    assert_eq!(attempts(&mut state, 9, NOW + MINUTE - 1), Some("busy"));
    let unknown = json!({"email":"unknown@weavora.test","password":PASSWORD});
    assert_eq!(
        request(&mut state, "login", "", unknown, NOW + MINUTE - 1),
        Err("invalid_credentials")
    );
    signin(&mut state, "login", NOW + MINUTE, None);
}

#[test]
fn challenges_expire_limit_guesses_and_require_successful_delivery() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let ip = "127.0.0.1".parse().unwrap();
    let pending = state
        .codes
        .issue(ip, MAIL.into(), "register", String::new(), NOW)
        .unwrap();
    let submit = json!({"email":MAIL,"password":PASSWORD,"code":pending.code});
    assert_eq!(
        request(&mut state, "register", "", submit.clone(), NOW),
        Err(WRONG)
    );
    assert_eq!(
        request(
            &mut state,
            "code",
            "",
            json!({"purpose":"register","email":MAIL}),
            NOW
        ),
        Err("busy")
    );
    state
        .codes
        .delivered(MAIL.into(), "register".into(), digest(&pending.code))
        .unwrap();
    let bad = if pending.code == "123456" {
        "789012"
    } else {
        "123456"
    };
    for _ in 0..5 {
        assert_eq!(
            request(
                &mut state,
                "register",
                "",
                json!({"email":MAIL,"password":PASSWORD,"code":bad}),
                NOW
            ),
            Err(WRONG)
        );
    }
    assert_eq!(request(&mut state, "register", "", submit, NOW), Err(WRONG));
    let code = issue(&mut state, "register", "", MAIL, NOW + MINUTE);
    assert_eq!(
        request(
            &mut state,
            "register",
            "",
            json!({"email":MAIL,"password":PASSWORD,"code":code}),
            NOW + 6 * MINUTE
        ),
        Err(WRONG)
    );
    assert_eq!(
        state
            .conn
            .query_row("SELECT count(*) FROM users", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn a_session_can_only_revoke_a_device_it_owns() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let first = signin(&mut state, "register", NOW, Some(true));
    let one = first["token"].as_str().unwrap();
    assert_eq!(first["user"]["email"], MAIL);
    assert_eq!(one.len(), 64);
    let hash: Vec<u8> = state
        .conn
        .query_row("SELECT token_hash FROM sessions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(hash, digest(one));
    let now = NOW + MINUTE;
    let body = json!({"email":MAIL.to_ascii_uppercase(),"password":PASSWORD});
    let second = request(&mut state, "login", "", body, now).unwrap();
    let two = second["token"].as_str().unwrap();
    assert_eq!(first["user"], second["user"]);
    let sessions = request(&mut state, "sessions", one, json!({}), now).unwrap();
    let devices = sessions["sessions"].as_array().unwrap();
    assert_eq!(devices.len(), 2);
    assert_eq!(devices[0]["current"], false);
    let revoke = json!({"id":devices[0]["id"]});
    let other = "other@weavora.test";
    let code = issue(&mut state, "register", "", other, now);
    let third = request(
        &mut state,
        "register",
        "",
        json!({"email":other,"code":code,"password":PASSWORD}),
        now,
    )
    .unwrap();
    assert_eq!(
        request(
            &mut state,
            "revoke",
            third["token"].as_str().unwrap(),
            revoke.clone(),
            now
        ),
        Err("not_found")
    );
    request(&mut state, "revoke", one, revoke, now).unwrap();
    assert_eq!(request(&mut state, "me", two, json!({}), now), Err(AUTH));
    assert_eq!(
        request(&mut state, "me", one, json!({}), NOW + SESSION),
        Err(AUTH)
    );
}

#[test]
fn changing_email_requires_both_codes_bound_to_the_same_session() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let first = signin(&mut state, "register", NOW, Some(true));
    let second = signin(&mut state, "login", NOW + MINUTE, Some(true));
    let (one, two) = (
        first["token"].as_str().unwrap(),
        second["token"].as_str().unwrap(),
    );
    let now = NOW + 2 * MINUTE;
    let new = "next@weavora.test";
    let stale = issue(&mut state, "reset", "", new, now);
    let old_code = issue(&mut state, "change", one, MAIL, now);
    let new_code = issue(&mut state, "new", one, new, now);
    let change = json!({"email":new,"oldCode":old_code,"newCode":new_code});
    assert_eq!(
        request(&mut state, "email", two, change.clone(), now),
        Err(WRONG)
    );
    assert_eq!(
        request(&mut state, "email", one, change, now).unwrap()["user"]["email"],
        new
    );
    assert_eq!(
        request(
            &mut state,
            "reset",
            "",
            json!({"email":new,"code":stale,"password":PASSWORD}),
            now
        ),
        Err(WRONG)
    );
    assert_eq!(request(&mut state, "me", two, json!({}), now), Err(AUTH));
    let old = json!({"email":MAIL,"password":PASSWORD});
    assert_eq!(
        request(&mut state, "login", "", old, now),
        Err("invalid_credentials")
    );
    let moved = json!({"email":new,"password":PASSWORD});
    let signed_in = request(&mut state, "login", "", moved, now).unwrap();
    assert_eq!(signed_in["user"]["id"], first["user"]["id"]);
    let delete = issue(&mut state, "delete", one, new, now);
    request(&mut state, "delete", one, json!({"code":delete}), now).unwrap();
    assert_eq!(request(&mut state, "me", one, json!({}), now), Err(AUTH));
    for table in ["users", "sessions", "passwords"] {
        assert_eq!(
            state
                .conn
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
}

#[test]
fn reject_invalid_mailboxes_control_text_and_wrong_origins() {
    for address in [
        "a@b",
        "bad",
        "hello <abc@wv.test>",
        "bob@invalid.test\r\nCC: a@b.test",
        "a,local@wv.test",
        "a@b..com",
    ] {
        assert_eq!(email(&json!(address)), Err("invalid_email"));
    }
    for text in [" ", "bad\u{202e}name", "a\nb"] {
        assert_eq!(label(&json!(text), 20), Err("invalid_name"));
    }
    assert_eq!(
        network("2001:db8::1".parse().unwrap()),
        network("2001:db8::1000".parse().unwrap())
    );
    assert_ne!(
        network("2001:db8::1".parse().unwrap()),
        network("2001:db8:1::1".parse().unwrap())
    );
}

#[test]
fn config_is_literal_scoped_and_never_enables_the_loopback_mailbox() {
    let settings = decode_settings("# test\nWEAVORA_SMTP_PASSWORD=a=$test#b\n").unwrap();
    assert_eq!(settings["WEAVORA_SMTP_PASSWORD"], "a=$test#b");
    let center = "ws://101.42.1.164:18080/ws";
    let settings = decode_settings(&format!("WEAVORA_IP_TEST_CENTER={center}")).unwrap();
    assert_eq!(settings["WEAVORA_IP_TEST_CENTER"], center);
    assert_eq!(
        decode_settings("WEAVORA_GUEST_TURN=1").unwrap()["WEAVORA_GUEST_TURN"],
        "1"
    );
    for invalid in [
        "WEAVORA_ACCOUNT_TEST=1",
        "WEAVORA_SMTP_HOST=x\nWEAVORA_SMTP_HOST=y",
        "SHELL=/bin/sh",
    ] {
        assert!(decode_settings(invalid).is_err());
    }
}

#[test]
fn repeated_signin_keeps_one_account_and_the_last_sixteen_devices() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let devices: Vec<_> = (0..20)
        .map(|index| {
            let at = NOW + index * 16 * MINUTE;
            let login = signin(
                &mut state,
                if index == 0 { "register" } else { "login" },
                at,
                Some(true),
            );
            assert_eq!(login["expiresAt"], at + 30 * 24 * 60 * MINUTE);
            login
        })
        .collect();
    let now = NOW + 20 * 16 * MINUTE;
    let current = devices.last().unwrap()["token"].as_str().unwrap();
    let live = request(&mut state, "sessions", current, json!({}), now).unwrap();
    assert_eq!(live["sessions"].as_array().unwrap().len(), 16);
    for (index, login) in devices.iter().enumerate() {
        assert_eq!(login["user"], devices[0]["user"]);
        let token = login["token"].as_str().unwrap();
        let result = request(&mut state, "me", token, json!({}), now);
        if index < 4 {
            assert_eq!(result, Err(AUTH));
        } else {
            assert_eq!(result.unwrap()["user"], login["user"]);
        }
    }
    let expiry = devices[19]["expiresAt"].as_i64().unwrap();
    assert!(request(&mut state, "me", current, json!({}), expiry - 1).is_ok());
    assert_eq!(
        request(&mut state, "me", current, json!({}), expiry),
        Err(AUTH)
    );
}

#[test]
fn consuming_or_forgetting_a_code_does_not_reset_its_resend_limit() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    signin(&mut state, "register", NOW, Some(true));
    for at in [NOW, NOW + MINUTE - 1] {
        state.codes.forget(MAIL);
        assert_eq!(
            request(
                &mut state,
                "code",
                "",
                json!({"purpose":"register","email":MAIL}),
                at
            ),
            Err("busy")
        );
    }
    issue(&mut state, "register", "", MAIL, NOW + MINUTE);
}

#[test]
fn temporary_sessions_need_recent_activity_and_have_an_absolute_deadline() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let guest = signin(&mut state, "register", NOW, None);
    let one = guest["token"].as_str().unwrap();
    assert_eq!(guest["expiresAt"], NOW + 24 * 60 * MINUTE);
    let other = signin(&mut state, "login", NOW + MINUTE, Some(false));
    let two = other["token"].as_str().unwrap();
    assert_eq!(other["expiresAt"], NOW + MINUTE + TEMPORARY);
    for minute in (20..=1440).step_by(20) {
        let now = NOW + minute * MINUTE;
        assert!(request(&mut state, "me", two, json!({}), now).is_ok());
        if minute == 40 {
            assert_eq!(request(&mut state, "me", one, json!({}), now), Err(AUTH));
            let devices = request(&mut state, "sessions", two, json!({}), now).unwrap();
            assert_eq!(devices["sessions"].as_array().unwrap().len(), 1);
        }
    }
    assert_eq!(
        request(&mut state, "me", two, json!({}), NOW + MINUTE + TEMPORARY),
        Err(AUTH)
    );
}

#[test]
fn polling_keeps_idle_time_in_memory_and_checkpoints_every_two_minutes() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let guest = signin(&mut state, "register", NOW, Some(false));
    let token = guest["token"].as_str().unwrap();
    let deadline = |state: &State| {
        state
            .conn
            .query_row("SELECT idle_until FROM sessions", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap()
    };
    for seconds in 1..120 {
        request(&mut state, "me", token, json!({}), NOW + seconds * 1000).unwrap();
    }
    assert_eq!(deadline(&state), NOW + IDLE);
    request(&mut state, "me", token, json!({}), NOW + CHECKPOINT).unwrap();
    assert_eq!(deadline(&state), NOW + CHECKPOINT + IDLE);
    let activity = NOW + CHECKPOINT + MINUTE;
    request(&mut state, "me", token, json!({}), activity).unwrap();
    assert_eq!(deadline(&state), NOW + CHECKPOINT + IDLE);
    assert_eq!(
        request(&mut state, "me", token, json!({}), activity + IDLE),
        Err(AUTH)
    );
}

#[test]
fn checkpointed_device_survives_a_short_restart_but_an_idle_one_stays_expired() {
    let path = std::env::temp_dir().join(format!("weavora-session-{}", id().unwrap()));
    let open = || State::new(Connection::open(&path).unwrap()).unwrap();
    let mut state = open();
    let guest = signin(&mut state, "register", NOW, None);
    let token = guest["token"].as_str().unwrap();
    let at = NOW + 20 * MINUTE;
    request(&mut state, "me", token, json!({}), at).unwrap();
    drop(state);
    let mut state = open();
    request(&mut state, "me", token, json!({}), at + IDLE - 1).unwrap();
    drop(state);
    let mut state = open();
    assert_eq!(
        request(&mut state, "me", token, json!({}), at + IDLE * 2),
        Err(AUTH)
    );
    drop(state);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn a_failed_resend_preserves_the_delivered_code_and_allows_a_bounded_retry() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let old = issue(&mut state, "register", "", MAIL, NOW);
    let ip = "127.0.0.1".parse().unwrap();
    let later = NOW + MINUTE;
    let send = |state: &mut State, at| {
        state
            .codes
            .issue(ip, MAIL.into(), "register", String::new(), at)
    };
    let bad = send(&mut state, later).unwrap();
    state
        .codes
        .failed(MAIL.into(), "register".into(), digest(&bad.code));
    assert!(matches!(send(&mut state, later + 14_999), Err("busy")));
    let queued = send(&mut state, later + 15_000).unwrap();
    assert!(
        request(
            &mut state,
            "register",
            "",
            json!({"email":MAIL,"password":PASSWORD,"code":old}),
            later + 15_001
        )
        .is_ok()
    );
    assert_eq!(
        state
            .codes
            .delivered(MAIL.into(), "register".into(), digest(&queued.code)),
        Err(WRONG)
    );
}

#[test]
fn a_full_party_can_retry_mail_and_poll_without_sharing_the_anonymous_budget() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let mut tokens = Vec::new();
    for n in 0..12 {
        issue(
            &mut state,
            "register",
            "",
            &format!("player{n}@weavora.test"),
            NOW,
        );
    }
    for n in 0..12 {
        let email = format!("player{n}@weavora.test");
        let code = issue(&mut state, "register", "", &email, NOW + MINUTE);
        let login = request(
            &mut state,
            "register",
            "",
            json!({"email":email,"password":PASSWORD,"code":code}),
            NOW + MINUTE,
        )
        .unwrap();
        tokens.push(login["token"].as_str().unwrap().to_owned());
    }
    let at = NOW + MINUTE;
    for n in 12..15 {
        issue(
            &mut state,
            "register",
            "",
            &format!("player{n}@weavora.test"),
            at,
        );
    }
    assert_eq!(
        request(
            &mut state,
            "code",
            "",
            json!({"email":"outside@weavora.test","purpose":"register"}),
            at
        ),
        Err("busy")
    );
    for second in 0..60 {
        for token in &tokens {
            let action = ["rooms/list", "social/list", "social/inbox", "account/me"][second % 4];
            let path = format!("/v1/{action}");
            assert!(
                state
                    .dispatch(
                        &path,
                        token,
                        &json!({}),
                        "127.0.0.1".parse().unwrap(),
                        at + second as i64 * 1000
                    )
                    .is_ok(),
                "{path}"
            );
        }
    }
    for _ in 0..90 {
        request(&mut state, "me", &tokens[0], json!({}), at + 59_999).unwrap();
    }
    assert_eq!(
        request(&mut state, "me", &tokens[0], json!({}), at + 59_999),
        Err("busy")
    );
    assert!(request(&mut state, "me", &tokens[1], json!({}), at + 59_999).is_ok());
}

#[test]
fn ip_test_shares_password_workflow_and_session_lifetimes_but_isolates_credentials() {
    let path = std::env::temp_dir().join(format!("wv-ip-test-{}.sqlite", id().unwrap()));
    let mut regular = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let trial = State::open(&path, true).unwrap();
    let login = json!({"email": MAIL, "testCredential": "a".repeat(64)});
    let test_user = {
        let mut trial = trial.lock().unwrap();
        let code = issue(&mut regular, "register", "", MAIL, NOW);
        let production = json!({"email": MAIL, "code": code, "password": PASSWORD});
        let mut signup =
            json!({"email": MAIL, "code": code, "testCredential":"a".repeat(64), "remember": true});
        assert_eq!(
            request(&mut trial, "register", "", signup.clone(), NOW),
            Err(WRONG)
        );
        assert_eq!(
            request(&mut regular, "register", "", signup.clone(), NOW),
            Err(BAD)
        );
        assert_eq!(
            request(&mut trial, "register", "", production.clone(), NOW),
            Err(BAD)
        );
        let live = request(&mut regular, "register", "", production, NOW).unwrap();
        assert_eq!(
            request(
                &mut trial,
                "code",
                "",
                json!({"email":MAIL,"purpose":"login"}),
                NOW
            ),
            Err(BAD)
        );
        assert_eq!(
            request(
                &mut trial,
                "login",
                "",
                json!({"email":MAIL,"code":"123456"}),
                NOW
            ),
            Err(BAD)
        );
        for invalid in ["0".repeat(63), "A".repeat(64), "z".repeat(64)] {
            assert_eq!(
                request(
                    &mut trial,
                    "login",
                    "",
                    json!({"email":MAIL,"testCredential":invalid}),
                    NOW
                ),
                Err(BAD)
            );
        }
        signup["code"] = issue(&mut trial, "register", "", MAIL, NOW);
        let test_user = request(&mut trial, "register", "", signup, NOW).unwrap();
        assert_ne!(live["user"]["id"], test_user["user"]["id"]);
        assert_eq!(test_user["expiresAt"], NOW + SESSION);
        let live_token = live["token"].as_str().unwrap();
        let test_token = test_user["token"].as_str().unwrap();
        assert_eq!(
            request(&mut trial, "me", live_token, json!({}), NOW),
            Err(AUTH)
        );
        assert_eq!(
            request(&mut regular, "me", test_token, json!({}), NOW),
            Err(AUTH)
        );
        test_user
    };
    drop(trial);
    let restarted = State::open(&path, true).unwrap();
    {
        let mut trial = restarted.lock().unwrap();
        let token = test_user["token"].as_str().unwrap();
        assert!(request(&mut trial, "me", token, json!({}), NOW + TEMPORARY).is_ok());
        let now = NOW + TEMPORARY;
        let next = request(&mut trial, "login", "", login.clone(), now).unwrap();
        assert_eq!(next["user"], test_user["user"]);
        assert_eq!(next["expiresAt"], now + TEMPORARY);
        assert_eq!(
            request(
                &mut trial,
                "me",
                next["token"].as_str().unwrap(),
                json!({}),
                now + IDLE
            ),
            Err(AUTH)
        );
        let now = now + IDLE;
        let reset = issue(&mut trial, "reset", "", MAIL, now);
        let changed = request(
            &mut trial,
            "reset",
            "",
            json!({"email":MAIL,"code":reset,"testCredential":"b".repeat(64)}),
            now,
        )
        .unwrap();
        assert_eq!(changed["user"], test_user["user"]);
        assert_eq!(request(&mut trial, "me", token, json!({}), now), Err(AUTH));
        assert_eq!(
            request(&mut trial, "login", "", login, now),
            Err("invalid_credentials")
        );
        assert!(
            request(
                &mut trial,
                "login",
                "",
                json!({"email":MAIL,"testCredential":"b".repeat(64)}),
                now
            )
            .is_ok()
        );
    }
    drop(restarted);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn existing_test_player_can_set_first_password_without_creating_a_new_account() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    state.ip_test = true;
    let tx = state.conn.transaction().unwrap();
    let old = create_user(&tx, MAIL, Some("原玩家"), NOW).unwrap();
    tx.commit().unwrap();
    let mut body = json!({"email":MAIL,"testCredential":"c".repeat(64)});
    assert_eq!(
        request(&mut state, "login", "", body.clone(), NOW),
        Err("invalid_credentials")
    );
    body["code"] = issue(&mut state, "reset", "", MAIL, NOW);
    let updated = request(&mut state, "reset", "", body, NOW).unwrap();
    assert_eq!(updated["user"]["id"], old);
    assert_eq!(updated["user"]["name"], "原玩家");
}
