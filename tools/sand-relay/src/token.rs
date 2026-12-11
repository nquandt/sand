//! The relay grant token (src/control/relay-token.ts is the same algorithm; docs/docker-design.md, "Authentication"):
//!
//!   sr1.<grant ID>.<end, seconds since 1970>.<base64url of HMAC-SHA256(master, "sand-relay-grant-v1\n<grant>\n<end>")>
//!
//! The relay keeps no state: it checks the MAC with the master secret and the end time.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{KeyInit, Mac};
use sha2::Sha256;

const PREFIX: &str = "sr1";
const LABEL: &str = "sand-relay-grant-v1";

/// What a token is.
#[derive(Debug, PartialEq, Eq)]
pub enum Admit {
    /// A grant token before its end.
    Grant,
    /// The master secret itself: the form of Sand 0.31 and before, while `legacy` is on.
    Master,
}

/// A grant ID: `grt_` and 24 lowercase hexadecimal digits.
fn grant_id(value: &str) -> bool {
    value.len() == 28
        && value.starts_with("grt_")
        && value[4..].bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The check of the relay. None: refused.
pub fn check(master: &str, token: &str, now_secs: u64, legacy: bool) -> Option<Admit> {
    if legacy && constant_eq(token.as_bytes(), master.as_bytes()) {
        return Some(Admit::Master);
    }
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 4 || parts[0] != PREFIX || !grant_id(parts[1]) {
        return None;
    }
    let end_text = parts[2];
    if end_text.is_empty() || end_text.len() > 12 || !end_text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let end: u64 = end_text.parse().ok()?;
    if end <= now_secs {
        return None;
    }
    let given = URL_SAFE_NO_PAD.decode(parts[3]).ok()?;
    let mut mac = <hmac::Hmac<Sha256> as KeyInit>::new_from_slice(master.as_bytes()).ok()?;
    mac.update(format!("{LABEL}\n{}\n{end_text}", parts[1]).as_bytes());
    // verify_slice compares in constant time.
    mac.verify_slice(&given).ok().map(|_| Admit::Grant)
}

fn constant_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    const MASTER: &str = "sand-relay-test-master-secret";
    // The vector of test/relay-token.test.ts (made by src/control/relay-token.ts).
    const TOKEN: &str = "sr1.grt_0123456789abcdef01234567.1800000000.NmpZmcOa4ZrWuH5m2wUUmCk6oNwi4V91WW6D1Gl6Wns";

    #[test]
    fn the_vector_of_the_control_plane_is_admitted_before_its_end() {
        assert_eq!(check(MASTER, TOKEN, 1_799_999_999, false), Some(Admit::Grant));
    }

    #[test]
    fn the_end_refuses() {
        assert_eq!(check(MASTER, TOKEN, 1_800_000_000, false), None);
        assert_eq!(check(MASTER, TOKEN, 1_900_000_000, true), None);
    }

    #[test]
    fn a_change_or_another_master_refuses() {
        assert_eq!(check("another-master-secret", TOKEN, 0, true), None);
        let later = TOKEN.replace(".1800000000.", ".1900000000.");
        assert_eq!(check(MASTER, &later, 0, false), None);
        let other = TOKEN.replace("grt_0123456789abcdef01234567", "grt_0123456789abcdef01234568");
        assert_eq!(check(MASTER, &other, 0, false), None);
        assert_eq!(check(MASTER, &TOKEN[..TOKEN.len() - 1], 0, false), None);
        assert_eq!(check(MASTER, "", 0, false), None);
        assert_eq!(check(MASTER, "sr1.grt_x.1.abc", 0, false), None);
    }

    #[test]
    fn the_master_is_admitted_only_with_legacy() {
        assert_eq!(check(MASTER, MASTER, 0, true), Some(Admit::Master));
        assert_eq!(check(MASTER, MASTER, 0, false), None);
    }
}
