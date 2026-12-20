//! Snapshot the credential under the account lock, do bounded Argon2id work
//! without that lock, then re-check authorization inside the session transaction.
use super::{
    Api, BAD, Codes, INTERNAL, MINUTE, Reply, SessionOptions, State, create_user, db, digest,
    email, find_user, label, start_session,
};
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier, password_hash::SaltString};
use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::Value;

const DENIED: &str = "invalid_credentials";

pub(super) fn route(path: &str) -> bool {
    matches!(
        path,
        "/v1/account/login" | "/v1/account/register" | "/v1/account/reset"
    )
}

fn hash_password(password: &str) -> Api<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| INTERNAL)?;
    let salt = SaltString::encode_b64(&bytes).map_err(|_| INTERNAL)?;
    // Argon2id v19, 19 MiB, two passes, one lane. Store parameters and salt
    // with the result in the standard PHC string format.
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|_| INTERNAL)
}

fn login_hash(
    tx: &Transaction<'_>,
    codes: &mut Codes,
    address: &str,
    now: i64,
) -> Api<Option<String>> {
    let key = digest(address);
    if codes.signins.len() >= 4096 && !codes.signins.contains_key(&key) {
        return Err("busy");
    }
    codes.signins.entry(key).or_default().take(now, MINUTE, 8)?;
    db(tx
        .query_row(
            "SELECT hash FROM passwords p JOIN users u ON u.id=p.user_id WHERE u.email=?",
            [address],
            |row| row.get(0),
        )
        .optional())
}

enum Operation<'a> {
    Login(Option<String>),
    Set {
        purpose: &'static str,
        code: &'a Value,
        name: Option<&'a str>,
    },
}

pub(super) struct Attempt<'a> {
    address: String,
    password: &'a str,
    operation: Operation<'a>,
    options: SessionOptions<'a>,
}

pub(super) struct Verified<'a> {
    attempt: Attempt<'a>,
    hash: String,
}

impl<'a> Attempt<'a> {
    pub(super) fn prepare(
        tx: &Transaction<'_>,
        codes: &mut Codes,
        action: &str,
        body: &'a Value,
        now: i64,
        ip_test: bool,
    ) -> Api<Self> {
        if action == "login" && body.get("code").is_some() {
            return Err(BAD);
        }
        let address = email(&body["email"])?;
        let options = SessionOptions::parse(body)?;
        // The isolated HTTP entry only accepts a site-specific client
        // derivation. It is itself replayable, never a production credential.
        let password = if ip_test {
            body["testCredential"]
                .as_str()
                .filter(|p| {
                    p.len() == 64
                        && p.bytes()
                            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                })
                .ok_or(BAD)?
        } else {
            body["password"]
                .as_str()
                .filter(|p| (8..=128).contains(&p.chars().count()) && !p.trim().is_empty())
                .ok_or("invalid_password")?
        };
        let operation = if action == "login" {
            Operation::Login(login_hash(tx, codes, &address, now)?)
        } else {
            let (purpose, name) = match action {
                "register" => (
                    "register",
                    body.get("name").map(|v| label(v, 20)).transpose()?,
                ),
                "reset" => ("reset", None),
                _ => return Err(BAD),
            };
            let code = &body["code"];
            // Reject invalid codes before allocating memory for a new hash.
            codes.verify(&address, purpose, "", code, now)?;
            Operation::Set {
                purpose,
                code,
                name,
            }
        };
        Ok(Self {
            address,
            password,
            operation,
            options,
        })
    }

    pub(super) fn compute(mut self) -> Api<Verified<'a>> {
        let hash = match &mut self.operation {
            Operation::Login(stored) => {
                let Some(hash) = stored.take() else {
                    // Unknown and pre-password accounts cost the same work.
                    hash_password(self.password)?;
                    return Err(DENIED);
                };
                let parsed = PasswordHash::new(&hash).map_err(|_| INTERNAL)?;
                Argon2::default()
                    .verify_password(self.password.as_bytes(), &parsed)
                    .map_err(|_| DENIED)?;
                hash
            }
            Operation::Set { .. } => hash_password(self.password)?,
        };
        Ok(Verified {
            attempt: self,
            hash,
        })
    }
}

impl Verified<'_> {
    pub(super) fn finish(self, state: &mut State, now: i64) -> Api<Reply> {
        let Attempt {
            address,
            operation,
            options,
            ..
        } = self.attempt;
        let tx = db(state.conn.transaction())?;
        let codes = &mut state.codes;
        let user_id = match operation {
            Operation::Login(_) => {
                // A reset, deletion or email change while hashing must not
                // allow the old credential to create a fresh session.
                db(tx
                    .query_row(
                        "SELECT user_id FROM passwords p JOIN users u ON u.id=p.user_id
                         WHERE u.email=? AND p.hash=?",
                        params![address, self.hash],
                        |r| r.get::<_, String>(0),
                    )
                    .optional())?
                .ok_or(DENIED)?
            }
            Operation::Set {
                purpose,
                code,
                name,
            } => {
                codes.verify(&address, purpose, "", code, now)?;
                codes.consume(&address, purpose);
                let user_id = match (purpose, find_user(&tx, &address)?) {
                    ("register", None) => create_user(&tx, &address, name, now)?,
                    ("register", Some(_)) => return Err("email_taken"),
                    ("reset", Some(user_id)) => {
                        db(tx.execute("DELETE FROM sessions WHERE user_id=?", [&user_id]))?;
                        user_id
                    }
                    ("reset", None) => return Err("not_found"),
                    _ => return Err(BAD),
                };
                db(tx.execute(
                    "INSERT INTO passwords(user_id,hash) VALUES(?,?)
                     ON CONFLICT(user_id) DO UPDATE SET hash=excluded.hash",
                    params![user_id, self.hash],
                ))?;
                codes.forget(&address);
                user_id
            }
        };
        let session = start_session(&tx, &user_id, options, now)?;
        db(tx.commit())?;
        codes.signins.remove(&digest(&address));
        Ok(Reply::Json(session))
    }
}
