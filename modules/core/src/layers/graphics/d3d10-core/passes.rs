/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Compute passes, each made once: what one is found by, what it is given, and how it is run. Those
//! of a geometry shader's draw are `geometry.rs`, and a program's own compute shader `writes.rs`.
use crate::bindings::{Bindings, Pulls};
use crate::declare::COMPUTE;
use crate::device::Device;
use crate::frame::Grid;
use crate::stages::{Module, Patch};
use crate::tessellation::Place;
use crate::table::*;
use alloc::collections::BTreeMap;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

/// A pass: what the program has bound for its shader, where it has one of the program's, and what
/// it is given.
pub struct Pass {
    pub pipeline: Number,
    pub own: Option<Bindings>,
    /// None where it is given nothing beside that.
    pub given: Number,
    /// Of a vertex shader, the slots it reads and the strides.
    pub streams: Vec<(u32, u32)>,
    /// Of a hull shader, what it takes and makes.
    pub patch: Patch,
}

/// Those made: by what each is, and then the serials of what it is of.
pub type Made = BTreeMap<Vec<u32>, Result<Pass, String>>;

/// The kinds of a pass, the first word of what it is found by.
pub const VERTEX: u32 = 0;
pub const GEOMETRY: u32 = 1;
pub const SUMS: u32 = 2;
pub const LISTS: u32 = 3;
pub const OUT: u32 = 4;
pub const OUT_DONE: u32 = 5;
pub const SET: u32 = 6;
pub const AUTO: u32 = 7;
/// A compute shader, and then the formats it writes textures in.
pub const COMPUTED: u32 = 8;
/// Bytes that are no whole words, from one buffer into another.
pub const BYTES: u32 = 9;
/// A value stored in every texel of a format, of layers or of a volume.
pub const CLEARED: u32 = 10;
/// A hull shader; the tessellator's passes; the words of a draw of patches the GPU counted; and a
/// domain shader ahead of a geometry shader.
pub const HULL: u32 = 11;
pub const DIVIDE: u32 = 12;
pub const DIVIDED: u32 = 13;
pub const PATCHES: u32 = 14;
pub const POSITIONS: u32 = 15;

/// A binding a pass is given: read, written, or its words.
#[derive(Clone, Copy)]
pub enum Given {
    Read,
    Written,
    Words,
}

fn layout(given: &[Given]) -> Words {
    let entries: Vec<LayoutEntry> = given.iter().enumerate().map(|(binding, one)| LayoutEntry {
        binding: binding as u32,
        visibility: COMPUTE,
        kind: match one {
            Given::Read => Binding::Buffer(BufferBinding::ReadOnly, 0, false),
            Given::Written => Binding::Buffer(BufferBinding::Storage, 0, false),
            // At an offset of each draw's: the group is then the same.
            Given::Words => Binding::Buffer(BufferBinding::Uniform, 0, true),
        },
    }).collect();
    Words::layout(&entries)
}

impl Device {
    /// A pass whose words are its last binding.
    pub fn pass(&mut self, key: &[u32], stage: usize, given: &[Number], words: &[u32], groups: u32) {
        self.pass_told(key, stage, given, given.len(), words, groups);
    }
    /// A pass over so many groups: what it is given, its words bound at `told` among them. `stage`:
    /// of the program's shaders, whose bindings are its.
    pub fn pass_told(&mut self, key: &[u32], stage: usize, given: &[Number], told: usize,
        words: &[u32], groups: u32)
    {
        let words = self.tell(words);
        self.pass_at(key, stage, given, told, words, Grid::Of([groups, 1, 1]));
    }
    /// The same of words that lie somewhere.
    pub fn pass_at(&mut self, key: &[u32], stage: usize, given: &[Number], told: usize,
        (page, offset, bytes): Place, grid: Grid)
    {
        let Ok(pass) = &self.passes[key] else { return };
        let mut entries: Vec<(u32, Bound)> = Vec::with_capacity(given.len() + 1);
        for (at, &number) in given.iter().enumerate() {
            entries.push(((at + (at >= told) as usize) as u32, Bound::Buffer(number, 0, 0)));
        }
        entries.insert(told, (told as u32, Bound::Buffer(page, 0, bytes)));
        let given = self.groups.group(Words::group(pass.given, &entries), &mut self.frame);
        let pipeline = pass.pipeline;
        let Some((group, offsets)) = self.bound(key, stage) else {
            self.frame.compute(pipeline, &[(given, &[offset])], grid);
            return;
        };
        self.frame.compute(pipeline, &[(group, &offsets), (given, &[offset])], grid);
    }
    /// A pass given nothing beside what the program has bound for its shader.
    pub fn run_bound(&mut self, key: &[u32], stage: usize, grid: Grid) {
        let Some((group, offsets)) = self.bound(key, stage) else { return };
        let Ok(pass) = &self.passes[key] else { return };
        self.frame.compute(pass.pipeline, &[(group, &offsets)], grid);
    }
    /// The group of what a stage has bound, as a pass of its shader takes it, if it is one.
    fn bound(&mut self, key: &[u32], stage: usize) -> Option<(Number, Vec<u32>)> {
        let own = self.passes[key].as_ref().ok()?.own.as_ref()?;
        let (group, offsets) = self.groups.gather(own, self.now.stage(stage),
            &Pulls { words: &[], buffers: &[], laid: None, early: NONE }, &mut self.objects, &mut self.frame, &mut self.said);
        Some((group, offsets.to_vec()))
    }

    pub fn serial(&self, number: u32) -> u32 {
        self.objects[number as usize].serial
    }
    pub fn fixed_pass(&mut self, key: &[u32], given: &[Given], text: impl FnOnce() -> String)
        -> Vec<u32>
    {
        if !self.passes.contains_key(key) {
            let given = self.groups.layout(layout(given), &mut self.frame.numbers);
            let pipeline = self.compile(&text(), &[given]);
            self.passes.insert(key.into(), Ok(Pass { pipeline, own: None, given,
                streams: Vec::new(), patch: Patch::default() }));
        }
        key.into()
    }
    pub fn compile(&mut self, text: &str, layouts: &[Number]) -> Number {
        let module = self.frame.numbers.make(Kind::Shader, &Words::shader(text));
        let number = self.pipelines.ask(Kind::Compute, &Words::compute(layouts, module),
            &mut self.frame);
        self.frame.numbers.let_go(Kind::Shader, module);
        number
    }
    pub fn of_shader(&mut self, module: Module, given: &[Given], streams: Vec<(u32, u32)>)
        -> Result<Pass, String>
    {
        if !module.unsupported.is_empty() {
            return Err(format!("the shaders cannot be translated: {}",
                module.unsupported.join("; ")));
        }
        let own = Bindings::of(&module.entries, 16, &mut self.groups, &mut self.frame.numbers);
        if given.is_empty() {
            let pipeline = self.compile(module.code.as_str(), &[own.layout]);
            return Ok(Pass { pipeline, own: Some(own), given: NONE, streams, patch: Patch::default() });
        }
        let given = self.groups.layout(layout(given), &mut self.frame.numbers);
        let pipeline = self.compile(module.code.as_str(), &[own.layout, given]);
        Ok(Pass { pipeline, own: Some(own), given, streams, patch: Patch::default() })
    }

    /// The passes of an object that is gone.
    pub fn forget_passes(&mut self, serial: u32) {
        let (pipelines, frame) = (&mut self.pipelines, &mut self.frame);
        self.passes.retain(|key, pass| {
            let of = match key[0] {
                VERTEX | POSITIONS => &key[1..4],
                HULL | GEOMETRY | OUT | OUT_DONE | COMPUTED => &key[1..2],
                _ => &[],
            };
            let gone = of.contains(&serial);
            if let (true, Ok(pass)) = (gone, pass) {
                pipelines.leave(Kind::Compute, pass.pipeline, frame);
            }
            !gone
        });
    }
}
