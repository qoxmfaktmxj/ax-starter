use std::path::PathBuf;

use anyhow::{Context, bail};

const LOCAL_APP_ORIGIN: &str = "http://host.docker.internal:3000";
const LOCAL_OIDC_ISSUER: &str = "http://host.docker.internal:8090/default";
const LOCAL_OIDC_CLIENT_SECRET: &str = "local-secret";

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
    /// HTTP 클라이언트가 추가로 신뢰할 CA PEM 파일(`AX_EXTRA_CA_FILE`).
    pub extra_ca_file: Option<PathBuf>,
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
        let auth_secrets = get("BETTER_AUTH_SECRETS");
        let auth_secret = get("BETTER_AUTH_SECRET").or_else(|| get("AUTH_SECRET"));
        if !fixture && auth_secrets.is_none() && auth_secret.is_none() {
            bail!(
                "BETTER_AUTH_SECRETS, BETTER_AUTH_SECRET or AUTH_SECRET is required outside local and test profiles"
            );
        }
        Ok(Self {
            database_url: get("DATABASE_URL").context("DATABASE_URL is required")?,
            bind_address: get("BIND_ADDRESS").unwrap_or_else(|| "127.0.0.1:3391".to_owned()),
            oidc_issuer: get("OIDC_ISSUER").unwrap_or_else(|| LOCAL_OIDC_ISSUER.to_owned()),
            oidc_client_id: get("OIDC_CLIENT_ID").unwrap_or_else(|| "ax-starter".to_owned()),
            extra_ca_file: get("AX_EXTRA_CA_FILE").map(PathBuf::from),
            profile,
            app_origin,
            oidc_client_secret,
            auth_secrets,
            auth_secret,
        })
    }

    /// local, test 프로필만 fixture 기본값을 쓴다.
    pub fn is_fixture(&self) -> bool {
        is_fixture_profile(&self.profile)
    }
}

fn is_fixture_profile(profile: &str) -> bool {
    matches!(profile, "local" | "test")
}
