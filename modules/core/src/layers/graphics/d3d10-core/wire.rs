/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The requests and replies of `shaders.mjs`: words, and text as its length in bytes and then its
//! bytes, filled to a word. Both lie in the memory of one request (`scratch.rs`).
use crate::declare::{Entry, Kind};
use crate::dxbc::{self, Container, Element};
use crate::ir::{Base, NO_NUMBER};
use crate::link::{Attribute, Bias, Early, Linked, Linking, Pass, Pull, Pulled, Stream};
use crate::pipeline::{self, Asked, Blend, Depth, Face, Made, Raster};
use crate::shader::*;
use crate::stages::{Geometry, Layout, Patch};
use crate::translate::{translate, Damaged};
use crate::{declare, stages};
use alloc::string::String;
use alloc::vec::Vec;

/// A request being read. It lies still until the next one begins.
pub struct Request {
    words: &'static [u32],
    at: usize,
}

/// A shader of a request, and the container it came in, where it came in one.
pub struct Given {
    pub shader: Shader<'static>,
    pub container: Option<Container<'static>>,
}

impl Request {
    /// # Safety
    /// `at` is a place `reserve` gave, with `count` words written there.
    pub unsafe fn at(at: *const u32, count: usize) -> Self {
        Self { words: core::slice::from_raw_parts(at, count), at: 0 }
    }
    /// A request cut short reads zeros, which no side writes.
    pub fn word(&mut self) -> u32 {
        let word = self.words.get(self.at).copied().unwrap_or(0);
        self.at += 1;
        word
    }
    /// The next word, which is read again.
    pub fn peek(&self) -> u32 {
        self.words.get(self.at).copied().unwrap_or(0)
    }
    /// An address of the program's: its lower half, and its upper.
    pub fn place(&mut self) -> u64 {
        self.word() as u64 | (self.word() as u64) << 32
    }
    /// As many words as are asked for.
    pub fn some<const N: usize>(&mut self) -> [u32; N] {
        core::array::from_fn(|_| self.word())
    }
    pub fn flag(&mut self) -> bool {
        self.word() != 0
    }
    pub fn bytes(&mut self) -> &'static [u8] {
        let size = self.word() as usize;
        let words = size.div_ceil(4);
        let Some(from) = self.words.get(self.at..self.at + words) else { return &[] };
        self.at += words;
        // Words are bytes one after another.
        unsafe { core::slice::from_raw_parts(from.as_ptr().cast(), size) }
    }
    fn text(&mut self) -> &'static str {
        core::str::from_utf8(self.bytes()).unwrap_or("")
    }
    pub fn list<T>(&mut self, mut one: impl FnMut(&mut Self) -> T) -> Vec<T> {
        let count = self.word();
        (0..count).map(|_| one(self)).collect()
    }
    fn option<T>(&mut self, one: impl FnOnce(&mut Self) -> T) -> Option<T> {
        if self.flag() { Some(one(self)) } else { None }
    }

    fn options(&mut self) -> Options<'static> {
        let pair = |request: &mut Self| (request.word(), request.word());
        Options {
            multisampled: self.list(Self::word),
            depth: self.list(Self::word),
            stencil: self.list(Self::word),
            biases: self.list(pair),
            sizes: self.list(pair),
            formats: self.list(|request| (request.word(), request.text())),
            instances: self.option(|request| request.list(|request| request.option(|request| {
                Instance { table: request.word(),
                    data: core::array::from_fn(|_| request.word()) }
            }))),
            ..Options::default()
        }
    }
    pub fn container(&mut self) -> Result<Container<'static>, Damaged> {
        dxbc::read(self.bytes()).ok_or(Damaged)
    }
    /// None, a program with what it is drawn with, or a vertex shader that hands its vertices on.
    pub fn shader(&mut self) -> Result<Given, Damaged> {
        match self.word() {
            0 => {
                let shader = Shader::empty();
                // Linked with outputs, it returns them.
                shader.ir.emit(crate::ir::Statement::Return);
                Ok(Given { shader, container: None })
            }
            1 => {
                let container = self.container()?;
                let options = self.options();
                let shader = translate(&container, &container.tokens, &options)?;
                Ok(Given { shader, container: Some(container) })
            }
            _ => {
                let vertices = self.word();
                let given = self.shader()?.shader;
                let registers = given.output_registers.max(1);
                let mut shader = Shader::empty();
                shader.inputs = given.outputs.clone();
                shader.outputs = given.outputs;
                shader.input_registers = registers;
                shader.output_registers = registers;
                declare::pass_through(&shader.ir, vertices, registers);
                Ok(Given { shader, container: None })
            }
        }
    }
    pub fn elements(&mut self) -> Vec<Element<'static>> {
        self.list(|request| Element {
            name: request.bytes(),
            index: request.word(),
            system: request.word(),
            component: request.word(),
            register: request.word(),
            mask: request.word() as u8,
            used: request.word() as u8,
            stream: request.word(),
        })
    }
    pub fn geometry(&mut self) -> Geometry {
        Geometry {
            taken: self.word(),
            made: self.word(),
            most: self.word(),
            instances: self.word(),
            streams: self.list(Self::word),
            inputs: self.word(),
            outputs: self.word(),
        }
    }
    pub fn patch(&mut self) -> Patch {
        Patch {
            domain: self.word(),
            partitioning: self.word(),
            output: self.word(),
            taken: self.word(),
            made: self.word(),
            inputs: self.word(),
            outputs: self.word(),
            constants: self.word(),
        }
    }
    pub fn layouts(&mut self) -> Vec<Layout<'static>> {
        self.list(|request| Layout {
            instanced: request.flag(),
            attributes: request
                .list(|request| (request.word(), request.word(), request.text())),
        })
    }
    fn pass(&mut self) -> Pass {
        Pass { index: self.word(), count: self.word() }
    }
    fn early(&mut self) -> Early<'static> {
        Early { compare: self.text(), multisampled: self.flag() }
    }
    fn face(&mut self) -> Face {
        Face { compare: self.word(), fail: self.word(), depth_fail: self.word(), pass: self.word() }
    }
    fn part(&mut self) -> pipeline::Part {
        core::array::from_fn(|_| self.word())
    }
    /// What a pipeline is asked by, in the order its structures have.
    pub fn pipeline(&mut self) -> Asked<'static> {
        Asked {
            elements: self.list(|request| pipeline::Element {
                semantic: request.bytes(),
                index: request.word(),
                format: request.word(),
                slot: request.word(),
                offset: request.word(),
                instanced: request.flag(),
                rate: request.word(),
            }),
            strides: self.list(Self::word),
            indirect: self.flag(),
            targets: self.list(|request| (request.option(Self::text), request.word())),
            depth_format: self.option(Self::text),
            depth_read_only: self.word(),
            samples: self.word(),
            layer: self.option(Self::pass),
            viewport: self.option(Self::pass),
            early: self.option(Self::early),
            raster: Raster {
                fill: self.word(),
                cull: self.word(),
                counter_clockwise: self.flag(),
                bias: self.word() as i32,
                clamp: self.word(),
                slope: self.word(),
                clips_depth: self.flag(),
            },
            depth: Depth {
                enabled: self.flag(),
                writes: self.flag(),
                compare: self.word(),
                stencil: self.flag(),
                read_mask: self.word(),
                write_mask: self.word(),
                faces: [self.face(), self.face()],
            },
            alpha_to_coverage: self.flag(),
            blends: self.list(|request| Blend { enabled: request.flag(), colour: request.part(),
                alpha: request.part(), mask: request.word() }),
            dual_source: self.flag(),
            clips: self.flag(),
            blends_floats: self.flag(),
            unclips: self.flag(),
        }
    }
    pub fn linking(&mut self) -> Linking<'static> {
        Linking {
            targets: self.option(|request| request.list(Self::word)),
            scalars: self.list(|request| (request.word(), match request.word() {
                1 => Base::Uint,
                2 => Base::Int,
                _ => Base::Float,
            })),
            bias: self.option(|request| Bias { units: request.word(), slope: request.word(),
                clamp: request.word() }),
            pull: self.option(|request| Pull {
                based: request.flag(),
                streams: request.list(|request| Stream { instanced: request.flag(),
                    rate: request.word() }),
                attributes: request.list(|request| Pulled {
                    semantic: request.bytes(),
                    index: request.word(),
                    stream: request.word(),
                    offset: request.word(),
                    format: request.text(),
                }),
            }),
            layer: self.option(Self::pass),
            viewport: self.option(Self::pass),
            alpha_coverage: self.flag(),
            samples: self.word(),
            early: self.option(Self::early),
            dual_source: self.flag(),
            clips: self.flag(),
        }
    }
}

/// A reply being written.
#[derive(Default)]
pub struct Reply(pub Vec<u32>);

impl Reply {
    pub fn word(&mut self, word: u32) {
        self.0.push(word);
    }
    pub fn bytes(&mut self, bytes: &[u8]) {
        self.word(bytes.len() as u32);
        self.0.extend(bytes.chunks(4).map(|part| {
            part.iter().rev().fold(0, |word, &byte| word << 8 | byte as u32)
        }));
    }
    fn list<T>(&mut self, all: &[T], mut one: impl FnMut(&mut Self, &T)) {
        self.word(all.len() as u32);
        all.iter().for_each(|item| one(self, item));
    }
    pub fn strings(&mut self, all: &[String]) {
        self.list(all, |reply, text| reply.bytes(text.as_bytes()));
    }
    pub fn words(&mut self, all: &[u32]) {
        self.list(all, |reply, &word| reply.word(word));
    }

    /// Each entry: its binding, its stages, its kind and what that says.
    pub fn entries(&mut self, entries: &[Entry]) {
        self.list(entries, |reply, entry| {
            reply.word(entry.binding);
            reply.word(entry.visibility);
            match entry.kind {
                Kind::Buffer(buffer, least) => {
                    reply.word(0);
                    reply.word(buffer as u32);
                    reply.word(least);
                }
                Kind::Storage(read, dimension, format) => {
                    reply.word(1);
                    reply.word(read as u32);
                    reply.word(dimension as u32);
                    reply.bytes(format.as_bytes());
                }
                Kind::Texture(sampled, dimension, multisampled) => {
                    reply.word(2);
                    reply.word(sampled as u32);
                    reply.word(dimension as u32);
                    reply.word(multisampled as u32);
                }
                Kind::Sampler(filter) => {
                    reply.word(3);
                    reply.word(filter as u32);
                }
            }
        });
    }
    pub fn attributes(&mut self, attributes: &[Attribute]) {
        self.list(attributes, |reply, one| {
            reply.word(one.location);
            reply.bytes(one.semantic);
            reply.word(one.index);
            reply.word(one.component);
        });
    }
    /// The two modules of a pair and what they bind.
    pub fn stages(&mut self, linked: &Linked) {
        self.bytes(&linked.vertex.0);
        self.bytes(&linked.fragment.0);
        linked.groups.iter().for_each(|entries| self.entries(entries));
    }
    fn option<T>(&mut self, one: Option<&T>, write: impl FnOnce(&mut Self, &T)) {
        self.word(one.is_some() as u32);
        if let Some(one) = one {
            write(self, one);
        }
    }
    fn all(&mut self, words: &[u32]) {
        words.iter().for_each(|&word| self.word(word));
    }
    pub fn pipeline(&mut self, made: &Made) {
        self.stages(&made.linked);
        self.list(&made.buffers, |reply, (slot, buffer)| {
            reply.all(&[*slot, buffer.stride, buffer.instanced as u32]);
            reply.list(&buffer.attributes, |reply, (location, offset, format)| {
                reply.all(&[*location, *offset]);
                reply.bytes(format.as_bytes());
            });
        });
        self.list(&made.targets, |reply, target| reply.option(target.as_ref(), |reply, target| {
            reply.word(target.mask);
            reply.option(target.blend.as_ref(), |reply, (colour, alpha)| {
                reply.all(colour);
                reply.all(alpha);
            });
        }));
        self.all(&[made.cull, made.counter_clockwise as u32, made.unclipped as u32,
            made.alpha_to_coverage as u32]);
        self.option(made.depth.as_ref(), |reply, depth| {
            reply.all(&[depth.writes as u32, depth.compare, depth.bias as u32, depth.slope,
                depth.clamp]);
            reply.option(depth.stencil.as_ref(), |reply, (faces, read, write)| {
                reply.all(&[*read, *write]);
                for face in faces {
                    reply.all(&[face.compare, face.fail, face.depth_fail, face.pass]);
                }
            });
        });
    }
    pub fn module(&mut self, module: &stages::Module) {
        self.bytes(&module.code.0);
        self.entries(&module.entries);
        self.strings(&module.unsupported);
    }
    pub fn geometry(&mut self, facts: &Geometry) {
        for word in [facts.taken, facts.made, facts.most, facts.instances] {
            self.word(word);
        }
        self.words(&facts.streams);
        self.word(facts.inputs);
        self.word(facts.outputs);
    }
    pub fn patch(&mut self, patch: &Patch) {
        for word in [patch.domain, patch.partitioning, patch.output, patch.taken, patch.made,
            patch.inputs, patch.outputs, patch.constants]
        {
            self.word(word);
        }
    }

    /// What is said of a shader beside its body, and the entries it binds alone.
    pub fn facts(&mut self, shader: &Shader) {
        for word in [shader.temps, shader.input_registers, shader.output_registers] {
            self.word(word);
        }
        let flags = [shader.writes_depth, shader.writes_mask, shader.reads_mask,
            shader.early_depth, shader.raster_samples];
        self.word(flags.iter().enumerate().fold(0, |word, (at, &one)| word | (one as u32) << at));
        self.list(&shader.buffers, |reply, one| {
            reply.word(one.slot);
            reply.word(one.size);
            reply.word(one.indexed as u32);
        });
        self.list(&shader.textures, |reply, one| {
            for word in [one.slot, one.dimension, one.returned, one.comparison as u32
                | (one.multisampled as u32) << 1 | (one.depth as u32) << 2
                | (one.stencil as u32) << 3, one.structure as u32, one.stride]
            {
                reply.word(word);
            }
        });
        self.list(&shader.samplers, |reply, one| {
            reply.word(one.slot);
            reply.word(one.comparison as u32 | (one.non_filtering as u32) << 1);
        });
        self.list(&shader.uavs, |reply, one| {
            for word in [one.slot, one.structure as u32, one.dimension, one.returned, one.stride,
                one.counter as u32 | (one.counted as u32) << 1 | (one.atomic as u32) << 2
                    | (one.loaded as u32) << 3 | (one.words as u32) << 4]
            {
                reply.word(word);
            }
            reply.bytes(one.format.unwrap_or("").as_bytes());
            reply.bytes(one.packed.unwrap_or("").as_bytes());
        });
        self.list(&shader.shared, |reply, one| {
            for word in [one.slot, one.words, one.stride, one.atomic as u32] {
                reply.word(word);
            }
        });
        self.list(&shader.arrays, |reply, one| {
            reply.word(one.0);
            reply.word(one.1);
        });
        self.list(&shader.immediates, |reply, row| row.iter().for_each(|&word| reply.word(word)));
        self.list(&shader.interpolation, |reply, one| {
            reply.word(one.0);
            reply.word(one.1);
        });
        self.words(&shader.thread_group);
        self.words(&shader.unbound);
        self.list(&shader.helpers, |reply, name| reply.bytes(name.as_bytes()));
        self.strings(&shader.unsupported);
        self.entries(&declare::declare(shader, 0, NO_NUMBER).entries);
    }
}
