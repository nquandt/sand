//! Tests of the protocols over endpoints on this computer (no relay).

use super::*;
use iroh::EndpointAddr;
use iroh::endpoint::VarInt;
use stream::{Reply, Request, read_message, write_message};

async fn local(key: SecretKey, accept: bool) -> Endpoint {
    let mut builder = Endpoint::builder(presets::Minimal).secret_key(key);
    if accept {
        builder = builder.alpns(vec![ALPN.to_vec(), stream::ALPN.to_vec()]);
    }
    builder.bind().await.unwrap()
}

struct Rig {
    dir: PathBuf,
    allow: PathBuf,
    server: EndpointAddr,
    client: Endpoint,
}

/// A sandbox endpoint on this computer, and a client endpoint (in its allow file if `listed`).
async fn rig(services: Services, listed: bool) -> Rig {
    let dir = std::env::temp_dir().join(format!("sand-link-test-{}", SecretKey::generate().public()));
    std::fs::create_dir_all(&dir).unwrap();
    let allow = dir.join("allow");
    let client = local(SecretKey::generate(), false).await;
    let listing = if listed { format!("{}\n", client.id()) } else { format!("{}\n", SecretKey::generate().public()) };
    std::fs::write(&allow, listing).unwrap();
    let server = local(SecretKey::generate(), true).await;
    let addr = server.addr();
    tokio::spawn(serve_endpoint(server, allow.clone(), services));
    Rig { dir, allow, server: addr, client }
}

impl Drop for Rig {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.dir).ok();
    }
}

fn bytes(seed: u8, size: usize) -> Vec<u8> {
    (0..size).map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed)).collect()
}

fn text(path: &Path) -> &str {
    path.to_str().unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_goes_up_and_back_with_no_change() {
    let rig = rig(Services::default(), true).await;
    let source = rig.dir.join("local").join("data");
    std::fs::create_dir_all(source.join("sub/empty")).unwrap();
    let big = bytes(7, 3 * 1024 * 1024 + 17);
    std::fs::write(source.join("binary.bin"), &big).unwrap();
    std::fs::write(source.join("sub/zero.bin"), b"").unwrap();
    std::fs::write(source.join("sub/nul.bin"), [0u8, 255, 0, 10, 13, 26]).unwrap();
    let remote = rig.dir.join("remote");
    std::fs::create_dir_all(&remote).unwrap();

    let reply = stream::put(&rig.client, rig.server.clone(), &source, text(&remote)).await.unwrap();
    assert_eq!(reply.path.as_deref(), Some(text(&remote.join("data"))));
    assert_eq!(std::fs::read(remote.join("data/binary.bin")).unwrap(), big);

    let back = rig.dir.join("back");
    std::fs::create_dir_all(&back).unwrap();
    let reply = stream::get(&rig.client, rig.server.clone(), text(&remote.join("data")), &back).await.unwrap();
    assert_eq!(reply.kind, Some(transfer::Kind::Dir));
    assert_eq!(std::fs::read(back.join("data/binary.bin")).unwrap(), big);
    assert_eq!(std::fs::read(back.join("data/sub/zero.bin")).unwrap(), b"");
    assert_eq!(std::fs::read(back.join("data/sub/nul.bin")).unwrap(), [0u8, 255, 0, 10, 13, 26]);
    assert!(back.join("data/sub/empty").is_dir());

    // A second copy of a folder does not replace or merge into the first.
    let error = stream::put(&rig.client, rig.server.clone(), &source, text(&remote)).await.unwrap_err();
    assert!(format!("{error:#}").contains("exists"), "{error:#}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_can_get_a_new_name_and_be_replaced() {
    let rig = rig(Services::default(), true).await;
    let source = rig.dir.join("a.bin");
    std::fs::write(&source, bytes(1, 1000)).unwrap();
    let dest = rig.dir.join("b.bin");
    stream::put(&rig.client, rig.server.clone(), &source, text(&dest)).await.unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), bytes(1, 1000));
    std::fs::write(&source, b"").unwrap();
    stream::put(&rig.client, rig.server.clone(), &source, text(&dest)).await.unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), b"");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_endpoint_not_in_the_allow_file_gets_nothing() {
    let rig = rig(Services::default(), false).await;
    let error = stream::get(&rig.client, rig.server.clone(), text(&rig.allow), &rig.dir).await.unwrap_err();
    let message = format!("{error:#}");
    assert!(message.contains("refused") || message.contains("closed"), "{message}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_removed_endpoint_gets_no_new_stream() {
    let rig = rig(Services::default(), true).await;
    let connection = rig.client.connect(rig.server.clone(), stream::ALPN).await.unwrap();
    let (mut send, mut recv) = connection.open_bi().await.unwrap();
    write_message(&mut send, &Request::Get { path: "relative".into() }).await.unwrap();
    let reply: Reply = read_message(&mut recv).await.unwrap();
    assert!(!reply.ok && reply.error.unwrap().contains("absolute"));
    std::fs::write(&rig.allow, "").unwrap();
    let (mut send, mut recv) = connection.open_bi().await.unwrap();
    write_message(&mut send, &Request::Get { path: "/".into() }).await.ok();
    assert!(read_message::<_, Reply>(&mut recv).await.is_err());
    let reason = connection.closed().await;
    assert!(format!("{reason}").contains("refused"), "{reason}");
}

#[tokio::test(flavor = "multi_thread")]
async fn requests_that_are_not_valid_get_an_error() {
    let rig = rig(Services::default(), true).await;
    let connection = rig.client.connect(rig.server.clone(), stream::ALPN).await.unwrap();
    // An unknown operation: there is no general TCP forward.
    let (mut send, mut recv) = connection.open_bi().await.unwrap();
    let data = br#"{"op":"tcp","host":"example.com","port":22}"#;
    send.write_all(&(data.len() as u32).to_be_bytes()).await.unwrap();
    send.write_all(data).await.unwrap();
    let reply: Reply = read_message(&mut recv).await.unwrap();
    assert!(!reply.ok && reply.error.unwrap().contains("not valid"));
    // A request that is too large.
    let (mut send, mut recv) = connection.open_bi().await.unwrap();
    send.write_all(&(10u32 << 20).to_be_bytes()).await.unwrap();
    let reply: Reply = read_message(&mut recv).await.unwrap();
    assert!(!reply.ok && reply.error.unwrap().contains("too large"));
    // A name with a path in it.
    let (mut send, mut recv) = connection.open_bi().await.unwrap();
    let request = Request::Put { path: text(&rig.dir).into(), name: "../x".into(), kind: transfer::Kind::File };
    write_message(&mut send, &request).await.unwrap();
    let reply: Reply = read_message(&mut recv).await.unwrap();
    assert!(!reply.ok && reply.error.unwrap().contains("not valid"));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_interrupted_upload_does_not_change_the_target() {
    let rig = rig(Services::default(), true).await;
    let dest = rig.dir.join("target.bin");
    std::fs::write(&dest, b"old").unwrap();
    let connection = rig.client.connect(rig.server.clone(), stream::ALPN).await.unwrap();
    let (mut send, mut recv) = connection.open_bi().await.unwrap();
    let request = Request::Put { path: text(&dest).into(), name: "target.bin".into(), kind: transfer::Kind::File };
    write_message(&mut send, &request).await.unwrap();
    let reply: Reply = read_message(&mut recv).await.unwrap();
    assert!(reply.ok);
    // The start of a tar stream of a large file, then a reset.
    let mut header = tar::Header::new_gnu();
    header.set_size(1 << 20);
    header.set_mode(0o644);
    header.set_entry_type(tar::EntryType::Regular);
    header.set_path("target.bin").unwrap();
    header.set_cksum();
    send.write_all(header.as_bytes()).await.unwrap();
    send.write_all(&[9u8; 4096]).await.unwrap();
    send.reset(VarInt::from_u32(stream::RESET_CANCELLED)).unwrap();
    let reply: Reply = read_message(&mut recv).await.unwrap();
    assert!(!reply.ok && reply.error.unwrap().contains("did not change"));
    assert_eq!(std::fs::read(&dest).unwrap(), b"old");
    let leftovers = std::fs::read_dir(&rig.dir)
        .unwrap()
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(".sand-cp-"))
        .count();
    assert_eq!(leftovers, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_missing_source_is_an_error() {
    let rig = rig(Services::default(), true).await;
    let error = stream::get(&rig.client, rig.server.clone(), text(&rig.dir.join("missing")), &rig.dir).await;
    assert!(error.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn ssh_needs_the_service_of_the_sandbox() {
    let rig = rig(Services::default(), true).await;
    let error = stream::ssh(&rig.client, rig.server.clone(), tokio::io::empty(), tokio::io::sink()).await.unwrap_err();
    assert!(format!("{error:#}").contains("no SSH service"));
}

#[tokio::test(flavor = "multi_thread")]
async fn ssh_bytes_go_through_with_half_close() {
    // A service that sends back all bytes after the end of its input.
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut data = Vec::new();
        socket.read_to_end(&mut data).await.unwrap();
        socket.write_all(&data).await.unwrap();
        socket.shutdown().await.unwrap();
    });
    let rig = rig(Services { ssh_port: Some(port) }, true).await;
    let sent = bytes(3, 200_000);
    let mut output = Vec::new();
    stream::ssh(&rig.client, rig.server.clone(), &sent[..], &mut output).await.unwrap();
    assert_eq!(output, sent);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_terminal_protocol_is_not_a_stream_operation() {
    // A terminal client that speaks to the stream ALPN gets an error reply, not a command.
    let rig = rig(Services::default(), true).await;
    let connection = rig.client.connect(rig.server.clone(), stream::ALPN).await.unwrap();
    let (mut send, mut recv) = connection.open_bi().await.unwrap();
    write_frame(&mut send, b's', br#"{"argv":["sh"]}"#).await.unwrap();
    send.finish().ok();
    let reply: Reply = read_message(&mut recv).await.unwrap();
    assert!(!reply.ok);
}
