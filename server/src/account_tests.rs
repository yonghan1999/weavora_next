use super::*;
const NOW: i64 = 1_800_000_000_000;
const MAIL: &str = "example@weavora.test";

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

fn signin(state: &mut State, at: i64) -> Value {
    let code = issue(state, "login", "", MAIL, at);
    request(
        state,
        "login",
        "",
        json!({"email":MAIL,"code":code,"name":"玩家","device":"Desktop","remember":true}),
        at,
    )
    .unwrap()
}

#[test]
fn challenges_expire_limit_guesses_and_require_successful_delivery() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let ip = "127.0.0.1".parse().unwrap();
    let pending = state
        .codes
        .issue(ip, MAIL.into(), "login", String::new(), NOW)
        .unwrap();
    let submit = json!({"email":MAIL,"code":pending.code});
    assert_eq!(
        request(&mut state, "login", "", submit.clone(), NOW),
        Err(WRONG)
    );
    assert_eq!(
        request(
            &mut state,
            "code",
            "",
            json!({"purpose":"login","email":MAIL}),
            NOW
        ),
        Err("busy")
    );
    state
        .codes
        .delivered(MAIL.into(), "login".into(), digest(&pending.code))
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
                "login",
                "",
                json!({"email":MAIL,"code":bad}),
                NOW
            ),
            Err(WRONG)
        );
    }
    assert_eq!(request(&mut state, "login", "", submit, NOW), Err(WRONG));
    let code = issue(&mut state, "login", "", MAIL, NOW + MINUTE);
    assert_eq!(
        request(
            &mut state,
            "login",
            "",
            json!({"email":MAIL,"code":code}),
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
fn a_code_is_single_use_and_a_session_can_only_revoke_a_device_it_owns() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let first = signin(&mut state, NOW);
    let one = first["token"].as_str().unwrap();
    assert_eq!(first["user"]["email"], MAIL);
    assert_eq!(one.len(), 64);
    let hash: Vec<u8> = state
        .conn
        .query_row("SELECT token_hash FROM sessions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(hash, digest(one));
    let now = NOW + MINUTE;
    let code = issue(&mut state, "login", "", &MAIL.to_ascii_uppercase(), now);
    let body = json!({"email":MAIL,"code":code,"name":"other"});
    let second = request(&mut state, "login", "", body.clone(), now).unwrap();
    let two = second["token"].as_str().unwrap();
    assert_eq!(request(&mut state, "login", "", body, now), Err(WRONG));
    assert_eq!(first["user"], second["user"]);
    let sessions = request(&mut state, "sessions", one, json!({}), now).unwrap();
    let devices = sessions["sessions"].as_array().unwrap();
    assert_eq!(devices.len(), 2);
    assert_eq!(devices[0]["current"], false);
    let revoke = json!({"id":devices[0]["id"]});
    let other = "other@weavora.test";
    let code = issue(&mut state, "login", "", other, now);
    let third = request(
        &mut state,
        "login",
        "",
        json!({"email":other,"code":code}),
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
    let first = signin(&mut state, NOW);
    let second = signin(&mut state, NOW + MINUTE);
    let (one, two) = (
        first["token"].as_str().unwrap(),
        second["token"].as_str().unwrap(),
    );
    let now = NOW + 2 * MINUTE;
    let new = "next@weavora.test";
    let stale = issue(&mut state, "login", "", new, now);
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
            "login",
            "",
            json!({"email":new,"code":stale}),
            now
        ),
        Err(WRONG)
    );
    assert_eq!(request(&mut state, "me", two, json!({}), now), Err(AUTH));
    let delete = issue(&mut state, "delete", one, new, now);
    request(&mut state, "delete", one, json!({"code":delete}), now).unwrap();
    assert_eq!(request(&mut state, "me", one, json!({}), now), Err(AUTH));
    for table in ["users", "sessions"] {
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
            let login = signin(&mut state, at);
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
    signin(&mut state, NOW);
    for at in [NOW, NOW + MINUTE - 1] {
        state.codes.forget(MAIL);
        assert_eq!(
            request(
                &mut state,
                "code",
                "",
                json!({"purpose":"login","email":MAIL}),
                at
            ),
            Err("busy")
        );
    }
    issue(&mut state, "login", "", MAIL, NOW + MINUTE);
}

fn temporary(state: &mut State, at: i64, remember: Option<Value>) -> Value {
    let code = issue(state, "login", "", MAIL, at);
    let mut body = json!({"email":MAIL,"code":code});
    if let Some(value) = remember {
        body["remember"] = value;
    }
    request(state, "login", "", body, at).unwrap()
}

#[test]
fn temporary_sessions_need_recent_activity_and_have_an_absolute_deadline() {
    let mut state = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let guest = temporary(&mut state, NOW, None);
    let one = guest["token"].as_str().unwrap();
    assert_eq!(guest["expiresAt"], NOW + 24 * 60 * MINUTE);
    let other = temporary(&mut state, NOW + MINUTE, Some(json!(false)));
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
    let guest = temporary(&mut state, NOW, Some(json!(false)));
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
    let guest = temporary(&mut state, NOW, None);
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
    let old = issue(&mut state, "login", "", MAIL, NOW);
    let ip = "127.0.0.1".parse().unwrap();
    let later = NOW + MINUTE;
    let send = |state: &mut State, at| {
        state
            .codes
            .issue(ip, MAIL.into(), "login", String::new(), at)
    };
    let bad = send(&mut state, later).unwrap();
    state
        .codes
        .failed(MAIL.into(), "login".into(), digest(&bad.code));
    assert!(matches!(send(&mut state, later + 14_999), Err("busy")));
    let queued = send(&mut state, later + 15_000).unwrap();
    assert!(
        request(
            &mut state,
            "login",
            "",
            json!({"email":MAIL,"code":old}),
            later + 15_001
        )
        .is_ok()
    );
    assert_eq!(
        state
            .codes
            .delivered(MAIL.into(), "login".into(), digest(&queued.code)),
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
            "login",
            "",
            &format!("player{n}@weavora.test"),
            NOW,
        );
    }
    for n in 0..12 {
        let email = format!("player{n}@weavora.test");
        let code = issue(&mut state, "login", "", &email, NOW + MINUTE);
        let login = request(
            &mut state,
            "login",
            "",
            json!({"email":email,"code":code}),
            NOW + MINUTE,
        )
        .unwrap();
        tokens.push(login["token"].as_str().unwrap().to_owned());
    }
    let at = NOW + MINUTE;
    for n in 12..15 {
        issue(
            &mut state,
            "login",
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
            json!({"email":"outside@weavora.test","purpose":"login"}),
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
fn ip_test_isolates_login_codes_and_tokens_and_drops_sessions_on_restart() {
    let path = std::env::temp_dir().join(format!("wv-ip-test-{}.sqlite", id().unwrap()));
    let mut regular = State::new(Connection::open_in_memory().unwrap()).unwrap();
    let trial = State::open(&path, true).unwrap();
    let test_user = {
        let mut trial = trial.lock().unwrap();
        let production_code = issue(&mut regular, "login", "", MAIL, NOW);
        let submit = json!({"email": MAIL,"code": production_code,"remember": true});
        assert_eq!(
            request(&mut trial, "login", "", submit.clone(), NOW),
            Err(WRONG)
        );
        let live = request(&mut regular, "login", "", submit, NOW).unwrap();
        let code = issue(&mut trial, "login", "", MAIL, NOW);
        let submit = json!({"email": MAIL,"code": code,"remember": true});
        assert_eq!(
            request(&mut regular, "login", "", submit.clone(), NOW),
            Err(WRONG)
        );
        let test_user = request(&mut trial, "login", "", submit, NOW).unwrap();
        assert_ne!(live["user"]["id"], test_user["user"]["id"]);
        assert_eq!(live["expiresAt"], NOW + SESSION);
        assert_eq!(test_user["expiresAt"], NOW + TEMPORARY);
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
        assert!(request(&mut trial, "me", test_token, json!({}), NOW).is_ok());
        test_user
    };
    drop(trial);
    let restarted = State::open(&path, true).unwrap();
    {
        let mut trial = restarted.lock().unwrap();
        let test_token = test_user["token"].as_str().unwrap();
        assert_eq!(
            request(&mut trial, "me", test_token, json!({}), NOW),
            Err(AUTH)
        );
        let next = signin(&mut trial, NOW);
        assert_eq!(next["user"], test_user["user"]);
        assert_eq!(
            request(
                &mut trial,
                "me",
                next["token"].as_str().unwrap(),
                json!({}),
                NOW + IDLE
            ),
            Err(AUTH)
        );
    }
    drop(restarted);
    std::fs::remove_file(path).unwrap();
}
