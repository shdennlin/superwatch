//! Thin Node-API binding over the Node-independent `superwatch-core` service.
// `#[napi]` registration is not compiled into test builds, so exports look unused there.
#![cfg_attr(test, allow(dead_code))]

mod binding;
mod registry;
