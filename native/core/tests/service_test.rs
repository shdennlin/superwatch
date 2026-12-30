mod support;

use serde_json::Value;
use superwatch_core::{model::EngineOptions, service::Service};

fn parse(json: &str) -> Value {
    serde_json::from_str(json).unwrap()
}

fn register(path: &std::path::Path) -> String {
    serde_json::json!({"version":1,"generation":0,"op":"registerRoot","path":path}).to_string()
}

#[test]
fn duplicate_active_ids_are_rejected_until_the_first_finishes() {
    let f = support::Fixture::new();
    f.commit("one");
    let service = Service::new(&EngineOptions::default()).unwrap();
    let first = service.admit("same", &register(f.path())).unwrap();
    let duplicate = parse(&service.admit("same", &register(f.path())).err().unwrap());
    assert_eq!(duplicate["error"]["code"], "invalidRequest");
    assert_eq!(service.active_requests(), 1);
    let done = parse(&service.execute(first));
    assert_eq!(done["ok"], true, "{done}");
    assert_eq!(service.active_requests(), 0);
    // The ID is free again once the request settled.
    let again = service.admit("same", &register(f.path())).unwrap();
    assert_eq!(parse(&service.execute(again))["ok"], true);
}

#[test]
fn oversized_malformed_and_post_dispose_requests_are_rejected_at_admission() {
    let service = Service::new(&EngineOptions::default()).unwrap();
    let huge = " ".repeat((1 << 20) + 1);
    for input in [
        huge.as_str(),
        "{",
        r#"{"version":1,"generation":-1,"op":"releaseRoot","rootId":"r"}"#,
    ] {
        let rejected = parse(&service.admit("r", input).err().unwrap());
        assert_eq!(rejected["error"]["code"], "invalidRequest", "{input:.40}");
        assert_eq!(rejected["requestId"], "r");
    }
    service.dispose();
    let closed = parse(
        &service
            .admit(
                "late",
                r#"{"version":1,"generation":3,"op":"releaseRoot","rootId":"r"}"#,
            )
            .err()
            .unwrap(),
    );
    assert_eq!(closed["error"]["code"], "cancelled");
}

#[test]
fn cancel_before_execution_and_forget_are_honoured() {
    let f = support::Fixture::new();
    f.commit("one");
    let service = Service::new(&EngineOptions::default()).unwrap();
    let admitted = service.admit("c", &register(f.path())).unwrap();
    service.cancel("c");
    service.cancel("c");
    service.cancel("unknown");
    let response = parse(&service.execute(admitted));
    assert_eq!(response["error"]["code"], "cancelled");
    let dropped = service.admit("f", &register(f.path())).unwrap();
    service.forget("f");
    assert_eq!(service.active_requests(), 0);
    drop(dropped);
}
