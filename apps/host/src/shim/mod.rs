//! airhand 被控端引用、但我们不要或者要换掉的模块：同名、同接口的替身。
//!
//! 原则：能在这里做的就不改上游的源文件，它调用的接口这里都有；不要的功能一律回答「这台电脑不支持」，
//! 主控端据此不显示对应的开关。每个替身开头写着上游原来做什么、为什么不要。

pub mod annotation;
pub mod application;
pub mod camera;
pub mod config;
pub mod device_action;
pub mod gamepad;
pub mod gate;
pub mod host_fns;
pub mod mic;
pub mod terminal;
pub mod virtual_display;
pub mod winsvc;
