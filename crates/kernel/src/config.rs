use std::path::PathBuf;

use anyhow::{Context, bail};
use url::Url;

const LOCAL_APP_ORIGIN: &str = "http://host.docker.internal:3000";
const LOCAL_OIDC_ISSUER: &str = "http://host.docker.internal:8090/default";
const LOCAL_OIDC_CLIENT_SECRET: &str = "local-secret";
/// secret이 하나도 없을 때 Better Auth 1.7.7이 쓰는 값(`context/create-context.mjs`). fixture 프로필에서만 닿는다.
const BETTER_AUTH_DEFAULT_SECRET: &str = "better-auth-secret-12345678901234567890";

/// 실행 설정. 비밀값이 로그에 남지 않도록 `Debug`를 구현하지 않는다.
#[derive(Clone)]
pub struct Config {
    pub profile: String,
    pub app_origin: String,
    pub database_url: String,
    pub bind_address: String,
    pub oidc_issuer: String,
    pub oidc_client_id: String,
    pub oidc_client_secret: String,
    /// `BETTER_AUTH_SECRETS` 원문(`<version>:<secret>` 목록).
    pub auth_secrets: Option<String>,
    /// `BETTER_AUTH_SECRET`, 없으면 `AUTH_SECRET`.
    pub auth_secret: Option<String>,
    /// Better Auth가 쿠키 서명에 쓰는 현재 secret: `BETTER_AUTH_SECRETS` 첫 항목, 없으면
    /// `BETTER_AUTH_SECRET`, `AUTH_SECRET`, Better Auth 기본값 순서.
    pub signing_secret: String,
    /// HTTP 클라이언트가 추가로 신뢰할 CA PEM 파일(`AX_EXTRA_CA_FILE`).
    pub extra_ca_file: Option<PathBuf>,
    /// 파일 저장소 루트(`FILE_ROOT`, 기본 `/data/files`). TS `storage/fs.ts`처럼 절대 경로로 바꾼다.
    pub file_root: PathBuf,
    /// 계정별 메일 연결 설정 JSON 파일(`AX_MAIL_CONFIG_FILE`, TS `mail/account.ts`).
    pub mail_config_file: Option<PathBuf>,
    /// `AX_MAIL_FIXTURE`가 정확히 "1"이다. fixture 프로필에서만 시험 사서함을 쓴다.
    pub mail_fixture: bool,
}

impl Config {
    pub fn from_env() -> anyhow::Result<Self> {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    /// 빈 값은 설정하지 않은 것으로 본다(TS `process.env` 처리와 같다).
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> anyhow::Result<Self> {
        let get = |key: &str| lookup(key).filter(|value| !value.is_empty());
        let profile = get("APP_PROFILE").unwrap_or_default();
        let fixture = is_fixture_profile(&profile);
        let app_origin = match get("APP_ORIGIN") {
            Some(origin) => origin,
            None if fixture => LOCAL_APP_ORIGIN.to_owned(),
            None => bail!("APP_ORIGIN is required outside local and test profiles"),
        };
        let oidc_client_secret = match get("OIDC_CLIENT_SECRET") {
            Some(secret) => secret,
            None if fixture => LOCAL_OIDC_CLIENT_SECRET.to_owned(),
            None => bail!("OIDC_CLIENT_SECRET is required outside local and test profiles"),
        };
        let oidc_issuer = match get("OIDC_ISSUER") {
            Some(issuer) => issuer,
            None if fixture => LOCAL_OIDC_ISSUER.to_owned(),
            None => bail!("OIDC_ISSUER is required outside local and test profiles"),
        };
        let auth_secrets = get("BETTER_AUTH_SECRETS");
        let auth_secret = get("BETTER_AUTH_SECRET").or_else(|| get("AUTH_SECRET"));
        if !fixture && auth_secrets.is_none() && auth_secret.is_none() {
            bail!(
                "BETTER_AUTH_SECRETS, BETTER_AUTH_SECRET or AUTH_SECRET is required outside local and test profiles"
            );
        }
        let signing_secret = match &auth_secrets {
            Some(raw) => current_secret(raw)?,
            None => auth_secret
                .clone()
                .unwrap_or_else(|| BETTER_AUTH_DEFAULT_SECRET.to_owned()),
        };
        if !fixture {
            let origin = Url::parse(&app_origin).context("Invalid APP_ORIGIN")?;
            if origin.scheme() != "https" || origin.origin().ascii_serialization() != app_origin {
                bail!("APP_ORIGIN must be a canonical HTTPS origin");
            }
            let issuer = Url::parse(&oidc_issuer).context("Invalid OIDC_ISSUER")?;
            if !oidc_issuer.starts_with("https://")
                || !issuer.username().is_empty()
                || issuer.password().is_some()
                || issuer.query().is_some()
                || issuer.fragment().is_some()
            {
                bail!("OIDC_ISSUER must be an HTTPS URL without credentials, query or fragment");
            }
            if matches!(oidc_client_secret.trim(), "" | LOCAL_OIDC_CLIENT_SECRET) {
                bail!("OIDC_CLIENT_SECRET must not be empty or use the local default");
            }
        }
        // 사설망 HTTPS 시연은 local 프로필을 쓰지만 다른 기기가 접속한다.
        if !fixture || app_origin.starts_with("https://") {
            let secret = signing_secret.trim();
            if secret.chars().count() < 32
                || secret == BETTER_AUTH_DEFAULT_SECRET
                || secret.starts_with("local-only-change-before-")
                || secret.starts_with("isolated-test-secret-")
            {
                bail!("Session signing secret must be at least 32 characters and not a fixture");
            }
        }
        Ok(Self {
            database_url: get("DATABASE_URL").context("DATABASE_URL is required")?,
            bind_address: get("BIND_ADDRESS").unwrap_or_else(|| "127.0.0.1:3391".to_owned()),
            oidc_issuer,
            oidc_client_id: get("OIDC_CLIENT_ID").unwrap_or_else(|| "ax-starter".to_owned()),
            extra_ca_file: get("AX_EXTRA_CA_FILE").map(PathBuf::from),
            file_root: std::path::absolute(get("FILE_ROOT").as_deref().unwrap_or("/data/files"))
                .context("FILE_ROOT must be a usable path")?,
            mail_config_file: get("AX_MAIL_CONFIG_FILE").map(PathBuf::from),
            mail_fixture: get("AX_MAIL_FIXTURE").as_deref() == Some("1"),
            profile,
            app_origin,
            oidc_client_secret,
            auth_secrets,
            auth_secret,
            signing_secret,
        })
    }

    /// local, test 프로필만 fixture 기본값을 쓴다.
    pub fn is_fixture(&self) -> bool {
        is_fixture_profile(&self.profile)
    }
}

/// Better Auth `parseSecretsEnv`처럼 `<version>:<secret>` 목록의 첫 항목 secret을 돌려준다.
/// 콜론이 없거나 secret이 비어 있으면 Better Auth처럼 기동을 멈춘다.
fn current_secret(raw: &str) -> anyhow::Result<String> {
    let mut secrets = raw
        .split(',')
        .map(|entry| match entry.trim().split_once(':') {
            Some((_, value)) if !value.trim().is_empty() => Ok(value.trim().to_owned()),
            _ => bail!("Invalid BETTER_AUTH_SECRETS entry. Expected format: <version>:<secret>"),
        });
    let current = secrets.next().context("BETTER_AUTH_SECRETS is empty")??;
    secrets.try_for_each(|entry| entry.map(drop))?;
    Ok(current)
}

fn is_fixture_profile(profile: &str) -> bool {
    matches!(profile, "local" | "test")
}
