/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What a translation says of a shader beside its body: what it binds, how many registers it has
//! and what it asks of the stage it is linked into.
use crate::dxbc::Element;
use crate::ir::{Base, Ir, Var};
use alloc::string::String;
use alloc::vec::Vec;

/// The dimension of a resource, as its declaration numbers it.
pub mod dimension {
    pub const BUFFER: u32 = 1;
    pub const TEXTURE1D: u32 = 2;
    pub const TEXTURE2D: u32 = 3;
    pub const TEXTURE2DMS: u32 = 4;
    pub const TEXTURE3D: u32 = 5;
    pub const TEXTURECUBE: u32 = 6;
    pub const TEXTURE1DARRAY: u32 = 7;
    pub const TEXTURE2DARRAY: u32 = 8;
    pub const TEXTURE2DMSARRAY: u32 = 9;
    pub const TEXTURECUBEARRAY: u32 = 10;
}

/// What a read of a resource returns, as its declaration numbers it.
pub mod returned {
    pub const SINT: u32 = 3;
    pub const UINT: u32 = 4;
}

#[derive(Clone, Copy)]
pub struct ConstantBuffer {
    pub slot: u32,
    /// In registers.
    pub size: u32,
    /// Read at a register the shader computes: as far as the buffer bound reaches.
    pub indexed: bool,
}

/// How a buffer is read or written: by elements of a format, by bytes, or by structures.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Structure {
    Typed,
    Raw,
    Structured,
}

#[derive(Clone, Copy)]
pub struct Texture {
    pub slot: u32,
    pub dimension: u32,
    pub returned: u32,
    /// Read by a compare-sample, and so declared as depth.
    pub comparison: bool,
    /// Read through a sampler: one only loaded may be of floats a GPU does not filter.
    pub sampled: bool,
    /// Bound to a texture of several samples.
    pub multisampled: bool,
    /// Bound to a depth buffer: each read is one float, made (d, 0, 0, 1).
    pub depth: bool,
    /// Bound to a depth buffer's stencil, which Direct3D reads in green: (0, s, 0, 1).
    pub stencil: bool,
    pub structure: Structure,
    /// Bytes a structure.
    pub stride: u32,
}

#[derive(Clone, Copy)]
pub struct Sampler {
    pub slot: u32,
    pub comparison: bool,
    /// Read with a depth texture, which WebGPU filters only when it compares it.
    pub non_filtering: bool,
}

#[derive(Clone)]
pub struct Uav<'a> {
    pub slot: u32,
    pub structure: Structure,
    pub dimension: u32,
    pub returned: u32,
    pub stride: u32,
    /// An append counter: declared, and used.
    pub counter: bool,
    pub counted: bool,
    pub atomic: bool,
    pub loaded: bool,
    /// The storage format of a typed texture.
    pub format: Option<&'a str>,
    /// A typed texture held as its texels' words in a buffer, and the format packed in them.
    pub words: bool,
    pub packed: Option<&'a str>,
    /// The atomic operations made on it (`declare.rs`), in the order first made.
    pub atomics: Vec<u8>,
}

pub struct Shared {
    pub slot: u32,
    pub words: u32,
    /// Bytes a structure, or zero for raw memory.
    pub stride: u32,
    pub atomic: bool,
    pub atomics: Vec<u8>,
}

pub struct Shader<'a> {
    pub inputs: Vec<Element<'a>>,
    pub outputs: Vec<Element<'a>>,
    pub buffers: Vec<ConstantBuffer>,
    pub textures: Vec<Texture>,
    pub samplers: Vec<Sampler>,
    pub uavs: Vec<Uav<'a>>,
    pub shared: Vec<Shared>,
    pub temps: u32,
    /// Each array of registers: its number and its length.
    pub arrays: Vec<(u32, u32)>,
    pub immediates: Vec<[u32; 4]>,
    pub input_registers: u32,
    pub output_registers: u32,
    pub writes_depth: bool,
    pub writes_mask: bool,
    pub reads_mask: bool,
    /// Tested for depth before it runs, so that a rejected fragment writes nothing.
    pub early_depth: bool,
    /// Whether it reads the rasterizer's sample count.
    pub raster_samples: bool,
    /// Each input register's interpolation mode, as declared.
    pub interpolation: Vec<(u32, u32)>,
    pub thread_group: Vec<u32>,
    /// Interface slots called through with nothing bound: the call does nothing.
    pub unbound: Vec<u32>,
    /// The parts of `library.rs` the body calls, callees first.
    pub helpers: Vec<&'static str>,
    pub unsupported: Vec<String>,
    pub ir: Ir,
}

impl Shader<'_> {
    /// A stage that reads and writes nothing. A pixel stage may still be linked with outputs: a
    /// draw with no pixel shader writes its depth.
    pub fn empty() -> Self {
        Self {
            inputs: Vec::new(),
            outputs: Vec::new(),
            buffers: Vec::new(),
            textures: Vec::new(),
            samplers: Vec::new(),
            uavs: Vec::new(),
            shared: Vec::new(),
            temps: 0,
            arrays: Vec::new(),
            immediates: Vec::new(),
            input_registers: 0,
            output_registers: 0,
            writes_depth: false,
            writes_mask: false,
            reads_mask: false,
            early_depth: false,
            raster_samples: false,
            interpolation: Vec::new(),
            thread_group: [1, 1, 1].into(),
            unbound: Vec::new(),
            helpers: Vec::new(),
            unsupported: Vec::new(),
            ir: Ir::default(),
        }
    }
}

/// A class instance bound at an interface slot: its function table and the words of its `this`.
#[derive(Clone, Copy)]
pub struct Instance {
    pub table: u32,
    pub data: [u32; 4],
}

/// What the views, samplers and buffers a shader is drawn with make of its translation.
#[derive(Clone)]
pub struct Options<'a> {
    pub multisampled: Vec<u32>,
    pub depth: Vec<u32>,
    pub stencil: Vec<u32>,
    /// By slot: a level added to every sample (a float's bits), registers bound, a view's format.
    pub biases: Vec<(u32, u32)>,
    pub sizes: Vec<(u32, u32)>,
    pub formats: Vec<(u32, &'a str)>,
    pub instances: Option<Vec<Option<Instance>>>,
    /// The array a hull shader's phase writes its outputs into.
    pub outputs: Var,
}

impl Default for Options<'_> {
    fn default() -> Self {
        Self {
            multisampled: Vec::new(),
            depth: Vec::new(),
            stencil: Vec::new(),
            biases: Vec::new(),
            sizes: Vec::new(),
            formats: Vec::new(),
            instances: None,
            outputs: Var::Output,
        }
    }
}

/// What a list by slot has for one.
pub fn of_slot<T: Copy>(list: &[(u32, T)], slot: u32) -> Option<T> {
    list.iter().find(|(at, _)| *at == slot).map(|(_, value)| *value)
}

/// What the texels of a storage format are.
pub fn storage_base(format: &str) -> Base {
    if format.ends_with("uint") {
        Base::Uint
    } else if format.ends_with("sint") {
        Base::Int
    } else {
        Base::Float
    }
}
