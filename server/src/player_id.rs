//! Public player numbers are only for exact friend lookup. The random account
//! key remains the sole identity for authorization, messages and membership.
use rusqlite::{Connection, TransactionBehavior, params};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub(crate) fn schema(conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // Keep the identifier reserved after deletion, without retaining a link
    // to the deleted account. Never let an old ID resolve to a different user.
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS player_ids(
            player_id TEXT PRIMARY KEY NOT NULL
              CHECK(length(player_id)=8 AND player_id NOT GLOB '*[^0-9]*' AND player_id NOT LIKE '0%'),
            user_id TEXT UNIQUE REFERENCES users(id) ON DELETE SET NULL
        ) WITHOUT ROWID;
        CREATE TEMP VIEW IF NOT EXISTS players AS
            SELECT u.id,u.name,p.player_id FROM users u JOIN player_ids p ON p.user_id=u.id;",
    )?;
    // The same transaction covers all existing users, including accounts
    // created by an older server during a rollback. Never rewrite a mapping.
    {
        let mut missing = tx.prepare(
            "SELECT id FROM users u WHERE u.id>?1 AND NOT EXISTS
             (SELECT 1 FROM player_ids p WHERE p.user_id=u.id)
             ORDER BY u.id LIMIT 512",
        )?;
        let mut after = String::new();
        loop {
            let batch = missing
                .query_map([&after], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if batch.is_empty() {
                break;
            }
            for uid in batch {
                assign(&tx, &uid)?;
                after = uid;
            }
        }
    }
    tx.commit()?;
    Ok(())
}

pub(crate) fn assign(conn: &Connection, uid: &str) -> Result<()> {
    allocate(conn, uid, || {
        loop {
            let n = getrandom::u32().map_err(|_| "player number randomness unavailable")?;
            if n < u32::MAX - u32::MAX % 90_000_000 {
                return Ok(10_000_000 + n % 90_000_000);
            }
        }
    })
}

fn allocate(
    conn: &Connection,
    uid: &str,
    mut candidate: impl FnMut() -> Result<u32>,
) -> Result<()> {
    let mut insert = conn.prepare_cached(
        "INSERT INTO player_ids(player_id,user_id) VALUES(?1,?2)
         ON CONFLICT(player_id) DO NOTHING",
    )?;
    for _ in 0..64 {
        if insert.execute(params![candidate()?.to_string(), uid])? == 1 {
            return Ok(());
        }
    }
    Err("could not reserve an unused player number".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys=ON; CREATE TABLE users(id TEXT PRIMARY KEY, name TEXT);",
        )
        .unwrap();
        conn
    }

    #[test]
    fn migration_is_batched_idempotent_and_only_assigns_missing_users() {
        let mut conn = db();
        conn.execute_batch(
            "WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<1031)
            INSERT INTO users SELECT printf('%032x',i),'同名' FROM ids;",
        )
        .unwrap();
        schema(&mut conn).unwrap();
        conn.execute_batch(
            "CREATE TEMP TABLE first AS SELECT * FROM player_ids;
            INSERT INTO users VALUES ('new','同名');",
        )
        .unwrap();
        schema(&mut conn).unwrap();
        let kept: i64 = conn
            .query_row(
                "SELECT count(*) FROM first JOIN player_ids USING(user_id,player_id)",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(kept, 1031);
        let total: i64 = conn
            .query_row("SELECT count(DISTINCT player_id) FROM players", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(total, 1032);
    }

    #[test]
    fn collision_retries_cannot_reassign_deleted_or_live_numbers() {
        let mut conn = db();
        schema(&mut conn).unwrap();
        conn.execute_batch("INSERT INTO users VALUES ('old','A'),('live','B'),('new','C');")
            .unwrap();
        allocate(&conn, "old", || Ok(10_000_000)).unwrap();
        allocate(&conn, "live", || Ok(99_999_999)).unwrap();
        conn.execute("DELETE FROM users WHERE id='old'", [])
            .unwrap();
        let mut candidates = [10_000_000, 99_999_999, 21_345_678].into_iter();
        allocate(&conn, "new", || Ok(candidates.next().unwrap())).unwrap();
        let actual: String = conn
            .query_row("SELECT player_id FROM players WHERE id='new'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(actual, "21345678");
        {
            let tx = conn.transaction().unwrap();
            tx.execute("INSERT INTO users VALUES('retry','D')", [])
                .unwrap();
            assert!(allocate(&tx, "retry", || Ok(10_000_000)).is_err());
        }
        let total: i64 = conn
            .query_row("SELECT count(*) FROM users", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total, 2);
    }
}
