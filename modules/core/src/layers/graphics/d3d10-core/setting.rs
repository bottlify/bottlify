/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What a program has bound and set, as one value: a command list begins from a fresh one, and the
//! one before is put back whole.
use crate::bindings::Bound;
use crate::objects::SLOTS_OUT;
use alloc::vec::Vec;

pub const SLOTS: usize = 32;
pub const TARGETS: usize = 8;

#[derive(Clone, Copy, Default)]
pub struct Stream {
    pub buffer: u32,
    pub stride: u32,
    pub offset: u32,
}
#[derive(Clone, Copy)]
pub struct Viewport {
    pub corner: [f32; 2],
    pub size: [f32; 2],
    pub depths: [f32; 2],
}

/// The objects by the program's numbers, none of them as zero.
pub struct Setting {
    pub vertex: Bound,
    pub pixel: Bound,
    pub geometry: Bound,
    pub compute: Bound,
    pub hull: Bound,
    pub domain: Bound,
    pub layout: u32,
    pub blending: u32,
    pub depth: u32,
    pub raster: u32,
    pub topology: u32,
    pub streams: [Stream; SLOTS],
    pub indices: u32,
    pub index_format: u32,
    pub index_offset: u32,
    pub targets: [u32; TARGETS],
    pub target_count: usize,
    pub depth_target: u32,
    pub factor: [f32; 4],
    pub sample_mask: u32,
    pub stencil: u32,
    /// The buffers vertices are streamed out into.
    pub outs: [u32; SLOTS_OUT],
    pub viewports: Vec<Viewport>,
    pub scissors: Vec<[i32; 4]>,
}
impl Default for Setting {
    fn default() -> Self {
        Self {
            vertex: Bound::default(),
            pixel: Bound::default(),
            geometry: Bound::default(),
            compute: Bound::default(),
            hull: Bound::default(),
            domain: Bound::default(),
            layout: 0,
            blending: 0,
            depth: 0,
            raster: 0,
            topology: 0,
            streams: [Stream::default(); SLOTS],
            indices: 0,
            index_format: 0,
            index_offset: 0,
            targets: [0; TARGETS],
            target_count: 0,
            depth_target: 0,
            factor: [1.0; 4],
            sample_mask: u32::MAX,
            stencil: 0,
            outs: [0; SLOTS_OUT],
            viewports: Vec::new(),
            scissors: Vec::new(),
        }
    }
}
impl Setting {
    /// What the vertex, the pixel, the geometry, the compute, the hull or the domain stage is bound.
    pub fn stage(&mut self, at: usize) -> &mut Bound {
        match at {
            0 => &mut self.vertex,
            1 => &mut self.pixel,
            2 => &mut self.geometry,
            3 => &mut self.compute,
            4 => &mut self.hull,
            _ => &mut self.domain,
        }
    }
    /// Every place an object is bound at.
    fn places(&mut self) -> impl Iterator<Item = &mut u32> {
        fn stage(bound: &mut Bound) -> impl Iterator<Item = &mut u32> {
            bound.constants.iter_mut().chain(&mut bound.views).chain(&mut bound.samplers)
                .chain(&mut bound.writes).chain([&mut bound.program])
        }
        stage(&mut self.vertex).chain(stage(&mut self.pixel)).chain(stage(&mut self.geometry))
            .chain(stage(&mut self.compute)).chain(stage(&mut self.hull))
            .chain(stage(&mut self.domain))
            .chain(self.streams.iter_mut().map(|one| &mut one.buffer))
            .chain(&mut self.targets)
            .chain(&mut self.outs)
            .chain([&mut self.layout, &mut self.blending, &mut self.depth,
                &mut self.raster, &mut self.indices, &mut self.depth_target])
    }
    pub fn binds(&mut self, number: u32) -> bool {
        self.places().any(|one| *one == number)
    }
    /// An object that is gone is none where it was bound.
    pub fn unbind(&mut self, number: u32) {
        self.places().filter(|one| **one == number).for_each(|one| *one = 0);
    }
}
