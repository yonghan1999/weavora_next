use super::{Delivery, Mail, Smtp};
use lettre::transport::smtp::{
    authentication::Credentials,
    client::{Certificate, Tls, TlsParameters},
};
use std::{
    io::{BufRead, BufReader},
    process::{Command, Stdio},
    time::Duration,
};

// The private CA and mail sink exist only in this test. A production
// transport never trusts this root or overrides hostname verification.
#[tokio::test]
async fn encrypted_loopback_mail() {
    let mut sink = Command::new("python3")
        .args(["-B", "check/mailbox.py"])
        .stdout(Stdio::piped())
        .spawn()
        .expect("Run with Python 3 and openssl installed");
    let mut lines = BufReader::new(sink.stdout.take().unwrap()).lines();
    let port = lines.next().unwrap().unwrap().parse::<u16>().unwrap();
    let ca = std::fs::read(lines.next().unwrap().unwrap()).unwrap();
    let host = "127.0.0.1";
    for (mode, purpose, trusted) in [
        ("tls", "reset", true),
        ("starttls", "change", true),
        ("tls", "new", true),
        ("starttls", "delete", true),
        ("tls", "register", true),
        ("starttls", "reset", true),
        ("plaintext", "reset", false),
        ("untrusted", "reset", false),
    ] {
        let implicit = matches!(mode, "tls" | "untrusted");
        let mut builder = if implicit {
            Smtp::relay(host)
        } else {
            Smtp::starttls_relay(host)
        }
        .unwrap();
        if trusted {
            let params = TlsParameters::builder(host.to_string())
                .add_root_certificate(Certificate::from_pem(&ca).unwrap())
                .build()
                .unwrap();
            builder = builder.tls(if implicit {
                Tls::Wrapper(params)
            } else {
                Tls::Required(params)
            });
        }
        let transport = builder
            .port(port)
            .credentials(Credentials::new("test-sender".into(), "local-only".into()))
            .timeout(Some(Duration::from_secs(5)))
            .build();
        let mail = Mail::Smtp(Box::new((transport, "mail@example.test".parse().unwrap())));
        let result = mail
            .send(
                Delivery {
                    email: "player@example.test".to_owned(),
                    purpose: purpose.to_owned(),
                    code: "025781".to_owned(),
                },
                mode == "tls" && purpose == "reset",
            )
            .await;
        if trusted {
            assert_eq!(result, Ok(()), "encrypted mail failed for {purpose}");
        } else {
            assert_eq!(result, Err("mail_unavailable"), "{mode} must be rejected");
        }
    }
    assert!(sink.wait().unwrap().success());
}
