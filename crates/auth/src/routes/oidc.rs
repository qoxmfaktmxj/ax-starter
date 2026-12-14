//! generic-oauth `local-oidc` 공급자(Better Auth 1.7.7 `plugins/generic-oauth/index.mjs`).
//!
//! discovery, 토큰 교환(client_secret_post, PKCE), id_token 검증(JWKS, issuer, audience, nonce)은
//! `openidconnect` 크레이트가 한다. Better Auth는 기동할 때 discovery를 읽고 실패하면 공급자를 빼므로,
//! 여기서는 처음 쓸 때 읽어 성공한 결과만 보관한다.

use std::{
    sync::{Arc, Mutex, PoisonError, RwLock},
    time::{Duration, Instant},
};

use ax_kernel::Config;
use openidconnect::{
    AdditionalProviderMetadata, AuthType, AuthorizationCode, ClaimsVerificationError, ClientId,
    ClientSecret, IssuerUrl, Nonce, OAuth2TokenResponse as _, PkceCodeChallenge, PkceCodeVerifier,
    ProviderMetadata, RedirectUrl, TokenResponse as _,
    core::{
        CoreAuthDisplay, CoreClaimName, CoreClaimType, CoreClient, CoreClientAuthMethod,
        CoreGrantType, CoreIdToken, CoreIdTokenVerifier, CoreJsonWebKey, CoreJsonWebKeySet,
        CoreJweContentEncryptionAlgorithm, CoreJweKeyManagementAlgorithm, CoreResponseMode,
        CoreResponseType, CoreSubjectIdentifierType,
    },
    reqwest,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::OnceCell;

pub(super) const PROVIDER_ID: &str = "local-oidc";
/// auth.ts `scopes: ["openid", "profile", "email"]`.
pub(super) const SCOPES: [&str; 3] = ["openid", "profile", "email"];

/// RP-initiated logout의 `end_session_endpoint`(Better Auth `createEndSessionURL`).
#[derive(Clone, Debug, Deserialize, Serialize)]
struct LogoutMetadata {
    #[serde(default)]
    end_session_endpoint: Option<String>,
}

impl AdditionalProviderMetadata for LogoutMetadata {}

type Metadata = ProviderMetadata<
    LogoutMetadata,
    CoreAuthDisplay,
    CoreClientAuthMethod,
    CoreClaimName,
    CoreClaimType,
    CoreGrantType,
    CoreJweContentEncryptionAlgorithm,
    CoreJweKeyManagementAlgorithm,
    CoreJsonWebKey,
    CoreResponseMode,
    CoreResponseType,
    CoreSubjectIdentifierType,
>;

/// 키 회전 뒤 JWKS를 다시 받는 최소 간격(jose `createRemoteJWKSet` 기본 cooldownDuration 30초).
const JWKS_COOLDOWN: Duration = Duration::from_secs(30);

pub(super) struct Provider {
    metadata: Metadata,
    /// 서명 검증 키. discovery 때 받은 값으로 시작하고 서명 검증이 실패하면 다시 받는다.
    jwks: RwLock<CoreJsonWebKeySet>,
    /// 마지막으로 JWKS를 다시 받은 시각. 다시 받기는 이 시각부터 `JWKS_COOLDOWN`이 지나야 한다.
    jwks_refreshed: Mutex<Option<Instant>>,
    http: reqwest::Client,
    client_id: String,
    client_secret: String,
}

/// 토큰 교환 결과(Better Auth `getOAuth2Tokens`). 토큰 값은 로그에 남기지 않는다.
pub(super) struct Tokens {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub id_token: Option<String>,
    pub expires_in: Option<Duration>,
    pub scopes: Vec<String>,
}

/// 사용자 정보(Better Auth `fetchUserInfo`): id_token에 sub와 email이 있으면 그 값, 없으면 userinfo.
pub(super) struct Profile {
    pub sub: String,
    pub picture: Option<String>,
}

static PROVIDER: OnceCell<Arc<Provider>> = OnceCell::const_new();

/// 공급자. discovery에 실패하면 None이다(Better Auth도 공급자를 빼고 PROVIDER_NOT_FOUND를 낸다).
pub(super) async fn provider(cfg: &Config) -> Option<Arc<Provider>> {
    PROVIDER
        .get_or_try_init(|| async { discover(cfg).await.map(Arc::new) })
        .await
        .ok()
        .cloned()
}

async fn discover(cfg: &Config) -> Result<Provider, ()> {
    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none());
    if let Some(path) = &cfg.extra_ca_file {
        let pem = std::fs::read(path).map_err(|error| {
            tracing::error!(%error, "AX_EXTRA_CA_FILE read failed");
        })?;
        let certificates = reqwest::Certificate::from_pem_bundle(&pem).map_err(|error| {
            tracing::error!(%error, "AX_EXTRA_CA_FILE parse failed");
        })?;
        for certificate in certificates {
            builder = builder.add_root_certificate(certificate);
        }
    }
    let http = builder.build().map_err(|error| {
        tracing::error!(%error, "oidc http client build failed");
    })?;
    let issuer = IssuerUrl::new(cfg.oidc_issuer.clone()).map_err(|error| {
        tracing::error!(%error, "invalid OIDC_ISSUER");
    })?;
    let metadata = Metadata::discover_async(issuer, &http)
        .await
        .map_err(|error| {
            tracing::error!(%error, "oidc discovery failed");
        })?;
    Ok(Provider {
        jwks: RwLock::new(metadata.jwks().clone()),
        jwks_refreshed: Mutex::new(None),
        metadata,
        http,
        client_id: cfg.oidc_client_id.clone(),
        client_secret: cfg.oidc_client_secret.clone(),
    })
}

impl Provider {
    pub fn issuer(&self) -> &str {
        self.metadata.issuer().as_str()
    }

    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    pub fn authorization_endpoint(&self) -> &str {
        self.metadata.authorization_endpoint().as_str()
    }

    pub fn end_session_endpoint(&self) -> Option<&str> {
        self.metadata
            .additional_metadata()
            .end_session_endpoint
            .as_deref()
    }

    /// PKCE S256 challenge(Better Auth `generateCodeChallenge`).
    pub fn code_challenge(verifier: &str) -> String {
        PkceCodeChallenge::from_code_verifier_sha256(&PkceCodeVerifier::new(verifier.to_owned()))
            .as_str()
            .to_owned()
    }

    /// 인가 코드를 토큰으로 바꾸고, id_token이 있으면 검증한다. 교환 실패는 `Err(Exchange)`,
    /// id_token 검증 실패는 `Err(UserInfo)`다.
    pub async fn exchange(
        &self,
        code: &str,
        verifier: &str,
        redirect_uri: &str,
        nonce: &str,
    ) -> Result<(Tokens, Option<Profile>), ExchangeError> {
        let redirect =
            RedirectUrl::new(redirect_uri.to_owned()).map_err(|_| ExchangeError::Exchange)?;
        let client = CoreClient::from_provider_metadata(
            self.metadata.clone(),
            ClientId::new(self.client_id.clone()),
            Some(ClientSecret::new(self.client_secret.clone())),
        )
        .set_redirect_uri(redirect)
        .set_auth_type(AuthType::RequestBody);
        let response = client
            .exchange_code(AuthorizationCode::new(code.to_owned()))
            .map_err(|_| ExchangeError::Exchange)?
            .set_pkce_verifier(PkceCodeVerifier::new(verifier.to_owned()))
            .request_async(&self.http)
            .await
            .map_err(|error| {
                tracing::warn!(%error, "oidc token exchange failed");
                ExchangeError::Exchange
            })?;
        let tokens = Tokens {
            access_token: response.access_token().secret().clone(),
            refresh_token: response.refresh_token().map(|t| t.secret().clone()),
            id_token: response.id_token().map(ToString::to_string),
            expires_in: response.expires_in(),
            scopes: response
                .scopes()
                .map(|scopes| scopes.iter().map(|s| s.as_str().to_owned()).collect())
                .unwrap_or_default(),
        };
        let Some(id_token) = response.id_token() else {
            return Ok((tokens, None));
        };
        let nonce = Nonce::new(nonce.to_owned());
        let jwks = self
            .jwks
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        let profile = match self.verify(id_token, &nonce, jwks) {
            // 키 회전: 모르는 kid나 서명 오류면 JWKS를 다시 받아 한 번만 다시 검증한다
            // (Better Auth generic-oauth의 createRemoteJWKSet과 같은 동작).
            Err(ClaimsVerificationError::SignatureVerification(_)) => {
                match self.refresh_jwks().await {
                    Some(jwks) => self.verify(id_token, &nonce, jwks),
                    None => Err(ClaimsVerificationError::Other(
                        "jwks refresh skipped".to_owned(),
                    )),
                }
            }
            other => other,
        }
        .map_err(|error| {
            tracing::warn!(%error, "oidc id_token verification failed");
            ExchangeError::UserInfo
        })?;
        Ok((tokens, profile))
    }

    fn verify(
        &self,
        id_token: &CoreIdToken,
        nonce: &Nonce,
        jwks: CoreJsonWebKeySet,
    ) -> Result<Option<Profile>, ClaimsVerificationError> {
        let verifier = CoreIdTokenVerifier::new_confidential_client(
            ClientId::new(self.client_id.clone()),
            ClientSecret::new(self.client_secret.clone()),
            self.metadata.issuer().clone(),
            jwks,
        )
        .set_allowed_algs(
            self.metadata
                .id_token_signing_alg_values_supported()
                .clone(),
        );
        let claims = id_token.claims(&verifier, nonce)?;
        // fetchUserInfo: id_token에 sub와 email이 모두 있을 때만 그 claim을 쓴다.
        Ok(claims.email().map(|_| Profile {
            sub: claims.subject().as_str().to_owned(),
            picture: claims
                .picture()
                .and_then(|p| p.get(None))
                .map(|p| p.as_str().to_owned()),
        }))
    }

    /// JWKS를 다시 받는다. 마지막으로 다시 받은 뒤 `JWKS_COOLDOWN`이 지나지 않았으면 받지 않는다.
    async fn refresh_jwks(&self) -> Option<CoreJsonWebKeySet> {
        {
            let mut last = self
                .jwks_refreshed
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if last.is_some_and(|at| at.elapsed() < JWKS_COOLDOWN) {
                return None;
            }
            *last = Some(Instant::now());
        }
        let jwks = CoreJsonWebKeySet::fetch_async(self.metadata.jwks_uri(), &self.http)
            .await
            .map_err(|error| tracing::warn!(%error, "oidc jwks refresh failed"))
            .ok()?;
        *self.jwks.write().unwrap_or_else(PoisonError::into_inner) = jwks.clone();
        Some(jwks)
    }

    /// userinfo 엔드포인트(Bearer access token).
    pub async fn user_info(&self, access_token: &str) -> Option<Profile> {
        let endpoint = self.metadata.userinfo_endpoint()?.url().clone();
        let response = self
            .http
            .get(endpoint)
            .bearer_auth(access_token)
            .send()
            .await
            .ok()?;
        if !response.status().is_success() {
            return None;
        }
        let body: Value = serde_json::from_slice(&response.bytes().await.ok()?).ok()?;
        Some(Profile {
            sub: body.get("sub").and_then(Value::as_str)?.to_owned(),
            picture: body
                .get("picture")
                .and_then(Value::as_str)
                .map(str::to_owned),
        })
    }
}

pub(super) enum ExchangeError {
    Exchange,
    UserInfo,
}
