//! JS `new Date(string)`(V8)이 읽는 문자열 중 감사 조회가 받는 형식. 결과는 UTC 밀리초다.
//! 오프셋이 없는 시각은 서버 시간대의 시각인데, 컨테이너 시간대는 UTC라 UTC로 읽는다.
//! 지원: ES 날짜 시간 문자열(연장 연도, 소문자 `t`/`z`, 날짜 뒤 `Z`, `+HHMM`, 밀리초 밖 자리는 자름)과
//! 옛 형식 `Y-M-D`, `Y/M/D`, `Y.M.D`, `M/D/Y`, `Y-M`(뒤에 공백 `H:M[:S[.f]]`와 `Z`/`GMT`/`UTC`/`+HHMM`/`+HH:MM`).
//! 월 이름, 요일, AM/PM, 괄호 주석 같은 나머지 옛 형식은 읽지 않는다(Invalid Date로 본다).

const MAX_TIME: i64 = 8_640_000_000_000_000;
const DAY_MS: i64 = 86_400_000;

/// 읽히지 않거나 JS가 Invalid Date로 보는 값이면 `None`.
pub(super) fn parse(input: &str) -> Option<i64> {
    let ms = iso(input).or_else(|| legacy(input))?;
    (ms.abs() <= MAX_TIME).then_some(ms)
}

/// JS `Date.prototype.toISOString`. 연이 0..=9999가 아니면 부호와 6자리 연도다.
pub(super) fn iso_string(ms: i64) -> String {
    let days = ms.div_euclid(DAY_MS);
    let rest = ms.rem_euclid(DAY_MS);
    let (y, m, d) = civil(days);
    let year = if (0..=9999).contains(&y) {
        format!("{y:04}")
    } else {
        format!("{}{:06}", if y < 0 { '-' } else { '+' }, y.abs())
    };
    format!(
        "{year}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3_600_000,
        rest / 60_000 % 60,
        rest / 1000 % 60,
        rest % 1000
    )
}

// 연월일(일은 달 길이를 넘어도 된다. JS MakeDay처럼 다음 달로 넘긴다)의 1970-01-01부터 날짜 수.
fn days(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468 + d - 1
}

fn civil(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

struct Time {
    hour: i64,
    minute: i64,
    second: i64,
    milli: i64,
}

impl Time {
    // V8는 24시를 분, 초, 밀리초가 모두 0일 때만 받는다.
    fn valid(&self) -> bool {
        self.minute <= 59
            && self.second <= 59
            && (self.hour <= 23 || self.hour == 24 && self.minute + self.second + self.milli == 0)
    }

    fn ms(&self) -> i64 {
        ((self.hour * 60 + self.minute) * 60 + self.second) * 1000 + self.milli
    }
}

// 정확히 n자리 숫자.
fn fixed(s: &str, n: usize) -> Option<i64> {
    (s.len() == n && s.bytes().all(|b| b.is_ascii_digit()))
        .then(|| s.parse().ok())
        .flatten()
}

// 1자리 이상 n자리 이하 숫자.
fn upto(s: &str, n: usize) -> Option<i64> {
    ((1..=n).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()))
        .then(|| s.parse().ok())
        .flatten()
}

// `H:M[:S[.f]]`. `width`이면 각 자리가 정확히 2자리(ISO), 아니면 1~2자리(옛 형식)다.
fn clock(text: &str, width: bool) -> Option<Time> {
    let two = |v: &str| if width { fixed(v, 2) } else { upto(v, 2) };
    let mut fields = text.splitn(3, ':');
    let (hour, minute) = (two(fields.next()?)?, two(fields.next()?)?);
    let (second, frac) = match fields.next() {
        None => (0, None),
        Some(rest) => match rest.split_once('.') {
            Some((s, f)) => (two(s)?, Some(f)),
            None => (two(rest)?, None),
        },
    };
    // 소수 첫 3자리까지만 쓴다(V8도 밀리초 밖은 자른다).
    let milli = match frac {
        None => 0,
        Some(f) if !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()) => {
            fixed(&format!("{:0<3}", &f[..f.len().min(3)]), 3)?
        }
        Some(_) => return None,
    };
    let time = Time {
        hour,
        minute,
        second,
        milli,
    };
    time.valid().then_some(time)
}

// `+HH:MM`, `+HHMM`. 분 단위 오프셋(부호 포함).
fn offset(s: &str) -> Option<i64> {
    let sign = match s.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let body = &s[1..];
    let (h, m) = match body.split_once(':') {
        Some((h, m)) => (fixed(h, 2)?, fixed(m, 2)?),
        None => (fixed(body.get(..2)?, 2)?, fixed(body.get(2..)?, 2)?),
    };
    (h <= 23 && m <= 59).then_some(sign * (h * 60 + m))
}

fn iso(s: &str) -> Option<i64> {
    // 날짜만 있을 때는 뒤에 Z가 올 수 있다(`2001-03-01Z`).
    let (date, time) = match s.split_once(['T', 't']) {
        Some((d, t)) => (d, Some(t)),
        None => (s.strip_suffix(['Z', 'z']).unwrap_or(s), None),
    };
    let (year, tail) = match date.as_bytes().first()? {
        sign @ (b'+' | b'-') => {
            let y = fixed(date.get(1..7)?, 6)?;
            // `-000000`은 ES가 거절한다.
            if *sign == b'-' && y == 0 {
                return None;
            }
            (if *sign == b'-' { -y } else { y }, date.get(7..)?)
        }
        _ => (fixed(date.get(..4)?, 4)?, date.get(4..)?),
    };
    let (month, day) = match tail {
        "" => (1, 1),
        _ => match tail.strip_prefix('-')?.split_once('-') {
            None => (fixed(&tail[1..], 2)?, 1),
            Some((m, d)) => (fixed(m, 2)?, fixed(d, 2)?),
        },
    };
    // V8는 일을 31까지 받고 달 길이를 넘으면 다음 달로 넘긴다(2월 30일은 3월 2일).
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let date_ms = days(year, month, day) * DAY_MS;
    let Some(time) = time else {
        return Some(date_ms);
    };
    // 시각 뒤에는 Z, +HH:MM, +HHMM이 오거나 아무것도 없다.
    let (text, shift) = match time.find(['Z', 'z', '+', '-']) {
        None => (time, 0),
        Some(at) if matches!(&time[at..], "Z" | "z") => (&time[..at], 0),
        Some(at) => (&time[..at], offset(&time[at..])?),
    };
    Some(date_ms + clock(text, true)?.ms() - shift * 60_000)
}

fn legacy_date(token: &str) -> Option<(i64, i64, i64)> {
    let sep = ['-', '/', '.'].into_iter().find(|c| token.contains(*c))?;
    let parts: Vec<&str> = token.split(sep).collect();
    match (sep, parts.as_slice()) {
        (_, [y, m, d]) if y.len() == 4 => Some((fixed(y, 4)?, upto(m, 2)?, upto(d, 2)?)),
        ('/', [m, d, y]) => Some((fixed(y, 4)?, upto(m, 2)?, upto(d, 2)?)),
        ('-', [y, m]) if y.len() == 4 => Some((fixed(y, 4)?, upto(m, 2)?, 1)),
        _ => None,
    }
}

fn legacy(s: &str) -> Option<i64> {
    let mut tokens = s.split_whitespace();
    let (year, month, day) = legacy_date(tokens.next()?)?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let mut ms = days(year, month, day) * DAY_MS;
    let Some(time) = tokens.next() else {
        return Some(ms);
    };
    let (time, attached_z) = match time.strip_suffix(['Z', 'z']) {
        Some(head) => (head, true),
        None => (time, false),
    };
    let shift = match tokens.next() {
        None => 0,
        Some(_) if attached_z => return None,
        Some("Z" | "z" | "GMT" | "UTC") => 0,
        Some(zone) => offset(zone)?,
    };
    if tokens.next().is_some() {
        return None;
    }
    ms += clock(time, false)?.ms() - shift * 60_000;
    Some(ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    // `TZ=UTC node -e "new Date(s).toISOString()"`로 잰 값(INVALID는 None). 오프셋 없는 시각의 기준이 UTC다.
    // 이 목록 밖의 옛 형식(월 이름, AM/PM 등)은 지원하지 않아 None이다.
    const CASES: &[(&str, Option<&str>)] = &[
        ("2001-03-01", Some("2001-03-01T00:00:00.000Z")),
        ("2001-03", Some("2001-03-01T00:00:00.000Z")),
        ("2001", Some("2001-01-01T00:00:00.000Z")),
        ("2001-03-01T00:00:00Z", Some("2001-03-01T00:00:00.000Z")),
        ("2001-03-01T00:00Z", Some("2001-03-01T00:00:00.000Z")),
        ("2001-03-01T00:00:00.1Z", Some("2001-03-01T00:00:00.100Z")),
        (
            "2001-03-01T00:00:00.123456Z",
            Some("2001-03-01T00:00:00.123Z"),
        ),
        (
            "2001-03-01T09:00:00+09:00",
            Some("2001-03-01T00:00:00.000Z"),
        ),
        (
            "2001-03-01T00:00:00-01:30",
            Some("2001-03-01T01:30:00.000Z"),
        ),
        ("2001-03-01T00:00", Some("2001-03-01T00:00:00.000Z")),
        ("2001-03-01T00:00:00", Some("2001-03-01T00:00:00.000Z")),
        ("2001-03-01T00:00:00.5", Some("2001-03-01T00:00:00.500Z")),
        ("2001-03-01 00:00:00", Some("2001-03-01T00:00:00.000Z")),
        ("2001-03-01 00:00", Some("2001-03-01T00:00:00.000Z")),
        ("2001-3-1", Some("2001-03-01T00:00:00.000Z")),
        ("2001/3/1", Some("2001-03-01T00:00:00.000Z")),
        ("2001/03/01 10:11:12", Some("2001-03-01T10:11:12.000Z")),
        ("3/1/2001", Some("2001-03-01T00:00:00.000Z")),
        ("2001.03.01", Some("2001-03-01T00:00:00.000Z")),
        (
            "2001-03-01 00:00:00 +0900",
            Some("2001-02-28T15:00:00.000Z"),
        ),
        ("2001-03-01 00:00:00 GMT", Some("2001-03-01T00:00:00.000Z")),
        ("2001-03-01 00:00:00 UTC", Some("2001-03-01T00:00:00.000Z")),
        ("2001-03-01 00:00:00Z", Some("2001-03-01T00:00:00.000Z")),
        ("2001-03-01T00:00:00+0900", Some("2001-02-28T15:00:00.000Z")),
        ("2001-02-31", Some("2001-03-03T00:00:00.000Z")),
        ("2001-02-32", None),
        ("2001-00-10", None),
        ("2001-03-01T24:00:00Z", Some("2001-03-02T00:00:00.000Z")),
        ("2001-03-01T24:00:01Z", None),
        ("2001-03-01T25:00:00Z", None),
        ("2001-03-01T00:60:00Z", None),
        ("2001-03-01T00:00:60Z", None),
        ("2001-03-01Z", Some("2001-03-01T00:00:00.000Z")),
        ("+002001-03-01T00:00:00Z", Some("2001-03-01T00:00:00.000Z")),
        (
            "-000001-01-01T00:00:00Z",
            Some("-000001-01-01T00:00:00.000Z"),
        ),
        (
            "+275760-09-13T00:00:00.000Z",
            Some("+275760-09-13T00:00:00.000Z"),
        ),
        (
            "-271821-04-20T00:00:00Z",
            Some("-271821-04-20T00:00:00.000Z"),
        ),
        ("-271821-04-19T23:59:59.999Z", None),
        ("+010000-01-01", Some("+010000-01-01T00:00:00.000Z")),
        ("0000-01-01", Some("0000-01-01T00:00:00.000Z")),
        ("-000000-01-01T00:00:00Z", None),
        ("2001-03-01t00:00:00z", Some("2001-03-01T00:00:00.000Z")),
        ("2001-03-01T00:00:00 Z", None),
        ("  2001-03-01  ", Some("2001-03-01T00:00:00.000Z")),
        ("2001-03-01T00:00:00+09", None),
        ("2001-03-01T00:00:00+09:0", None),
        ("2001-03-01T00:00:00+24:00", None),
        (
            "2001-03-01T00:00:00+23:59",
            Some("2001-02-28T00:01:00.000Z"),
        ),
        ("2001-03-01T00:00:00+00:60", None),
        ("20010301", None),
        ("2001-03-01 ", Some("2001-03-01T00:00:00.000Z")),
        ("2001-03-01T", None),
        ("1e3", None),
        ("", None),
        ("  ", None),
        ("garbage", None),
        ("2001-03-01T1:00:00Z", None),
        ("2001-03-1", Some("2001-03-01T00:00:00.000Z")),
        ("2001-3", Some("2001-03-01T00:00:00.000Z")),
        ("13/1/2001", None),
        ("1/32/2001", None),
        ("2001-03-01 24:00", Some("2001-03-02T00:00:00.000Z")),
        ("2001-03-01 00:00:00.5", Some("2001-03-01T00:00:00.500Z")),
        (
            "2001-03-01 00:00:00 +09:00",
            Some("2001-02-28T15:00:00.000Z"),
        ),
    ];

    #[test]
    fn matches_js_date() {
        for (input, expected) in CASES {
            let got = parse(input).map(iso_string);
            assert_eq!(got.as_deref(), *expected, "{input:?}");
        }
    }

    #[test]
    fn range_edges() {
        assert_eq!(parse("+275760-09-13T00:00:00.000Z"), Some(MAX_TIME));
        assert_eq!(parse("+275760-09-13T00:00:00.001Z"), None);
        assert_eq!(parse("-271821-04-20T00:00:00Z"), Some(-MAX_TIME));
        assert_eq!(parse("-271821-04-19T23:59:59.999Z"), None);
    }
}
