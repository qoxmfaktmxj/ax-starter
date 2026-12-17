use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http};
use axum::{
    Json,
    extract::{FromRef, RawQuery, Request, State},
    http::HeaderMap,
};
use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;
use utoipa::ToSchema;
use utoipa_axum::{router::OpenApiRouter, routes};
use uuid::Uuid;

use super::{
    dto::{
        Command, CompleteTrainingTarget, PublishTrainingRequirement, RequiredQuery,
        TrainingCourseCommand, TrainingOfferingCommand,
    },
    requirements::{self, RequiredTrainingView},
    service::{self, TrainingWorkspace},
};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(workspace))
        .routes(routes!(course))
        .routes(routes!(offering))
        .routes(routes!(required, assign))
        .routes(routes!(complete))
}

#[utoipa::path(get, path = "/api/training", tag = "training", operation_id = "trainingWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    responses((status = 200, body = TrainingWorkspace), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn workspace(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
) -> Result<Json<TrainingWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::workspace(&pool, &actor).await.map(Json)
}

#[utoipa::path(get, path = "/api/training/requirements", tag = "training", operation_id = "trainingRequirements",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("rule" = Option<String>, Query, format = Uuid),
           ("page" = Option<i64>, Query, minimum = 1, maximum = 100000)),
    responses((status = 200, body = RequiredTrainingView), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn required(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<RequiredTrainingView>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    requirements::list(&pool, &actor, RequiredQuery::parse(query.as_deref())?)
        .await
        .map(Json)
}

async fn change(
    pool: &PgPool,
    config: &Config,
    request: Request,
    parse: fn(&Value) -> Result<Command, ApiProblem>,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(pool, headers, config).await?;
    let body = http::read_json_or_null(request).await?;
    service::change(pool, &actor, parse(&body)?).await.map(Json)
}

#[derive(Serialize, ToSchema)]
struct TrainingResult {
    id: Uuid,
}

#[derive(Serialize, ToSchema)]
struct TrainingAssignmentResult {
    id: Uuid,
    assigned: i64,
}

#[utoipa::path(post, path = "/api/training/courses", tag = "training", operation_id = "trainingSaveCourse",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = TrainingCourseCommand,
    responses((status = 200, body = TrainingResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn course(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(&pool, &config, request, Command::course).await
}

#[utoipa::path(post, path = "/api/training/offerings", tag = "training", operation_id = "trainingSaveOffering",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = TrainingOfferingCommand,
    responses((status = 200, body = TrainingResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn offering(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(&pool, &config, request, Command::offering).await
}

#[utoipa::path(post, path = "/api/training/requirements", tag = "training", operation_id = "trainingAssignRequirement",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = PublishTrainingRequirement,
    responses((status = 200, body = TrainingAssignmentResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn assign(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(&pool, &config, request, Command::assign).await
}

#[utoipa::path(post, path = "/api/training/completions", tag = "training", operation_id = "trainingRecordCompletion",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = CompleteTrainingTarget,
    responses((status = 200, body = TrainingResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn complete(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(&pool, &config, request, Command::complete).await
}
