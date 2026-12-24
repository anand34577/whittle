//! Encryption of the secrets kept in the database: people's AI provider settings (with their keys) and the mail
//! password. The key lives outside the database, in WHITTLE_SECRET_KEY or a file in the data directory, so a copy of
//! the database or a backup alone doesn't give them away.
//!
//! A secret is stored as `enc:v1:` and base64 of a random nonce and the ChaCha20-Poly1305 ciphertext. Values an older
//! version stored as plain text are still read, and are encrypted when the server starts or the value is next saved.
//! A value written with another key can't be read: it counts as empty, so people are asked to enter it again.

use std::io::Write;

use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, CHACHA20_POLY1305, NONCE_LEN},
    rand::{SecureRandom, SystemRandom},
};
use sha2::{Digest, Sha256};
use sqlx::Row;

use crate::{db, random_token, settings, Config};

const PREFIX: &str = "enc:v1:";
/// The generated key, in the data directory.
pub const KEY_FILE: &str = "secret.key";
/// The `user_data` key that holds provider keys. Everything else there is no secret.
pub const AI_KEY: &str = "ai";

/// What a secret is for. It is authenticated with the ciphertext, so one can't be passed off as the other.
#[derive(Clone, Copy, Debug)]
pub enum Purpose {
    AiSettings,
    SmtpPassword,
}

impl Purpose {
    fn label(self) -> &'static [u8] {
        match self {
            Purpose::AiSettings => b"whittle ai settings",
            Purpose::SmtpPassword => b"whittle smtp password",
        }
    }
}

/// The value was encrypted with another key, or is damaged.
#[derive(Debug)]
pub struct Unreadable;

pub struct Secrets {
    key: LessSafeKey,
}

pub fn is_sealed(stored: &str) -> bool {
    stored.starts_with(PREFIX)
}

impl Secrets {
    fn from_text(text: &str) -> Self {
        let key = UnboundKey::new(&CHACHA20_POLY1305, &Sha256::digest(text.trim().as_bytes())).expect("a 32-byte key");
        Secrets { key: LessSafeKey::new(key) }
    }

    /// The key from the configuration, else from the key file, which is made on first use.
    pub fn open(config: &Config) -> Result<Self, String> {
        if let Some(k) = &config.secret_key {
            return Ok(Self::from_text(k));
        }
        let path = config.data.join(KEY_FILE);
        let read = || std::fs::read_to_string(&path).map_err(|e| format!("cannot read the secret key {}: {e}", path.display()));
        if !path.exists() {
            std::fs::create_dir_all(&config.data).map_err(|e| format!("cannot create the data directory {}: {e}", config.data.display()))?;
            create_key_file(&path).map_err(|e| format!("cannot create the secret key {}: {e}", path.display()))?;
        }
        let text = read()?;
        if text.trim().len() < 16 {
            return Err(format!("the secret key {} is empty or damaged. Put the original back, or delete the file to make a new key (saved AI keys and the mail password must then be entered again).", path.display()));
        }
        Ok(Self::from_text(&text))
    }

    pub fn seal(&self, purpose: Purpose, plain: &str) -> String {
        let mut nonce = [0u8; NONCE_LEN];
        SystemRandom::new().fill(&mut nonce).expect("the system's random numbers");
        let mut data = plain.as_bytes().to_vec();
        self.key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::from(purpose.label()), &mut data).expect("encrypting a small value");
        let mut out = nonce.to_vec();
        out.append(&mut data);
        format!("{PREFIX}{}", STANDARD_NO_PAD.encode(out))
    }

    /// The plain value. Text without the prefix was stored by an older version and is returned as it is.
    pub fn open_value(&self, purpose: Purpose, stored: &str) -> Result<String, Unreadable> {
        let Some(b64) = stored.strip_prefix(PREFIX) else { return Ok(stored.to_owned()) };
        let mut data = STANDARD_NO_PAD.decode(b64).map_err(|_| Unreadable)?;
        if data.len() < NONCE_LEN {
            return Err(Unreadable);
        }
        let mut sealed = data.split_off(NONCE_LEN);
        let nonce = Nonce::try_assume_unique_for_key(&data).map_err(|_| Unreadable)?;
        let plain = self.key.open_in_place(nonce, Aad::from(purpose.label()), &mut sealed).map_err(|_| Unreadable)?;
        String::from_utf8(plain.to_vec()).map_err(|_| Unreadable)
    }

    /// Encrypts the value of a `user_data` row if it holds secrets and isn't encrypted yet.
    pub fn sealed_user_data(&self, key: &str, value: &str) -> Option<String> {
        (key == AI_KEY && !is_sealed(value)).then(|| self.seal(Purpose::AiSettings, value))
    }

    /// Encrypts the mail password inside a `settings` row, if there is one that isn't encrypted yet.
    pub fn sealed_setting(&self, key: &str, value: &str) -> Option<String> {
        if key != settings::KEY {
            return None;
        }
        let mut v: serde_json::Value = serde_json::from_str(value).ok()?;
        let password = v.get("smtp")?.get("password")?.as_str().filter(|p| !p.is_empty() && !is_sealed(p))?;
        v["smtp"]["password"] = self.seal(Purpose::SmtpPassword, password).into();
        Some(v.to_string())
    }

    /// Encrypts what an older version (or an older backup) left in the database as plain text.
    pub async fn seal_existing(&self, pool: &db::Db) -> Result<(), sqlx::Error> {
        for r in sqlx::query("SELECT user_id, value FROM user_data WHERE key = $1").bind(AI_KEY).fetch_all(pool).await? {
            let (user, value): (String, String) = (r.try_get("user_id")?, r.try_get("value")?);
            if let Some(sealed) = self.sealed_user_data(AI_KEY, &value) {
                // Only if it is still what was read: the person may be saving at this moment.
                sqlx::query("UPDATE user_data SET value = $1 WHERE user_id = $2 AND key = $3 AND value = $4").bind(sealed).bind(user).bind(AI_KEY).bind(value).execute(pool).await?;
            }
        }
        if let Some(value) = db::get_setting(pool, settings::KEY).await? {
            if let Some(sealed) = self.sealed_setting(settings::KEY, &value) {
                db::set_setting(pool, settings::KEY, &sealed).await?;
            }
        }
        Ok(())
    }

    /// How many stored secrets this key can't read (they were encrypted with another one).
    pub async fn unreadable(&self, pool: &db::Db) -> Result<usize, sqlx::Error> {
        let mut n = 0;
        for r in sqlx::query("SELECT value FROM user_data WHERE key = $1").bind(AI_KEY).fetch_all(pool).await? {
            n += self.open_value(Purpose::AiSettings, &r.try_get::<String, _>("value")?).is_err() as usize;
        }
        let password = db::get_setting(pool, settings::KEY).await?.and_then(|v| serde_json::from_str::<serde_json::Value>(&v).ok()).and_then(|v| Some(v.get("smtp")?.get("password")?.as_str()?.to_owned()));
        n += password.is_some_and(|p| self.open_value(Purpose::SmtpPassword, &p).is_err()) as usize;
        Ok(n)
    }
}

/// Writes a new key that only the owner of the data directory can read. Losing a race to another process is fine.
fn create_key_file(path: &std::path::Path) -> std::io::Result<()> {
    // Written in full under another name first, so nobody can read half a key.
    let tmp = path.with_extension(format!("tmp{}", random_token(6)));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = options.open(&tmp).and_then(|mut f| {
        writeln!(f, "{}", random_token(32))?;
        f.sync_all()
    });
    #[cfg(unix)]
    if let Some(Ok(dir)) = path.parent().map(std::fs::metadata) {
        // A command run as root must not leave a key the service can't read.
        use std::os::unix::fs::MetadataExt;
        let _ = std::os::unix::fs::chown(&tmp, Some(dir.uid()), Some(dir.gid()));
    }
    // A hard link fails if the key exists by now, where a rename would replace it.
    let placed = written.and_then(|()| match std::fs::hard_link(&tmp, path) {
        Err(_) if path.exists() => Ok(()),
        Err(_) => std::fs::copy(&tmp, path).map(|_| ()), // a file system without hard links
        ok => ok,
    });
    let _ = std::fs::remove_file(&tmp);
    placed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_round_trip_only_with_their_key_and_purpose() {
        let (a, b) = (Secrets::from_text("one key"), Secrets::from_text("another key"));
        let sealed = a.seal(Purpose::AiSettings, "sk-test é");
        assert!(is_sealed(&sealed) && !sealed.contains("sk-test"));
        assert_ne!(sealed, a.seal(Purpose::AiSettings, "sk-test é"), "a fresh nonce each time");
        assert_eq!(a.open_value(Purpose::AiSettings, &sealed).unwrap(), "sk-test é");
        assert!(b.open_value(Purpose::AiSettings, &sealed).is_err());
        assert!(a.open_value(Purpose::SmtpPassword, &sealed).is_err());
        assert!(a.open_value(Purpose::AiSettings, &sealed[..sealed.len() - 3]).is_err());
        assert!(a.open_value(Purpose::AiSettings, "enc:v1:AAAA").is_err());
        assert_eq!(a.open_value(Purpose::AiSettings, "{\"old\":1}").unwrap(), "{\"old\":1}");
    }
}
