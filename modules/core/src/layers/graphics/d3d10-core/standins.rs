/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Direct3D draws where the targets and the depth image overlap, whatever their sizes; a GPU takes
//! a pass of one size. So a draw renders into stand-ins as large as the depth image, their overlap
//! with the targets copied in before it and back after the last of the draws that share them.
use crate::device::Held;
use crate::frame::Frame;
use crate::objects::{Object, Range, Target};
use crate::said::{cannot, Said};
use crate::table::{self, *};
use alloc::vec::Vec;

const COPY_SRC: u32 = 1;
const COPY_DST: u32 = 2;
const DRAWN: u32 = 16;

struct StandIn {
    /// The depth texture it goes with.
    depth: u32,
    slot: usize,
    texture: Number,
    target: Target,
}

/// A copy from one place to another.
pub type Copied = (Place, Place, Size);

#[derive(Default)]
pub struct StandIns(Vec<StandIn>);

impl StandIns {
    fn of(&mut self, colour: &Target, slot: usize, depth: &Target, frame: &mut Frame) -> &StandIn {
        let found = self.0.iter().position(|one| {
            one.depth == depth.of.texture && one.slot == slot && one.target.format == colour.format
                && (one.target.width, one.target.height) == (depth.width, depth.height)
        });
        let at = found.unwrap_or_else(|| {
            let texture = frame.numbers.make(Kind::Texture, &Words::texture(&Texture {
                format: colour.format, volume: false, size: [depth.width, depth.height, 1],
                levels: 1, samples: 1, usage: COPY_SRC | COPY_DST | DRAWN, views: &[] }));
            let image = frame.numbers.make(Kind::View, &Words::view(&table::View { texture,
                format: Format::None, shape: ViewDimension::Two, levels: (0, 1), layers: (0, 1),
                aspect: Aspect::All }));
            // No number a program's texture has: the GPU's own, below them all.
            let of = Range { texture, volume: false, levels: (0, 1), layers: (0, 1) };
            self.0.push(StandIn { depth: depth.of.texture, slot, texture,
                target: Target { image, own: false, from: 0, width: depth.width,
                    height: depth.height, slice: None, of, read_only: 0, ..*colour } });
            self.0.len() - 1
        });
        &self.0[at]
    }

    /// The stand-ins of a draw's targets, holding what those do; and the copies back.
    pub fn enter(&mut self, objects: &[Held], colours: &[Option<Target>], depth: &Target,
        frame: &mut Frame, said: &mut Said) -> ([Option<Target>; 8], [Option<Copied>; 8])
    {
        let (mut standing, mut back) = ([None; 8], [None; 8]);
        for (slot, colour) in colours.iter().enumerate() {
            let Some(colour) = colour else { continue };
            let Object::Image(image) = &objects[colour.from as usize].object else {
                cannot("a draw into an image made outside with a depth image of another size");
            };
            let stand = self.of(colour, slot, depth, frame);
            standing[slot] = Some(stand.target);
            let place = |texture, level, z| Place { texture, level, x: 0, y: 0, z,
                aspect: Aspect::All };
            back[slot] = Some((place(stand.texture, 0, 0), place(image.gpu, colour.of.levels.0,
                colour.of.layers.0), [colour.width.min(depth.width),
                colour.height.min(depth.height), 1]));
        }
        // The draw before was into the same, and its pass goes on.
        if !frame.owes(&back) {
            for colour in colours.iter().flatten() {
                frame.settle(colour.of.texture, said);
            }
            for &(stand, target, size) in back.iter().flatten() {
                frame.copy_image(&target, &stand, size);
            }
        }
        (standing, back)
    }

    /// A depth texture is gone, and what stood in with it.
    pub fn forget(&mut self, depth: u32, frame: &mut Frame) {
        self.0.retain(|one| {
            let kept = one.depth != depth;
            if !kept {
                frame.leave(Kind::View, one.target.image);
                frame.leave(Kind::Texture, one.texture);
            }
            kept
        });
    }
}
