/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The OpenGL Shading Language, 1.10 to 4.60: a shader's text checked and made a tree, shaders
//! linked into a program, and a program written as WGSL. It knows nothing of who runs it: no
//! OpenGL state, no WebGPU, no JavaScript.

/// What every module here writes with: nothing but `core` and `alloc`.
pub mod prelude {
    pub use alloc::{boxed::Box, format, rc::Rc, string::String, vec, vec::Vec};
    pub use core::fmt::{self, Write};
}

/// How deep a shader may nest what it writes. What walks a shader recurses, by as much as 3 KB of
/// stack a level: whoever calls gives it 1 MB (`STACK`).
const DEPTH: u32 = 200;
pub const STACK: usize = 1 << 20;

/// An error, with the place it was found at: the first one ends a compile.
#[derive(Debug)]
pub struct Failure {
    pub at: preprocess::Pos,
    pub message: String,
}

pub type Result<T> = core::result::Result<T, Failure>;

/// An error at a place, as `format!` writes it.
macro_rules! fail {
    ($at:expr, $($message:tt)+) => {
        return Err(super::Failure { at: $at, message: format!($($message)+) })
    };
}


use prelude::*;

pub mod builtins;
mod catalog;
mod check;
mod elementary;
mod expressions;
pub mod feedback;
mod fold;
pub mod heap;
pub mod layout;
pub mod link;
pub mod link_stages;
pub mod parse;
pub mod preprocess;
mod qualifiers;
pub mod shader;
pub mod spirv;
pub mod spirv_lift;
pub mod tree;
pub mod types;
pub mod versions;
pub mod wgsl;
pub mod wgsl_blocks;
pub mod wgsl_passes;
mod wgsl_calls;
mod wgsl_expressions;
mod wgsl_statements;
mod wgsl_text;
mod wgsl_textures;

/// A shader compiled, and what its info log says: errors name their place as `0:12`.
pub struct Compiled {
    pub shader: Option<shader::Shader>,
    pub log: String,
}

/// Compiles the strings of a shader, `lengths` of them in `source`; `versions` are those
/// `#version` may name.
pub fn compile(
    source: &str,
    lengths: &[usize],
    stage: versions::Stage,
    versions: &[u32],
) -> Compiled {
    let read = preprocess::preprocess(source, lengths, versions, &versions::extensions());
    let mut log = String::new();
    for one in &read.diagnostics {
        let severity = if one.error { "ERROR" } else { "WARNING" };
        let preprocess::Pos { string, line } = one.at;
        let _ = writeln!(log, "{severity}: {string}:{line}: {}", one.message);
    }
    if read.diagnostics.iter().any(|one| one.error) {
        return Compiled { shader: None, log };
    }
    let enabled = read.extensions.iter().filter(|one| one.1).map(|one| one.0);
    let language = versions::Language::new(read.version, read.profile, enabled);
    let checked =
        parse::parse(&read, &language).and_then(|decls| check::check(&decls, stage, &language));
    match checked {
        Ok(shader) => Compiled { shader: Some(shader), log },
        Err(Failure { at, message }) => {
            let _ = writeln!(log, "ERROR: {}:{}: {message}", at.string, at.line);
            Compiled { shader: None, log }
        }
    }
}
