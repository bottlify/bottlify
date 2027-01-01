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
use crate::link::{Attribute, Bias, Early, Linking, Pass, Pull, Pulled, Stream};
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
    fn flag(&mut self) -> bool {
        self.word() != 0
    }
    fn bytes(&mut self) -> &'static [u8] {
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
    fn list<T>(&mut self, mut one: impl FnMut(&mut Self) -> T) -> Vec<T> {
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
    pub fn linking(&mut self) -> Linking<'static> {
        let pass = |request: &mut Self| Pass { index: request.word(), count: request.word() };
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
            layer: self.option(pass),
            viewport: self.option(pass),
            alpha_coverage: self.flag(),
            samples: self.word(),
            early: self.option(|request| Early { compare: request.text(),
                multisampled: request.flag() }),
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
