mod receipts;

use std::{env, net::SocketAddr, path::Path, sync::Arc};

use anyhow::{Context, bail};
use ax_kernel::{ApiProblem, Config, layers};
use ax_server::{migrate, seed};
use axum::{Json, Router, extract::FromRef, http::header, response::IntoResponse, routing::get};
use receipts::{Receipt, Register};
use sqlx::PgPool;
use utoipa::OpenApi;
use utoipa_axum::router::OpenApiRouter;

/// 라우터 상태. 업무 크레이트는 `FromRef`로 필요한 부분만 받는다.
#[derive(Clone, FromRef)]
struct AppState {
    db: PgPool,
    config: Arc<Config>,
    chat: Arc<ax_groupware::chat::Hub>,
}

#[derive(OpenApi)]
#[openapi(
    paths(receipts::list),
    modifiers(&SessionSchemes),
    components(schemas(Receipt, Register, ApiProblem))
)]
struct Contract;

/// 업무 크레이트 라우터(공통 계층 `layers::standard`). 라우트의 `utoipa::path`가 `Contract`에 합쳐져
/// /openapi.json과 계약 파일이 된다.
fn modules() -> OpenApiRouter<AppState> {
    OpenApiRouter::with_openapi(Contract::openapi())
        .merge(ax_groupware::router())
        .merge(ax_groupware::chat::live_router())
        .merge(ax_ops::router())
        .merge(ax_org::router())
}

/// 업로드 계층(`layers::upload`)을 이미 씌운 업무 라우터. `layers::standard` 밖에서 합친다.
fn uploads() -> OpenApiRouter<AppState> {
    ax_groupware::upload_router()
}

/// /openapi.json과 계약 파일: 두 라우터의 경로 전체.
fn contract() -> utoipa::openapi::OpenApi {
    modules().merge(uploads()).into_openapi()
}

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
            println!("{}", contract().to_pretty_json()?);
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
        Some("seed") => match env::args().nth(2).as_deref() {
            None => run_seed(false).await,
            Some("--business") => run_seed(true).await,
            Some(_) => bail!("사용법: ax-server seed [--business]"),
        },
        _ => bail!(
            "사용법: ax-server serve | ax-server migrate | ax-server seed [--business] | ax-server openapi"
        ),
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

async fn run_seed(business: bool) -> anyhow::Result<()> {
    let config = Config::from_env()?;
    let pool = ax_kernel::db::connect(&config).await?;
    seed::run(&pool, &config, business).await?;
    println!(
        "{}",
        if business {
            "ERP 가상 계정 및 계정과목 준비 완료"
        } else {
            "Synthetic seed complete"
        }
    );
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
    let db = ax_kernel::db::connect(&config).await?;
    let state = AppState {
        chat: ax_groupware::chat::Hub::start(db.clone(), Arc::clone(&config)),
        db,
        config: Arc::clone(&config),
    };
    let (modules, _) = modules().split_for_parts();
    let (uploads, _) = uploads().split_for_parts();
    let contract = contract();
    let app = layers::standard(
        Router::new()
            .route("/api/purchase-receipts", get(receipts::list))
            .route(
                "/openapi.json",
                get(move || {
                    let contract = contract.clone();
                    async move { Json(contract) }
                }),
            )
            .merge(Router::from(ax_auth::router()))
            .merge(modules),
    )
    .merge(uploads)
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
