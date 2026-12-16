//! Browser bindings, proxy trust and backpressure. Neither SQLite nor SMTP
//! runs under a signaling lock, and SMTP never holds a database transaction.
use super::{Accounts, Api, BAD, INTERNAL, Mail, Reply, digest, now_ms};
use axum::{
    body::{Body, to_bytes},
    http::{HeaderMap, HeaderValue, Method, Request, StatusCode, uri::Authority},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{io, net::IpAddr, time::Duration};
use tokio::{task::spawn_blocking, time::timeout};

pub fn route(path: &str) -> bool {
    ["/v1/account/", "/v1/rooms/", "/v1/social/"]
        .iter()
        .any(|prefix| path.starts_with(prefix))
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

fn response(result: Api<Value>) -> Response {
    let (status, body) = match result {
        Ok(value) => (StatusCode::OK, value),
        Err(error) => {
            let status = match error {
                "unauthorized" => StatusCode::UNAUTHORIZED,
                "forbidden" | "tls_required" => StatusCode::FORBIDDEN,
                "not_found" => StatusCode::NOT_FOUND,
                "busy" => StatusCode::TOO_MANY_REQUESTS,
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
        let mut res = match source(req.headers(), peer, proxy, local) {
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
            Ok(ip) => response(self.handle(ip, req).await),
        };
        res.headers_mut()
            .insert("vary", HeaderValue::from_static("Origin"));
        if let Some(value) = origin {
            res.headers_mut()
                .insert("access-control-allow-origin", value);
        }
        res
    }

    async fn handle(&self, ip: IpAddr, req: Request<hyper::body::Incoming>) -> Api<Value> {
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
        let path = req.uri().path().to_string();
        let raw = timeout(
            Duration::from_secs(5),
            to_bytes(Body::new(req.into_body()), 32 * 1024),
        )
        .await
        .map_err(|_| BAD)?
        .map_err(|_| BAD)?;
        let body: Value = serde_json::from_slice(&raw).map_err(|_| BAD)?;
        let allowed = |invite: &str| {
            crate::rooms::validate_publish(invite, |url| {
                matches!(self.mail, Mail::Local(_))
                    || (url.starts_with("wss://") && self.registry.lease(url).is_some())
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
        let slot = self
            .requests
            .clone()
            .try_acquire_owned()
            .map_err(|_| "busy")?;
        let state = self.state.clone();
        let reply = spawn_blocking(move || {
            let _slot = slot;
            state
                .lock()
                .map_err(|_| INTERNAL)?
                .dispatch(&path, &token, &body, ip, now_ms())
        })
        .await
        .map_err(|_| INTERNAL)??;
        match reply {
            Reply::Json(value) => {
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
                let result = self.mail.send(delivery).await;
                let state = self.state.clone();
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
