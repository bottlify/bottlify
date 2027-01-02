/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The DXBC container a compiled program of Shader Model 4 or 5 comes in: a table of chunks named
//! by four characters. Read here are the signatures and the instruction stream (`sm4.rs`).
use alloc::vec::Vec;

/// What a program is, by the number its version names it with.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    Pixel,
    Vertex,
    Geometry,
    Hull,
    Domain,
    Compute,
}

/// What an element of a signature stands for (D3D_NAME).
pub mod system {
    pub const NONE: u32 = 0;
    pub const POSITION: u32 = 1;
    pub const CLIP_DISTANCE: u32 = 2;
    pub const CULL_DISTANCE: u32 = 3;
    pub const TARGET_LAYER: u32 = 4;
    pub const VIEWPORT: u32 = 5;
    pub const VERTEX_ID: u32 = 6;
    pub const INSTANCE_ID: u32 = 8;
    pub const PRIMITIVE_ID: u32 = 7;
    pub const FRONT_FACE: u32 = 9;
    pub const SAMPLE_INDEX: u32 = 10;
    pub const QUAD_EDGE: u32 = 11;
    pub const QUAD_INSIDE: u32 = 12;
    pub const TRI_EDGE: u32 = 13;
    pub const TRI_INSIDE: u32 = 14;
    pub const LINE_DETAIL: u32 = 15;
    pub const LINE_DENSITY: u32 = 16;
    pub const TARGET: u32 = 64;
    pub const DEPTH: u32 = 65;
    pub const COVERAGE: u32 = 66;
    pub const DEPTH_GREATER_EQUAL: u32 = 67;
    pub const DEPTH_LESS_EQUAL: u32 = 68;
}

#[derive(Clone, Copy)]
pub struct Element<'a> {
    pub name: &'a [u8],
    pub index: u32,
    pub system: u32,
    pub component: u32,
    pub register: u32,
    pub mask: u8,
    /// The components an input's program reads, or an output's never writes.
    pub used: u8,
    /// The vertex stream of a geometry shader's output.
    pub stream: u32,
}

impl Element<'_> {
    /// Whether two are one semantic. Case does not tell names apart.
    pub fn same(&self, other: &Element) -> bool {
        self.index == other.index && self.name.eq_ignore_ascii_case(other.name)
    }
    pub fn named(&self, name: &str) -> bool {
        self.name.eq_ignore_ascii_case(name.as_bytes())
    }
    /// The first component it has.
    pub fn first(&self) -> u8 {
        (0..4).find(|c| self.mask >> c & 1 != 0).unwrap_or(0)
    }
}

pub struct Container<'a> {
    pub stage: Stage,
    pub inputs: Vec<Element<'a>>,
    pub outputs: Vec<Element<'a>>,
    pub constants: Vec<Element<'a>>,
    pub tokens: Vec<u32>,
}

/// A dword; the bytes past the end read zero, as a cut signature is read.
fn dword(bytes: &[u8], at: usize) -> u32 {
    (0..4).fold(0, |value, k| {
        value | (bytes.get(at.saturating_add(k)).copied().unwrap_or(0) as u32) << (8 * k)
    })
}

fn string(bytes: &[u8], at: usize) -> &[u8] {
    let rest = bytes.get(at..).unwrap_or(&[]);
    &rest[..rest.iter().position(|&byte| byte == 0).unwrap_or(rest.len())]
}

/// A signature's rows, `size` bytes each, their stream before the rest where `streamed`.
fn signature(chunk: &[u8], streamed: bool, size: usize) -> Vec<Element<'_>> {
    let mut elements = Vec::new();
    let mut start = dword(chunk, 4) as usize;
    for _ in 0..dword(chunk, 0) {
        let Some(end) = start.checked_add(size).filter(|&end| end <= chunk.len()) else {
            break;
        };
        let at = start + if streamed { 4 } else { 0 };
        let masks = dword(chunk, at + 20);
        elements.push(Element {
            name: string(chunk, dword(chunk, at) as usize),
            index: dword(chunk, at + 4),
            system: dword(chunk, at + 8),
            component: dword(chunk, at + 12),
            register: dword(chunk, at + 16),
            mask: masks as u8,
            used: (masks >> 8) as u8,
            stream: if streamed { dword(chunk, start) } else { 0 },
        });
        start = end;
    }
    elements
}

/// The container, or none for bytes that are not one with a program in it.
pub fn read(bytes: &[u8]) -> Option<Container<'_>> {
    let count = dword(bytes, 28) as usize;
    if bytes.len() < 32 || &bytes[..4] != b"DXBC" || dword(bytes, 24) as usize > bytes.len()
        || count > (bytes.len() - 32) / 4
    {
        return None;
    }
    let mut chunks = Vec::new();
    for k in 0..count {
        let at = dword(bytes, 32 + k * 4) as usize;
        let head = bytes.get(at..at.checked_add(8)?)?;
        let size = dword(head, 4) as usize;
        chunks.push((&head[..4], bytes.get(at + 8..(at + 8).checked_add(size)?)?));
    }
    // Of two of one name the later is read.
    let chunk = |name: &[u8]| chunks.iter().rev().find(|(tag, _)| *tag == name).map(|c| c.1);
    let program = chunk(b"SHDR").or_else(|| chunk(b"SHEX"))?;
    let (version, length) = (dword(program, 0), dword(program, 4) as usize);
    if length < 2 || length > program.len() / 4 {
        return None;
    }
    Some(Container {
        stage: match version >> 16 {
            0 => Stage::Pixel,
            1 => Stage::Vertex,
            2 => Stage::Geometry,
            3 => Stage::Hull,
            4 => Stage::Domain,
            5 => Stage::Compute,
            _ => return None,
        },
        inputs: chunk(b"ISGN").map_or(Vec::new(), |c| signature(c, false, 24)),
        // A geometry shader's outputs may name their streams.
        outputs: match (chunk(b"OSGN"), chunk(b"OSG5"), chunk(b"OSG1")) {
            (Some(plain), _, _) => signature(plain, false, 24),
            (_, Some(five), _) => signature(five, true, 28),
            (_, _, Some(one)) => signature(one, true, 32),
            _ => Vec::new(),
        },
        constants: match (chunk(b"PCSG"), chunk(b"PSG1")) {
            (Some(plain), _) => signature(plain, false, 24),
            (_, Some(one)) => signature(one, true, 32),
            _ => Vec::new(),
        },
        tokens: (2..length).map(|k| dword(program, k * 4)).collect(),
    })
}
