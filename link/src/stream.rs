//! The stream protocol of sand-link: ALPN `sand/stream/1`.
//!
//! Each stream of a connection is one operation:
//!   1. The client sends the request: four bytes of length (big-endian), then JSON.
//!   2. The sandbox sends the reply in the same format: {"ok":true,...} or {"ok":false,"error":"..."}.
//!      After an error reply, the stream ends.
//!   3. The payload: bytes with no encoding and no frames.
//!
//! The operations:
//!   {"op":"ssh"}                                  The bytes go to and from the SSH service of the
//!                                                 sandbox on 127.0.0.1. The port is set in the sandbox,
//!                                                 not by the client. Each side half-closes on its own.
//!   {"op":"get","path":P}                         The reply has "kind" and "name". The sandbox sends
//!                                                 P as a tar stream. The end of the stream (FIN) is
//!                                                 the success. A reset (code 1) is a failure.
//!   {"op":"put","path":P,"name":N,"kind":K}       The client sends a tar stream with the top entry N,
//!                                                 then the end (FIN). The sandbox then sends a second
//!                                                 reply: {"ok":true,"path":...,"bytes":...} or an error.
//!
//! A connection gets only a stream of the endpoints in the allow file. The check is
//! done for each connection and for each stream.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow, bail};
use iroh::endpoint::{Connection, RecvStream, SendStream, VarInt};
use iroh::{Endpoint, EndpointAddr};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio_util::io::SyncIoBridge;

use crate::transfer::{self, Counter, Kind, Stage};

pub const ALPN: &[u8] = b"sand/stream/1";
/// The largest request or reply.
pub const MAX_MESSAGE: usize = 64 * 1024;
/// The reset code of a payload that did not complete.
pub const RESET_FAILED: u32 = 1;
/// The reset or stop code of an operation that the client stopped.
pub const RESET_CANCELLED: u32 = 2;

#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum Request {
    Ssh,
    Get { path: String },
    Put { path: String, name: String, kind: Kind },
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Reply {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<Kind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entries: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<u64>,
}

impl Reply {
    fn ok() -> Reply {
        Reply { ok: true, ..Reply::default() }
    }
    fn error(text: impl ToString) -> Reply {
        Reply { ok: false, error: Some(text.to_string()), ..Reply::default() }
    }
}

pub async fn write_message<W: AsyncWrite + Unpin, T: Serialize>(out: &mut W, value: &T) -> Result<()> {
    let data = serde_json::to_vec(value)?;
    if data.len() > MAX_MESSAGE {
        bail!("the message is too large");
    }
    out.write_all(&(data.len() as u32).to_be_bytes()).await?;
    out.write_all(&data).await?;
    Ok(())
}

pub async fn read_message<R: AsyncRead + Unpin, T: DeserializeOwned>(input: &mut R) -> Result<T> {
    let mut head = [0u8; 4];
    input.read_exact(&mut head).await.context("the stream ended before the message")?;
    let length = u32::from_be_bytes(head) as usize;
    if length > MAX_MESSAGE {
        bail!("the message is too large");
    }
    let mut data = vec![0u8; length];
    input.read_exact(&mut data).await.context("the stream ended in the message")?;
    serde_json::from_slice(&data).map_err(|error| anyhow!("the message is not valid: {error}"))
}

/// What the sandbox offers to the stream operations.
#[derive(Clone, Debug, Default)]
pub struct Services {
    /// The port of the SSH service on 127.0.0.1. None: the sandbox has no SSH service.
    pub ssh_port: Option<u16>,
}

// ---- the sandbox side

/// Do one operation. All errors go to the client.
pub async fn serve(mut send: SendStream, mut recv: RecvStream, services: &Services) {
    let request: Request = match read_message(&mut recv).await {
        Ok(request) => request,
        Err(error) => {
            write_message(&mut send, &Reply::error(format!("the request is not valid: {error}"))).await.ok();
            send.finish().ok();
            return;
        }
    };
    // One log line for each operation (the log of the sandbox: ~/.sand/link.log). No payload data.
    let (op, result) = match request {
        Request::Ssh => ("ssh", serve_ssh(&mut send, recv, services).await),
        Request::Get { path } => ("get", serve_get(&mut send, recv, &path).await),
        Request::Put { path, name, kind } => ("put", serve_put(&mut send, recv, &path, &name, kind).await),
    };
    match &result {
        Ok(()) => eprintln!("sand-link: {op}: ended"),
        Err(error) => eprintln!("sand-link: {op}: refused: {error:#}"),
    }
    if let Err(error) = result {
        // Only an error before the payload comes here: the reply is the next message.
        write_message(&mut send, &Reply::error(format!("{error:#}"))).await.ok();
        send.finish().ok();
    }
}

fn sandbox_path(path: &str) -> Result<PathBuf> {
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        bail!("the path in the sandbox must be absolute: {}", path.display());
    }
    Ok(path)
}

async fn serve_ssh(send: &mut SendStream, recv: RecvStream, services: &Services) -> Result<()> {
    let port = services.ssh_port.ok_or_else(|| anyhow!("this sandbox has no SSH service; its image is too old"))?;
    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .map_err(|error| anyhow!("the SSH service of the sandbox does not answer: {error}"))?;
    tcp.set_nodelay(true).ok();
    write_message(send, &Reply::ok()).await?;
    let (mut from_service, mut to_service) = tcp.into_split();
    let mut recv = recv;
    let up = async {
        tokio::io::copy(&mut recv, &mut to_service).await.ok();
        to_service.shutdown().await.ok();
    };
    let down = async {
        tokio::io::copy(&mut from_service, send).await.ok();
        send.finish().ok();
    };
    tokio::join!(up, down);
    Ok(())
}

async fn serve_get(send: &mut SendStream, mut recv: RecvStream, path: &str) -> Result<()> {
    let path = sandbox_path(path)?;
    let kind = transfer::kind_of(&path)?;
    let name = transfer::name_of(&path)?;
    write_message(send, &Reply { kind: Some(kind), name: Some(name.clone()), ..Reply::ok() }).await?;
    // The client sends nothing more. A stop of the client ends the payload with an error of the write.
    drop(recv.stop(VarInt::from_u32(0)));
    let writer = SyncIoBridge::new(&mut *send);
    let result = tokio::task::block_in_place(move || {
        let mut writer = writer;
        transfer::pack(&path, &name, &mut writer).and_then(|_| {
            std::io::Write::flush(&mut writer)?;
            Ok(())
        })
    });
    match result {
        Ok(()) => {
            send.finish().ok();
        }
        Err(error) => {
            eprintln!("sand-link: the transfer stopped: {error:#}");
            send.reset(VarInt::from_u32(RESET_FAILED)).ok();
        }
    }
    Ok(())
}

async fn serve_put(send: &mut SendStream, recv: RecvStream, path: &str, name: &str, kind: Kind) -> Result<()> {
    if !transfer::valid_name(name) {
        bail!("the name {name:?} is not valid");
    }
    let dest = sandbox_path(path)?;
    let target = transfer::target(&dest, name, kind)?;
    let stage = Stage::next_to(&target)?;
    write_message(send, &Reply::ok()).await?;
    let reader = SyncIoBridge::new(recv);
    let stage_path = stage.path().to_path_buf();
    let owned = name.to_string();
    let (unpacked, bytes) = tokio::task::block_in_place(move || {
        let mut counter = Counter::new(reader);
        let result = transfer::unpack(&mut counter, &owned, kind, &stage_path, true);
        (result, counter.bytes)
    });
    let reply = match unpacked.and_then(|unpacked| {
        stage.commit(name, &target)?;
        Ok(unpacked)
    }) {
        Ok(unpacked) => Reply {
            path: Some(target.display().to_string()),
            bytes: Some(bytes),
            entries: Some(unpacked.entries),
            skipped: Some(unpacked.skipped),
            ..Reply::ok()
        },
        Err(error) => Reply::error(format!("the transfer failed, and the target did not change: {error:#}")),
    };
    write_message(send, &reply).await.ok();
    send.finish().ok();
    Ok(())
}

// ---- the client side

/// Connect, send the request, and read the reply. An error reply is an error.
pub async fn open(endpoint: &Endpoint, target: EndpointAddr, request: &Request) -> Result<(Connection, SendStream, RecvStream, Reply)> {
    let connection = endpoint.connect(target, ALPN).await.map_err(|error| {
        let text = format!("{error:#}");
        if text.contains("no_application_protocol") || text.contains("120") || text.contains("ALPN") {
            anyhow!("the sandbox does not have the stream protocol (sand/stream/1); its image is too old: {text}")
        } else {
            anyhow!("cannot connect to the sandbox: {text}")
        }
    })?;
    let (mut send, mut recv) = connection.open_bi().await.context("cannot open a stream to the sandbox")?;
    write_message(&mut send, request).await?;
    let reply: Reply = read_message(&mut recv).await.map_err(|error| {
        match connection.close_reason() {
            Some(reason) => anyhow!("the sandbox closed the connection: {reason}"),
            None => anyhow!("the sandbox gave no reply: {error:#}"),
        }
    })?;
    if !reply.ok {
        bail!("{}", reply.error.unwrap_or_else(|| "the sandbox refused the operation".into()));
    }
    Ok((connection, send, recv, reply))
}

/// Join standard input and output to the SSH service of the sandbox.
pub async fn ssh<R, W>(endpoint: &Endpoint, target: EndpointAddr, mut input: R, mut output: W) -> Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let (connection, mut send, mut recv, _) = open(endpoint, target, &Request::Ssh).await?;
    let up = async {
        tokio::io::copy(&mut input, &mut send).await.ok();
        send.finish().ok();
        // The input can end first (half-close). The output side decides the end.
        std::future::pending::<()>().await
    };
    let down = async {
        let mut buffer = vec![0u8; 64 * 1024];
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

/// Copy a file or a folder of the sandbox to `dest` on this computer.
pub async fn get(endpoint: &Endpoint, target: EndpointAddr, path: &str, dest: &Path) -> Result<Reply> {
    let (connection, mut send, recv, reply) = open(endpoint, target, &Request::Get { path: path.to_string() }).await?;
    send.finish().ok();
    let name = reply.name.clone().filter(|name| transfer::valid_name(name)).ok_or_else(|| anyhow!("the sandbox sent a name that is not valid"))?;
    let kind = reply.kind.ok_or_else(|| anyhow!("the sandbox sent no kind"))?;
    let local = transfer::target(dest, &name, kind)?;
    let stage = Stage::next_to(&local)?;
    let reader = SyncIoBridge::new(recv);
    let stage_path = stage.path().to_path_buf();
    let owned = name.clone();
    let (result, bytes) = tokio::task::block_in_place(move || {
        let mut counter = Counter::new(reader);
        let result = transfer::unpack(&mut counter, &owned, kind, &stage_path, false);
        (result, counter.bytes)
    });
    let result = result.map_err(|error| anyhow!("the transfer failed, and {} did not change: {error:#}", local.display()));
    let unpacked = match result {
        Ok(unpacked) => unpacked,
        Err(error) => {
            connection.close(VarInt::from_u32(RESET_CANCELLED), b"failed");
            return Err(error);
        }
    };
    stage.commit(&name, &local)?;
    connection.close(0u32.into(), b"done");
    Ok(Reply {
        kind: Some(kind),
        name: Some(name),
        path: Some(local.display().to_string()),
        bytes: Some(bytes),
        entries: Some(unpacked.entries),
        skipped: Some(unpacked.skipped),
        ..Reply::ok()
    })
}

/// Copy a local file or folder to `path` in the sandbox.
pub async fn put(endpoint: &Endpoint, target: EndpointAddr, source: &Path, path: &str) -> Result<Reply> {
    let kind = transfer::kind_of(source)?;
    let name = transfer::name_of(source)?;
    let request = Request::Put { path: path.to_string(), name: name.clone(), kind };
    let (connection, mut send, mut recv, _) = open(endpoint, target, &request).await?;
    let writer = SyncIoBridge::new(&mut send);
    let source = source.to_path_buf();
    let (result, bytes) = tokio::task::block_in_place(move || {
        let mut counter = Counter::new(writer);
        let result = transfer::pack(&source, &name, &mut counter).and_then(|_| {
            std::io::Write::flush(&mut counter)?;
            Ok(())
        });
        (result, counter.bytes)
    });
    if let Err(error) = result {
        send.reset(VarInt::from_u32(RESET_FAILED)).ok();
        // The sandbox can have stopped the stream with a reason (for example a full disk). Show that reason.
        let reason = tokio::time::timeout(std::time::Duration::from_secs(2), read_message::<_, Reply>(&mut recv)).await;
        connection.close(VarInt::from_u32(RESET_CANCELLED), b"failed");
        if let Ok(Ok(Reply { ok: false, error: Some(text), .. })) = reason {
            bail!("{text}");
        }
        bail!("the transfer failed, and the sandbox did not change: {error:#}");
    }
    send.finish().ok();
    let reply: Reply = read_message(&mut recv)
        .await
        .map_err(|error| anyhow!("the sandbox did not confirm the transfer: {error:#}"))?;
    connection.close(0u32.into(), b"done");
    if !reply.ok {
        bail!("{}", reply.error.unwrap_or_else(|| "the transfer failed".into()));
    }
    Ok(Reply { bytes: reply.bytes.or(Some(bytes)), kind: Some(kind), ..reply })
}
