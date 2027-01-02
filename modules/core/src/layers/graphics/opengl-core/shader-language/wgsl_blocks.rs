/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Uniform and shader storage blocks as WGSL: read and written word by word, where the layout
//! puts each value. WGSL's own layout of a structure is neither std140 nor std430.

use super::layout::{self, Packing};
use super::prelude::*;
use super::qualifiers::image_format;
use super::shader::*;
use super::types::*;
use super::wgsl::{
    base_of, joined, lanes, note, scalar_name, Lines, Memory, Writer, Written, LANES,
};

/// A block by its place among the program's: uniform blocks and storage blocks count apart.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum BlockRef {
    Uniform(usize),
    Storage(usize),
}

/// A place in a block: a byte offset known now and one computed, and how what is there lies.
#[derive(Clone)]
pub struct Spot {
    pub block: BlockRef,
    pub at: u32,
    pub plus: Option<String>,
    pub ty: Type,
    /// The bytes from one component of a vector to the next.
    step: u32,
    array_stride: u32,
    matrix_stride: u32,
    row_major: bool,
    packing: Packing,
}

/// What an expression names of a block.
pub enum Named<'a> {
    Spot(Spot),
    /// An instance, or an element of an array of them.
    Instance(&'a Block, u32, Type),
}

fn spot(
    block: BlockRef,
    at: u32,
    plus: Option<String>,
    ty: Type,
    row_major: bool,
    packing: Packing,
) -> Spot {
    let place = layout::type_place(&ty, packing, row_major);
    let (array_stride, matrix_stride) = (place.array_stride, place.matrix_stride);
    Spot { block, at, plus, ty, step: 4, array_stride, matrix_stride, row_major, packing }
}

fn component_bytes(ty: &Type) -> u32 {
    if ty.base() == Some(Base::Double) { 8 } else { 4 }
}

impl Spot {
    /// A part of it, as far on.
    fn part(&self, on: u32, ty: Type) -> Spot {
        let (at, plus) = (self.at + on, self.plus.clone());
        spot(self.block, at, plus, ty, self.row_major, self.packing)
    }

    /// A component of a vector here.
    pub fn component(&self, k: usize) -> Spot {
        let bytes = component_bytes(&self.ty);
        let step = if bytes == 8 && self.step == 4 { 8 } else { self.step };
        let ty = vector(self.ty.base().unwrap_or(Base::Float), 1);
        Spot { at: self.at + k as u32 * step, ty, ..self.clone() }
    }

    /// A column of a matrix here: of a row-major one, its component of each row.
    fn column(&self, c: u32, base: Base, rows: u8) -> Spot {
        let bytes = component_bytes(&self.ty);
        let (on, step) =
            if self.row_major { (bytes, self.matrix_stride) } else { (self.matrix_stride, bytes) };
        Spot { at: self.at + c * on, ty: vector(base, rows), step, ..self.clone() }
    }
}

impl<'a> Writer<'a> {
    /// The program's block of an element of a declared one, marked used.
    fn use_block(&mut self, block: &Block, element: u32) -> Written<BlockRef> {
        let storage = block.storage == Storage::Buffer;
        let program = self.program;
        let all = if storage { &program.storage_blocks } else { &program.blocks };
        let found = all.iter().position(|one| one.block == block.name && one.element == element);
        let Some(index) = found else {
            return Err(format!("the block '{}' is not active", block.name));
        };
        if storage {
            note(&mut self.used.storage, index);
            return Ok(BlockRef::Storage(index));
        }
        note(&mut self.used.blocks, index);
        Ok(BlockRef::Uniform(index))
    }

    fn member(&mut self, block: &Block, element: u32, name: &str) -> Written<Spot> {
        let at = self.use_block(block, element)?;
        let active = match at {
            BlockRef::Uniform(k) => &self.program.blocks[k],
            BlockRef::Storage(k) => &self.program.storage_blocks[k],
        };
        let Some(member) = active.members.iter().find(|one| &*one.name == name) else {
            return Err(format!("'{name}' is not in its block's layout"));
        };
        let (row_major, packing) = (member.place.row_major, active.packing);
        Ok(spot(at, member.offset, None, member.ty.clone(), row_major, packing))
    }

    /// What an expression names in a block, None for one outside any.
    pub fn named(&mut self, node: &Expr, out: &mut Lines) -> Written<Option<Named<'a>>> {
        let shader = self.shader;
        let found = match &node.kind {
            ExprKind::Name(id) => {
                let symbol = self.symbol(*id);
                let inside = matches!(symbol.storage, Storage::Uniform | Storage::Buffer);
                let Some(block) = symbol.block.filter(|_| inside) else { return Ok(None) };
                let block = &shader.blocks[block];
                if block.instance.as_ref() == Some(&symbol.name) {
                    Named::Instance(block, 0, symbol.ty.clone())
                } else {
                    Named::Spot(self.member(block, 0, &symbol.name)?)
                }
            }
            ExprKind::Field(object, name) => match self.named(object, out)? {
                None => return Ok(None),
                Some(Named::Instance(block, element, _)) => {
                    Named::Spot(self.member(block, element, name)?)
                }
                Some(Named::Spot(inner)) => {
                    let Type::Struct(made) = &inner.ty else { return Ok(None) };
                    let all = layout::struct_members(made, inner.packing, inner.row_major);
                    let Some(member) = all.iter().find(|one| one.name == *name) else {
                        return Ok(None);
                    };
                    Named::Spot(inner.part(member.offset, member.ty.clone()))
                }
            },
            ExprKind::Index(object, index) => match self.named(object, out)? {
                None => return Ok(None),
                Some(Named::Instance(block, _, ty)) => {
                    let known = index.constant.as_ref().map(|known| known[0] as u32);
                    let (Some(known), Type::Array(made)) = (known.or(self.picked), ty) else {
                        return Err("an array of blocks is written through a variable index, or its \
                            length asked for".into());
                    };
                    Named::Instance(block, known, made.0.clone())
                }
                Some(Named::Spot(inner)) => Named::Spot(self.element(inner, index, out)?),
            },
            _ => return Ok(None),
        };
        Ok(Some(found))
    }

    /// An element of an array, a column of a matrix or a component of a vector in a block.
    fn element(&mut self, inner: Spot, index: &Expr, out: &mut Lines) -> Written<Spot> {
        let known = index.constant.as_ref().map(|known| known[0] as u32);
        let bytes = component_bytes(&inner.ty);
        let stride = match &inner.ty {
            Type::Array(_) => inner.array_stride,
            Type::Matrix { .. } if inner.row_major => bytes,
            Type::Matrix { .. } => inner.matrix_stride,
            _ if bytes == 8 && inner.step == 4 => 8,
            _ => inner.step,
        };
        let (at, plus) = match known {
            Some(k) => (inner.at + k * stride, inner.plus.clone()),
            None => {
                let before = match &inner.plus {
                    Some(plus) => format!("{plus} + "),
                    None => String::new(),
                };
                let picked = self.picked.take();
                let index = self.expr(index, out);
                self.picked = picked;
                let index = index?;
                let code = format!("{before}u32({index}) * {stride}u");
                (inner.at, Some(self.temp(out, &code, "u32")))
            }
        };
        let moved = Spot { at, plus, ..inner };
        Ok(match &moved.ty {
            Type::Array(made) => moved.part(0, made.0.clone()),
            Type::Matrix { base, rows, .. } => {
                let column = moved.column(0, *base, *rows);
                Spot { row_major: false, ..column }
            }
            ty => {
                let ty = vector(ty.base().unwrap_or(Base::Float), 1);
                let Spot { block, at, plus, packing, .. } = moved;
                spot(block, at, plus, ty, false, packing)
            }
        })
    }

    fn storage_name(&self, index: usize) -> &Rc<str> {
        &self.program.storage_blocks[index].block
    }

    /// A storage block's buffer, to be written or measured.
    pub fn buffer(&self, index: usize) -> Written<()> {
        match self.options.storage {
            Memory::Bound(_) => Ok(()),
            Memory::Copied(_) => Err(format!(
                "the storage block '{}' is written, or its length asked for",
                self.storage_name(index)
            )),
        }
    }

    /// A storage block's word, as a reference.
    pub fn storage_word(&self, index: usize, at: u32, plus: Option<&str>) -> String {
        match plus {
            None => format!("gss{index}[{}u]", at >> 2),
            Some(plus) if at == 0 => format!("gss{index}[({plus}) >> 2u]"),
            Some(plus) => format!("gss{index}[({plus} + {at}u) >> 2u]"),
        }
    }

    fn word(&mut self, spot: &Spot, on: u32) -> String {
        let (at, plus) = (spot.at + on, spot.plus.as_deref());
        let (storage, index) = match spot.block {
            BlockRef::Uniform(index) => (false, index),
            BlockRef::Storage(index) => (true, index),
        };
        let bound = matches!(self.options.storage, Memory::Bound(_));
        match plus {
            _ if storage && bound => {
                let word = self.storage_word(index, at, plus);
                let atomic = self.atomic_blocks.contains(self.storage_name(index));
                if atomic { format!("atomicLoad(&{word})") } else { word }
            }
            None => {
                let (_, kept) = self.options.copied(storage, index);
                format!("{kept}{index}[{}].{}", at >> 4, LANES[(at >> 2) as usize & 3])
            }
            Some(plus) => {
                note(&mut self.used.dynamic, (storage, index));
                let on = if at == 0 { String::new() } else { format!(" + {at}u") };
                format!("{}{}{index}({plus}{on})", self.p, self.options.copied(storage, index).0)
            }
        }
    }

    /// The value at a place, built from its words.
    pub fn read_block(&mut self, from: &Spot) -> Written<String> {
        let ty = from.ty.clone();
        let parts: Vec<Spot> = match &ty {
            Type::Scalar(base) => {
                let word = self.word(from, 0);
                return Ok(match base {
                    Base::Double => {
                        self.used.doubles = true;
                        let high = self.word(from, 4);
                        format!("{}doubleToFloat({word}, {high})", self.p)
                    }
                    Base::Uint => word,
                    Base::Bool => format!("({word} != 0u)"),
                    _ => format!("bitcast<{}>({word})", scalar_name(*base)),
                });
            }
            Type::Vector(Base::Double, size) => {
                (0..*size as usize).map(|k| from.component(k)).collect()
            }
            Type::Vector(base, size) => {
                let n = *size as usize;
                let first = (from.at >> 2) as usize & 3;
                let words = match from.block {
                    // In one vec4 of a uniform block: a part of it.
                    BlockRef::Uniform(index)
                        if from.plus.is_none() && from.step == 4 && first + n <= 4 =>
                    {
                        let part = &lanes(4)[first..first + n];
                        format!("{}{index}[{}].{part}", self.options.copied(false, index).1, from.at >> 4)
                    }
                    _ => {
                        let all: Vec<String> =
                            (0..n).map(|k| self.word(from, k as u32 * from.step)).collect();
                        format!("vec{n}u({})", joined(&all))
                    }
                };
                return Ok(match base {
                    Base::Uint => words,
                    Base::Bool => format!("({words} != vec{n}u(0u))"),
                    _ => format!("bitcast<{}>({words})", self.type_of(&ty)),
                });
            }
            Type::Matrix { base, cols, rows } => {
                (0..*cols as u32).map(|c| from.column(c, *base, *rows)).collect()
            }
            Type::Array(made) => (0..made.1)
                .map(|k| from.part(k * from.array_stride, made.0.clone()))
                .collect(),
            Type::Struct(made) => {
                self.declare(&ty);
                layout::struct_members(made, from.packing, from.row_major).iter()
                    .map(|one| from.part(one.offset, one.ty.clone()))
                    .collect()
            }
            _ => return Err(format!("a {ty} cannot be read from a block")),
        };
        let parts =
            parts.iter().map(|part| self.read_block(part)).collect::<Written<Vec<String>>>()?;
        Ok(format!("{}({})", self.type_of(&ty), joined(&parts)))
    }

    /// The variable index an expression picks a block of an array with, and how many there are.
    fn picks<'e>(&self, node: &'e Expr) -> Option<(&'e Expr, u32)> {
        match &node.kind {
            ExprKind::Field(object, _) => self.picks(object),
            ExprKind::Index(object, index) => {
                let ExprKind::Name(id) = object.kind else { return self.picks(object) };
                let symbol = self.symbol(id);
                let bound = matches!(symbol.storage, Storage::Uniform | Storage::Buffer);
                let block = &self.shader.blocks[symbol.block.filter(|_| bound)?];
                let Type::Array(made) = &symbol.ty else { return None };
                let whole = block.instance.as_ref() == Some(&symbol.name);
                (whole && index.constant.is_none()).then_some((&**index, made.1))
            }
            _ => None,
        }
    }

    /// An expression's value where it is one of a block's.
    pub fn from_block(&mut self, node: &Expr, out: &mut Lines) -> Written<Option<String>> {
        if let (None, Some((index, count))) = (self.picked, self.picks(node)) {
            // A block each, as a sampler is: the same read of every one (4.00 section 4.3.7).
            let value = self.switched(index, count, &node.ty, out, &mut |w, k, inner| {
                w.picked = Some(k);
                let value = w.from_block(node, inner);
                w.picked = None;
                value?.ok_or("a block that is none".into())
            });
            return value.map(Some);
        }
        match self.named(node, out)? {
            None => Ok(None),
            Some(Named::Spot(from)) => self.read_block(&from).map(Some),
            Some(Named::Instance(..)) => Err("a uniform block instance is read whole".into()),
        }
    }

    /// Writes a value into a storage block, word by word.
    pub fn write_block(&mut self, to: &Spot, value: String, out: &mut Lines) -> Written<()> {
        let BlockRef::Storage(index) = to.block else {
            return Err("a uniform block is written".into());
        };
        self.buffer(index)?;
        let ty = to.ty.clone();
        if ty == DOUBLE {
            self.used.doubles = true;
            let code = format!("{}floatToDouble({value})", self.p);
            let bits = self.once(out, code, &vector(Base::Uint, 2));
            for (on, lane) in [(0, "x"), (4, "y")] {
                let word = Spot { at: to.at + on, ty: UINT, ..to.clone() };
                self.write_block(&word, format!("{bits}.{lane}"), out)?;
            }
            return Ok(());
        }
        if matches!(ty, Type::Scalar(_)) {
            let word = self.storage_word(index, to.at, to.plus.as_deref());
            note(&mut self.used.written, index);
            let value = match base_of(&ty) {
                Base::Uint => value,
                Base::Bool => format!("select(0u, 1u, {value})"),
                _ => format!("bitcast<u32>({value})"),
            };
            out.push(if self.atomic_blocks.contains(self.storage_name(index)) {
                format!("atomicStore(&{word}, {value});")
            } else {
                format!("{word} = {value};")
            });
            return Ok(());
        }
        let from = self.once(out, value, &ty);
        let parts: Vec<(Spot, String)> = match &ty {
            Type::Vector(_, size) => (0..*size as usize)
                .map(|k| (to.component(k), format!(".{}", LANES[k])))
                .collect(),
            Type::Matrix { base, cols, rows } => (0..*cols as u32)
                .map(|c| (to.column(c, *base, *rows), format!("[{c}]")))
                .collect(),
            Type::Array(made) => (0..made.1)
                .map(|k| (to.part(k * to.array_stride, made.0.clone()), format!("[{k}]")))
                .collect(),
            Type::Struct(made) => layout::struct_members(made, to.packing, to.row_major).iter()
                .map(|one| (to.part(one.offset, one.ty.clone()), format!(".m_{}", one.name)))
                .collect(),
            _ => return Err(format!("a {ty} cannot be written to a block")),
        };
        for (to, part) in parts {
            self.write_block(&to, format!("{from}{part}"), out)?;
        }
        Ok(())
    }

    /// The place of a storage block an expression is written at, None for one outside any.
    pub fn storage_spot(&mut self, node: &Expr, out: &mut Lines) -> Written<Option<Spot>> {
        let buffer = node.root().is_some_and(|id| self.symbol(id).storage == Storage::Buffer);
        if !buffer {
            return Ok(None);
        }
        match self.named(node, out)? {
            Some(Named::Spot(spot)) => Ok(Some(spot)),
            _ => Err("a storage block instance is written whole".into()),
        }
    }

    /// The length of a storage block's last member: what the buffer holds past those before it.
    pub fn run_time_length(&mut self, node: &Expr, out: &mut Lines) -> Written<String> {
        match self.named(node, out)? {
            Some(Named::Spot(Spot { block: BlockRef::Storage(k), at, array_stride, .. })) => {
                self.buffer(k)?;
                Ok(format!("i32((arrayLength(&gss{k}) * 4u - {at}u) / {array_stride}u)"))
            }
            _ => Err("length() of an array sized at run time outside a storage block".into()),
        }
    }

    /// The declarations of what the stage writes: storage blocks, images, counters.
    pub fn memory(&self) -> Written<Lines> {
        let mut lines = Vec::new();
        let group = self.options.apart as usize;
        let Memory::Bound(first) = self.options.storage else { return self.images(lines) };
        let mut storage = self.used.storage.clone();
        storage.sort_unstable();
        for index in storage {
            let atomic = self.atomic_blocks.contains(self.storage_name(index));
            let word = if atomic { "atomic<u32>" } else { "u32" };
            let read = self.options.apart && !self.used.written.contains(&index);
            let way = if read { "read" } else { "read_write" };
            lines.push(format!(
                "@group({group}) @binding({}) var<storage, {way}> gss{index}: array<{word}>;",
                first + index
            ));
        }
        self.images(lines)
    }

    /// The declarations of the images and the counters after those of the blocks.
    fn images(&self, mut lines: Lines) -> Written<Lines> {
        let group = self.options.apart as usize;
        let mut images = self.used.images.clone();
        images.sort_unstable_by_key(|one| one.image);
        for used in images {
            let image = &self.program.images[used.image];
            let Some(format) = texel_format(&image.format) else {
                let name = &self.program.uniforms[image.uniform].base;
                let format = if image_format(&image.format).is_some() { &*image.format } else {
                    "none"
                };
                return Err(format!(
                    "image '{name}' is of format '{format}', which WebGPU does not store into"
                ));
            };
            let shape = match image.texture.dim {
                Dim::D3 => "3d",
                Dim::D1 if !self.options.apart && !image.texture.array => "1d",
                dim if image.texture.array || dim == Dim::Cube => "2d_array",
                _ => "2d",
            };
            let access = match (used.reads, used.writes) {
                (true, true) => "read_write",
                (true, false) => "read",
                _ => "write",
            };
            lines.push(format!(
                "@group({group}) @binding({}) var gim{}: texture_storage_{shape}<{format}, {access}>;",
                IMAGE_BINDING + used.image,
                used.image
            ));
        }
        let mut counters = self.used.counters.clone();
        counters.sort_unstable();
        for point in counters {
            lines.push(format!(
                "@group({group}) @binding({}) var<storage, read_write> gac{point}: array<atomic<u32>>;",
                COUNTER_BINDING + point as usize
            ));
        }
        Ok(lines)
    }
}

pub const STORAGE_BINDING: usize = 64;
/// Of the uniform blocks that are in buffers of their own.
pub const FAR_BINDING: usize = 128;
pub const COUNTER_BINDING: usize = 80;
pub const IMAGE_BINDING: usize = 96;

/// The texel format WebGPU stores an image of a format in, None where it has none.
pub fn texel_format(name: &str) -> Option<&'static str> {
    Some(match name {
        "rgba32f" => "rgba32float",
        "rgba16f" => "rgba16float",
        "rg32f" => "rg32float",
        "r32f" => "r32float",
        "rgba8" => "rgba8unorm",
        "rgba8_snorm" => "rgba8snorm",
        "rgba32i" => "rgba32sint",
        "rgba16i" => "rgba16sint",
        "rgba8i" => "rgba8sint",
        "rg32i" => "rg32sint",
        "r32i" => "r32sint",
        "rgba32ui" => "rgba32uint",
        "rgba16ui" => "rgba16uint",
        "rgba8ui" => "rgba8uint",
        "rg32ui" => "rg32uint",
        "r32ui" => "r32uint",
        _ => return None,
    })
}
