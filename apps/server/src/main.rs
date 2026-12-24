//! whittle-server command line: run the server, manage accounts, back up,
//! restore, move to another database and check the installation. See HELP.

use std::net::SocketAddr;

use tokio::io::AsyncBufReadExt;
use whittle_server::{auth, build_state, db, router, tools, Config, Shared};

const HELP: &str = "whittle-server: self-hosted Whittle (web app, accounts, design storage)

USAGE:
  whittle-server                                   run the server
  whittle-server user add NAME [--email E] [--admin]   create a local account
  whittle-server user passwd NAME                  set a new password
  whittle-server user email NAME ADDRESS           set an account's email
  whittle-server user admin NAME on|off            grant or remove administrator rights
  whittle-server user list                         list accounts
  whittle-server backup FILE.zip                   back up accounts, settings and designs (safe while running)
  whittle-server restore FILE.zip [--force]        restore a backup (--force replaces existing data)
  whittle-server migrate-db URL [--force]          copy everything to another database, e.g.
                                                   postgres://user:pass@host/whittle
  whittle-server doctor                            check the configuration and dependencies
  whittle-server --version

Passwords are read from WHITTLE_PASSWORD, or from the first line of standard input.
Configuration is by environment variables; see docs/SELF_HOSTING.md.";

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info,tower_http=warn,sqlx=warn".into()))
        .init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match run(args).await {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("error: {e}");
            1
        }
    };
    std::process::exit(code);
}

async fn run(args: Vec<String>) -> Result<(), String> {
    let a: Vec<&str> = args.iter().map(String::as_str).collect();
    match a.as_slice() {
        ["--version" | "-V"] => {
            println!("whittle-server {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        ["--help" | "-h" | "help"] => {
            println!("{HELP}");
            Ok(())
        }
        [] | ["serve"] => serve().await,
        ["user", rest @ ..] => user_command(rest).await,
        ["backup", file] => {
            println!("{}", tools::backup(&Config::from_env()?, std::path::Path::new(file)).await?);
            Ok(())
        }
        ["restore", file, flags @ ..] => {
            println!("{}", tools::restore(&Config::from_env()?, std::path::Path::new(file), flags.contains(&"--force")).await?);
            Ok(())
        }
        ["migrate-db", url, flags @ ..] => {
            println!("{}", tools::migrate_db(&Config::from_env()?, url, flags.contains(&"--force")).await?);
            Ok(())
        }
        ["doctor"] => {
            let (report, ok) = tools::doctor(&Config::from_env()?).await;
            println!("{report}");
            if ok {
                Ok(())
            } else {
                Err("some checks failed".into())
            }
        }
        _ => Err(format!("unknown command. Try --help.\n\n{HELP}")),
    }
}

async fn serve() -> Result<(), String> {
    let mut config = Config::from_env()?;
    setup_token_for_fresh_server(&mut config).await?;
    if config.auth_none {
        tracing::warn!("WHITTLE_AUTH=none: anyone who can reach this server can open and change every design. Use only on a trusted network.");
    }
    if !config.web.join("index.html").exists() {
        tracing::warn!("no web app found at {} (set WHITTLE_WEB or run `npm run build`)", config.web.display());
    }
    let bind = config.bind.clone();
    let state = build_state(config).await?;
    let listener = tokio::net::TcpListener::bind(&bind).await.map_err(|e| format!("cannot listen on {bind}: {e}"))?;
    tracing::info!("Whittle {} is running on http://{bind}", env!("CARGO_PKG_VERSION"));
    axum::serve(listener, router(state).into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(shutdown_signal())
        .await
        .map_err(|e| e.to_string())
}

/// On a server with no accounts yet, whoever registers first becomes the administrator. Unless a setup token was
/// configured (or turned off with WHITTLE_SETUP_TOKEN=off), make one up and log it, so only the person who can read
/// the server's log can claim the server (audit X-4).
async fn setup_token_for_fresh_server(config: &mut Config) -> Result<(), String> {
    let off = std::env::var("WHITTLE_SETUP_TOKEN").is_ok_and(|v| v.trim().eq_ignore_ascii_case("off"));
    if off || config.auth_none || config.setup_token.is_some() {
        return Ok(());
    }
    tokio::fs::create_dir_all(&config.data)
        .await
        .map_err(|e| format!("cannot create the data directory {}: {e}", config.data.display()))?;
    let db = db::connect(&config.database_url).await.map_err(|e| format!("cannot open the database: {e}"))?;
    let fresh = db::user_count(&db).await.map_err(|e| e.to_string())? == 0;
    db.close().await;
    if fresh {
        let token = whittle_server::random_token(12);
        tracing::warn!(
            "No accounts yet. To create the administrator account, enter this setup token when you sign up: {token}               (It changes on every restart until the first account exists. Set WHITTLE_SETUP_TOKEN to choose your own.)"
        );
        config.setup_token = Some(token);
    }
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            s.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = term => {},
    }
    tracing::info!("shutting down");
}

async fn read_password() -> Result<String, String> {
    if let Ok(p) = std::env::var("WHITTLE_PASSWORD") {
        return Ok(p);
    }
    eprintln!("Password (input is not hidden; or set WHITTLE_PASSWORD):");
    let mut line = String::new();
    tokio::io::BufReader::new(tokio::io::stdin()).read_line(&mut line).await.map_err(|e| e.to_string())?;
    Ok(line.trim_end_matches(['\r', '\n']).to_owned())
}

async fn user_command(rest: &[&str]) -> Result<(), String> {
    let state: Shared = build_state(Config::from_env()?).await?;
    let err = |e: whittle_server::ApiError| e.1;
    match rest {
        ["add", name, flags @ ..] => {
            let admin = flags.contains(&"--admin");
            let email = flags.iter().position(|f| *f == "--email").and_then(|i| flags.get(i + 1)).copied();
            let email = auth::clean_email(&state, email, None, false).await.map_err(err)?;
            let password = read_password().await?;
            let u = auth::create_local_user(&state, name, Some(&password), None, email.as_deref(), admin).await.map_err(err)?;
            db::audit(&state.db, None, "user.create", Some(&u.username), "command line").await;
            println!("created {}{}", u.username, if u.is_admin { " (administrator)" } else { "" });
        }
        ["email", name, address] => {
            let u = db::user_by(&state.db, "username", name).await.map_err(|e| e.to_string())?.ok_or("no such user")?;
            let email = auth::clean_email(&state, Some(address), Some(&u.id), true).await.map_err(err)?;
            sqlx::query("UPDATE users SET email = $1 WHERE id = $2").bind(email).bind(&u.id).execute(&state.db).await.map_err(|e| e.to_string())?;
            // Changes made from the shell are in the activity log too (audit S-9).
            db::audit(&state.db, None, "user.update", Some(&u.username), "email, command line").await;
            println!("email updated for {}", u.username);
        }
        ["passwd", name] => {
            let u = db::user_by(&state.db, "username", name).await.map_err(|e| e.to_string())?.ok_or("no such user")?;
            let password = read_password().await?;
            auth::check_password_rules(&password, &u.username)?;
            let hash = auth::hash_password(password).await.map_err(err)?;
            sqlx::query("UPDATE users SET password_hash = $1 WHERE id = $2").bind(hash).bind(&u.id).execute(&state.db).await.map_err(|e| e.to_string())?;
            sqlx::query("DELETE FROM sessions WHERE user_id = $1").bind(&u.id).execute(&state.db).await.map_err(|e| e.to_string())?;
            db::audit(&state.db, None, "user.update", Some(&u.username), "password reset, command line").await;
            println!("password updated for {}", u.username);
        }
        ["admin", name, on @ ("on" | "off")] => {
            let u = db::user_by(&state.db, "username", name).await.map_err(|e| e.to_string())?.ok_or("no such user")?;
            // The same rule as in the app: the last active administrator keeps their rights (audit S-9).
            if *on == "off" && u.is_admin && !u.disabled {
                let admins: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE is_admin = 1 AND disabled = 0 AND id <> 'local'")
                    .fetch_one(&state.db)
                    .await
                    .map_err(|e| e.to_string())?;
                if admins <= 1 {
                    return Err("there must be at least one active administrator: make someone else one first".into());
                }
            }
            sqlx::query("UPDATE users SET is_admin = $1 WHERE id = $2").bind((*on == "on") as i64).bind(&u.id).execute(&state.db).await.map_err(|e| e.to_string())?;
            db::audit(&state.db, None, "user.update", Some(&u.username), if *on == "on" { "made administrator, command line" } else { "removed administrator, command line" }).await;
            println!("{} is {} an administrator", u.username, if *on == "on" { "now" } else { "no longer" });
        }
        ["list"] => {
            let rows = sqlx::query(&format!("SELECT {} FROM users WHERE id <> 'local' ORDER BY username", db::USER_COLUMNS))
                .fetch_all(&state.db)
                .await
                .map_err(|e| e.to_string())?;
            for r in rows {
                let u = db::user_from_row(&r).map_err(|e| e.to_string())?;
                println!(
                    "{:<24} {:<28} {:<32} {}{}{}",
                    u.username,
                    u.display_name,
                    u.email.as_deref().unwrap_or("-"),
                    if u.is_admin { "admin " } else { "" },
                    if u.sso { "sso " } else { "" },
                    if u.disabled { "disabled" } else { "" }
                );
            }
        }
        _ => return Err(format!("unknown user command.\n\n{HELP}")),
    }
    Ok(())
}
