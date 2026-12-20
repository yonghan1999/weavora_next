//! Browser bindings, proxy trust and backpressure. Neither SQLite nor SMTP
//! runs under a signaling lock, and SMTP never holds a database transaction.
use super::{Accounts, Api, BAD, INTERNAL, IpTest, Mail, Reply, Work, digest, now_ms, password};
use axum::{
    body::{Body, to_bytes},
    http::{HeaderMap, HeaderValue, Method, Request, StatusCode, uri::Authority},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{io, net::IpAddr, sync::Arc, time::Duration};
use tokio::{task::spawn_blocking, time::timeout};

const IP_TEST_PREFIX: &str = "/v1/ip-test/";

pub fn route(path: &str) -> bool {
    path.strip_prefix(IP_TEST_PREFIX)
        .or_else(|| path.strip_prefix("/v1/"))
        .is_some_and(|op| {
            ["account/", "rooms/", "social/"]
                .iter()
                .any(|p| op.starts_with(p))
        })
}

pub(super) fn origins() -> io::Result<Vec<String>> {
    let mut list = vec!["http://127.0.0.1:38261".to_owned()];
    if let Some(extra) = super::setting("WEAVORA_ACCOUNT_ORIGINS") {
        for origin in extra.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            if origin.contains('@')
                || !origin
                    .strip_prefix("https://")
                    .is_some_and(|s| s.parse::<Authority>().is_ok())
            {
                return Err(io::Error::other(
                    "expected HTTPS URLs without paths in WEAVORA_ACCOUNT_ORIGINS",
                ));
            }
            list.push(origin.to_owned());
        }
    }
    Ok(list)
}

fn local_authority(host: &str) -> bool {
    !host.contains('@')
        && host.parse::<Authority>().is_ok_and(|h| {
            matches!(h.host(), "127.0.0.1" | "localhost" | "[::1]")
                && h.port_u16().is_some_and(|p| p != 0)
        })
}

fn single<'a>(headers: &'a HeaderMap, name: &str) -> Api<Option<&'a str>> {
    let mut values = headers.get_all(name).iter();
    let value = values
        .next()
        .map(|v| v.to_str().map_err(|_| BAD))
        .transpose()?;
    if values.next().is_some() {
        return Err(BAD);
    }
    Ok(value)
}

pub(crate) fn local_request(headers: &HeaderMap, peer: IpAddr, proxy: Option<IpAddr>) -> bool {
    source(headers, peer, proxy, true).is_ok()
}

fn source(headers: &HeaderMap, peer: IpAddr, proxy: Option<IpAddr>, local: bool) -> Api<IpAddr> {
    if local {
        if peer.is_loopback()
            && proxy.is_none()
            && single(headers, "host")?.is_some_and(local_authority)
            && !headers.keys().any(|name| {
                name.as_str() == "forwarded" || name.as_str().starts_with("x-forwarded-")
            })
        {
            return Ok(peer);
        }
    } else if proxy == Some(peer) && single(headers, "x-forwarded-proto")? == Some("https") {
        return crate::client_ip(peer, proxy, headers).ok_or(BAD);
    }
    Err("tls_required")
}

// The test API is a separate namespace, available only at the configured
// IP and port. Never infer it from an insecure request to a private route.
fn ip_test_source(
    headers: &HeaderMap,
    peer: IpAddr,
    proxy: Option<IpAddr>,
    center: &str,
) -> Api<IpAddr> {
    let authority = crate::registry::ip_test_authority(center).ok_or("tls_required")?;
    if proxy != Some(peer)
        || single(headers, "x-forwarded-proto")? != Some("http")
        || single(headers, "host")? != Some(authority)
    {
        return Err("tls_required");
    }
    crate::client_ip(peer, proxy, headers).ok_or(BAD)
}

fn response(result: Api<Value>) -> Response {
    let (status, body) = match result {
        Ok(value) => (StatusCode::OK, value),
        Err(error) => {
            let status = match error {
                "unauthorized" => StatusCode::UNAUTHORIZED,
                "forbidden" | "tls_required" | "ip_test_disabled" => StatusCode::FORBIDDEN,
                "not_found" => StatusCode::NOT_FOUND,
                "busy" | "media_wait" => StatusCode::TOO_MANY_REQUESTS,
                "mail_unavailable" => StatusCode::SERVICE_UNAVAILABLE,
                "internal" => StatusCode::INTERNAL_SERVER_ERROR,
                _ => StatusCode::BAD_REQUEST,
            };
            (status, json!({"error":error}))
        }
    };
    (
        status,
        [
            ("content-type", "application/json"),
            ("cache-control", "no-store"),
            ("x-content-type-options", "nosniff"),
        ],
        body.to_string(),
    )
        .into_response()
}

impl Accounts {
    pub(crate) fn socket_scope(
        &self,
        headers: &HeaderMap,
        peer: IpAddr,
        proxy: Option<IpAddr>,
    ) -> Api<bool> {
        if source(headers, peer, proxy, matches!(self.mail, Mail::Local(_))).is_ok() {
            return Ok(false);
        }
        let test = self.ip_test.as_ref().ok_or("tls_required")?;
        ip_test_source(headers, peer, proxy, &test.center)?;
        Ok(true)
    }
    pub async fn request(
        &self,
        peer: IpAddr,
        proxy: Option<IpAddr>,
        req: Request<hyper::body::Incoming>,
    ) -> Response {
        let local = matches!(self.mail, Mail::Local(_));
        let origin = match single(req.headers(), "origin") {
            Ok(None) => None,
            Ok(Some(s))
                if self.origins.iter().any(|o| o == s)
                    || (local && s.strip_prefix("http://").is_some_and(local_authority)) =>
            {
                HeaderValue::from_str(s).ok()
            }
            _ => return response(Err("forbidden")),
        };
        let target = if req.uri().path().starts_with(IP_TEST_PREFIX) {
            self.ip_test
                .as_ref()
                .ok_or("ip_test_disabled")
                .and_then(|test| {
                    ip_test_source(req.headers(), peer, proxy, &test.center)
                        .map(|ip| (ip, Some(test)))
                })
        } else {
            source(req.headers(), peer, proxy, local).map(|ip| (ip, None))
        };
        let mut res = match target {
            Err(e) => response(Err(e)),
            Ok(_) if req.method() == Method::OPTIONS => (
                StatusCode::NO_CONTENT,
                [
                    ("access-control-allow-methods", "POST"),
                    (
                        "access-control-allow-headers",
                        "Content-Type, Authorization",
                    ),
                    ("access-control-max-age", "300"),
                ],
            )
                .into_response(),
            Ok((ip, test)) => response(self.handle(ip, test, req).await),
        };
        res.headers_mut()
            .insert("vary", HeaderValue::from_static("Origin"));
        if let Some(value) = origin {
            res.headers_mut()
                .insert("access-control-allow-origin", value);
        }
        res
    }

    async fn handle(
        &self,
        ip: IpAddr,
        test: Option<&IpTest>,
        req: Request<hyper::body::Incoming>,
    ) -> Api<Value> {
        if req.method() != Method::POST
            || req.uri().query().is_some()
            || !single(req.headers(), "content-type")?.is_some_and(|s| {
                s.split(';')
                    .next()
                    .is_some_and(|c| c.trim().eq_ignore_ascii_case("application/json"))
            })
        {
            return Err(BAD);
        }
        let token = single(req.headers(), "authorization")?
            .and_then(|s| s.strip_prefix("Bearer "))
            .unwrap_or("")
            .to_owned();
        let (path, state) = match test {
            Some(test) => {
                let op = req.uri().path().strip_prefix(IP_TEST_PREFIX).ok_or(BAD)?;
                (format!("/v1/{op}"), &test.state)
            }
            None => (req.uri().path().to_owned(), &self.state),
        };
        let raw = timeout(
            Duration::from_secs(5),
            to_bytes(Body::new(req.into_body()), 32 * 1024),
        )
        .await
        .map_err(|_| BAD)?
        .map_err(|_| BAD)?;
        let body: Value = serde_json::from_slice(&raw).map_err(|_| BAD)?;
        let allowed = |invite: &str| {
            crate::rooms::validate_publish(invite, |url| match test {
                Some(test) => url == test.center,
                None if matches!(self.mail, Mail::Local(_)) => {
                    url.starts_with("wss://")
                        || url == "ws://127.0.0.1/ws"
                        || url.starts_with("ws://127.0.0.1:")
                }
                None => url.starts_with("wss://") && self.registry.is_official(url),
            })
        };
        if path == "/v1/rooms/publish" && !body["invite"].as_str().is_some_and(allowed) {
            return Err(BAD);
        }
        let check_invite = matches!(path.as_str(), "/v1/rooms/claim" | "/v1/rooms/follow");
        let _delivery = if path == "/v1/account/code" {
            if matches!(self.mail, Mail::Disabled) {
                return Err("mail_unavailable");
            }
            // Let a party request codes together without occupying any of the
            // authenticated API workers while waiting on the SMTP provider.
            let _waiting = self.pending_mail.try_acquire().map_err(|_| "busy")?;
            Some(
                timeout(Duration::from_secs(4), self.deliveries.acquire())
                    .await
                    .map_err(|_| "busy")?
                    .map_err(|_| INTERNAL)?,
            )
        } else {
            None
        };
        // Admit a party logging in together. Do not tie up the general
        // request slots while waiting for memory-hard password work.
        let hash_slot = if password::route(&path) {
            let _waiting = self.pending_hashes.try_acquire().map_err(|_| "busy")?;
            Some(
                timeout(Duration::from_secs(3), self.hashes.clone().acquire_owned())
                    .await
                    .map_err(|_| "busy")?
                    .map_err(|_| INTERNAL)?,
            )
        } else {
            None
        };
        let slot = self
            .requests
            .clone()
            .try_acquire_owned()
            .map_err(|_| "busy")?;
        let db = Arc::clone(state);
        let is_status = path == "/v1/account/status";
        let reply = spawn_blocking(move || {
            let _slot = slot;
            let _hash_slot = hash_slot;
            let work =
                db.lock()
                    .map_err(|_| INTERNAL)?
                    .begin(&path, &token, &body, ip, now_ms())?;
            match work {
                Work::Ready(reply) => Ok(reply),
                Work::Password(attempt) => {
                    let verified = attempt.compute()?;
                    let mut state = db.lock().map_err(|_| INTERNAL)?;
                    verified.finish(&mut state, now_ms())
                }
            }
        })
        .await
        .map_err(|_| INTERNAL)??;
        match reply {
            Reply::Json(mut value) => {
                if is_status {
                    // Configuration presence only. Never connect to SMTP or
                    // disclose its host, sender, credentials or provider errors.
                    value["mailConfigured"] = json!(matches!(self.mail, Mail::Smtp(_)));
                }
                if check_invite
                    && value["invite"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty() && !allowed(s))
                {
                    return Err("lease_expired");
                }
                Ok(value)
            }
            Reply::Email(delivery) => {
                let email = delivery.email.clone();
                let purpose = delivery.purpose.clone();
                let hash = digest(&delivery.code);
                let result = self.mail.send(delivery, test.is_some()).await;
                let state = Arc::clone(state);
                spawn_blocking(move || {
                    let mut state = state.lock().map_err(|_| INTERNAL)?;
                    if let Err(error) = result {
                        state.codes.failed(email, purpose, hash);
                        return Err(error);
                    }
                    state.codes.delivered(email, purpose, hash)
                })
                .await
                .map_err(|_| INTERNAL)??;
                Ok(json!({"ok":true}))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ip_test_needs_a_trusted_proxy_and_exact_plain_http_authority() {
        let proxy: IpAddr = "127.0.0.1".parse().unwrap();
        let other = "127.0.0.2".parse().unwrap();
        let client = "192.0.2.1".parse().unwrap();
        let center = "ws://101.42.1.164:18080/ws";
        let check = |h: &HeaderMap| ip_test_source(h, proxy, Some(proxy), center);
        let mut headers = HeaderMap::new();
        headers.insert("host", HeaderValue::from_static("101.42.1.164:18080"));
        headers.insert("x-forwarded-for", HeaderValue::from_static("192.0.2.1"));
        headers.insert("x-forwarded-proto", HeaderValue::from_static("http"));
        assert_eq!(check(&headers), Ok(client));
        assert_eq!(
            source(&headers, proxy, Some(proxy), false),
            Err("tls_required")
        );
        assert!(ip_test_source(&headers, proxy, None, center).is_err());
        assert!(ip_test_source(&headers, other, Some(proxy), center).is_err());
        for (key, bad) in [
            ("host", "101.42.1.164"),
            ("host", "101.42.1.164:18081"),
            ("host", "other.example.org:18080"),
            ("x-forwarded-for", "192.0.2.1, 192.0.2.2"),
            ("x-forwarded-proto", "https"),
        ] {
            let mut changed = headers.clone();
            changed.remove(key);
            assert!(check(&changed).is_err());
            changed.insert(key, HeaderValue::from_static(bad));
            assert!(check(&changed).is_err());
            let mut duplicate = headers.clone();
            duplicate.append(key, headers[key].clone());
            assert!(check(&duplicate).is_err());
        }
    }

    #[test]
    fn only_a_trusted_proxy_can_assert_tls_and_the_local_test_mode_rejects_forwarding() {
        let peer = "127.0.0.1".parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("host", HeaderValue::from_static("127.0.0.1:8765"));
        assert_eq!(source(&headers, peer, None, true), Ok(peer));
        assert_eq!(
            source(&headers, peer, Some(peer), false),
            Err("tls_required")
        );
        headers.insert("x-forwarded-for", HeaderValue::from_static("192.0.2.1"));
        headers.insert("x-forwarded-proto", HeaderValue::from_static("https"));
        assert_eq!(source(&headers, peer, None, true), Err("tls_required"));
        assert_eq!(source(&headers, peer, None, false), Err("tls_required"));
        assert_eq!(
            source(&headers, peer, Some(peer), false),
            Ok("192.0.2.1".parse().unwrap())
        );
        headers.append("x-forwarded-proto", HeaderValue::from_static("http"));
        assert_eq!(source(&headers, peer, Some(peer), false), Err(BAD));
        for host in [
            "127.0.0.1.evil:123",
            "evil:127",
            "wrong@localhost:123",
            "localhost:0",
        ] {
            assert!(!local_authority(host));
        }
    }
}
