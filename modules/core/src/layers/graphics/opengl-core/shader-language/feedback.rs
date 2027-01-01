/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What transform feedback captures of a program: the outputs glTransformFeedbackVaryings
//! names, or those the shader's own `xfb_` qualifiers say (4.40), which then win.

use super::link::{error, interface, Asked, Errors, LinkedStage, Passed};
use super::prelude::*;
use super::shader::{Layout, Storage};
use super::types::{Base, Type};

/// An output captured, an element of one, or a gap.
pub struct Captured {
    pub name: String,
    /// None for a gap: gl_SkipComponents and gl_NextBuffer.
    pub ty: Option<Type>,
    /// An array's elements, a gap's components, else 1.
    pub size: u32,
    /// How the stage writes it, past its prefix.
    pub path: String,
    pub buffer: u32,
    /// Its first word of a vertex there.
    pub word: u32,
}

pub struct Feedback {
    pub separate: bool,
    pub captured: Vec<Captured>,
    /// The words of a vertex in each buffer.
    pub strides: Vec<u32>,
}

const COMPONENTS: u32 = 64;
const SEPARATE_COMPONENTS: u32 = 4;
const BUFFERS: usize = 4;

/// The words a value takes, and an array's elements.
fn words(ty: &Type) -> (u32, u32) {
    let (element, size) = match ty {
        Type::Array(made) => (&made.0, made.1),
        _ => (ty, 1),
    };
    (element.components() as u32 * size, size)
}

impl Feedback {
    pub fn of(stage: &LinkedStage, asked: &Asked, errors: &mut Errors) -> Option<Feedback> {
        let declared = Feedback::declared(stage, errors);
        if declared.is_some() || asked.feedback.is_empty() {
            return declared;
        }
        Some(Feedback::named(stage, asked, errors))
    }

    fn named(stage: &LinkedStage, asked: &Asked, errors: &mut Errors) -> Feedback {
        let outputs = interface(stage, Storage::Out, false, Some(&mut Errors::default()));
        let separate = asked.separate;
        let mut captured: Vec<Captured> = Vec::new();
        let mut strides = vec![0u32];
        let mut seen: Vec<&str> = Vec::new();
        for &name in asked.feedback {
            let buffer = strides.len() - 1;
            let skip = name.strip_prefix("gl_SkipComponents").and_then(|n| match n {
                "1" | "2" | "3" | "4" => n.parse::<u32>().ok(),
                _ => None,
            });
            if skip.is_some() || name == "gl_NextBuffer" {
                if separate {
                    error!(
                        errors,
                        "transform feedback varying '{name}' is named for separate buffers"
                    );
                    continue;
                }
                let size = skip.unwrap_or(0);
                let word = if skip.is_some() { strides[buffer] } else { 0 };
                strides[buffer] += size;
                if skip.is_none() {
                    strides.push(0);
                }
                let (path, buffer) = (String::new(), buffer as u32);
                captured.push(Captured { name: name.into(), ty: None, size, path, buffer, word });
                continue;
            }
            if seen.contains(&name) {
                error!(errors, "transform feedback varying '{name}' is named twice");
                continue;
            }
            seen.push(name);
            let Some((ty, path)) = find(stage, &outputs, name, errors) else { continue };
            if separate && !captured.is_empty() {
                strides.push(0);
            }
            let buffer = strides.len() - 1;
            let (count, size) = words(&ty);
            let word = strides[buffer];
            strides[buffer] += count;
            let (ty, buffer) = (Some(ty), buffer as u32);
            captured.push(Captured { name: name.into(), ty, size, path, buffer, word });
        }
        let most = if separate { SEPARATE_COMPONENTS } else { COMPONENTS };
        if strides.len() > BUFFERS {
            error!(errors, "transform feedback writes more buffers than there are");
        }
        if strides.iter().any(|&count| count > most) {
            error!(errors, "transform feedback writes more than {most} components to a buffer");
        }
        Feedback { separate, captured, strides }
    }

    /// What the stage's own qualifiers say: each output given an `xfb_offset`, into its buffer.
    fn declared(stage: &LinkedStage, errors: &mut Errors) -> Option<Feedback> {
        let mut default_buffer = 0;
        let mut given: Vec<(u32, u32)> = Vec::new();
        for shader in &stage.shaders {
            if let Some(buffer) = shader.output.number("xfb_buffer") {
                default_buffer = buffer;
                given.extend(shader.output.number("xfb_stride").map(|stride| (buffer, stride)));
            }
        }
        let mut found: Vec<(String, Type, String, u32, u32)> = Vec::new();
        for (shader, symbol) in stage.globals() {
            if symbol.storage != Storage::Out {
                continue;
            }
            let none = Layout::default();
            let layout = symbol.qualifiers.as_ref().map_or(&none, |q| &q.layout);
            let buffer = layout.number("xfb_buffer").unwrap_or(default_buffer);
            given.extend(layout.number("xfb_stride").map(|stride| (buffer, stride)));
            let offset = layout.number("xfb_offset");
            let name = &symbol.name;
            let block = symbol.block.map(|id| &shader.blocks[id])
                .filter(|block| block.instance.as_ref() == Some(name));
            let Some(block) = block else {
                if let Some(offset) = offset {
                    let path = format!("g_{name}");
                    found.push((format!("{name}"), symbol.ty.clone(), path, buffer, offset));
                }
                continue;
            };
            // A block given an offset captures every member, each after the one before unless
            // it says its own; else only those that say one.
            let mut next = offset;
            for member in &block.members {
                let own = member.qualifiers.layout.number("xfb_offset");
                if let Some(at) = own.or(next.filter(|_| offset.is_some())) {
                    next = Some(at + 4 * words(&member.ty).0);
                    let path = format!("g_{name}.m_{}", member.name);
                    let name = format!("{}.{}", block.name, member.name);
                    found.push((name, member.ty.clone(), path, buffer, at));
                }
            }
        }
        if found.is_empty() {
            return None;
        }
        found.sort_by_key(|one| (one.3, one.4));
        let mut captured = Vec::new();
        let mut ends: Vec<(u32, u32)> = Vec::new();
        for (name, ty, path, buffer, offset) in found {
            let (count, size) = words(&ty);
            let align = if ty.innermost().base() == Some(Base::Double) { 8 } else { 4 };
            if buffer as usize >= BUFFERS || offset % align != 0 {
                error!(
                    errors,
                    "transform feedback output '{name}' is at an offset or buffer it cannot be \
                     (its xfb_buffer past the last, or its xfb_offset not aligned)"
                );
                continue;
            }
            let end = match ends.iter_mut().find(|one| one.0 == buffer) {
                Some(end) => end,
                None => {
                    ends.push((buffer, 0));
                    let last = ends.len() - 1;
                    &mut ends[last]
                }
            };
            if offset < end.1 {
                error!(
                    errors,
                    "transform feedback output '{name}' overlaps another in buffer {buffer}"
                );
                continue;
            }
            end.1 = offset + count * 4;
            captured.push(Captured { name, ty: Some(ty), size, path, buffer, word: offset / 4 });
        }
        let mut strides = Vec::new();
        for (buffer, end) in ends {
            let said = given.iter().rev().find(|one| one.0 == buffer);
            let stride = said.map_or(end, |one| one.1);
            if stride < end || stride % 4 != 0 {
                error!(
                    errors,
                    "transform feedback buffer {buffer}: its xfb_stride {stride} is not a \
                     multiple of 4 that holds what is captured ({end} bytes)"
                );
            }
            strides.resize(strides.len().max(buffer as usize + 1), 0);
            strides[buffer as usize] = end.max(stride) / 4;
        }
        Some(Feedback { separate: false, captured, strides })
    }
}

/// The output a name names, or an element of one, and how the stage writes it.
fn find(
    stage: &LinkedStage,
    outputs: &[Passed],
    name: &str,
    errors: &mut Errors,
) -> Option<(Type, String)> {
    let element = name.strip_suffix(']').and_then(|rest| {
        let (base, index) = rest.split_once('[')?;
        Some((base, index.parse::<u32>().ok()?))
    });
    let base = element.map_or(name, |one| one.0);
    let found = match outputs.iter().rev().find(|one| one.name == base) {
        Some(one) => Some((one.ty.clone(), one.path.clone())),
        None if matches!(base, "gl_Position" | "gl_PointSize") => {
            stage.builtin(base).map(|one| (one.ty.clone(), base.into()))
        }
        None => None,
    };
    let Some((ty, path)) = found else {
        error!(
            errors,
            "transform feedback varying '{name}' is not an output of the {} shader",
            stage.stage.name()
        );
        return None;
    };
    let Some((_, k)) = element else { return Some((ty, path)) };
    match ty {
        Type::Array(made) if k < made.1 => Some((made.0.clone(), format!("{path}[{k}]"))),
        _ => {
            error!(errors, "transform feedback varying '{name}' is past its array");
            None
        }
    }
}
