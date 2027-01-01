/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The shading language as a library, built for its size apart from the renderer it is linked
//! into: a shader is compiled once.
#![no_std]
extern crate alloc;

#[path = "mod.rs"]
mod language;
pub use language::*;
