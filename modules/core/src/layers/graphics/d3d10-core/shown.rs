/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What a back buffer is shown as: itself, where a canvas takes it, or a texture of its own that it
//! is copied, resolved or drawn into.
use crate::blits::{Blits, Level, Way};
use crate::bindings::Groups;
use crate::frame::Frame;
use crate::making::Pipelines;
use crate::said::Said;
use crate::table::*;
use crate::textures::{self, Image};
use alloc::vec::Vec;

#[derive(Default)]
pub struct Shown(Vec<(u32, Image)>);

/// The format a canvas shows one in: the linear twin of one in sRGB, whose bytes are shown as they
/// are, and half floats for ten bits a channel.
fn canvas(format: Format) -> Format {
    match format {
        Format::Rgba8UnormSrgb => Format::Rgba8Unorm,
        Format::Bgra8UnormSrgb => Format::Bgra8Unorm,
        Format::Rgb10a2Unorm => Format::Rgba16Float,
        other => other,
    }
}

impl Shown {
    /// The texture to show of a back buffer, filled as the frame's last commands.
    pub fn of(&mut self, back: &Image,
        (blits, pipelines, groups, frame): (&mut Blits, &mut Pipelines, &mut Groups, &mut Frame),
        said: &mut Said) -> Number
    {
        let own = back.kept.format;
        let format = canvas(own);
        if own == format && back.samples == 1 {
            return back.gpu;
        }
        frame.settle(back.serial, said);
        let at = self.0.iter().position(|one| one.0 == back.serial).unwrap_or_else(|| {
            self.0.push((back.serial, textures::stand_in(back, format, &mut frame.numbers)));
            self.0.len() - 1
        });
        let image = &self.0[at].1;
        let alike = textures::alike(own, format);
        if alike && back.samples == 1 {
            let place = |texture| Place { texture, level: 0, x: 0, y: 0, z: 0, aspect: Aspect::All };
            frame.copy_image(&place(back.gpu), &place(image.gpu), image.size);
            return image.gpu;
        }
        let way = if back.samples > 1 { Way::Resolve } else { Way::Copy };
        let level = |format| Level { level: 0, layer: 0, format,
            aspect: Aspect::All };
        blits.draw(way, (back, level(own)), (image, level(if alike { own } else { format })),
            (pipelines, groups, frame), said);
        image.gpu
    }
    /// A back buffer is gone, and what it was shown as with it.
    pub fn forget(&mut self, serial: u32, blits: &mut Blits, frame: &mut Frame) {
        if let Some(at) = self.0.iter().position(|one| one.0 == serial) {
            let image = self.0.swap_remove(at).1;
            blits.forget(image.serial, frame);
            frame.leave(Kind::Texture, image.gpu);
        }
    }
}
