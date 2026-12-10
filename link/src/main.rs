//! sand-link: the connection program of sand. It uses iroh, thus two computers
//! connect with only outbound traffic, and each side knows the other side by
//! its endpoint ID (a public key).
//!
//!   sand-link id      --key <file>
//!   sand-link serve   --key <file> --allow <file> [--ssh-port <port>]
//!   sand-link connect --key <file> <endpoint ID>
//!   sand-link bridge  --key <file>
//!   sand-link ssh     --key <file> <endpoint ID>
//!   sand-link get     --key <file> <endpoint ID> <path in the sandbox> <local path>
//!   sand-link put     --key <file> <endpoint ID> <local path> <path in the sandbox>
//!
//! `serve` runs in a sandbox. It accepts a connection only from an endpoint ID
//! in the allow file (one ID in each line). It checks the allow file again for
//! each stream, and each 15 seconds for each open connection.
//!
//! There are two protocols (ALPN):
//! - `sand/terminal/1`: each stream is one terminal. The first frame tells the
//!   command, and `serve` starts it in a pseudo terminal.
//! - `sand/stream/1`: each stream is one operation with bytes that have no
//!   encoding: the SSH service of the sandbox, or a copy of a file or a folder.
//!   See stream.rs.
//!
//! `connect` joins its standard input and output to one terminal stream of a `serve`.
//! `bridge` does the same for many streams: a local program connects to a TCP
//! port on 127.0.0.1 and sends the line "<secret> <endpoint ID>" first.
//! `ssh` joins its standard input and output to the SSH service (an SSH ProxyCommand).
//! `get` and `put` copy a file or a folder, and print one JSON line with the result.
//!
//! The frames of a terminal stream: one byte for the type, four bytes for the length
//! (big-endian), then the data.
//!   To the sandbox:   's' start (JSON), 'd' terminal input, 'w' size (columns and rows, two bytes each).
//!   From the sandbox: 'd' terminal output, 'x' exit code (four bytes), 'e' error text.

mod stream;
#[cfg(test)]
mod tests;
mod transfer;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use iroh::endpoint::{Connection, RecvStream, SendStream, presets};
use iroh::{Endpoint, EndpointId, SecretKey};
use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use serde::Deserialize;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

use stream::Services;

const ALPN: &[u8] = b"sand/terminal/1";
/// The time between two checks of the allow file for an open connection.
const RECHECK: Duration = Duration::from_secs(15);
/// The largest frame that `serve` accepts.
const MAX_FRAME: usize = 1 << 20;

#[derive(Deserialize)]
struct Start {
    argv: Vec<String>,
    cwd: Option<String>,
    #[serde(default)]
    env: HashMap<String, String>,
    cols: Option<u16>,
    rows: Option<u16>,
}

/// Read the key file. Make it if it does not exist.
fn load_key(path: &Path) -> Result<SecretKey> {
    if let Ok(text) = std::fs::read_to_string(path) {
        let bytes = hex(text.trim()).ok_or_else(|| anyhow!("the key file {} is not valid", path.display()))?;
        return Ok(SecretKey::from_bytes(&bytes));
    }
    let key = SecretKey::generate();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).ok();
    }
    let text: String = key.to_bytes().iter().map(|b| format!("{b:02x}")).collect();
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(path)
        .and_then(|mut file| file.write_all(text.as_bytes()))
        .with_context(|| format!("cannot write the key file {}", path.display()))?;
    Ok(key)
}

fn hex(text: &str) -> Option<[u8; 32]> {
    if text.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(text.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some(out)
}

struct Args {
    key: PathBuf,
    allow: Option<PathBuf>,
    ssh_port: Option<u16>,
    rest: Vec<String>,
}

fn parse(args: &[String]) -> Result<Args> {
    let mut key = None;
    let mut allow = None;
    let mut ssh_port = None;
    let mut rest = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--key" => {
                key = args.get(i + 1).map(PathBuf::from);
                i += 1;
            }
            "--allow" => {
                allow = args.get(i + 1).map(PathBuf::from);
                i += 1;
            }
            "--ssh-port" => {
                let text = args.get(i + 1).ok_or_else(|| anyhow!("give --ssh-port <port>"))?;
                ssh_port = Some(text.parse::<u16>().map_err(|_| anyhow!("--ssh-port needs a port number"))?);
                i += 1;
            }
            other => rest.push(other.to_string()),
        }
        i += 1;
    }
    Ok(Args { key: key.ok_or_else(|| anyhow!("give --key <file>"))?, allow, ssh_port, rest })
}

async fn endpoint(key: SecretKey, accept: bool) -> Result<Endpoint> {
    let mut builder = Endpoint::builder(presets::N0).secret_key(key);
    if accept {
        builder = builder.alpns(vec![ALPN.to_vec(), stream::ALPN.to_vec()]);
        // A fixed UDP port: a docker sandbox publishes it on 127.0.0.1 of the host, thus the host has a direct path.
        if let Ok(text) = std::env::var("SAND_LINK_PORT") {
            let port: u16 = text.trim().parse().map_err(|_| anyhow!("SAND_LINK_PORT is not a port number"))?;
            builder = builder.bind_addr((std::net::Ipv4Addr::UNSPECIFIED, port))?;
        }
    }
    Ok(builder.bind().await?)
}

async fn write_frame<W: AsyncWrite + Unpin>(out: &mut W, kind: u8, data: &[u8]) -> std::io::Result<()> {
    let mut head = [0u8; 5];
    head[0] = kind;
    head[1..].copy_from_slice(&(data.len() as u32).to_be_bytes());
    out.write_all(&head).await?;
    out.write_all(data).await
}

async fn read_frame<R: AsyncRead + Unpin>(input: &mut R) -> Result<Option<(u8, Vec<u8>)>> {
    let mut head = [0u8; 5];
    match input.read_exact(&mut head).await {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error.into()),
    }
    let length = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
    if length > MAX_FRAME {
        bail!("a frame is too large");
    }
    let mut data = vec![0u8; length];
    input.read_exact(&mut data).await?;
    Ok(Some((head[0], data)))
}

fn allowed(file: &Path, id: &EndpointId) -> bool {
    let text = id.to_string();
    std::fs::read_to_string(file).map(|list| list.lines().any(|line| line.trim() == text)).unwrap_or(false)
}

async fn serve(args: Args) -> Result<()> {
    let allow = args.allow.ok_or_else(|| anyhow!("give --allow <file>"))?;
    let endpoint = endpoint(load_key(&args.key)?, true).await?;
    println!("{{\"endpoint\":\"{}\"}}", endpoint.id());
    serve_endpoint(endpoint, allow, Services { ssh_port: args.ssh_port }).await;
    Ok(())
}

/// Accept connections of the endpoints in the allow file.
async fn serve_endpoint(endpoint: Endpoint, allow: PathBuf, services: Services) {
    let services = Arc::new(services);
    while let Some(incoming) = endpoint.accept().await {
        let allow = allow.clone();
        let services = services.clone();
        tokio::spawn(async move {
            let connection = match incoming.await {
                Ok(connection) => connection,
                Err(error) => return eprintln!("sand-link: a connection failed: {error}"),
            };
            let remote = connection.remote_id();
            if !allowed(&allow, &remote) {
                eprintln!("sand-link: refused the endpoint {remote}");
                connection.close(1u32.into(), b"refused");
                return;
            }
            serve_connection(connection, allow, services).await;
        });
    }
}

async fn serve_connection(connection: Connection, allow: PathBuf, services: Arc<Services>) {
    let remote = connection.remote_id();
    let streams = connection.alpn() == stream::ALPN;
    // An endpoint that goes out of the allow file loses its open connections in RECHECK.
    let watch = connection.clone();
    let watch_allow = allow.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = watch.closed() => break,
                _ = tokio::time::sleep(RECHECK) => if !allowed(&watch_allow, &remote) {
                    eprintln!("sand-link: closed the connection of the endpoint {remote}: it is not in the allow file now");
                    watch.close(3u32.into(), b"revoked");
                    break;
                },
            }
        }
    });
    while let Ok((send, recv)) = connection.accept_bi().await {
        if !allowed(&allow, &remote) {
            eprintln!("sand-link: refused a stream of the endpoint {remote}");
            connection.close(1u32.into(), b"refused");
            break;
        }
        let services = services.clone();
        tokio::spawn(async move {
            if streams {
                stream::serve(send, recv, &services).await;
                return;
            }
            let mut send = send;
            if let Err(error) = terminal(&mut send, recv).await {
                write_frame(&mut send, b'e', error.to_string().as_bytes()).await.ok();
            }
            send.finish().ok();
        });
    }
}

/// Run one command in a pseudo terminal and join it to the stream.
async fn terminal(send: &mut SendStream, mut recv: RecvStream) -> Result<()> {
    let start: Start = match read_frame(&mut recv).await? {
        Some((b's', data)) => serde_json::from_slice(&data).context("the start frame is not valid")?,
        _ => bail!("the first frame must be the start frame"),
    };
    let (program, arguments) = start.argv.split_first().ok_or_else(|| anyhow!("the command is empty"))?;
    let size = |cols: u16, rows: u16| PtySize { cols: cols.max(1), rows: rows.max(1), pixel_width: 0, pixel_height: 0 };
    let pair = native_pty_system()
        .openpty(size(start.cols.unwrap_or(80), start.rows.unwrap_or(24)))
        .map_err(|error| anyhow!("cannot open a pseudo terminal: {error}"))?;
    let mut command = CommandBuilder::new(program);
    command.args(arguments);
    if let Some(cwd) = &start.cwd {
        command.cwd(cwd);
    }
    command.env("TERM", "xterm-256color");
    for (name, value) in &start.env {
        command.env(name, value);
    }
    let mut child = pair.slave.spawn_command(command).map_err(|error| anyhow!("cannot start {program}: {error}"))?;
    drop(pair.slave);
    let mut killer = child.clone_killer();
    let mut reader = pair.master.try_clone_reader().map_err(|error| anyhow!("{error}"))?;
    let mut writer = pair.master.take_writer().map_err(|error| anyhow!("{error}"))?;

    // The pseudo terminal has blocking calls, thus threads read and write it.
    let (output_tx, mut output_rx) = mpsc::channel::<Vec<u8>>(64);
    std::thread::spawn(move || {
        let mut buffer = [0u8; 16 * 1024];
        while let Ok(count) = reader.read(&mut buffer) {
            if count == 0 || output_tx.blocking_send(buffer[..count].to_vec()).is_err() {
                break;
            }
        }
    });
    let (input_tx, input_rx) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        while let Ok(data) = input_rx.recv() {
            if writer.write_all(&data).and_then(|_| writer.flush()).is_err() {
                break;
            }
        }
    });
    let (exit_tx, mut exit_rx) = mpsc::channel::<u32>(1);
    std::thread::spawn(move || {
        let code = child.wait().map(|status| status.exit_code()).unwrap_or(1);
        exit_tx.blocking_send(code).ok();
    });

    let mut exit: Option<u32> = None;
    let mut input_open = true;
    loop {
        tokio::select! {
            output = output_rx.recv() => match output {
                Some(data) => write_frame(send, b'd', &data).await?,
                // All output is sent. Then the exit code goes last.
                None => break,
            },
            code = exit_rx.recv(), if exit.is_none() => exit = Some(code.unwrap_or(1)),
            frame = read_frame(&mut recv), if input_open => match frame {
                Ok(Some((b'd', data))) => { input_tx.send(data).ok(); }
                Ok(Some((b'w', data))) if data.len() == 4 => {
                    let cols = u16::from_be_bytes([data[0], data[1]]);
                    let rows = u16::from_be_bytes([data[2], data[3]]);
                    pair.master.resize(size(cols, rows)).ok();
                }
                Ok(Some(_)) => {}
                // The client went away: stop the command. A session keeper in the sandbox keeps the agent.
                Ok(None) | Err(_) => { input_open = false; killer.kill().ok(); }
            },
        }
    }
    let code = match exit {
        Some(code) => code,
        None => exit_rx.recv().await.unwrap_or(1),
    };
    write_frame(send, b'x', &code.to_be_bytes()).await?;
    Ok(())
}

/// Join a local byte stream to one stream of the sandbox.
async fn pipe<R, W>(endpoint: &Endpoint, target: &str, mut input: R, mut output: W) -> Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let id: EndpointId = target.trim().parse().map_err(|_| anyhow!("the endpoint ID is not valid"))?;
    let connection = endpoint.connect(id, ALPN).await.map_err(|error| anyhow!("cannot connect to the sandbox: {error}"))?;
    let (mut send, mut recv) = connection.open_bi().await?;
    let up = async {
        tokio::io::copy(&mut input, &mut send).await.ok();
        send.finish().ok();
        // Do not complete: the output side decides the end.
        std::future::pending::<()>().await
    };
    let down = async {
        let mut buffer = vec![0u8; 16 * 1024];
        loop {
            match recv.read(&mut buffer).await {
                Ok(Some(count)) => {
                    if output.write_all(&buffer[..count]).await.is_err() || output.flush().await.is_err() {
                        break;
                    }
                }
                _ => break,
            }
        }
    };
    tokio::select! { _ = up => {}, _ = down => {} }
    connection.close(0u32.into(), b"done");
    Ok(())
}

async fn connect(args: Args) -> Result<()> {
    let target = args.rest.first().ok_or_else(|| anyhow!("give the endpoint ID"))?;
    let endpoint = endpoint(load_key(&args.key)?, false).await?;
    let result = pipe(&endpoint, target, tokio::io::stdin(), tokio::io::stdout()).await;
    endpoint.close().await;
    result
}

async fn bridge(args: Args) -> Result<()> {
    let endpoint = endpoint(load_key(&args.key)?, false).await?;
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let secret = SecretKey::generate().public().to_string();
    println!("{{\"port\":{},\"secret\":\"{}\",\"endpoint\":\"{}\"}}", listener.local_addr()?.port(), secret, endpoint.id());
    // The parent closes the standard input to stop the bridge.
    let parent = tokio::spawn(async {
        let mut sink = Vec::new();
        tokio::io::stdin().read_to_end(&mut sink).await.ok();
    });
    tokio::pin!(parent);
    loop {
        let (socket, _) = tokio::select! {
            accepted = listener.accept() => accepted?,
            _ = &mut parent => break,
        };
        let endpoint = endpoint.clone();
        let secret = secret.clone();
        tokio::spawn(async move {
            socket.set_nodelay(true).ok();
            let (read, mut write) = socket.into_split();
            let mut read = BufReader::new(read);
            let mut line = String::new();
            if read.read_line(&mut line).await.is_err() {
                return;
            }
            let mut words = line.split_whitespace();
            if words.next() != Some(secret.as_str()) {
                return;
            }
            let target = words.next().unwrap_or("").to_string();
            if let Err(error) = pipe(&endpoint, &target, read, &mut write).await {
                write_frame(&mut write, b'e', error.to_string().as_bytes()).await.ok();
            }
            write.shutdown().await.ok();
        });
    }
    endpoint.close().await;
    Ok(())
}

/** "<endpoint ID>" or "<endpoint ID>@<ip>:<port>": the second form adds a direct address (for example the UDP port of a docker sandbox). */
fn endpoint_addr(target: &str) -> Result<iroh::EndpointAddr> {
    let (id, direct) = match target.trim().split_once('@') {
        Some((id, addr)) => (id, Some(addr)),
        None => (target.trim(), None),
    };
    let id: EndpointId = id.parse().map_err(|_| anyhow!("the endpoint ID is not valid"))?;
    let addr = iroh::EndpointAddr::new(id);
    Ok(match direct {
        Some(text) => addr.with_ip_addr(text.parse().map_err(|_| anyhow!("the direct address is not <ip>:<port>"))?),
        None => addr,
    })
}

async fn ssh(args: Args) -> Result<()> {
    let target = endpoint_addr(args.rest.first().ok_or_else(|| anyhow!("give the endpoint ID"))?)?;
    let endpoint = endpoint(load_key(&args.key)?, false).await?;
    let result = stream::ssh(&endpoint, target, tokio::io::stdin(), tokio::io::stdout()).await;
    endpoint.close().await;
    result
}

/// `get` and `put`: print the result as one JSON line.
async fn copy(args: Args, put: bool) -> Result<()> {
    let [target, from, to] = args.rest.as_slice() else {
        bail!("give the endpoint ID, the source and the destination");
    };
    let target = endpoint_addr(target)?;
    let endpoint = endpoint(load_key(&args.key)?, false).await?;
    let result = if put {
        stream::put(&endpoint, target, Path::new(from), to).await
    } else {
        stream::get(&endpoint, target, from, Path::new(to)).await
    };
    endpoint.close().await;
    println!("{}", serde_json::to_string(&result?)?);
    Ok(())
}

#[tokio::main]
async fn main() {
    let all: Vec<String> = std::env::args().skip(1).collect();
    let result = async {
        let (command, rest) = all.split_first().ok_or_else(|| anyhow!("usage: sand-link id|serve|connect|bridge|ssh|get|put --key <file>"))?;
        let args = parse(rest)?;
        match command.as_str() {
            "id" => {
                println!("{}", load_key(&args.key)?.public());
                Ok(())
            }
            "serve" => serve(args).await,
            "connect" => connect(args).await,
            "bridge" => bridge(args).await,
            "ssh" => ssh(args).await,
            "get" => copy(args, false).await,
            "put" => copy(args, true).await,
            other => Err(anyhow!("unknown command: {other}")),
        }
    }
    .await;
    if let Err(error) = result {
        eprintln!("sand-link: {error}");
        std::process::exit(1);
    }
    // A read of the standard input can block a thread for all time, thus do not wait for the threads.
    std::process::exit(0);
}
