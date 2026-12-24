//! The storage limit per account (WHITTLE_USER_QUOTA_MB): designs with all their kept versions, and personal data
//! (settings and crash-recovery copies) together.

use std::{collections::HashMap, sync::Arc};

use axum::http::StatusCode;
use sqlx::Row;
use tokio::sync::{Mutex, OwnedMutexGuard};

use crate::{ApiError, ApiResult, Shared};

/// Settings up to this size are saved even when the account is full, so nobody is stuck unable to change a preference.
/// They still count, and there can only be a few dozen of them.
const ALWAYS_ALLOWED_BYTES: u64 = 64 * 1024;

/// One lock per account. It is held from the check until the data is written, so requests at the same time can't each
/// see the same free space.
#[derive(Default)]
pub struct Locks(Mutex<HashMap<String, Arc<Mutex<()>>>>);

impl Locks {
    pub async fn lock(&self, user: &str) -> OwnedMutexGuard<()> {
        let lock = {
            let mut all = self.0.lock().await;
            all.retain(|_, l| Arc::strong_count(l) > 1); // nobody holds or waits for the others
            all.entry(user.to_owned()).or_default().clone()
        };
        lock.lock_owned().await
    }
}

async fn designs_bytes(s: &Shared, user: &str) -> ApiResult<u64> {
    let n: i64 = sqlx::query_scalar("SELECT CAST(COALESCE(SUM(v.size), 0) AS BIGINT) FROM design_versions v JOIN designs d ON d.id = v.design_id WHERE d.owner_id = $1")
        .bind(user)
        .fetch_one(&s.db)
        .await?;
    Ok(n.max(0) as u64)
}

/// Personal data, oldest first: (key, bytes).
async fn data_sizes(s: &Shared, user: &str) -> ApiResult<Vec<(String, u64)>> {
    let rows = sqlx::query("SELECT key, CAST(OCTET_LENGTH(value) AS BIGINT) AS n FROM user_data WHERE user_id = $1 ORDER BY updated_at ASC").bind(user).fetch_all(&s.db).await?;
    rows.iter().map(|r| Ok((r.try_get("key")?, r.try_get::<i64, _>("n")?.max(0) as u64))).collect()
}

fn full(used: u64, quota: u64) -> ApiError {
    let mb = |b: u64| (b as f64 / 1048576.0).ceil() as u64;
    ApiError::new(
        StatusCode::INSUFFICIENT_STORAGE,
        format!(
            "There isn't enough room: your account is using {} MB of the {} MB this server allows for designs, their versions and recovery copies. Delete designs you no longer need, then try again.",
            mb(used),
            mb(quota)
        ),
    )
}

/// Check that `adding` bytes of design fit, given that the save lets go of `freed`. A real save matters more than
/// crash-recovery copies: if it only fits without some of those, their keys are returned, to be deleted once it is
/// saved. The copy of the design being saved goes first, then the oldest.
pub async fn check_design(s: &Shared, user: &str, design_id: Option<&str>, adding: u64, freed: u64) -> ApiResult<Vec<String>> {
    let quota = s.config.user_quota_bytes;
    if quota == 0 {
        return Ok(Vec::new());
    }
    let mut data = data_sizes(s, user).await?;
    let used = designs_bytes(s, user).await? + data.iter().map(|d| d.1).sum::<u64>();
    let mut after = used.saturating_sub(freed) + adding;
    let own = design_id.map(|id| format!("draft:{id}"));
    data.sort_by_key(|d| Some(&d.0) != own.as_ref()); // stable: the rest stay oldest first
    let mut drop = Vec::new();
    for (key, size) in data.into_iter().filter(|d| d.0.starts_with("draft:")) {
        if after <= quota {
            break;
        }
        after -= size;
        drop.push(key);
    }
    if after > quota {
        return Err(full(used, quota));
    }
    Ok(drop)
}

/// Check that a personal value fits. It replaces the one under the same key, and a smaller value is always accepted.
pub async fn check_data(s: &Shared, user: &str, key: &str, adding: u64) -> ApiResult<()> {
    let quota = s.config.user_quota_bytes;
    if quota == 0 || (adding <= ALWAYS_ALLOWED_BYTES && !key.starts_with("draft:")) {
        return Ok(());
    }
    let data = data_sizes(s, user).await?;
    let old = data.iter().find(|d| d.0 == key).map_or(0, |d| d.1);
    let used = designs_bytes(s, user).await? + data.iter().map(|d| d.1).sum::<u64>();
    if adding > old && used - old + adding > quota {
        return Err(full(used, quota));
    }
    Ok(())
}
