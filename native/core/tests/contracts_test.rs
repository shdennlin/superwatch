use serde_json::{json, Value};
use superwatch_core::model::{
    parse_history, parse_options, parse_request, parse_response, parse_snapshot, EngineOptions,
    NativeRequest, NativeResponse, Snapshot, Validate, MAX_SAFE_INTEGER,
};

const FIXTURE: &str = include_str!("../../../tests/fixtures/contracts/snapshot-v1.json");
const OID: &str = "0123456789abcdef0123456789abcdef01234567";

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).unwrap()
}
fn rejects_snapshot(value: Value, field: &str) {
    let error = parse_snapshot(&value.to_string()).unwrap_err().to_string();
    assert!(error.contains(field), "expected {field}, got {error}");
}
fn history() -> Value {
    json!({"version":1,"generation":0,"repoId":"root","checkoutId":"root-main",
        "mode":"pointer","commits":[{"oid":OID,"parents":["abcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd"],"time":-1,"subject":"root","refs":[],"author":"Ada","authorTime":-1}],
        "pointerOid":OID,"checkoutOid":null,"boundary":"complete","frontier":[],"continuation":null})
}

#[test]
fn shared_fixture_roundtrips_and_validates() {
    let snapshot = parse_snapshot(FIXTURE).unwrap();
    snapshot.validate().unwrap();
    assert_eq!(serde_json::to_value(&snapshot).unwrap(), fixture());
    let decoded: Snapshot = serde_json::from_str(FIXTURE).unwrap();
    assert_eq!(decoded, snapshot);
}

#[test]
fn rejects_versions_codes_states_and_checkout_kinds() {
    for (path, bad, field) in [
        ("/version", json!(2), "version"),
        ("/repositories/0/issues/0/code", json!("unknown"), "unknown"),
        (
            "/repositories/0/checkouts/0/branch/state",
            json!("guess"),
            "guess",
        ),
        ("/repositories/0/checkouts/0/kind", json!("bare"), "bare"),
        ("/localOnly", json!(false), "localOnly"),
    ] {
        let mut value = fixture();
        *value.pointer_mut(path).unwrap() = bad;
        rejects_snapshot(value, field);
    }
}

#[test]
fn counts_and_generations_are_nonnegative_safe_integers() {
    for path in [
        "/generation",
        "/repositories/0/checkouts/0/base/value/ahead",
        "/repositories/0/checkouts/0/unpushed/value/count",
        "/repositories/0/checkouts/0/unpushed/value/more",
    ] {
        for bad in [
            json!(-1),
            json!(9007199254740992_u64),
            json!(1.5),
            json!("1"),
        ] {
            let mut value = fixture();
            *value.pointer_mut(path).unwrap() = bad;
            assert!(parse_snapshot(&value.to_string()).is_err(), "{path}");
        }
    }
    let mut value = fixture();
    value["generation"] = json!(MAX_SAFE_INTEGER);
    parse_snapshot(&value.to_string()).unwrap();
}

#[test]
fn object_ids_are_full_hex_sha1_or_sha256_strings() {
    for path in [
        "/resolvedRevision",
        "/repositories/1/parentCommit",
        "/repositories/1/pointer/value/oid",
        "/repositories/0/checkouts/0/head/value",
        "/repositories/0/checkouts/0/base/value/oid",
    ] {
        for bad in [
            json!(123),
            json!("abc123"),
            json!("z".repeat(40)),
            json!("a".repeat(41)),
        ] {
            let mut value = fixture();
            *value.pointer_mut(path).unwrap() = bad;
            assert!(parse_snapshot(&value.to_string()).is_err(), "{path}");
        }
        let mut value = fixture();
        *value.pointer_mut(path).unwrap() = json!("A".repeat(64));
        parse_snapshot(&value.to_string()).unwrap();
    }
}

#[test]
fn malformed_numeric_and_oid_inputs_name_the_field_and_reason() {
    let mut value = fixture();
    value["repositories"][0]["checkouts"][0]["head"]["value"] = json!(3);
    rejects_snapshot(value, "repositories[0].checkouts[0].head.value");
    let mut value = fixture();
    value["resolvedRevision"] = json!(true);
    rejects_snapshot(value, "resolvedRevision");
    let mut value = fixture();
    value["repositories"][0]["checkouts"][0]["base"]["value"]["ahead"] = json!(-1);
    rejects_snapshot(value, "repositories[0].checkouts[0].base.value.ahead");
}

#[test]
fn checkout_web_remote_is_required_nullable_and_plain() {
    let mut value = fixture();
    value["repositories"][0]["checkouts"][0]
        .as_object_mut()
        .unwrap()
        .remove("web");
    assert!(parse_snapshot(&value.to_string())
        .unwrap_err()
        .to_string()
        .contains("web"));
    let mut value = fixture();
    value["repositories"][0]["checkouts"][0]["web"]["owner"] = json!("a/b");
    rejects_snapshot(value, "repositories[0].checkouts[0].web.owner");
    let mut value = fixture();
    value["repositories"][0]["checkouts"][0]["pullRequests"]["value"]["recent"][0]["number"] =
        json!(MAX_SAFE_INTEGER + 1);
    rejects_snapshot(
        value,
        "repositories[0].checkouts[0].pullRequests.value.recent[0].number",
    );
    let mut value = fixture();
    value["repositories"][0]["checkouts"][0]["pullRequests"]["value"]["recent"][0]["oid"] =
        json!("abc");
    rejects_snapshot(
        value,
        "repositories[0].checkouts[0].pullRequests.value.recent[0].oid",
    );
}

#[test]
fn nullable_fields_are_required_and_nested_requests_reject_unknown_fields() {
    for field in ["parentId", "parentCommit", "pointer"] {
        let mut value = fixture();
        value["repositories"][0]
            .as_object_mut()
            .unwrap()
            .remove(field);
        assert!(parse_snapshot(&value.to_string())
            .unwrap_err()
            .to_string()
            .contains(field));
    }
    for field in ["pointerOid", "checkoutOid", "continuation"] {
        let mut value = history();
        value.as_object_mut().unwrap().remove(field);
        assert!(parse_history(&value.to_string())
            .unwrap_err()
            .to_string()
            .contains(field));
    }
    let request = json!({"version":1,"generation":0,"op":"snapshot","rootId":"root","revision":"HEAD","policies":[{"relativePath":".","base":"main","unknown":true}],"deadlineMs":0});
    assert!(parse_request(&request.to_string())
        .unwrap_err()
        .to_string()
        .contains("unknown"));
}

#[test]
fn integer_decimal_json_and_signed_safe_timestamp_endpoints_are_valid() {
    let request = r#"{"version":1.0,"generation":0.0,"op":"releaseRoot","rootId":"root"}"#;
    parse_request(request).unwrap();
    for endpoint in [-(MAX_SAFE_INTEGER as i64), MAX_SAFE_INTEGER as i64] {
        let mut value = history();
        value["commits"][0]["time"] = json!(endpoint);
        parse_history(&value.to_string()).unwrap();
    }
}

#[test]
fn snapshot_validates_relationships_and_relative_paths_without_io() {
    let mut value = fixture();
    value["repositories"][1]["id"] = value["repositories"][0]["id"].clone();
    rejects_snapshot(value, "id");
    let mut value = fixture();
    value["repositories"][1]["checkouts"][0]["repoId"] = json!("absent");
    rejects_snapshot(value, "repoId");
    let mut value = fixture();
    value["repositories"][1]["parentId"] = json!("absent");
    rejects_snapshot(value, "parentId");
    let mut value = fixture();
    value["repositories"][0]["pointer"] = value["repositories"][1]["pointer"].clone();
    rejects_snapshot(value, "pointer");
    for path in [
        "",
        "../escape",
        "/absolute",
        "C:/drive",
        "C:drive",
        "modules/../escape",
        "modules//child",
        "modules/./child",
        "modules\\child",
        "bad\0path",
    ] {
        let mut value = fixture();
        value["repositories"][1]["relativePath"] = json!(path);
        rejects_snapshot(value, "relativePath");
    }
    let mut value = fixture();
    value["repositories"][1]["pointer"] =
        json!({"state":"incomplete","reason":"missingObject","message":"object absent"});
    parse_snapshot(&value.to_string()).unwrap();
    let mut value = fixture();
    value["repositories"][1]["relativePath"] = json!(".config/a..b");
    parse_snapshot(&value.to_string()).unwrap();
}

fn repository_occurrence(id: &str, parent: &str, path: &str) -> Value {
    let mut repo = fixture()["repositories"][1].clone();
    repo["id"] = json!(id);
    repo["parentId"] = json!(parent);
    repo["relativePath"] = json!(path);
    repo["checkouts"][0]["id"] = json!(format!("{id}-main"));
    repo["checkouts"][0]["repoId"] = json!(id);
    repo
}

#[test]
fn snapshot_requires_exactly_one_root_occurrence() {
    let mut empty = fixture();
    empty["repositories"] = json!([]);
    assert!(
        parse_snapshot(&empty.to_string()).is_err(),
        "empty snapshot has no root"
    );

    let mut missing = fixture();
    missing["repositories"][0]["parentId"] = json!("core");
    assert!(
        parse_snapshot(&missing.to_string()).is_err(),
        "no parentless root"
    );

    let mut multiple = fixture();
    let mut other_root = multiple["repositories"][0].clone();
    other_root["id"] = json!("other-root");
    other_root["checkouts"][0]["id"] = json!("other-root-main");
    other_root["checkouts"][0]["repoId"] = json!("other-root");
    multiple["repositories"]
        .as_array_mut()
        .unwrap()
        .push(other_root);
    assert!(
        parse_snapshot(&multiple.to_string()).is_err(),
        "multiple root rows"
    );
}

#[test]
fn snapshot_rejects_self_parent_and_disconnected_parent_cycles() {
    let mut self_parent = fixture();
    self_parent["repositories"][1]["parentId"] = json!("core");
    assert!(
        parse_snapshot(&self_parent.to_string()).is_err(),
        "self-parent"
    );

    let mut cycle = fixture();
    cycle["repositories"][1]["parentId"] = json!("leaf");
    cycle["repositories"]
        .as_array_mut()
        .unwrap()
        .push(repository_occurrence("leaf", "core", "modules/core/leaf"));
    assert!(
        parse_snapshot(&cycle.to_string()).is_err(),
        "cycle disconnected from existing root"
    );
}

#[test]
fn snapshot_occurrence_paths_and_checkout_ids_are_unique() {
    let mut duplicate_path = fixture();
    duplicate_path["repositories"]
        .as_array_mut()
        .unwrap()
        .push(repository_occurrence("other-core", "root", "modules/core"));
    rejects_snapshot(duplicate_path, "relativePath");

    let mut duplicate_checkout = fixture();
    duplicate_checkout["repositories"][1]["checkouts"][0]["id"] = json!("root-main");
    rejects_snapshot(duplicate_checkout, "checkouts[0].id");

    let mut duplicate_checkout = fixture();
    let checkout = duplicate_checkout["repositories"][1]["checkouts"][0].clone();
    duplicate_checkout["repositories"][1]["checkouts"]
        .as_array_mut()
        .unwrap()
        .push(checkout);
    rejects_snapshot(duplicate_checkout, "checkouts[1].id");
}

#[test]
fn snapshot_child_paths_are_proper_descendants_at_component_boundaries() {
    for child_path in ["unrelated/leaf", "modules/core-other/leaf", "modules"] {
        let mut value = fixture();
        value["repositories"]
            .as_array_mut()
            .unwrap()
            .push(repository_occurrence("leaf", "core", child_path));
        rejects_snapshot(value, "relativePath");
    }
}

#[test]
fn snapshot_accepts_full_nested_paths_direct_root_gitlinks_and_incomplete_worktrees() {
    let mut value = fixture();
    // A gitlink declared by root can include multiple components without an
    // intermediate repository occurrence for each directory component.
    value["repositories"][1]["relativePath"] = json!("a/b");
    let mut nested = repository_occurrence("leaf", "core", "a/b/c/d");
    nested["pointer"] =
        json!({"state":"unavailable","reason":"uninitialized","message":"not initialized"});
    nested["checkouts"][0]["id"] = json!("external-worktree");
    nested["checkouts"][0]["kind"] = json!("worktree");
    nested["checkouts"][0]["label"] = json!("/outside/workspace/external");
    nested["checkouts"][0]["head"] =
        json!({"state":"incomplete","reason":"missingObject","message":"object absent"});
    nested["checkouts"][0]["status"] =
        json!({"state":"incomplete","reason":"deadline","message":"deadline"});
    value["repositories"].as_array_mut().unwrap().push(nested);
    // The registry need not emit parents before children.
    value["repositories"].as_array_mut().unwrap().reverse();
    parse_snapshot(&value.to_string()).unwrap();
}

#[test]
fn requests_are_strict_and_validate_all_numeric_inputs() {
    let requests = [
        json!({"version":1,"generation":0,"op":"registerRoot","path":"/does/not/need/to/exist"}),
        json!({"version":1,"generation":0,"op":"releaseRoot","rootId":"not-yet-registered"}),
        json!({"version":1,"generation":0,"op":"snapshot","rootId":"root","revision":"HEAD","policies":[{"relativePath":"modules/core","base":"main"}],"deadlineMs":1000}),
        json!({"version":1,"generation":0,"op":"history","rootId":"root","repoId":"repo","checkoutId":"checkout","mode":"recent","count":0,"radius":0,"scanLimit":0,"deadlineMs":0,"continuation":null}),
    ];
    for request in requests {
        let decoded = parse_request(&request.to_string()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), request);
        let mut unknown = request.clone();
        unknown["surprise"] = json!(true);
        assert!(parse_request(&unknown.to_string())
            .unwrap_err()
            .to_string()
            .contains("surprise"));
        let mut version = request.clone();
        version["version"] = json!(2);
        assert!(parse_request(&version.to_string()).is_err());
        for field in ["generation", "count", "radius", "scanLimit", "deadlineMs"] {
            if request.get(field).is_none() {
                continue;
            }
            for bad in [json!(-1), json!(9007199254740992_u64), json!(0.5)] {
                let mut changed = request.clone();
                changed[field] = bad;
                assert!(parse_request(&changed.to_string()).is_err(), "{field}");
            }
        }
    }
    let unknown_op = json!({"version":1,"generation":0,"op":"fetch"});
    assert!(parse_request(&unknown_op.to_string()).is_err());
    let invalid_policy = json!({"version":1,"generation":0,"op":"snapshot","rootId":"root","revision":"HEAD","policies":[{"relativePath":"../escape","base":"main"}],"deadlineMs":0});
    assert!(parse_request(&invalid_policy.to_string()).is_err());
    let _: NativeRequest =
        parse_request(r#"{"version":1,"generation":0,"op":"releaseRoot","rootId":"root"}"#)
            .unwrap();
}

#[test]
fn options_have_defaults_and_bounded_resource_settings() {
    let defaults = EngineOptions::default();
    assert_eq!(defaults.workers, 4);
    assert_eq!(defaults.cache_budget_bytes, 134217728);
    assert_eq!(defaults.max_repositories, 32);
    assert_eq!(parse_options(r#"{"version":1}"#).unwrap(), defaults);
    for (field, bad) in [
        ("version", json!(2)),
        ("workers", json!(0)),
        ("workers", json!(5)),
        ("cacheBudgetBytes", json!(0)),
        ("cacheBudgetBytes", json!(9007199254740991_u64)),
        ("maxRepositories", json!(0)),
        ("maxRepositories", json!(9007199254740991_u64)),
    ] {
        let mut options = serde_json::to_value(&defaults).unwrap();
        options[field] = bad;
        assert!(parse_options(&options.to_string()).is_err(), "{field}");
    }
    assert!(parse_options(r#"{"version":1,"unknown":true}"#).is_err());
}

#[test]
fn history_validates_parents_timestamps_modes_boundaries_and_frontier() {
    let value = history();
    assert_eq!(
        serde_json::to_value(parse_history(&value.to_string()).unwrap()).unwrap(),
        value
    );
    for (path, bad) in [
        ("/commits/0/parents/0", json!("short")),
        ("/commits/0/time", json!(-9007199254740992_i64)),
        ("/mode", json!("all")),
        ("/boundary", json!("unknown")),
        ("/version", json!(2)),
        ("/generation", json!(-1)),
        ("/pointerOid", json!(12)),
    ] {
        let mut value = history();
        *value.pointer_mut(path).unwrap() = bad;
        assert!(parse_history(&value.to_string()).is_err(), "{path}");
    }
    let mut value = history();
    value["frontier"] = json!(["short"]);
    assert!(parse_history(&value.to_string()).is_err());
}

#[test]
fn response_boolean_discriminant_and_all_payloads_roundtrip_strictly() {
    for (op, data) in [
        (
            "registerRoot",
            json!({"rootId":"root","hashFormats":["sha1","sha256"],"capabilities":["snapshot","history","worktrees"]}),
        ),
        ("releaseRoot", Value::Null),
        ("snapshot", fixture()),
        ("history", history()),
    ] {
        let response = json!({"version":1,"requestId":"request-1","generation":0,"ok":true,"op":op,"data":data});
        let decoded: NativeResponse = parse_response(&response.to_string()).unwrap();
        assert_eq!(serde_json::to_value(&decoded).unwrap(), response);
        let mut bad = response.clone();
        bad["ok"] = json!(false);
        assert!(parse_response(&bad.to_string()).is_err());
        let mut bad = response.clone();
        bad["error"] = json!({"code":"io","message":"oops"});
        assert!(parse_response(&bad.to_string()).is_err());
    }
    let response = json!({"version":1,"requestId":"request-1","generation":0,"ok":false,"error":{"code":"changedDuringRefresh","message":"changed"}});
    assert_eq!(
        serde_json::to_value(parse_response(&response.to_string()).unwrap()).unwrap(),
        response
    );
    for (field, bad) in [
        ("ok", json!("false")),
        ("version", json!(2)),
        ("generation", json!(9007199254740992_u64)),
        ("data", Value::Null),
    ] {
        let mut changed = response.clone();
        changed[field] = bad;
        assert!(parse_response(&changed.to_string()).is_err(), "{field}");
    }
}

#[test]
fn response_golden_fixtures_round_trip_through_rust() {
    for (name, text) in [
        (
            "snapshot",
            include_str!("../../../tests/fixtures/contracts/response-snapshot-v1.json"),
        ),
        (
            "history",
            include_str!("../../../tests/fixtures/contracts/response-history-v1.json"),
        ),
        (
            "commitDetails",
            include_str!("../../../tests/fixtures/contracts/response-commit-details-v1.json"),
        ),
        (
            "fileContent",
            include_str!("../../../tests/fixtures/contracts/response-file-content-v1.json"),
        ),
        (
            "workingChanges",
            include_str!("../../../tests/fixtures/contracts/response-working-changes-v1.json"),
        ),
        (
            "register",
            include_str!("../../../tests/fixtures/contracts/response-register-v1.json"),
        ),
        (
            "release",
            include_str!("../../../tests/fixtures/contracts/response-release-v1.json"),
        ),
        (
            "error",
            include_str!("../../../tests/fixtures/contracts/response-error-v1.json"),
        ),
    ] {
        let parsed =
            superwatch_core::model::parse_response(text).unwrap_or_else(|e| panic!("{name}: {e}"));
        let written: serde_json::Value = serde_json::to_value(&parsed).unwrap();
        let original: serde_json::Value = serde_json::from_str(text).unwrap();
        assert_eq!(written, original, "{name} must be exactly what Rust emits");
    }
}

#[test]
fn a_policy_has_only_a_path_and_a_base() {
    let with = |policy: serde_json::Value| {
        json!({"version":1,"generation":0,"op":"snapshot","rootId":"root","revision":"HEAD",
            "policies":[policy],"deadlineMs":0})
    };
    parse_request(&with(json!({"relativePath":"a","base":"origin/main"})).to_string()).unwrap();
    let old = with(json!({"relativePath":"a","base":"origin/main","expectedBranch":"main"}));
    assert!(parse_request(&old.to_string())
        .unwrap_err()
        .to_string()
        .contains("expectedBranch"));
}
