//! The five Node-API exports. JSON in, JSON out; one conversion per call.
use crate::registry::Registry;
use napi::{bindgen_prelude::Object, Env, Error, Result, Status};
use napi_derive::napi;
use std::sync::LazyLock;
use superwatch_core::model::IssueCode;
use superwatch_core::{model::parse_options, service::failure};

/// One resolver type for every settle path of a request promise.
type Resolve = Box<dyn FnOnce(Env) -> Result<String> + Send>;

fn answer(response: String) -> Resolve {
    Box::new(move |_| Ok(response))
}

static REGISTRY: LazyLock<Registry> = LazyLock::new(Registry::default);

fn js_error(message: impl Into<String>) -> Error {
    Error::new(Status::GenericFailure, message.into())
}

#[napi(js_name = "contractVersion")]
pub fn contract_version() -> u32 {
    superwatch_core::CONTRACT_VERSION
}

/// Allocates bounded in-memory state only; no repository is read here.
#[napi(js_name = "createEngine")]
pub fn create_engine(options_json: String) -> Result<String> {
    let options = parse_options(&options_json)
        .map_err(|e| js_error(format!("invalid engine options: {e}")))?;
    REGISTRY.create(&options).map_err(js_error)
}

/// Resolves with a version-one response JSON (success or typed error). Throws only
/// for an unknown/disposed engine, which has no request context to answer in.
#[napi]
pub fn request<'env>(
    env: &'env Env,
    engine_id: String,
    request_id: String,
    request_json: String,
) -> Result<Object<'env>> {
    let host = REGISTRY.get(&engine_id).map_err(js_error)?;
    let (deferred, promise) = env.create_deferred::<String, Resolve>()?;
    match host.service.admit(&request_id, &request_json) {
        Err(response) => deferred.resolve(answer(response)),
        Ok(admitted) => {
            let service = host.service.clone();
            let job = Box::new(move || {
                let response = service.execute(admitted);
                deferred.resolve(answer(response));
            });
            if host.schedule(job).is_err() {
                // The job (and its deferred) was dropped; report through a fresh response.
                let (deferred, promise) = env.create_deferred::<String, Resolve>()?;
                host.service.forget(&request_id);
                let response = failure(
                    &request_id,
                    0,
                    IssueCode::InvalidRequest,
                    "too many concurrent requests",
                );
                deferred.resolve(answer(response));
                return Ok(promise);
            }
        }
    }
    Ok(promise)
}

/// Idempotent and short: flips the request's stop token.
#[napi]
pub fn cancel(engine_id: String, request_id: String) {
    if let Ok(host) = REGISTRY.get(&engine_id) {
        host.service.cancel(&request_id);
    }
}

/// Cancels outstanding work, waits for it to settle off the JS thread, then releases
/// every root, handle and cache.
#[napi(js_name = "disposeEngine")]
pub fn dispose_engine<'env>(env: &'env Env, engine_id: String) -> Result<Object<'env>> {
    let host = REGISTRY.remove(&engine_id).map_err(js_error)?;
    let (deferred, promise) = env.create_deferred::<(), _>()?;
    host.service.dispose();
    std::thread::Builder::new()
        .name("superwatch-dispose".into())
        .spawn(move || {
            host.shutdown();
            drop(host);
            deferred.resolve(|_| Ok(()));
        })
        .map_err(|e| js_error(format!("spawn dispose thread: {e}")))?;
    Ok(promise)
}
