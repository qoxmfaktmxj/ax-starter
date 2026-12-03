mod receipts;

use axum::{Json, Router, http::header, response::IntoResponse, routing::get};
use receipts::{ApiProblem, Receipt, Register};
use sqlx::postgres::PgPoolOptions;
use std::{env, time::Duration};
use utoipa::OpenApi;

#[derive(Clone)]
struct Platform {
    db: sqlx::PgPool,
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
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    if env::args().nth(1).as_deref() == Some("openapi") {
        println!("{}", Contract::openapi().to_pretty_json()?);
        return Ok(());
    }
    let db = PgPoolOptions::new()
        .max_connections(5)
        .acquire_timeout(Duration::from_secs(5))
        .connect(&env::var("DATABASE_URL")?)
        .await?;
    let authorizer = reqwest::Url::parse(&env::var("AUTHORITY_ORIGIN")?)?
        .join("/api/internal/receipt-access")?;
    let state = Platform {
        db,
        client: reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .build()?,
        authorizer,
    };
    let app = Router::new()
        .route("/api/purchase-receipts", get(receipts::list))
        .route("/openapi.json", get(|| async { Json(Contract::openapi()) }))
        .layer(axum::middleware::map_response(
            |response: axum::response::Response| async {
                ([(header::CACHE_CONTROL, "private, no-store")], response).into_response()
            },
        ))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind(
        env::var("BIND_ADDRESS").unwrap_or_else(|_| "127.0.0.1:3391".into()),
    )
    .await?;
    axum::serve(listener, app).await?;
    Ok(())
}
