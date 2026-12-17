//! Only the central server can deliver email. SMTP uses implicit TLS or
//! mandatory STARTTLS, with certificate verification and no plaintext fallback.
use crate::account::setting;
use lettre::{
    AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
    message::{Mailbox, header::ContentType},
    transport::smtp::authentication::Credentials,
};
use serde_json::json;
use std::{
    fs::{File, OpenOptions},
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{task::spawn_blocking, time::timeout};

type Smtp = AsyncSmtpTransport<Tokio1Executor>;
pub enum Mail {
    Disabled,
    Smtp(Box<(Smtp, Mailbox)>),
    Local(Arc<Mutex<File>>),
}

fn required(name: &str) -> io::Result<String> {
    setting(name)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| io::Error::other(format!("missing {name}")))
}

impl Mail {
    pub fn load(dir: &Path, local: bool) -> io::Result<Self> {
        if local {
            if setting("WEAVORA_SMTP_HOST").is_some() {
                return Err(io::Error::other("account tests cannot use SMTP"));
            }
            let path = dir.join("test-mail.jsonl");
            if path.try_exists()? {
                super::account::check_private(&path)?;
            }
            let file = OpenOptions::new()
                .append(true)
                .create(true)
                .mode(0o600)
                .open(path)?;
            return Ok(Self::Local(Arc::new(Mutex::new(file))));
        }
        if setting("WEAVORA_SMTP_HOST").is_none() {
            return Ok(Self::Disabled);
        }
        let host = required("WEAVORA_SMTP_HOST")?;
        let (builder, default_port) = match setting("WEAVORA_SMTP_TLS").as_deref().unwrap_or("tls")
        {
            "tls" => (Smtp::relay(&host), 465),
            "starttls" => (Smtp::starttls_relay(&host), 587),
            _ => {
                return Err(io::Error::other(
                    "expected WEAVORA_SMTP_TLS=tls or starttls",
                ));
            }
        };
        let port = match setting("WEAVORA_SMTP_PORT") {
            Some(port) => port
                .parse::<u16>()
                .ok()
                .filter(|p| *p > 0)
                .ok_or_else(|| io::Error::other("invalid WEAVORA_SMTP_PORT"))?,
            None => default_port,
        };
        let credentials = Credentials::new(
            required("WEAVORA_SMTP_USER")?,
            required("WEAVORA_SMTP_PASSWORD")?,
        );
        let transport = builder
            .map_err(|_| io::Error::other("invalid SMTP TLS host"))?
            .port(port)
            .credentials(credentials)
            .timeout(Some(Duration::from_secs(8)))
            .build();
        let from = required("WEAVORA_SMTP_FROM")?
            .parse::<Mailbox>()
            .map_err(|_| io::Error::other("invalid WEAVORA_SMTP_FROM"))?;
        Ok(Self::Smtp(Box::new((transport, from))))
    }

    pub async fn send(&self, delivery: Delivery, ip_test: bool) -> Result<(), &'static str> {
        let Delivery {
            email,
            purpose,
            code,
        } = delivery;
        let error = "mail_unavailable";
        match self {
            Self::Disabled => Err(error),
            Self::Local(file) => {
                let file = Arc::clone(file);
                spawn_blocking(move || {
                    let line = json!({"email":email,"purpose":purpose,"code":code});
                    let mut out = file.lock().map_err(|_| error)?;
                    writeln!(out, "{line}").map_err(|_| error)
                })
                .await
                .map_err(|_| error)?
            }
            Self::Smtp(settings) => {
                let (what, english) = match purpose.as_str() {
                    "register" => ("注册账号", "create your account"),
                    "reset" => ("设置或重置密码", "reset your password"),
                    "login" => ("登录或注册", "sign in or register"),
                    "change" => ("更换当前邮箱", "change your email"),
                    "new" => ("绑定新邮箱", "verify your new email"),
                    "delete" => ("永久注销账号", "permanently delete your account"),
                    _ => return Err(error),
                };
                let (tag, warning) = if ip_test {
                    (
                        "[IP TEST] ",
                        "IP TEST · 仅供未加密的 IP 测试账号使用。\nOnly enter this code in IP test mode.\n\n",
                    )
                } else {
                    (
                        "",
                        "请勿在 IP 测试模式中输入此验证码。\nNever enter this code in IP test mode.\n\n",
                    )
                };
                let (transport, from) = settings.as_ref();
                let message = Message::builder()
                    .from(from.clone())
                    .header(ContentType::TEXT_PLAIN)
                    .to(Mailbox::new(None, email.parse().map_err(|_| error)?))
                    .subject(format!("{tag}Weavora · {what}验证码 / Code to {english}"))
                    .body(format!("{warning}您正在申请{what}。\n\n验证码为 {code}，5 分钟内有效。\n\n请勿向任何人转发验证码。如非本人操作，请忽略此邮件。\n\nWeavora code to {english} is {code}. It expires in 5 minutes. Do not share the code. If you did not request it, ignore this email."))
                    .map_err(|_| error)?;
                // SMTP replies can echo the recipient and diagnostic details.
                // Log a fixed category only, never the raw response or credentials.
                let reason = match timeout(Duration::from_secs(12), transport.send(message)).await {
                    Ok(Ok(_)) => return Ok(()),
                    Err(_) => "timeout",
                    Ok(Err(e)) if e.is_timeout() => "timeout",
                    Ok(Err(e)) if e.is_tls() => "tls",
                    Ok(Err(e)) => match e.status().map(u16::from) {
                        Some(530 | 534 | 535 | 538) => "authentication",
                        Some(400..=499) => "temporary",
                        Some(500..=599) => "rejected",
                        _ => "connection",
                    },
                };
                eprintln!("weavora-signald: SMTP delivery failed ({reason})");
                Err(error)
            }
        }
    }
}

pub struct Delivery {
    pub email: String,
    pub purpose: String,
    pub code: String,
}

#[cfg(test)]
#[path = "smtp_tests.rs"]
mod tests;
