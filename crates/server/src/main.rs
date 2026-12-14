mod receipts;

use std::{env, net::SocketAddr, path::Path, sync::Arc, time::Duration};

use anyhow::{Context, bail};
use ax_kernel::{ApiProblem, Config, layers};
use ax_server::migrate;
use axum::{Json, Router, extract::FromRef, http::header, response::IntoResponse, routing::get};
use receipts::{Receipt, Register};
use sqlx::PgPool;
use utoipa::OpenApi;

/// 라우터 상태. 업무 크레이트는 `FromRef`로 필요한 부분만 받는다.
#[derive(Clone, FromRef)]
struct AppState {
    db: PgPool,
    config: Arc<Config>,
    client: reqwest::Client,
    authorizer: reqwest::Url,
}

#[derive(OpenApi)]
#[openapi(
    paths(receipts::list),
    modifiers(&SessionSchemes),
    components(schemas(Receipt, Register, ApiProblem))
)]
struct Contract;

struct SessionSchemes;

impl utoipa::Modify for SessionSchemes {
    fn modify(&self, api: &mut utoipa::openapi::OpenApi) {
        use utoipa::openapi::security::{
            ApiKey, ApiKeyValue, Http, HttpAuthScheme, SecurityScheme,
        };
        let components = api.components.get_or_insert_with(Default::default);
        components.add_security_scheme(
            "webSession",
            SecurityScheme::ApiKey(ApiKey::Cookie(ApiKeyValue::new(
                "better-auth.session_token",
            ))),
        );
        components.add_security_scheme(
            "desktopSession",
            SecurityScheme::Http(Http::new(HttpAuthScheme::Bearer)),
        );
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    match env::args().nth(1).as_deref() {
        Some("openapi") => {
            println!("{}", Contract::openapi().to_pretty_json()?);
            Ok(())
        }
        Some("serve") => serve().await,
        Some("migrate") => match env::args().nth(2).as_deref() {
            None => apply_migrations().await,
            Some("new") => {
                let name = env::args()
                    .nth(3)
                    .context("사용법: ax-server migrate new <name>")?;
                println!(
                    "{}",
                    migrate::new_migration(Path::new(MIGRATIONS_DIR), &name)?.display()
                );
                Ok(())
            }
            Some(_) => bail!("사용법: ax-server migrate | ax-server migrate new <name>"),
        },
        _ => bail!("사용법: ax-server serve | ax-server migrate | ax-server openapi"),
    }
}

/// 저장소 루트(컨테이너는 /app) 기준이다.
const MIGRATIONS_DIR: &str = "db/migrations";

async fn apply_migrations() -> anyhow::Result<()> {
    let config = Config::from_env()?;
    let pool = ax_kernel::db::connect(&config).await?;
    let applied = migrate::run(&pool, Path::new(MIGRATIONS_DIR)).await?;
    println!("applied {applied} migrations");
    Ok(())
}

async fn serve() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .json()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
    let config = Arc::new(Config::from_env()?);
    let authorizer = reqwest::Url::parse(
        &env::var("AUTHORITY_ORIGIN").context("AUTHORITY_ORIGIN is required")?,
    )?
    .join("/api/internal/receipt-access")?;
    let state = AppState {
        db: ax_kernel::db::connect(&config).await?,
        client: http_client(&config)?,
        config: Arc::clone(&config),
        authorizer,
    };
    let app = layers::standard(
        Router::new()
            .route("/api/purchase-receipts", get(receipts::list))
            .route("/openapi.json", get(|| async { Json(Contract::openapi()) }))
            .merge(Router::from(ax_auth::router())),
    )
    .layer(axum::middleware::map_response(
        |response: axum::response::Response| async {
            ([(header::CACHE_CONTROL, "private, no-store")], response).into_response()
        },
    ))
    .with_state(state);
    let listener = tokio::net::TcpListener::bind(&config.bind_address).await?;
    tracing::info!(address = %config.bind_address, "listening");
    // Better Auth는 X-Forwarded-For가 없을 때 소켓 주소를 쓴다(Next가 넣는다). 인증 라우터도 같게 한다.
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

/// `AX_EXTRA_CA_FILE`이 있으면 그 CA를 신뢰 목록에 더한다.
fn http_client(config: &Config) -> anyhow::Result<reqwest::Client> {
    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none());
    if let Some(path) = &config.extra_ca_file {
        let pem = std::fs::read(path)
            .with_context(|| format!("AX_EXTRA_CA_FILE을 읽지 못했습니다: {}", path.display()))?;
        for certificate in reqwest::Certificate::from_pem_bundle(&pem)? {
            builder = builder.add_root_certificate(certificate);
        }
    }
    Ok(builder.build()?)
}
