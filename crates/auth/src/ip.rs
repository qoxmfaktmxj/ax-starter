//! 클라이언트 IP(Better Auth 1.7.7 `@better-auth/core` `utils/ip.mjs` `getIP`).
//!
//! 프로젝트는 `advanced.ipAddress`를 설정하지 않으므로 기본 신뢰 헤더 `x-forwarded-for` 하나만
//! 읽고, 값이 정확히 하나일 때만 믿는다. 소켓 주소는 쓰지 않는다(Better Auth도 쓰지 않는다).
//! IP를 정하지 못하면 None이고, 레이트리밋은 경로별 공용 버킷 `no-trusted-ip`를 쓴다.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use axum::http::HeaderMap;

/// 요청의 클라이언트 IP. IPv4 매핑 주소는 IPv4로, IPv6는 /64 네트워크 주소로 줄인다
/// (Better Auth `normalizeIP`, 기본 `ipv6Subnet` 64).
pub fn client_ip(headers: &HeaderMap) -> Option<IpAddr> {
    let mut values = headers.get_all("x-forwarded-for").iter().peekable();
    values.peek()?;
    // Headers.get처럼 같은 이름의 값은 ", "로 잇는다. Node처럼 바이트를 latin1로 읽는다.
    let joined = values
        .map(|value| {
            value
                .as_bytes()
                .iter()
                .map(|&b| char::from(b))
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join(", ");
    let mut forwarded = joined.split(',').map(str::trim).filter(|ip| !ip.is_empty());
    let (Some(text), None) = (forwarded.next(), forwarded.next()) else {
        return None;
    };
    match text.parse().ok()? {
        IpAddr::V4(v4) => Some(IpAddr::V4(v4)),
        IpAddr::V6(v6) => Some(match mapped_ipv4(text) {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(subnet_64(v6)),
        }),
    }
}

/// Better Auth `createSession`이 `session.ip_address`에 쓰는 문자열. IPv6는 0을 채운 8묶음 소문자다.
pub fn session_text(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => v6
            .segments()
            .iter()
            .map(|group| format!("{group:04x}"))
            .collect::<Vec<_>>()
            .join(":"),
    }
}

fn subnet_64(ip: Ipv6Addr) -> Ipv6Addr {
    Ipv6Addr::from(u128::from(ip) & !u128::from(u64::MAX))
}

/// Better Auth `extractIPv4FromMapped`를 문자열 그대로 따른다.
fn mapped_ipv4(text: &str) -> Option<Ipv4Addr> {
    let lower = text.to_ascii_lowercase();
    if let Some(v4) = lower
        .strip_prefix("::ffff:")
        .and_then(|rest| rest.parse().ok())
    {
        return Some(v4);
    }
    let parts: Vec<&str> = text.split(':').collect();
    if parts.len() == 7
        && parts[5].eq_ignore_ascii_case("ffff")
        && let Ok(v4) = parts[6].parse()
    {
        return Some(v4);
    }
    if !lower.contains(":ffff:") {
        return None;
    }
    // expandIPv6는 대소문자를 바꾸지 않으므로 여섯째 묶음이 소문자 "ffff"일 때만 맞는다.
    let groups = expand(text);
    let zero = |i: usize| groups.get(i).is_some_and(|g| g == "0000");
    if groups.len() != 8 || !(0..5).all(zero) || groups[5] != "ffff" {
        return None;
    }
    let high = u16::from_str_radix(&groups[6], 16).ok()?;
    let low = u16::from_str_radix(&groups[7], 16).ok()?;
    Some(Ipv4Addr::from((u32::from(high) << 16) | u32::from(low)))
}

/// Better Auth `expandIPv6`: `::`를 0 묶음으로 채우고 각 묶음을 네 자리로 채운다.
fn expand(text: &str) -> Vec<String> {
    let pad = |group: &str| format!("{group:0>4}");
    let split = |side: &str| -> Vec<String> {
        if side.is_empty() {
            Vec::new()
        } else {
            side.split(':').map(pad).collect()
        }
    };
    match text.split_once("::") {
        Some((left, right)) => {
            let (left, right) = (split(left), split(right));
            let missing = 8usize.saturating_sub(left.len() + right.len());
            let mut groups = left;
            groups.extend(std::iter::repeat_n("0000".to_owned(), missing));
            groups.extend(right);
            groups
        }
        None => text.split(':').map(pad).collect(),
    }
}
