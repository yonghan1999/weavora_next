//! Short-lived TURN REST credentials. The shared secret lives on the center
//! and coturn only. Usernames reveal neither email addresses nor account IDs.
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha1::Sha1;
use std::net::IpAddr;

const TTL: i64 = 10 * 60;
const GUEST_TTL: i64 = 3 * 60;

fn valid_uri(uri: &str) -> bool {
    let secure = uri.starts_with("turns:");
    let Some(value) = uri
        .strip_prefix("turn:")
        .or_else(|| uri.strip_prefix("turns:"))
    else {
        return false;
    };
    let host = match value.split_once('?') {
        Some((host, "transport=tcp")) => host,
        Some((host, "transport=udp")) if !secure => host,
        None => value,
        _ => return false,
    };
    let Some((host, port)) = host.rsplit_once(':') else {
        return false;
    };
    if !port.bytes().all(|b| b.is_ascii_digit()) || !matches!(port.parse::<u16>(), Ok(1..)) {
        return false;
    }
    if let Some(ip) = host.strip_prefix('[').and_then(|v| v.strip_suffix(']')) {
        return matches!(ip.parse::<IpAddr>(), Ok(IpAddr::V6(_)));
    }
    host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn validate<'a>(urls: &'a str, secret: &str) -> Result<Vec<&'a str>, &'static str> {
    let values: Vec<_> = urls.split(',').map(str::trim).collect();
    if values.len() > 8
        || !values.iter().all(|url| valid_uri(url))
        || !(32..=256).contains(&secret.len())
        || !secret.bytes().all(|ch| ch.is_ascii_graphic())
    {
        return Err("turn_unavailable");
    }
    Ok(values)
}

fn empty() -> Value {
    json!({"iceServers":[],"expiresAt":0})
}

fn issue(me: &str, now: i64, urls: &str, secret: &str, ttl: i64) -> Result<Value, &'static str> {
    if urls.is_empty() && secret.is_empty() {
        return Ok(empty());
    }
    let values = validate(urls, secret)?;
    // Stable pseudonym supports per-user quotas without disclosing a user's ID.
    let mac = Hmac::<Sha1>::new_from_slice(secret.as_bytes()).map_err(|_| "turn_unavailable")?;
    let mut anon = mac.clone();
    anon.update(b"weavora:relay:");
    anon.update(me.as_bytes());
    let user = URL_SAFE_NO_PAD.encode(&anon.finalize().into_bytes()[..16]);
    let expires = now / 1000 + ttl;
    let username = format!("{expires}:{user}");
    let mut token = mac;
    token.update(username.as_bytes());
    let credential = STANDARD.encode(token.finalize().into_bytes());
    Ok(
        json!({"iceServers":[{"urls":values,"username":username,"credential":credential}],"expiresAt":expires*1000}),
    )
}

fn settings() -> (String, String) {
    (
        crate::account::setting("WEAVORA_TURN_URLS").unwrap_or_default(),
        crate::account::setting("WEAVORA_TURN_SECRET").unwrap_or_default(),
    )
}

pub(crate) fn credentials(me: &str, now: i64) -> Result<Value, &'static str> {
    let (urls, secret) = settings();
    issue(me, now, &urls, &secret, TTL)
}

// Guest traffic incurs bandwidth costs even without a registered account.
// A center must explicitly opt in, separately from enabling saved rooms.
pub(crate) fn guest_enabled() -> bool {
    let (urls, secret) = settings();
    crate::account::setting("WEAVORA_GUEST_TURN").as_deref() == Some("1")
        && validate(&urls, &secret).is_ok()
}

pub(crate) fn guest_reply(id: &str, authorized: Option<IpAddr>) -> String {
    let mut response = authorized
        .and_then(|network| {
            // A separate namespace and stable pseudonym let coturn enforce a
            // shared quota across rooms, without putting the IP in the username.
            let (urls, secret) = settings();
            issue(
                &format!("guest:{network}"),
                crate::account::now_ms(),
                &urls,
                &secret,
                GUEST_TTL,
            )
            .ok()
        })
        .unwrap_or_else(empty);
    response["type"] = "turn".into();
    response["id"] = id.into();
    response.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    const KEY: &str = "12345678901234567890123456789012";
    #[test]
    fn supports_udp_tcp_and_tls_only() {
        for uri in [
            "turn:relay.example:3478?transport=udp",
            "turn:[2001:db8::2]:3478?transport=tcp",
            "turns:example.org:5349",
        ] {
            assert!(valid_uri(uri), "{uri}");
        }
        for uri in [
            "https://bad",
            "turns:a:11?transport=udp",
            "turn:a:0",
            "turn://a:1",
            "turn:@b:1",
            "turn:a:88?secret=oops",
        ] {
            assert!(!valid_uri(uri), "{uri}");
        }
        assert!(issue("test", 0, "turn:a:11", "short", TTL).is_err());
        assert!(
            issue("test", 0, "", "", TTL).unwrap()["iceServers"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }
    #[test]
    fn coturn_vector() {
        let data = issue(
            "test-user",
            1_700_000_000_123,
            "turn:relay.example:3478",
            KEY,
            TTL,
        )
        .unwrap();
        assert_eq!(data["expiresAt"], 1_700_000_600_000_i64);
        assert_eq!(
            data["iceServers"][0]["username"],
            "1700000600:y0zH4sO0qf13mC1FfCfiDg"
        );
        assert_eq!(
            data["iceServers"][0]["credential"],
            "tEXdMWM6Fql/lihNMNVjK4qeVmI="
        );
        assert!(!data.to_string().contains(KEY));
        assert!(!data.to_string().contains("test-user"));
    }
}
