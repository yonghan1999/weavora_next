//! Central-only account, session and membership transactions. Signal nodes
//! never instantiate this state. One connection also owns the in-memory
//! temporary tables used for presence and active rooms.
use crate::{
    account_mail::{Delivery, Mail},
    rooms, social, turn,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    env,
    fs::OpenOptions,
    io,
    net::IpAddr,
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::Path,
    sync::{Arc, Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::sync::Semaphore;

#[path = "account_http.rs"]
mod http;
pub(crate) use http::local_request;
pub use http::route;
#[path = "account_password.rs"]
mod password;
#[path = "player_id.rs"]
pub(crate) mod player_id;
#[cfg(test)]
#[path = "account_tests.rs"]
mod tests;

type Api<T> = Result<T, &'static str>;
const BAD: &str = "invalid_request";
const AUTH: &str = "unauthorized";
const WRONG: &str = "invalid_code";
const INTERNAL: &str = "internal";
const MINUTE: i64 = 60_000;
const SESSION: i64 = 30 * 24 * 60 * MINUTE;
const TEMPORARY: i64 = 24 * 60 * MINUTE;
const IDLE: i64 = 30 * MINUTE;
const CHECKPOINT: i64 = 2 * MINUTE;

pub fn digest(value: &str) -> [u8; 32] {
    Sha256::digest(value.as_bytes()).into()
}

fn random<const N: usize>() -> Api<String> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).map_err(|_| INTERNAL)?;
    Ok(bytes.iter().map(|n| format!("{n:02x}")).collect())
}

pub fn id() -> Api<String> {
    random::<16>()
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn db<T>(result: rusqlite::Result<T>) -> Api<T> {
    result.map_err(|_| INTERNAL)
}

pub fn check_private(path: &Path) -> io::Result<()> {
    let metadata = path.symlink_metadata()?;
    if !metadata.is_file() || metadata.permissions().mode() & 0o077 != 0 {
        return Err(io::Error::other(
            "expected private central data file (0600)",
        ));
    }
    Ok(())
}

// Read the optional service credential exactly once, without exposing its
// contents through process arguments, Docker inspect or interpolation.
static SETTINGS: OnceLock<HashMap<String, String>> = OnceLock::new();

fn decode_settings(data: &str) -> io::Result<HashMap<String, String>> {
    let mut settings = HashMap::new();
    let invalid = || io::Error::other("invalid or duplicate central setting");
    for line in data
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
    {
        let (key, value) = line.split_once('=').ok_or_else(invalid)?;
        if !matches!(
            key,
            "WEAVORA_SMTP_HOST"
                | "WEAVORA_SMTP_PORT"
                | "WEAVORA_SMTP_TLS"
                | "WEAVORA_SMTP_FROM"
                | "WEAVORA_SMTP_USER"
                | "WEAVORA_SMTP_PASSWORD"
                | "WEAVORA_TURN_URLS"
                | "WEAVORA_TURN_SECRET"
                | "WEAVORA_GUEST_TURN"
                | "WEAVORA_ACCOUNT_ORIGINS"
                | "WEAVORA_IP_TEST_CENTER"
        ) || value.is_empty()
            || value.chars().any(char::is_control)
            || settings.insert(key.to_owned(), value.to_owned()).is_some()
        {
            return Err(invalid());
        }
    }
    Ok(settings)
}

pub(crate) fn setting(name: &str) -> Option<String> {
    SETTINGS
        .get()
        .and_then(|map| map.get(name))
        .cloned()
        .or_else(|| env::var(name).ok())
}

// This service, when explicitly enabled, owns a different SQLite connection,
// login challenges and rate limits. A plaintext request cannot select the
// normal account store even by supplying a real bearer token.
struct IpTest {
    center: String,
    state: Arc<Mutex<State>>,
}

impl IpTest {
    fn open(
        dir: &Path,
        center: String,
        proxy: Option<IpAddr>,
        registry: &crate::registry::Registry,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        if proxy.is_none()
            || !registry.is_official(&center)
            || crate::registry::ip_test_authority(&center).is_none()
        {
            return Err("WEAVORA_IP_TEST_CENTER needs a trusted proxy and an official ws://public-IP[:port]/ws entry".into());
        }
        let state = State::open(&dir.join("accounts-ip-test.sqlite3"), true)?;
        Ok(Self { center, state })
    }
}

pub struct Accounts {
    state: Arc<Mutex<State>>,
    ip_test: Option<IpTest>,
    registry: Arc<crate::registry::Registry>,
    mail: Mail,
    origins: Vec<String>,
    requests: Arc<Semaphore>,
    deliveries: Arc<Semaphore>,
    pending_mail: Semaphore,
    hashes: Arc<Semaphore>,
    pending_hashes: Semaphore,
}
impl Accounts {
    pub fn open(
        dir: &Path,
        proxy: Option<IpAddr>,
        registry: Arc<crate::registry::Registry>,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let local = match env::var("WEAVORA_ACCOUNT_TEST").as_deref() {
            Ok("1") if proxy.is_none() => true,
            Err(_) | Ok("0") => false,
            _ => return Err("account tests require WEAVORA_ACCOUNT_TEST=1 without a proxy".into()),
        };
        if let Some(path) = env::var_os("WEAVORA_ACCOUNT_FILE") {
            if local {
                return Err("test mode cannot load central credentials".into());
            }
            let path = Path::new(&path);
            let metadata = path.symlink_metadata()?;
            if !metadata.is_file()
                || metadata.len() > 16384
                || metadata.permissions().mode() & 0o037 != 0
            {
                return Err("unsafe central credentials file".into());
            }
            let data = std::fs::read_to_string(path)?;
            let values = decode_settings(&data)?;
            SETTINGS
                .set(values)
                .map_err(|_| "central credentials already loaded")?;
        }
        let ip_test = setting("WEAVORA_IP_TEST_CENTER")
            .map(|center| IpTest::open(dir, center, proxy, &registry))
            .transpose()?;
        let mail = Mail::load(dir, local)?;
        let origins = http::origins()?;
        let path = dir.join(if local {
            "accounts-test.sqlite3"
        } else {
            "accounts.sqlite3"
        });
        Ok(Self {
            state: State::open(&path, false)?,
            ip_test,
            registry,
            mail,
            origins,
            requests: Arc::new(Semaphore::new(48)),
            pending_mail: Semaphore::new(24),
            hashes: Arc::new(Semaphore::new(2)),
            pending_hashes: Semaphore::new(12),
            deliveries: Arc::new(Semaphore::new(4)),
        })
    }
}

struct State {
    conn: Connection,
    codes: Codes,
    ip_test: bool,
}

// A socket retains the session and account identifiers. Never put a reusable account
// secret into a signaling message, a URL, or a room's forwarded payload.
pub(crate) struct Access {
    pub(crate) player: String,
    state: Arc<Mutex<State>>,
    id: String,
}

impl Access {
    pub async fn live(&self) -> bool {
        let state = self.state.clone();
        let id = self.id.clone();
        tokio::task::spawn_blocking(move || {
            state
                .lock()
                .is_ok_and(|s| s.active(&id, now_ms()).is_some())
        })
        .await
        .unwrap_or(false)
    }
}

impl Accounts {
    pub async fn redeem(&self, ticket: &str, numbers: bool, test: bool) -> Option<Access> {
        if ticket.len() != 64 || !ticket.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let state = if test {
            self.ip_test.as_ref()?.state.clone()
        } else {
            self.state.clone()
        };
        let hash = digest(ticket);
        let slot = self.requests.clone().try_acquire_owned().ok()?;
        tokio::task::spawn_blocking(move || {
            let _slot = slot;
            let (id, player) = state.lock().ok()?.redeem(hash, numbers, now_ms())?;
            Some(Access { state, id, player })
        })
        .await
        .ok()?
    }
}

impl State {
    fn active(&self, id: &str, now: i64) -> Option<String> {
        self.conn
            .query_row(
                "SELECT s.user_id FROM sessions s LEFT JOIN session_activity a ON s.id=a.id
             WHERE s.id=?1 AND s.expires_at>?2 AND
             (s.idle_until IS NULL OR coalesce(a.deadline,s.idle_until)>?2)",
                params![id, now],
                |row| row.get(0),
            )
            .ok()
    }

    fn redeem(&self, hash: [u8; 32], numbers: bool, now: i64) -> Option<(String, String)> {
        let id: String = self.conn.query_row(
            "DELETE FROM socket_tickets WHERE hash=? AND numbers=? AND deadline>? RETURNING session_id",
            params![hash,numbers,now], |row| row.get(0)
        ).ok()?;
        self.active(&id, now).map(|user| (id, user))
    }
}

enum Work<'a> {
    Ready(Reply),
    Password(password::Attempt<'a>),
}

enum Reply {
    Json(Value),
    Email(Delivery),
}

struct Session {
    user: String,
    id: String,
    email: String,
}

fn session(tx: &Transaction<'_>, token: &str, now: i64) -> Api<Session> {
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AUTH);
    }
    let (auth, persisted, active) = db(tx
        .query_row(
            "SELECT user_id,s.id,email,s.idle_until,a.deadline FROM sessions s
             JOIN users u ON u.id=s.user_id LEFT JOIN session_activity a ON a.id=s.id
             WHERE s.token_hash=? AND s.expires_at>?",
            params![digest(token), now],
            |row| {
                Ok((
                    Session {
                        user: row.get(0)?,
                        id: row.get(1)?,
                        email: row.get(2)?,
                    },
                    row.get::<_, Option<i64>>(3)?,
                    row.get::<_, Option<i64>>(4)?,
                ))
            },
        )
        .optional())?
    .ok_or(AUTH)?;
    if let Some(saved) = persisted {
        if active.unwrap_or(saved) <= now {
            return Err(AUTH);
        }
        // Heartbeats usually touch only the in-memory table. On restart use
        // the last durable deadline, never extend access based on downtime.
        let next = now + IDLE;
        db(tx.execute(
            "INSERT OR REPLACE INTO session_activity(id,deadline) VALUES(?,?)",
            params![auth.id, next],
        ))?;
        if next >= saved + CHECKPOINT {
            db(tx.execute(
                "UPDATE sessions SET idle_until=? WHERE id=?",
                params![next, auth.id],
            ))?;
        }
    }
    Ok(auth)
}

fn user(tx: &Transaction<'_>, me: &str) -> Api<Value> {
    db(tx.query_row(
        "SELECT u.id,u.name,u.email,p.player_id FROM users u
         JOIN player_ids p ON p.user_id=u.id WHERE u.id=?1",
        [me],
        |row| {
            Ok(
                json!({"id":row.get::<_,String>(0)?,"name":row.get::<_,String>(1)?,
                       "email":row.get::<_,String>(2)?,"playerId":row.get::<_,String>(3)?}),
            )
        },
    ))
}

fn email(value: &Value) -> Api<String> {
    let email = value
        .as_str()
        .ok_or("invalid_email")?
        .trim()
        .to_ascii_lowercase();
    // Require one bare ASCII mailbox, never a display name or an address list.
    let (local, host) = email.split_once('@').ok_or("invalid_email")?;
    if !email.is_ascii()
        || email.len() > 254
        || local.len() > 64
        || !host.contains('.')
        || !local
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".!#$%&'*+-/=?^_`{|}~".contains(&c))
        || !host.split('.').all(|s| {
            !s.is_empty()
                && !s.starts_with('-')
                && !s.ends_with('-')
                && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
        || email.parse::<lettre::Address>().is_err()
    {
        return Err("invalid_email");
    }
    Ok(email)
}

fn label(value: &Value, max: usize) -> Api<&str> {
    let s = value.as_str().ok_or("invalid_name")?.trim();
    if s.is_empty() || s.chars().count()>max || s.chars().any(|c| c.is_control()
        || matches!(c, '\u{061c}'|'\u{200e}'|'\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')) {
        return Err("invalid_name")
    }
    Ok(s)
}

impl State {
    fn open(path: &Path, ip_test: bool) -> Result<Arc<Mutex<Self>>, Box<dyn std::error::Error>> {
        if !path.try_exists()? {
            OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(path)?;
        }
        check_private(path)?;
        if ip_test && path.symlink_metadata()?.nlink() != 1 {
            return Err("expected an isolated IP test database".into());
        }
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW;
        let mut state = Self::new(Connection::open_with_flags(path, flags)?)?;
        // The store, not the lifetime of the process, separates the two sites.
        state.ip_test = ip_test;
        Ok(Arc::new(Mutex::new(state)))
    }

    fn new(mut conn: Connection) -> Result<Self, Box<dyn std::error::Error>> {
        conn.execute_batch(
            "PRAGMA foreign_keys=ON;
            PRAGMA temp_store=MEMORY;
            PRAGMA secure_delete=ON;
            CREATE TABLE IF NOT EXISTS users(
                id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
                created_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS passwords(
                user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
                hash TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS sessions(
                id TEXT PRIMARY KEY, token_hash BLOB UNIQUE NOT NULL,
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                device TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, idle_until INTEGER);
            CREATE INDEX IF NOT EXISTS session_user ON sessions(user_id,created_at);
            CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires_at);
            CREATE INDEX IF NOT EXISTS session_idle ON sessions(idle_until) WHERE idle_until IS NOT NULL;
             CREATE TEMP TABLE session_activity(id TEXT PRIMARY KEY,deadline INTEGER NOT NULL);
             CREATE TEMP TABLE socket_tickets(hash BLOB PRIMARY KEY, session_id TEXT NOT NULL,
                numbers INTEGER NOT NULL, deadline INTEGER NOT NULL);
             CREATE INDEX socket_expiry ON socket_tickets(deadline);
             CREATE INDEX socket_session ON socket_tickets(session_id);",
        )?;
        player_id::schema(&mut conn)?;
        rooms::schema(&conn)?;
        social::schema(&conn)?;
        // SQLite foreign keys cannot cross from these in-memory tables into
        // main.sessions. Cover every logout, revocation and automatic eviction
        // in the same transaction, without leaving a stale invitation online.
        conn.execute_batch(
            "CREATE TEMP TRIGGER drop_room_access AFTER DELETE ON main.sessions BEGIN
                DELETE FROM session_activity WHERE id=OLD.id;
                DELETE FROM socket_tickets WHERE session_id=OLD.id;
                DELETE FROM live_rooms WHERE host_session=OLD.id;
                DELETE FROM entry_proofs WHERE session_id=OLD.id;
                DELETE FROM verified_peers WHERE session_id=OLD.id;
            END;",
        )?;
        Ok(Self {
            conn,
            codes: Codes::default(),
            ip_test: false,
        })
    }

    #[cfg(test)]
    fn dispatch(
        &mut self,
        path: &str,
        token: &str,
        body: &Value,
        ip: IpAddr,
        now: i64,
    ) -> Api<Reply> {
        match self.begin(path, token, body, ip, now)? {
            Work::Ready(reply) => Ok(reply),
            Work::Password(attempt) => attempt.compute()?.finish(self, now),
        }
    }

    fn begin<'a>(
        &mut self,
        path: &str,
        token: &str,
        body: &'a Value,
        ip: IpAddr,
        now: i64,
    ) -> Api<Work<'a>> {
        let (section, action) = path
            .strip_prefix("/v1/")
            .and_then(|s| s.split_once('/'))
            .ok_or(BAD)?;
        if !body.is_object()
            || (self.ip_test && body.get("password").is_some())
            || (!self.ip_test && body.get("testCredential").is_some())
        {
            return Err(BAD);
        }
        let Self {
            conn,
            codes,
            ip_test,
        } = self;
        let tx = db(conn.transaction())?;
        let signing_in = password::route(path);
        let public = signing_in
            || path == "/v1/account/status"
            || (path == "/v1/account/code"
                && matches!(body["purpose"].as_str(), Some("register" | "reset")));
        let auth = (!public).then(|| session(&tx, token, now));
        let media =
            matches!(section, "rooms" | "social") && matches!(action, "upload" | "download");
        codes.admit(
            ip,
            media,
            auth.as_ref().and_then(|a| a.as_ref().ok()),
            signing_in
                || (section == "rooms" && action == "redeem")
                || (section == "account" && matches!(action, "email" | "delete")),
            now,
        )?;
        if media && matches!(auth, Some(Ok(_))) {
            // Keep room renewals and text usable during large transfers.
            let window = if action == "download" {
                &mut codes.downloads
            } else {
                &mut codes.uploads
            };
            window.take(now, 1000, 12).map_err(|_| "media_wait")?;
        }
        if !media {
            crate::attachments::sweep(&tx, now)?;
        }
        let reply = match (section, action) {
            ("account", "status") => {
                if !token.is_empty() || !body.as_object().is_some_and(|v| v.is_empty()) {
                    return Err(BAD);
                }
                Reply::Json(json!({"login":"password", "rememberDays":SESSION/(24*60*MINUTE)}))
            }
            ("account", "code") => {
                let address = email(&body["email"])?;
                let purpose = body["purpose"].as_str().ok_or(BAD)?;
                let scope = match purpose {
                    "register" | "reset" => String::new(),
                    "change" | "delete" | "new" => {
                        let auth = auth.ok_or(AUTH)??;
                        if (purpose == "new") == (address == auth.email) {
                            return Err("invalid_email");
                        }
                        auth.id
                    }
                    _ => return Err(BAD),
                };
                Reply::Email(codes.issue(ip, address, purpose, scope, now)?)
            }
            _ if signing_in => {
                return password::Attempt::prepare(&tx, codes, action, body, now, *ip_test)
                    .map(Work::Password);
            }
            _ => {
                let auth = auth.ok_or(AUTH)??;
                let me = &auth.user;
                let value = match (section, action) {
                    ("rooms", _) => rooms::dispatch(&tx, me, &auth.id, action, body, now)?,
                    ("social", _) => social::dispatch(&tx, me, action, body, now)?,
                    ("account", "turn") => {
                        rooms::assert_active(&tx, me, body, now)?;
                        turn::credentials(me, now)?
                    }
                    ("account", _) => manage(&tx, codes, &auth, action, body, now)?,
                    _ => return Err("not_found"),
                };
                Reply::Json(value)
            }
        };
        db(tx.commit())?;
        Ok(Work::Ready(reply))
    }
}

fn find_user(tx: &Transaction<'_>, address: &str) -> Api<Option<String>> {
    db(tx
        .query_row("SELECT id FROM users WHERE email=?", [address], |row| {
            row.get(0)
        })
        .optional())
}

fn create_user(tx: &Transaction<'_>, address: &str, name: Option<&str>, now: i64) -> Api<String> {
    let uid = id()?;
    let name = name
        .map(str::to_owned)
        .unwrap_or_else(|| format!("Player-{}", &uid[..6]));
    db(tx.execute(
        "INSERT INTO users(id,name,email,created_at) VALUES(?,?,?,?)",
        params![uid, name, address, now],
    ))?;
    player_id::assign(tx, &uid).map_err(|_| INTERNAL)?;
    Ok(uid)
}

struct SessionOptions<'a> {
    remember: bool,
    device: &'a str,
}

impl<'a> SessionOptions<'a> {
    fn parse(body: &'a Value) -> Api<Self> {
        let remember = body
            .get("remember")
            .map(|v| v.as_bool().ok_or(BAD))
            .transpose()?
            .unwrap_or(false);
        let device = match body.get("device") {
            Some(d) => label(d, 48)?,
            None => "Weavora",
        };
        Ok(Self { remember, device })
    }
}

fn start_session(
    tx: &Transaction<'_>,
    user_id: &str,
    SessionOptions { remember, device }: SessionOptions<'_>,
    now: i64,
) -> Api<Value> {
    let token = random::<32>()?;
    let expires = now + if remember { SESSION } else { TEMPORARY };
    let idle = (!remember).then_some(now + IDLE);
    db(tx.execute(
        "DELETE FROM sessions WHERE expires_at<=?1 OR (idle_until<=?1 AND NOT EXISTS(
            SELECT 1 FROM session_activity a WHERE a.id=sessions.id AND a.deadline>?1))",
        [now],
    ))?;
    db(tx.execute("DELETE FROM sessions WHERE id IN
        (SELECT id FROM sessions WHERE user_id=? ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET 15)",[user_id]))?;
    db(tx.execute(
        "INSERT INTO sessions(id,token_hash,user_id,device,created_at,expires_at,idle_until)
        VALUES(?,?,?,?,?,?,?)",
        params![id()?, digest(&token), user_id, device, now, expires, idle],
    ))?;
    Ok(json!({"token":token,"expiresAt":expires,"user":user(tx,user_id)?}))
}

fn manage(
    tx: &Transaction<'_>,
    codes: &mut Codes,
    auth: &Session,
    action: &str,
    body: &Value,
    now: i64,
) -> Api<Value> {
    let me = &auth.user;
    match action {
        "ticket" => {
            let numbers = match body["service"].as_str() {
                Some("numbers") => true,
                Some("room") => false,
                _ => return Err(BAD),
            };
            db(tx.execute("DELETE FROM socket_tickets WHERE deadline<=?", [now]))?;
            let count: i64 = db(tx.query_row(
                "SELECT count(*) FROM socket_tickets WHERE session_id=?",
                [&auth.id],
                |row| row.get(0),
            ))?;
            if count >= 32 {
                return Err("busy");
            }
            let ticket = random::<32>()?;
            db(tx.execute(
                "INSERT INTO socket_tickets VALUES(?,?,?,?)",
                params![digest(&ticket), auth.id, numbers, now + 20_000],
            ))?;
            Ok(json!({"ticket":ticket}))
        }
        "me" => Ok(json!({"user":user(tx,me)?})),
        "profile" => {
            let name = label(&body["name"], 20)?;
            db(tx.execute("UPDATE users SET name=? WHERE id=?", params![name, me]))?;
            Ok(json!({"user":user(tx,me)?}))
        }
        "sessions" => {
            let mut stmt = db(tx.prepare(
                "SELECT s.id,device,created_at,expires_at FROM sessions s
                LEFT JOIN session_activity a ON a.id=s.id
                WHERE user_id=?1 AND expires_at>?2 AND (s.idle_until IS NULL OR coalesce(a.deadline,s.idle_until)>?2)
                ORDER BY created_at DESC,s.rowid DESC",
            ))?;
            let rows = db(stmt.query_map(params![me, now], |r| {
                let id = r.get::<_, String>(0)?;
                Ok(
                    json!({"id":id,"current":id==auth.id,"device":r.get::<_,String>(1)?,
                    "createdAt":r.get::<_,i64>(2)?,"expiresAt":r.get::<_,i64>(3)?}),
                )
            }))?;
            Ok(json!({"sessions":db(rows.collect::<rusqlite::Result<Vec<_>>>())?}))
        }
        "revoke" | "logout" => {
            let id = if action == "logout" {
                &auth.id
            } else {
                body["id"].as_str().ok_or(BAD)?
            };
            if db(tx.execute(
                "DELETE FROM sessions WHERE user_id=? AND id=?",
                params![me, id],
            ))? == 0
            {
                return Err("not_found");
            }
            Ok(json!({"ok":true}))
        }
        "email" => {
            let address = email(&body["email"])?;
            if address == auth.email {
                return Err("invalid_email");
            }
            codes.verify(&auth.email, "change", &auth.id, &body["oldCode"], now)?;
            codes.verify(&address, "new", &auth.id, &body["newCode"], now)?;
            codes.consume(&auth.email, "change");
            codes.consume(&address, "new");
            if db(tx.execute(
                "UPDATE OR IGNORE users SET email=? WHERE id=?",
                params![address, me],
            ))? == 0
            {
                return Err("email_taken");
            }
            db(tx.execute(
                "DELETE FROM sessions WHERE user_id=? AND id<>?",
                params![me, auth.id],
            ))?;
            // An earlier login email must not grant access to a newly bound address.
            codes.forget(&address);
            codes.forget(&auth.email);
            Ok(json!({"user":user(tx,me)?}))
        }
        "delete" => {
            codes.verify(&auth.email, "delete", &auth.id, &body["code"], now)?;
            codes.forget(&auth.email);
            rooms::delete_user(tx, me)?;
            social::delete_user(tx, me)?;
            db(tx.execute("DELETE FROM users WHERE id=?", [me]))?;
            Ok(json!({"ok":true}))
        }
        _ => Err("not_found"),
    }
}

#[derive(Default)]
struct Window {
    reset: i64,
    count: u32,
}
impl Window {
    fn take(&mut self, now: i64, duration: i64, max: u32) -> Api<()> {
        if now >= self.reset {
            self.reset = now + duration;
            self.count = 0;
        }
        if self.count >= max {
            return Err("busy");
        }
        self.count += 1;
        Ok(())
    }
}

struct Challenge {
    hash: [u8; 32],
    scope: String,
    sent: i64,
    remaining: u8,
}

#[derive(Default)]
struct Client {
    requests: Window,
    signed: Window,
    attempts: Window,
    mail: Window,
    recipients: HashSet<[u8; 32]>,
}

#[derive(Default)]
struct Codes {
    clients: HashMap<IpAddr, Client>,
    players: HashMap<String, Window>,
    transfers: HashMap<String, Window>,
    uploads: Window,
    downloads: Window,
    global: Window,
    mailboxes: HashMap<String, Window>,
    signins: HashMap<[u8; 32], Window>,
    // Consuming a challenge or changing a mailbox invalidates codes,
    // but must not release that recipient's one-minute resend limit.
    cooldowns: HashMap<(String, String), i64>,
    pending: HashMap<(String, String), Challenge>,
    codes: HashMap<(String, String), Challenge>,
    sweep: i64,
}

pub(crate) fn network(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V6(addr) => IpAddr::V6((u128::from(addr) & (u128::MAX << 64)).into()),
        v4 => v4,
    }
}

impl Codes {
    fn admit(
        &mut self,
        ip: IpAddr,
        media: bool,
        auth: Option<&Session>,
        verifying: bool,
        now: i64,
    ) -> Api<()> {
        if now >= self.sweep {
            self.sweep = now + MINUTE;
            self.clients.retain(|_, c| {
                c.requests
                    .reset
                    .max(c.signed.reset)
                    .max(c.attempts.reset)
                    .max(c.mail.reset)
                    > now
            });
            self.transfers.retain(|_, w| w.reset > now);
            self.players.retain(|_, w| w.reset > now);
            self.signins.retain(|_, w| w.reset > now);
            self.mailboxes.retain(|_, w| w.reset > now);
            self.cooldowns.retain(|_, until| *until > now);
            self.pending.retain(|_, code| code.sent + MINUTE > now);
            self.codes.retain(|_, code| code.sent + 5 * MINUTE > now);
        }
        let ip = network(ip);
        if self.clients.len() >= 4096 && !self.clients.contains_key(&ip) {
            return Err("busy");
        }
        let limits = self.clients.entry(ip).or_default();
        if let Some(auth) = auth {
            // No individual device should starve a 12-player group behind
            // one IPv4 address. Keep unauthenticated traffic separate.
            if media {
                return self
                    .transfers
                    .entry(auth.user.clone())
                    .or_default()
                    .take(now, MINUTE, 600);
            }
            self.players
                .entry(auth.user.clone())
                .or_default()
                .take(now, MINUTE, 150)?;
            limits.signed.take(now, MINUTE, 1800)?;
        } else {
            limits.requests.take(now, MINUTE, 480)?;
        }
        if verifying {
            limits.attempts.take(now, MINUTE, 30)?
        }
        Ok(())
    }

    fn issue(
        &mut self,
        ip: IpAddr,
        email: String,
        purpose: &str,
        scope: String,
        now: i64,
    ) -> Api<Delivery> {
        let key = (email.clone(), purpose.to_owned());
        if self.cooldowns.get(&key).is_some_and(|until| now < *until) {
            return Err("busy");
        }
        let client = self.clients.entry(network(ip)).or_default();
        if client.mail.reset <= now {
            client.recipients.clear();
        }
        let recipient = digest(&email);
        if client.recipients.len() >= 15 && !client.recipients.contains(&recipient) {
            return Err("busy");
        }
        // A party behind one NAT can retry existing recipients. This does not
        // raise the ceiling on unsolicited mail to distinct addresses.
        client.mail.take(now, 15 * MINUTE, 30)?;
        self.global.take(now, 15 * MINUTE, 300)?;
        self.mailboxes
            .entry(email.clone())
            .or_default()
            .take(now, 15 * MINUTE, 8)?;
        client.recipients.insert(recipient);
        let code = loop {
            let v = getrandom::u32().map_err(|_| INTERNAL)?;
            if v < 4_294_000_000 {
                break format!("{:06}", v % 1_000_000);
            }
        };
        self.cooldowns.insert(key.clone(), now + MINUTE);
        self.pending.insert(
            key,
            Challenge {
                hash: digest(&code),
                scope,
                sent: now,
                remaining: 5,
            },
        );
        Ok(Delivery {
            email,
            purpose: purpose.to_owned(),
            code,
        })
    }

    // Accept a code only after delivery. Invalidation or a newer request while
    // waiting for the SMTP server must not revive an outdated challenge.
    fn delivered(&mut self, email: String, purpose: String, hash: [u8; 32]) -> Api<()> {
        let key = (email, purpose);
        if !self.pending.get(&key).is_some_and(|slot| slot.hash == hash) {
            return Err(WRONG);
        }
        let slot = self.pending.remove(&key).ok_or(WRONG)?;
        self.codes.insert(key, slot);
        Ok(())
    }

    fn failed(&mut self, email: String, purpose: String, hash: [u8; 32]) {
        let key = (email, purpose);
        if self.pending.get(&key).is_some_and(|slot| slot.hash == hash)
            && let Some(slot) = self.pending.remove(&key)
        {
            // A failed resend must not invalidate a previously delivered code.
            // Keep a short backoff as well as the normal 15-minute quotas.
            self.cooldowns.insert(key, slot.sent + 15_000);
        }
    }

    fn verify(
        &mut self,
        email: &str,
        purpose: &str,
        scope: &str,
        value: &Value,
        now: i64,
    ) -> Api<()> {
        let code = value
            .as_str()
            .filter(|s| s.len() == 6 && s.bytes().all(|b| b.is_ascii_digit()))
            .ok_or(WRONG)?;
        let slot = self
            .codes
            .get_mut(&(email.to_owned(), purpose.to_owned()))
            .ok_or(WRONG)?;
        if slot.remaining == 0 || now >= slot.sent + 5 * MINUTE || slot.scope != scope {
            return Err(WRONG);
        }
        // Count wrong guesses only. A valid code is rechecked after password
        // hashing, then consumed atomically with the account mutation.
        if slot.hash.ct_eq(&digest(code)).into() {
            Ok(())
        } else {
            slot.remaining -= 1;
            Err(WRONG)
        }
    }

    fn consume(&mut self, email: &str, purpose: &str) {
        let key = (email.to_owned(), purpose.to_owned());
        self.codes.remove(&key);
        self.pending.remove(&key);
    }

    fn forget(&mut self, email: &str) {
        self.pending.retain(|(recipient, _), _| recipient != email);
        self.codes.retain(|(recipient, _), _| recipient != email);
    }
}
