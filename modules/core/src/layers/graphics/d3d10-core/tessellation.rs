/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A draw of patches through the tessellator, which a GPU has no stage for: compute passes ahead of
//! the draw. The vertex shader over every control point; the hull shader, an invocation a patch; how
//! many points and indices each patch makes, their sums, and then the points and the indices. What
//! draws them is the domain shader, one vertex an index, or a geometry shader after it. What lies
//! between is used by one draw and then by the next, as in `geometry.rs`, and has room for so many
//! points: a draw that asks for more loses patches, which is said, and the next frames have it.
use crate::declare;
use crate::device::{Device, Draw};
use crate::frame::{counts_usage, Frame, Grid};
use crate::geometry::Between;
use crate::making::{options, varied, Divided};
use crate::objects::Object;
use crate::passes::{Given::{Read, Words as Told, Written}, Pass, DIVIDE, DIVIDED, HULL, PATCHES};
use crate::returns::What;
use crate::stages::{self, Patch};
use crate::table::*;
use crate::tessellator::{self, COUNTS_BYTES, PATCH_BYTES};
use crate::dxbc;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

/// D3D11_PRIMITIVE_TOPOLOGY_1_CONTROL_POINT_PATCHLIST.
pub const FIRST_PATCH_LIST: u32 = 33;
/// The points, the indices and the patches of counts only the GPU has there is room for at first,
/// and at the most.
const FIRST_ROOM: [u32; 3] = [1 << 16, 1 << 18, 1 << 10];
const MOST_ROOM: [u32; 3] = [1 << 23, 1 << 24, 1 << 16];
/// The draws that what each asked for is brought back of by one buffer, and the bytes of one.
const ASKS: u32 = 64;
const ASK_BYTES: u32 = 16;
/// A block of `indirectPatches.wgsl`: a pass's words a slot, then the groups of the vertex shader's
/// and of the patches' passes, the program's counts, and how many patches they asked for.
const SLOT: u32 = 256;
const SLOTS: usize = 5;
const BLOCK: u32 = 384 * 4;
const VERTEX_GRID: u32 = 320 * 4;
const PATCH_GRID: u32 = 324 * 4;
const COUNTS: u32 = 328 * 4;
const PATCHES_ASKED: u32 = 336 * 4;

/// Words of a pass where they lie: the buffer, the first byte and how many.
pub type Place = (Number, u32, u32);

#[derive(Default)]
pub struct Tessellation {
    /// The room there is: points, indices, and patches of counts only the GPU has.
    room: Option<[u32; 3]>,
    /// The sums of the draw being made, and the block of one whose counts the GPU has.
    sums: Number,
    block: Number,
    /// Where what the draws of a frame asked for comes back: the buffer, the frame, and how many.
    asks: (Number, u32, u32),
    /// Whether points or indices, and patches, were said to be lost.
    said: [bool; 2],
}

/// A draw's patches: the passes of the vertex and of the hull shader, how many there are and how
/// many are an instance's, and the room there is.
pub struct Divisible {
    first: Vec<u32>,
    second: Vec<u32>,
    patch: Patch,
    each: u32,
    patches: u32,
    room: [u32; 3],
}

/// What a draw's patches were divided into, for the stage after them.
pub struct Patches {
    pub divided: Divided,
    pub topology: Topology,
    /// The points and the constants the hull shader wrote, the domain's points, the indices, and
    /// where each patch's begin.
    pub read: [Number; 5],
    pub told: Place,
    /// Its counts, and the most indices there may be.
    pub counts: Number,
    pub most: u32,
}

fn counting(number: &mut Number, bytes: u32, frame: &mut Frame) -> Number {
    if *number == NONE {
        *number = frame.numbers.make(Kind::Buffer, &Words::buffer(bytes, counts_usage()));
    }
    *number
}

/// The third group of a draw of the domain shader's: what it reads its vertex from.
pub fn divided_layout() -> Words {
    let entries: [LayoutEntry; 6] = core::array::from_fn(|at| LayoutEntry {
        binding: at as u32, visibility: declare::VERTEX,
        kind: if at < 5 { Binding::Buffer(BufferBinding::ReadOnly, 0, false) } else {
            Binding::Buffer(BufferBinding::Uniform, 0, true)
        } });
    Words::layout(&entries)
}

impl Device {
    /// Whether what is bound goes through the tessellator.
    pub fn divides(&self) -> bool {
        self.now.topology >= FIRST_PATCH_LIST || self.now.hull.program != 0
            || self.now.domain.program != 0
    }

    /// The patches of a draw, as many as it says or as there is room for where the GPU has how many
    /// at `from`. None where it draws nothing, which is said where Direct3D's reason is one.
    pub fn divisible(&mut self, draw: &Draw, from: Option<(Number, u32)>) -> Option<Divisible> {
        let (hull, domain) = (self.now.hull.program, self.now.domain.program);
        if hull == 0 || domain == 0 {
            self.said.lose(if hull != 0 {
                "a draw with a hull shader and no domain shader is not drawn, as Direct3D draws none"
            } else {
                "a draw with a domain shader and no hull shader is not drawn, as Direct3D draws none"
            });
            return None;
        }
        if self.now.vertex.program == 0 {
            return None;
        }
        let second = self.hull_pass();
        let patch = match &self.passes[&second] {
            Ok(pass) => pass.patch,
            Err(why) => {
                let why = format!("a draw through the tessellator is not drawn: {why}");
                self.said.lose(&why);
                return None;
            }
        };
        let points = (self.now.topology + 1).saturating_sub(FIRST_PATCH_LIST);
        if points != patch.taken {
            let given = if points == 0 { "no patches".into() } else {
                format!("{points}-point patches")
            };
            self.said.lose(&format!("a draw of {given} through a hull shader that takes {} is not \
                drawn, as Direct3D draws none", patch.taken));
            return None;
        }
        let room = *self.tessellation.room.get_or_insert(FIRST_ROOM);
        let each = if from.is_some() { 0 } else { draw.count / points };
        let patches = if from.is_some() { room[2] } else { each * draw.instances };
        if patches == 0 {
            return None;
        }
        let first = self.vertex_pass(hull, patch.taken, patch.inputs);
        if let Err(why) = &self.passes[&first] {
            let why = format!("a draw through the tessellator is not drawn: {why}");
            self.said.lose(&why);
            return None;
        }
        Some(Divisible { first, second, patch, each, patches, room })
    }
    /// The passes of those.
    pub fn divide(&mut self, of: Divisible, draw: &Draw, format: IndexFormat,
        from: Option<(Number, u32)>) -> Patches
    {
        let Divisible { first, second, patch, each, patches, room } = of;
        let (hull, points) = (self.now.hull.program, patch.taken);
        self.ready_textures(&[0, HULL_STAGE, DOMAIN_STAGE]);

        let most = tessellator::most(patch.domain, patch.partitioning, patch.output);
        let held = [most.0, most.1];
        let held: [u32; 2] = core::array::from_fn(|at| {
            room[at].min(patches.saturating_mul(held[at]))
        });
        let (vertex_words, streams) = self.vertex_words(&first, draw, format, each * points,
            patches * points);
        let shared = [patches, each, held[0], held[1]];
        let grid = |count: u32| Grid::Of([count.div_ceil(64), 1, 1]);
        // What each pass is told, and over how many groups the vertex shader and the others run.
        let (told, grids) = match from {
            None => ([self.tell(&vertex_words), self.tell(&shared), self.tell(&[patches, 0, 0, 0]),
                self.tell(&[patches, 1, 0, 0])], [grid(patches * points), grid(patches)]),
            Some(from) => self.tell_block(from, draw.indexed, &vertex_words, &[points,
                draw.indexed as u32, patches, most.0, most.1, held[0], held[1], 0], shared),
        };

        let registers = |count: u32| count as u64 * 16;
        let all = patches as u64;
        let vertices = self.lie(Between::Vertices, all * points as u64 * registers(patch.inputs));
        let made = self.lie(Between::Points, all * patch.made as u64 * registers(patch.outputs));
        let constants = self.lie(Between::Constants, all * registers(patch.constants));
        let records = self.lie(Between::Patches, all * PATCH_BYTES as u64);
        let counts = self.lie(Between::Counts, all * COUNTS_BYTES as u64);
        let offsets = self.lie(Between::Offsets, all * COUNTS_BYTES as u64);
        let uv = self.lie(Between::Uv, held[0] as u64 * 8);
        let indices = self.lie(Between::Divided, held[1] as u64 * 4);
        let drawn = counting(&mut self.tessellation.sums, 256, &mut self.frame);

        let mut given = alloc::vec![self.indices_read(draw), vertices];
        given.extend(streams);
        self.pass_at(&first, 0, &given, 2, told[0], grids[0]);
        self.pass_at(&second, HULL_STAGE, &[vertices, made, constants, records], 4, told[1],
            grids[1]);
        let divide = self.fixed_pass(&[DIVIDE], &[Read, Written, Read, Written, Written, Told],
            || tessellator::divide(0, "@group(0) @binding(5) var<uniform> params: Params;"));
        let sums = self.fixed_pass(&[DIVIDED], &[Read, Written, Written, Written, Told],
            || tessellator::sums(0, "@group(0) @binding(4) var<uniform> params: vec4u;"));
        let given = [records, counts, offsets, uv, indices];
        self.pass_at(&divide, 0, &given, 5, told[2], grids[1]);
        self.pass_at(&sums, 0, &[counts, offsets, records, drawn], 4, told[1],
            Grid::Of([1, 1, 1]));
        self.pass_at(&divide, 0, &given, 5, told[3], grids[1]);
        self.bring_back(drawn, from.is_some(), room);

        Patches { divided: Divided { hull, patch }, topology: match patch.output {
            0 => Topology::Points,
            1 => Topology::Lines,
            _ => Topology::Triangles,
        }, read: [made, constants, uv, indices, offsets], told: told[1], counts: drawn,
            most: held[1] }
    }

    /// Words a pass is told.
    pub fn tell(&mut self, words: &[u32]) -> Place {
        // Words are bytes one after another.
        let bytes = unsafe {
            core::slice::from_raw_parts(words.as_ptr().cast(), words.len() * 4)
        };
        let (page, offset) = self.frame.lay(bytes, bytes.len());
        (page, offset, bytes.len() as u32)
    }
    /// The same of a draw whose counts only the GPU has: a pass before the others makes their words
    /// and their groups of them, no more patches than there is room for.
    fn tell_block(&mut self, from: (Number, u32), indexed: bool, vertex: &[u32], limits: &[u32; 8],
        shared: [u32; 4]) -> ([Place; 4], [Grid; 2])
    {
        let mut words = [0; SLOT as usize / 4 * SLOTS];
        words[..vertex.len()].copy_from_slice(vertex);
        words[128..132].copy_from_slice(&shared);
        words[192..200].copy_from_slice(limits);
        words[256..258].copy_from_slice(&[shared[0], 1]);
        let given = self.tell(&words);
        let block = counting(&mut self.tessellation.block, BLOCK, &mut self.frame);
        self.frame.copy_part(from, (block, COUNTS), if indexed { 20 } else { 16 });
        let key = self.fixed_pass(&[PATCHES], &[Written, Told],
            || include_str!("helpers/indirectPatches.wgsl").into());
        self.pass_at(&key, 0, &[block], 1, given, Grid::Of([1, 1, 1]));
        let at = |slot: u32, bytes: u32| (block, slot * SLOT, bytes);
        ([at(0, vertex.len() as u32 * 4), at(2, 16), at(3, 16), at(4, 16)],
            [Grid::At(block, VERTEX_GRID), Grid::At(block, PATCH_GRID)])
    }

    /// What the draw asked for is brought back, for the room of the frames to come.
    fn bring_back(&mut self, sums: Number, counted: bool, room: [u32; 3]) {
        let Self { tessellation, frame, returns, .. } = self;
        let (buffer, of, at) = &mut tessellation.asks;
        if *of != frame.number || *at == ASKS {
            *buffer = returns.buffer(ASKS * ASK_BYTES, What::Divided(room), frame);
            // One that was read before holds what it had.
            frame.clear_buffer(*buffer, 0, ASKS * ASK_BYTES);
            (*of, *at) = (frame.number, 0);
        }
        let place = *at * ASK_BYTES;
        frame.copy_part((sums, tessellator::ASKED_AT), (*buffer, place), 8);
        if counted {
            frame.copy_part((tessellation.block, PATCHES_ASKED), (*buffer, place + 8), 4);
        }
        *at += 1;
    }
    /// What draws asked for that had so much room.
    pub fn divided(&mut self, had: [u32; 3], bytes: &[u8]) {
        let mut asked = [0; 3];
        for one in bytes.chunks_exact(ASK_BYTES as usize) {
            for (at, most) in asked.iter_mut().enumerate() {
                *most = u32::from_le_bytes(core::array::from_fn(|byte| one[at * 4 + byte])).max(*most);
            }
        }
        let Some(room) = &mut self.tessellation.room else { return };
        for (at, room) in room.iter_mut().enumerate() {
            while *room < asked[at].min(MOST_ROOM[at]) {
                *room *= 2;
            }
        }
        let full = |at: usize| room[at] >= MOST_ROOM[at];
        let said = &mut self.tessellation.said;
        if asked[2] > had[2] && (!said[1] || full(2)) {
            said[1] = true;
            self.said.lose("patches of an indirect draw through the tessellator past the room its \
                buffers had were not drawn; the room is grown for the next frames");
        }
        if (asked[0] > had[0] || asked[1] > had[1]) && (!said[0] || full(0) || full(1)) {
            said[0] = true;
            self.said.lose("patches past the room the tessellator's buffers had were not drawn; the \
                room is grown for the next frames");
        }
    }

    /// The group a draw of the domain shader's reads its vertices by, its words at an offset.
    pub fn divided_group(&mut self, patches: &Patches) -> Number {
        let layout = self.groups.layout(divided_layout(), &mut self.frame.numbers);
        let mut entries: Vec<(u32, Bound)> = patches.read.iter().enumerate()
            .map(|(at, &buffer)| (at as u32, Bound::Buffer(buffer, 0, 0))).collect();
        entries.push((5, Bound::Buffer(patches.told.0, 0, patches.told.2)));
        self.groups.group(Words::group(layout, &entries), &mut self.frame)
    }

    fn hull_pass(&mut self) -> Vec<u32> {
        let mut key: Vec<u32> = [HULL, self.serial(self.now.hull.program)].into();
        varied(&self.objects, &self.now.hull, &mut key);
        if !self.passes.contains_key(&key) {
            let made = self.link_hull();
            self.passes.insert(key.clone(), made);
        }
        key
    }
    fn link_hull(&mut self) -> Result<Pass, String> {
        let damaged = || String::from("a shader whose program is damaged");
        let Object::Program(program) = &self.objects[self.now.hull.program as usize].object else {
            return Err(damaged());
        };
        let bytes = program.bytes.clone();
        let container = dxbc::read(&bytes).ok_or_else(damaged)?;
        let (module, patch) = stages::hull(&container, &options(&self.objects, &self.now.hull))
            .map_err(|_| damaged())?;
        let pass = self.of_shader(module, &[Read, Written, Written, Written, Told], Vec::new())?;
        Ok(Pass { patch, ..pass })
    }
}

/// The stages by their places in `Setting`.
pub const HULL_STAGE: usize = 4;
pub const DOMAIN_STAGE: usize = 5;
