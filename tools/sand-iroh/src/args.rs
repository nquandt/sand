//! The command line of sand-iroh (no dependency: four commands and a few options).

use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use iroh::{EndpointId, RelayUrl};

pub const USAGE: &str = "usage:
  sand-iroh id [--key PATH]
  sand-iroh listen --relay URL (--allow ENDPOINT_ID)... [--allow-file PATH] --to 127.0.0.1:PORT [--key PATH]
                   [--online-timeout SECONDS]
  sand-iroh connect --relay URL --endpoint ENDPOINT_ID --listen 127.0.0.1:PORT [--key PATH]
  sand-iroh version
The key file defaults to $SAND_IROH_KEY, else $HOME/.sand/iroh/key (made on first use, mode 0600).
--online-timeout: the wait of listen for its home relay (default 15 s).";

#[derive(Debug, PartialEq)]
pub enum Command {
    Id { key: PathBuf },
    Listen(ListenArgs),
    Connect(ConnectArgs),
    Version,
}

#[derive(Debug, PartialEq)]
pub struct ListenArgs {
    pub relay: RelayUrl,
    pub allow: Vec<EndpointId>,
    pub allow_file: Option<PathBuf>,
    pub to: SocketAddr,
    pub key: PathBuf,
    /// The wait for the home relay (`--online-timeout`; default `ONLINE_TIMEOUT`).
    pub online_timeout: Duration,
}

#[derive(Debug, PartialEq)]
pub struct ConnectArgs {
    pub relay: RelayUrl,
    pub endpoint: EndpointId,
    pub listen: SocketAddr,
    pub key: PathBuf,
}

/// The relay URL: http or https, with a host. Plain http is the case of a sandbox (port 80 in the VNet).
pub fn relay_url(text: &str) -> Result<RelayUrl> {
    if !(text.starts_with("http://") || text.starts_with("https://")) {
        bail!("the relay URL must start with http:// or https:// (given: {text})");
    }
    text.parse::<RelayUrl>().map_err(|error| anyhow!("the relay URL is not valid: {error}"))
}

pub fn endpoint_id(text: &str) -> Result<EndpointId> {
    text.parse::<EndpointId>().map_err(|_| anyhow!("not an endpoint ID: {text}"))
}

/// A loopback address with a port: the tool never listens on, or sends to, another address.
pub fn loopback(text: &str, what: &str) -> Result<SocketAddr> {
    let address: SocketAddr = text.parse().map_err(|_| anyhow!("{what} must be <loopback address>:<port> (given: {text})"))?;
    if !address.ip().is_loopback() {
        bail!("{what} must be a loopback address (given: {text})");
    }
    Ok(address)
}

/// A time in seconds (decimals allowed), more than 0 and at most 300.
pub fn seconds(text: &str, what: &str) -> Result<Duration> {
    match text.parse::<f64>() {
        Ok(value) if value > 0.0 && value <= 300.0 => Ok(Duration::from_secs_f64(value)),
        _ => bail!("{what} must be a number of seconds, more than 0 and at most 300 (given: {text})"),
    }
}

pub fn parse(mut words: impl Iterator<Item = String>) -> Result<Command> {
    let command = words.next().ok_or_else(|| anyhow!("no command"))?;
    let mut options: Vec<(String, String)> = Vec::new();
    while let Some(word) = words.next() {
        let Some(name) = word.strip_prefix("--") else { bail!("unexpected argument: {word}") };
        let value = words.next().ok_or_else(|| anyhow!("--{name} needs a value"))?;
        options.push((name.to_string(), value));
    }
    let known: &[&str] = match command.as_str() {
        "id" => &["key"],
        "listen" => &["relay", "allow", "allow-file", "to", "key", "online-timeout"],
        "connect" => &["relay", "endpoint", "listen", "key"],
        "version" | "--version" => &[],
        other => bail!("unknown command: {other}"),
    };
    if let Some((name, _)) = options.iter().find(|(name, _)| !known.contains(&name.as_str())) {
        bail!("{command} has no option --{name}");
    }
    let one = |name: &str| -> Result<Option<&str>> {
        let mut values = options.iter().filter(|(n, _)| n == name).map(|(_, v)| v.as_str());
        let first = values.next();
        if values.next().is_some() {
            bail!("--{name} is given more than once");
        }
        Ok(first)
    };
    let required = |name: &str| -> Result<&str> { one(name)?.ok_or_else(|| anyhow!("{command} needs --{name}")) };
    let key = one("key")?.map(PathBuf::from).unwrap_or_else(crate::default_key_path);
    Ok(match command.as_str() {
        "id" => Command::Id { key },
        "listen" => {
            let allow = options.iter().filter(|(n, _)| n == "allow").map(|(_, v)| endpoint_id(v)).collect::<Result<Vec<_>>>()?;
            let allow_file = one("allow-file")?.map(PathBuf::from);
            if allow.is_empty() && allow_file.is_none() {
                bail!("listen needs --allow or --allow-file: it accepts only the endpoints it names");
            }
            let online_timeout = match one("online-timeout")? {
                Some(text) => seconds(text, "--online-timeout")?,
                None => crate::ONLINE_TIMEOUT,
            };
            Command::Listen(ListenArgs {
                relay: relay_url(required("relay")?)?,
                allow,
                allow_file,
                to: loopback(required("to")?, "--to")?,
                key,
                online_timeout,
            })
        }
        "connect" => Command::Connect(ConnectArgs {
            relay: relay_url(required("relay")?)?,
            endpoint: endpoint_id(required("endpoint")?)?,
            listen: loopback(required("listen")?, "--listen")?,
            key,
        }),
        _ => Command::Version,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use iroh::SecretKey;

    fn words(text: &str) -> impl Iterator<Item = String> {
        text.split_whitespace().map(String::from).collect::<Vec<_>>().into_iter()
    }

    #[test]
    fn listen_and_connect_parse() {
        let id = SecretKey::from_bytes(&[7u8; 32]).public();
        let listen = parse(words(&format!("listen --relay http://10.61.1.4/ --allow {id} --to 127.0.0.1:2390 --key /tmp/k"))).unwrap();
        let Command::Listen(listen) = listen else { panic!("not listen") };
        assert_eq!(listen.allow, vec![id]);
        assert_eq!(listen.to, "127.0.0.1:2390".parse().unwrap());
        assert_eq!(listen.relay.to_string(), "http://10.61.1.4/");
        assert_eq!(listen.key, PathBuf::from("/tmp/k"));
        assert_eq!(listen.online_timeout, crate::ONLINE_TIMEOUT);
        let connect = parse(words(&format!("connect --relay http://10.61.1.4 --endpoint {id} --listen 127.0.0.1:0"))).unwrap();
        let Command::Connect(connect) = connect else { panic!("not connect") };
        assert_eq!(connect.endpoint, id);
        assert_eq!(connect.listen.port(), 0);
    }

    #[test]
    fn only_loopback_addresses() {
        let id = SecretKey::from_bytes(&[7u8; 32]).public();
        let error = parse(words(&format!("connect --relay http://r --endpoint {id} --listen 0.0.0.0:2375"))).unwrap_err();
        assert!(error.to_string().contains("loopback"), "{error}");
        let error = parse(words(&format!("listen --relay http://r --allow {id} --to 10.0.0.5:80"))).unwrap_err();
        assert!(error.to_string().contains("loopback"), "{error}");
        assert!(parse(words(&format!("listen --relay http://r --allow {id} --to [::1]:80"))).is_ok());
    }

    #[test]
    fn a_listener_names_who_may_connect() {
        let error = parse(words("listen --relay http://r --to 127.0.0.1:80")).unwrap_err();
        assert!(error.to_string().contains("--allow"), "{error}");
        let error = parse(words("listen --relay http://r --allow nope --to 127.0.0.1:80")).unwrap_err();
        assert!(error.to_string().contains("not an endpoint ID"), "{error}");
        assert!(parse(words("listen --relay http://r --allow-file /state/sand/iroh/allow --to 127.0.0.1:80")).is_ok());
    }

    #[test]
    fn the_wait_for_the_relay_is_an_option_of_listen() {
        let id = SecretKey::from_bytes(&[7u8; 32]).public();
        let listen = parse(words(&format!("listen --relay http://r --allow {id} --to 127.0.0.1:80 --online-timeout 1.5"))).unwrap();
        let Command::Listen(listen) = listen else { panic!("not listen") };
        assert_eq!(listen.online_timeout, Duration::from_millis(1500));
        for bad in ["0", "-1", "301", "soon", "NaN"] {
            let error = parse(words(&format!("listen --relay http://r --allow {id} --to 127.0.0.1:80 --online-timeout {bad}"))).unwrap_err();
            assert!(error.to_string().contains("--online-timeout"), "{error}");
        }
        assert!(parse(words(&format!("connect --relay http://r --endpoint {id} --listen 127.0.0.1:1 --online-timeout 1"))).is_err());
    }

    #[test]
    fn bad_input_is_refused() {
        let id = SecretKey::from_bytes(&[7u8; 32]).public();
        assert!(parse(words("connect --relay ftp://r --endpoint x --listen 127.0.0.1:1")).is_err());
        assert!(parse(words(&format!("connect --relay http://r --endpoint {id} --listen 127.0.0.1:1 --listen 127.0.0.1:2"))).is_err());
        assert!(parse(words("id --secret abc")).is_err());
        assert!(parse(words("listen stray")).is_err());
        assert!(parse(words("serve")).is_err());
        assert_eq!(parse(words("version")).unwrap(), Command::Version);
    }
}
