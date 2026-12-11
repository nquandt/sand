//! sand-relay: the relay of Sand's Docker tunnel (docs/docker-design.md, "The relay program"). It is the iroh-relay
//! server of n0 (the crate of the same release as the relay binary of Sand 0.31), with Sand's access check: a client
//! must send `Authorization: Bearer <relay grant token>` (src/control/relay-token.ts; the egress rules add it), or,
//! while SAND_RELAY_LEGACY_TOKEN is not "0", the master secret itself (the egress rules of Sand 0.31 and before).
//!
//! The settings (the environment of the relay container, infra/relay.bicep):
//!   IROH_RELAY_ACCESS_TOKEN  the master secret (the Key Vault secret relay-token); required, 16 or more characters
//!   SAND_RELAY_BIND          the address of the HTTP server (default 0.0.0.0:80; plain HTTP, no TLS, no QUIC)
//!   SAND_RELAY_METRICS       the address of the metrics server (default 0.0.0.0:9090; empty: none)
//!   SAND_RELAY_LEGACY_TOKEN  "0": refuse the master secret as a token (docs/upgrades/unreleased.md says when)
//!   RUST_LOG                 the log filter (default info)

mod token;

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use iroh_relay::server::{self as relay, Access, AccessControl, ClientRequest};
use tracing_subscriber::EnvFilter;

#[derive(Debug)]
struct GrantAccess {
    master: String,
    legacy: bool,
}

impl AccessControl for GrantAccess {
    async fn on_connect(&self, request: &ClientRequest) -> Access {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(u64::MAX);
        match request.auth_token().and_then(|value| token::check(&self.master, &value, now, self.legacy)) {
            Some(token::Admit::Grant) => Access::Allow,
            Some(token::Admit::Master) => {
                // The form of 0.31: the log says so (never the value), so an operator sees when it is no longer used.
                eprintln!("sand-relay: a client used the master secret (the egress rules of Sand 0.31 or before)");
                Access::Allow
            }
            None => Access::Deny { reason: None },
        }
    }
}

fn address(name: &str, fallback: &str) -> Result<Option<SocketAddr>> {
    let value = std::env::var(name).unwrap_or_else(|_| fallback.to_string());
    if value.is_empty() {
        return Ok(None);
    }
    Ok(Some(value.parse().with_context(|| format!("{name} must be an address with a port (given: {value})"))?))
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        .init();
    let master = std::env::var("IROH_RELAY_ACCESS_TOKEN").unwrap_or_default();
    // The value is a secret: no message names it.
    if master.chars().count() < 16 {
        bail!("IROH_RELAY_ACCESS_TOKEN must be set (16 or more characters)");
    }
    let legacy = std::env::var("SAND_RELAY_LEGACY_TOKEN").map(|v| v != "0").unwrap_or(true);
    let bind = address("SAND_RELAY_BIND", "0.0.0.0:80")?.context("SAND_RELAY_BIND must not be empty")?;
    let metrics = address("SAND_RELAY_METRICS", "0.0.0.0:9090")?;

    let mut relay_config = relay::RelayConfig::new(bind);
    relay_config.access = Arc::new(GrantAccess { master, legacy });
    let mut config = relay::ServerConfig::default();
    config.relay = Some(relay_config);
    config.metrics_addr = metrics;
    let mut server = relay::Server::spawn(config).await.context("the relay did not start")?;
    eprintln!(
        "sand-relay: listens on {} (the master secret as a token: {})",
        server.http_addr().map(|a| a.to_string()).unwrap_or_else(|| bind.to_string()),
        if legacy { "accepted" } else { "refused" }
    );
    tokio::select! {
        biased;
        _ = stop_signal() => (),
        _ = server.join() => (),
    }
    server.shutdown().await.context("the relay did not stop cleanly")?;
    Ok(())
}

/// SIGTERM (a stop of the container: relay-supervise sends it) or Ctrl-C.
#[cfg(unix)]
async fn stop_signal() {
    let mut term = match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
        Ok(term) => term,
        Err(_) => return std::future::pending().await,
    };
    tokio::select! {
        _ = tokio::signal::ctrl_c() => (),
        _ = term.recv() => (),
    }
}

#[cfg(not(unix))]
async fn stop_signal() {
    let _ = tokio::signal::ctrl_c().await;
}
