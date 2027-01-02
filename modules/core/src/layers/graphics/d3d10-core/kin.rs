/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! One memory seen in several formats. Direct3D views a typeless texture as any format of its
//! family, and a GPU as its own alone: each other format is a texture beside it, an object like any
//! other. Of each subresource it is known which of them have what was last written, and bytes go
//! from one to another only where one is about to be read that has not.
use crate::device::Device;
use crate::objects::{Object, Range};
use crate::table::*;
use crate::textures::{self, Image};
use alloc::vec::Vec;

/// What a texture has to do with others of its memory.
#[derive(Default)]
pub struct Kin {
    /// The serial of the program's own, which all of one memory have.
    pub memory: u32,
    /// The program's own, where this is one beside it.
    pub home: Option<u32>,
    /// By the program's own: it and those beside it. None where there are none.
    pub all: Vec<u32>,
    /// By each subresource, those of `all` that have its bytes, a bit each.
    fresh: Vec<u8>,
    /// Whether anything was written into it or is a view of it: till then it may be made anew in
    /// the format it is first seen as.
    pub settled: bool,
}

impl Kin {
    /// A program's own texture, alone in its memory.
    pub fn of(memory: u32) -> Self {
        Self { memory, ..Self::default() }
    }
}

impl Device {
    /// The texture that has the program's in the format a view asks for: itself, made anew where
    /// nothing is in it yet, or one beside it. None where bytes cannot be carried between the two.
    pub fn seen_as(&mut self, number: u32, format: u32) -> Option<u32> {
        let Object::Image(image) = &self.objects[number as usize].object else { return None };
        if textures::is_seen(image, format, &self.can) {
            return Some(number);
        }
        for &one in &image.kin.all {
            if matches!(&self.objects[one as usize].object, Object::Image(image)
                if textures::is_seen(image, format, &self.can))
            {
                return Some(one);
            }
        }
        // What another device writes is not seen here: it has one texture, in one format.
        if image.shape.is_shared() {
            return None;
        }
        let mut shape = textures::recast(image, format, &self.can)?;
        if !image.kin.settled {
            let (gpu, drawn) = textures::made(&shape, &self.can, &mut self.frame.numbers,
                &mut self.said);
            let Object::Image(image) = &mut self.objects[number as usize].object else {
                return None;
            };
            let before = core::mem::replace(&mut image.gpu, gpu);
            core::mem::swap(&mut image.shape, &mut shape);
            image.drawn = drawn;
            self.blits.forget(image.serial, &mut self.frame);
            self.frame.leave(Kind::Texture, before);
            return Some(number);
        }
        if !image.carried() || !shape.carried() || image.kin.all.len() == 8 {
            return None;
        }
        let (subresources, memory) = (shape.subresources() as usize, image.kin.memory);
        let other = self.name();
        let (gpu, drawn) = textures::made(&shape, &self.can, &mut self.frame.numbers,
            &mut self.said);
        self.serials += 1;
        let serial = self.serials | textures::OF_PROGRAM;
        let held = &mut self.objects[other as usize];
        held.serial = self.serials;
        held.object = Object::Image(Image { gpu, serial, shape, drawn, touched: 0,
            kin: Kin { memory, home: Some(number), settled: true, ..Kin::default() } });
        if let Object::Image(image) = &mut self.objects[number as usize].object {
            let kin = &mut image.kin;
            if kin.all.is_empty() {
                kin.all.push(number);
                kin.fresh.resize(subresources, 1);
            }
            kin.all.push(other);
        }
        Some(other)
    }

    /// A part of a texture is about to be read by the GPU, or written: what was last written there
    /// is brought to it first, but where all of the part is written (`whole`), and the others are
    /// behind it after.
    pub fn reach(&mut self, number: u32, of: &Range, writes: bool, whole: bool) {
        let Object::Image(image) = &mut self.objects[number as usize].object else { return };
        image.kin.settled |= writes;
        let home = image.kin.home.unwrap_or(number);
        if home == number && image.kin.all.is_empty() {
            return;
        }
        let (levels, layers) = (image.shape.levels, if image.shape.volume { (0, 1) }
            else { of.layers });
        let Object::Image(own) = &mut self.objects[home as usize].object else { return };
        let Some(at) = own.kin.all.iter().position(|&one| one == number) else { return };
        let all = own.kin.all.clone();
        for layer in layers.0..layers.0 + layers.1 {
            for level in of.levels.0..of.levels.0 + of.levels.1 {
                let Object::Image(own) = &mut self.objects[home as usize].object else { return };
                let fresh = &mut own.kin.fresh[(layer * levels + level) as usize];
                let before = *fresh;
                *fresh = if writes { 1 << at } else { before | 1 << at };
                if before >> at & 1 == 0 && !whole {
                    self.carry(all[before.trailing_zeros() as usize], number, level, layer);
                }
            }
        }
    }
    /// A subresource's bytes from one texture of a memory to another.
    fn carry(&mut self, from: u32, to: u32, level: u32, layer: u32) {
        let (Object::Image(source), Object::Image(image)) = (&self.objects[from as usize].object,
            &self.objects[to as usize].object) else { return };
        for serial in [source.serial, image.serial] {
            self.frame.settle(serial, &mut self.said);
        }
        let size = [source.side(level, 0), source.side(level, 1), source.depth(level)];
        let place = |image: &Image| Place { texture: image.gpu, level, x: 0, y: 0, z: layer,
            aspect: Aspect::All };
        let edge = source.kept.edge;
        let whole = [size[0].next_multiple_of(edge), size[1].next_multiple_of(edge), size[2]];
        self.frame.copy_bytes(&place(source), &place(image), source.rows(level), [whole; 2]);
        self.touch(from);
        self.touch(to);
    }

    /// Whether a view sees one beside the program's own, which is there as long as that is.
    pub fn is_kin_seen(&self, number: u32) -> bool {
        matches!(&self.objects[number as usize].object, Object::Image(image)
            if image.kin.all.iter().any(|&one| self.objects[one as usize].seen > 0))
    }
}
