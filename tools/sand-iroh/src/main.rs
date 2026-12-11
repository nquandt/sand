//! sand-iroh: TCP connections as QUIC streams between two sandboxes, through one private iroh-relay
//! (docs/docker-design.md, "The tunnel through a relay in the VNet (design)", slice 1).
//!
//! - `sand-iroh id [--key PATH]` prints the endpoint ID (the public key) of this sandbox. It makes the key on first use.
//! - `sand-iroh listen --relay URL (--allow ID)... [--allow-file PATH] --to 127.0.0.1:PORT [--key PATH]` accepts
//!   connections only from the allowed endpoint IDs and sends each stream to the TCP port. The allow file is read again
//!   at each new connection, so the caller can change it with no restart. It prints `ready <endpoint ID>` when it has
//!   its home relay; with none after `--online-timeout` seconds (default 15) it exits with the reason (the relay denied
//!   the token, or the last error). On SIGTERM or SIGINT it closes its connections (a QUIC close to each peer) and
//!   exits.
//! - `sand-iroh connect --relay URL --endpoint ID --listen 127.0.0.1:PORT [--key PATH]` listens on the TCP port (0: a
//!   free one) and makes each TCP connection one QUIC stream to the endpoint. It prints `listening <address>`. When
//!   the listener closes the connection (it stopped, or it refused this endpoint), the next TCP connection fails at
//!   once (the caller asks the control plane, which starts the listener again); the one after makes a new connection.
//!   On SIGTERM or SIGINT it closes its connection and exits.
//!
//! Relay only: no IP transports, no address lookup, no n0 preset or service. The one relay URL (plain http on port 80
//! in a sandbox; the egress proxy adds the relay token) is the only network peer. The secret key stays in its file
//! (mode 0600) and is never printed.

mod args;
mod key;

use std::io;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use iroh::endpoint::{Connection, ConnectionError, RecvStream, RelayStatus, SendStream, VarInt, presets};
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayConfig, RelayMode, RelayUrl, SecretKey, Watcher};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;

use crate::args::{Command, ConnectArgs, ListenArgs};

/// The ALPN of the tunnel. A change of the stream format needs a new one.
pub const ALPN: &[u8] = b"sand/tcp/1";
/// The first bytes of each stream, from the connecting side: QUIC shows a stream to the peer only with data, and a
/// TCP protocol where the server speaks first would wait forever.
pub const HANDSHAKE: &[u8] = b"sand-iroh/1\n";
/// The wait for the home relay at the start of `listen` (`--online-timeout`). Below the 20 s that the start script of the
/// control plane waits for the line "ready" (RELAY_LISTEN_START), and long enough for the rules of the egress proxy to
/// arrive: the relay denies a request with no token, and iroh tries again with a backoff.
const ONLINE_TIMEOUT: Duration = Duration::from_secs(15);
/// While there is no home relay, a new net report this often (see `wait_online`).
const REPORT_AGAIN: Duration = Duration::from_secs(1);
/// The wait for a connection to the remote endpoint.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// Error codes on a stream or a connection.
const CODE_REFUSED: u32 = 1;
const CODE_FAILED: u32 = 2;

fn main() {
    let command = match args::parse(std::env::args().skip(1)) {
        Ok(command) => command,
        Err(error) => {
            eprintln!("sand-iroh: {error}\n\n{}", args::USAGE);
            std::process::exit(2);
        }
    };
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("the tokio runtime");
    let result = runtime.block_on(run(command));
    if let Err(error) = result {
        eprintln!("sand-iroh: {error:#}");
        std::process::exit(1);
    }
}

async fn run(command: Command) -> Result<()> {
    match command {
        Command::Version => {
            println!("sand-iroh {} (iroh 1.6.0)", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        Command::Id { key } => {
            let secret = key::load_or_create(&key)?;
            println!("{}", secret.public());
            Ok(())
        }
        Command::Listen(args) => listen(args).await,
        Command::Connect(args) => connect(args).await,
    }
}

/// An endpoint on the relay only: no IP transport, no address lookup.
async fn relay_endpoint(secret: SecretKey, relay: &RelayUrl, alpns: Vec<Vec<u8>>) -> Result<Endpoint> {
    Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::custom([relay.clone()]))
        .clear_ip_transports()
        .secret_key(secret)
        .alpns(alpns)
        .bind()
        .await
        .map_err(|error| anyhow!("the endpoint did not start: {error}"))
}

// == listen

/// The endpoint IDs that may connect: the `--allow` values and the lines of the allow file (read again each time).
#[derive(Clone)]
pub struct Allow {
    fixed: Vec<EndpointId>,
    file: Option<PathBuf>,
}

impl Allow {
    pub fn new(fixed: Vec<EndpointId>, file: Option<PathBuf>) -> Self {
        Self { fixed, file }
    }

    /// True if the endpoint may connect. A missing allow file allows nobody but `--allow`; a line that is not an
    /// endpoint ID is skipped.
    pub fn permits(&self, id: &EndpointId) -> bool {
        if self.fixed.contains(id) {
            return true;
        }
        let Some(file) = &self.file else { return false };
        match std::fs::read_to_string(file) {
            Ok(text) => parse_allow(&text).contains(id),
            Err(_) => false,
        }
    }
}

/// The endpoint IDs of an allow file: one a line; empty lines and lines that start with `#` are skipped.
pub fn parse_allow(text: &str) -> Vec<EndpointId> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| line.parse::<EndpointId>().ok())
        .collect()
}

async fn listen(args: ListenArgs) -> Result<()> {
    let secret = key::load_or_create(&args.key)?;
    let endpoint = relay_endpoint(secret, &args.relay, vec![ALPN.to_vec()]).await?;
    if let Err(reason) = wait_online(&endpoint, &args.relay, args.online_timeout).await {
        bail!("no connection to the relay {} in {} s: {reason}", args.relay, args.online_timeout.as_secs_f64());
    }
    println!("ready {}", endpoint.id());
    let allow = Arc::new(Allow::new(args.allow, args.allow_file));
    let stop = stop_signal();
    tokio::pin!(stop);
    loop {
        let incoming = tokio::select! {
            incoming = endpoint.accept() => match incoming {
                Some(incoming) => incoming,
                None => break,
            },
            _ = &mut stop => {
                close(&endpoint).await;
                return Ok(());
            }
        };
        let allow = allow.clone();
        let to = args.to;
        tokio::spawn(async move {
            let accepting = match incoming.accept() {
                Ok(accepting) => accepting,
                Err(error) => return eprintln!("sand-iroh: a connection failed: {error}"),
            };
            let connection = match accepting.await {
                Ok(connection) => connection,
                Err(error) => return eprintln!("sand-iroh: a connection failed: {error}"),
            };
            let remote = connection.remote_id();
            if !allow.permits(&remote) {
                eprintln!("sand-iroh: refused the endpoint {remote} (not allowed)");
                connection.close(VarInt::from_u32(CODE_REFUSED), b"not allowed");
                return;
            }
            serve_connection(connection, to).await;
        });
    }
    Ok(())
}

/// Wait for the home relay; after `timeout`, the reason there is none (`offline_reason`).
///
/// iroh takes its home relay only from a net report that reached the relay (an HTTP GET of `<relay>/ping`). Its first
/// report sends its probes within 0.4 s, each with a 3 s timeout, and the next report comes only from a timer of 20 to
/// 26 s. On a new sandbox on Azure the path to the relay through the egress proxy can hang for about 5 s at the start
/// (seen on the POC: the proxy allows the request and nothing comes back), so all the probes of the first report fail
/// and there is no new report before the timeout: no home relay, and the listener fails (docs/docker-design.md, "The
/// first connection of a new Docker host"). A change of the relay map makes iroh run a new report at once (after the
/// one in progress), thus the same relay is set again each `REPORT_AGAIN` until the endpoint is online.
///
/// The status of the home relay keeps a failure only until the next attempt: each attempt (a retry with a backoff, or
/// a new home relay) sets it to "connecting" again. Thus the wait keeps the last failure it saw, and a deadline in the
/// middle of an attempt still gives the reason (the relay denied the token), not "did not complete".
pub async fn wait_online(endpoint: &Endpoint, relay: &RelayUrl, timeout: Duration) -> Result<(), String> {
    let config: Arc<RelayConfig> = Arc::new(relay.clone().into());
    let deadline = tokio::time::Instant::now() + timeout;
    let online = endpoint.online();
    tokio::pin!(online);
    let mut again = tokio::time::interval_at(tokio::time::Instant::now() + REPORT_AGAIN, REPORT_AGAIN);
    again.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut status = endpoint.home_relay_status();
    // The last status with a failure (the relay denied the token, or another error).
    let mut failed = Vec::new();
    let mut watching = true;
    loop {
        tokio::select! {
            _ = &mut online => return Ok(()),
            _ = tokio::time::sleep_until(deadline) => return Err(offline_reason(&status.get(), &failed)),
            _ = again.tick() => {
                endpoint.insert_relay(relay.clone(), config.clone()).await;
            }
            changed = status.updated(), if watching => match changed {
                Ok(relays) if relays.iter().any(|relay| relay.last_error().is_some()) => failed = relays,
                Ok(_) => (),
                // Only when the endpoint is dropped; the status at the deadline is then the last one.
                Err(_) => watching = false,
            },
        }
    }
}

/// Why the endpoint has no home relay at the deadline: the failure in its status now, else the last failure that the
/// wait saw (`failed`), else no home relay at all (no answer to the probes), else an attempt still in progress. A
/// failure is the relay that denied the token (no header of the egress proxy, or a token that the relay does not take),
/// or another error of the relay connection.
pub fn offline_reason(now: &[RelayStatus], failed: &[RelayStatus]) -> String {
    let status = if now.iter().any(|relay| relay.last_error().is_some()) { now } else { failed };
    if let Some(reason) = status.iter().find_map(|relay| relay.auth_denied_reason()) {
        return format!("the relay denied the authentication ({reason})");
    }
    if let Some(error) = status.iter().find_map(|relay| relay.last_error()) {
        return format!("the last error of the relay connection: {error}");
    }
    if now.is_empty() {
        return "no home relay (no answer to the probes of /ping)".to_string();
    }
    "the relay connection did not complete".to_string()
}

/// SIGTERM (the `pkill` of a revocation, docs/docker-design.md) or SIGINT.
async fn stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        match signal(SignalKind::terminate()) {
            Ok(mut term) => {
                tokio::select! {
                    _ = term.recv() => {}
                    _ = tokio::signal::ctrl_c() => {}
                }
            }
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// Close each connection with a QUIC close (the peer knows at once, not after its idle timeout of about 30 s) and
/// wait for the peers to get it, at most 3 s.
async fn close(endpoint: &Endpoint) {
    let _ = tokio::time::timeout(Duration::from_secs(3), endpoint.close()).await;
}

/// Each stream of an allowed connection goes to the TCP port.
async fn serve_connection(connection: Connection, to: SocketAddr) {
    loop {
        let (send, recv) = match connection.accept_bi().await {
            Ok(streams) => streams,
            Err(_) => return,
        };
        tokio::spawn(async move {
            if let Err(error) = serve_stream(send, recv, to).await {
                eprintln!("sand-iroh: a stream to {to} failed: {error:#}");
            }
        });
    }
}

async fn serve_stream(mut send: SendStream, mut recv: RecvStream, to: SocketAddr) -> Result<()> {
    let mut handshake = [0u8; HANDSHAKE.len()];
    let read = tokio::time::timeout(Duration::from_secs(10), recv.read_exact(&mut handshake)).await;
    if !matches!(read, Ok(Ok(_))) || handshake != HANDSHAKE {
        let _ = send.reset(VarInt::from_u32(CODE_REFUSED));
        let _ = recv.stop(VarInt::from_u32(CODE_REFUSED));
        bail!("the stream did not start with the handshake");
    }
    let tcp = match TcpStream::connect(to).await {
        Ok(tcp) => tcp,
        Err(error) => {
            let _ = send.reset(VarInt::from_u32(CODE_FAILED));
            let _ = recv.stop(VarInt::from_u32(CODE_FAILED));
            return Err(error).context("the target does not accept the connection");
        }
    };
    forward(tcp, send, recv, |_| ()).await?;
    Ok(())
}

// == connect

/// The connection to the remote endpoint: made at the first TCP connection, made again when it closed.
struct Remote {
    endpoint: Endpoint,
    addr: EndpointAddr,
    connection: Mutex<Option<Link>>,
}

/// A connection, and whether a TCP connection already failed as a new one because the listener closed it.
#[derive(Clone)]
struct Link {
    connection: Connection,
    reported: Arc<AtomicBool>,
}

impl Link {
    /// After a failure of a stream. If the listener closed the connection and no byte came from it, the caller saw a
    /// connection that did not open (relay.ts: no answer of the Docker host) and asks the control plane again: the
    /// listener's close is reported. A stream that had bytes (an open `docker logs -f`) reports nothing: the caller
    /// sees the end of a connection that worked.
    fn failed(&self, received: bool) {
        if !received && closed_by_listener(&self.connection).is_some() {
            self.reported.store(true, Ordering::SeqCst);
        }
    }
}

/// The reason if the listener closed the connection on purpose (a QUIC close of the application): it stopped (SIGTERM,
/// a revocation, a stop of the Docker host) or it refused this endpoint. Not a timeout or a reset.
fn closed_by_listener(connection: &Connection) -> Option<String> {
    match connection.close_reason() {
        // `Endpoint::close` (the listener stops) closes each connection with code 0 and no reason.
        Some(ConnectionError::ApplicationClosed(close)) if close.reason.is_empty() && close.error_code == VarInt::from_u32(0) => {
            Some("it stopped".to_string())
        }
        Some(ConnectionError::ApplicationClosed(close)) => {
            Some(format!("code {}: {}", close.error_code, String::from_utf8_lossy(&close.reason)))
        }
        _ => None,
    }
}

impl Remote {
    /// The connection to use. A connection that the listener closed is dropped; if no TCP connection failed on it yet,
    /// this one fails at once with the reason: a new connection would wait `CONNECT_TIMEOUT` for an endpoint that just
    /// said it left, while the caller (relay.ts) asks the control plane, which starts the listener again. Thus the
    /// next TCP connection makes a new connection.
    async fn connection(&self, fresh: bool) -> Result<Link> {
        let mut current = self.connection.lock().await;
        if let Some(link) = current.as_ref() {
            if let Some(reason) = closed_by_listener(&link.connection) {
                let reported = link.reported.load(Ordering::SeqCst);
                *current = None;
                if !reported {
                    bail!("the listener closed the connection ({reason})");
                }
            } else if !fresh && link.connection.close_reason().is_none() {
                return Ok(link.clone());
            }
        }
        let connection = tokio::time::timeout(CONNECT_TIMEOUT, self.endpoint.connect(self.addr.clone(), ALPN))
            .await
            .map_err(|_| anyhow!("no connection to the endpoint in {} s", CONNECT_TIMEOUT.as_secs()))?
            .map_err(|error| anyhow!("no connection to the endpoint: {error}"))?;
        let link = Link { connection, reported: Arc::new(AtomicBool::new(false)) };
        *current = Some(link.clone());
        Ok(link)
    }

    async fn open(&self) -> Result<(Link, SendStream, RecvStream)> {
        let link = self.connection(false).await?;
        match link.connection.open_bi().await {
            Ok((send, recv)) => Ok((link, send, recv)),
            // The connection closed since its last use: a new one, unless the listener closed it (see `connection`).
            Err(_) => {
                let link = self.connection(true).await?;
                let (send, recv) = link.connection.open_bi().await?;
                Ok((link, send, recv))
            }
        }
    }
}

async fn connect(args: ConnectArgs) -> Result<()> {
    let secret = key::load_or_create(&args.key)?;
    let endpoint = relay_endpoint(secret, &args.relay, Vec::new()).await?;
    let listener = TcpListener::bind(args.listen).await.with_context(|| format!("cannot listen on {}", args.listen))?;
    let local = listener.local_addr()?;
    println!("listening {local}");
    let remote = Arc::new(Remote {
        endpoint,
        addr: EndpointAddr::new(args.endpoint).with_relay_url(args.relay.clone()),
        connection: Mutex::new(None),
    });
    let stop = stop_signal();
    tokio::pin!(stop);
    loop {
        let accepted = tokio::select! {
            accepted = listener.accept() => accepted,
            _ = &mut stop => {
                close(&remote.endpoint).await;
                return Ok(());
            }
        };
        let (tcp, _) = match accepted {
            Ok(accepted) => accepted,
            Err(error) => {
                eprintln!("sand-iroh: accept failed: {error}");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let remote = remote.clone();
        tokio::spawn(async move {
            let result = async {
                let (link, mut send, recv) = remote.open().await?;
                // The TCP connection closes only after `failed` (it is dropped at the end of this block or of
                // `forward`): the caller sees the failure after the state that decides the next connection.
                if let Err(error) = send.write_all(HANDSHAKE).await {
                    link.failed(false);
                    return Err(error.into());
                }
                forward(tcp, send, recv, |received| link.failed(received)).await?;
                anyhow::Ok(())
            }
            .await;
            if let Err(error) = result {
                eprintln!("sand-iroh: a connection failed: {error:#}");
            }
        });
    }
}

// == bytes

/// Copy bytes in both directions until both ends are done, with a half-close in each direction. An error on one side
/// resets the stream and calls `on_error` (with: did any byte come from the stream) before the TCP connection closes.
async fn forward(tcp: TcpStream, mut send: SendStream, mut recv: RecvStream, on_error: impl FnOnce(bool)) -> io::Result<()> {
    let _ = tcp.set_nodelay(true);
    let (mut tcp_read, mut tcp_write) = tcp.into_split();
    let mut received = false;
    let result = {
        let up = async {
            tokio::io::copy(&mut tcp_read, &mut send).await?;
            send.finish().map_err(io::Error::other)?;
            io::Result::Ok(())
        };
        let down = async {
            let mut buffer = vec![0u8; 64 * 1024];
            while let Some(count) = recv.read(&mut buffer).await.map_err(io::Error::other)? {
                received = true;
                tcp_write.write_all(&buffer[..count]).await?;
            }
            tcp_write.shutdown().await?;
            io::Result::Ok(())
        };
        tokio::pin!(up, down);
        let (mut up_done, mut down_done) = (false, false);
        loop {
            tokio::select! {
                result = &mut up, if !up_done => {
                    up_done = true;
                    if let Err(error) = result { break Err(error) }
                }
                result = &mut down, if !down_done => {
                    down_done = true;
                    if let Err(error) = result { break Err(error) }
                }
            }
            if up_done && down_done {
                break Ok(());
            }
        }
    };
    match &result {
        Err(_) => {
            on_error(received);
            let _ = send.reset(VarInt::from_u32(CODE_FAILED));
            let _ = recv.stop(VarInt::from_u32(CODE_FAILED));
        }
        // The peer has all the data before the stream goes.
        Ok(()) => {
            let _ = tokio::time::timeout(Duration::from_secs(10), send.stopped()).await;
        }
    }
    result
}

/// The default key file: the state folder of the sandbox.
pub fn default_key_path() -> PathBuf {
    match std::env::var_os("SAND_IROH_KEY") {
        Some(path) if !path.is_empty() => PathBuf::from(path),
        _ => match std::env::var_os("HOME") {
            Some(home) if !home.is_empty() => Path::new(&home).join(".sand/iroh/key"),
            _ => Path::new("/state/home/.sand/iroh/key").to_path_buf(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_allow_file_has_one_id_a_line() {
        let a = SecretKey::from_bytes(&[1u8; 32]).public();
        let b = SecretKey::from_bytes(&[2u8; 32]).public();
        let text = format!("# the grants of this listener\n{a}\n\n  {b}  \nnot-an-id\n");
        assert_eq!(parse_allow(&text), vec![a, b]);
    }

    #[test]
    fn only_allowed_endpoints_may_connect() {
        let dir = std::env::temp_dir().join(format!("sand-iroh-allow-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("allow");
        let a = SecretKey::from_bytes(&[1u8; 32]).public();
        let b = SecretKey::from_bytes(&[2u8; 32]).public();
        let c = SecretKey::from_bytes(&[3u8; 32]).public();
        let allow = Allow::new(vec![a], Some(file.clone()));
        // No file: only --allow.
        assert!(allow.permits(&a));
        assert!(!allow.permits(&b));
        // The file is read again at each check: a change needs no restart.
        std::fs::write(&file, format!("{b}\n")).unwrap();
        assert!(allow.permits(&b));
        assert!(!allow.permits(&c));
        std::fs::write(&file, "").unwrap();
        assert!(!allow.permits(&b));
        assert!(allow.permits(&a));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
