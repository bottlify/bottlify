/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

use crate::{Checked, INVALID, UNSUPPORTED};
use core::ptr::{addr_of, addr_of_mut};

#[derive(Clone, Copy)]
#[repr(C)]
pub struct Bindings {
    pub colors: [u32; 4],
    pub depth: u32,
    pub textures: [u32; 20],
    pub samplers: [u32; 20],
    pub alpha_func: u32,
    pub alpha_ref: u32,
    pub alpha_test: u32,
    pub dither: u32,
    pub declaration: u32,
    pub stencil: u32,
    pub stencil_read: u32,
    pub stencil_write: u32,
    pub stencil_reference: u32,
    pub slope: u32,
    pub blend_op: u32,
    pub stencil_on: u32,
    pub instances: u32,
    pub streams: [[u32; 3]; 15],
    pub displacement: u32,
    pub bias: u32,
    pub alpha_blend: u32,
    pub masks: u32,
    pub blend_factor: u32,
    pub ccw: u32,
    pub fvf: u32,
    pub second_stage: u32,
    pub fog: u32,
    // What the fixed stages' pixels are shaded by (`combiner::number`), 0 for none.
    pub shape: u32,
    // What the fixed stages make a vertex of (`Blend::key`), 0 where it is its own.
    pub blend: u32,
}
// D3DFMT_D16.
const D16: u32 = 80;
// A number the adapter holds without an object.
const MOST_STEPS: i32 = (1 << 30) - 1;
pub const KEPT_WORDS: usize = 15;
// Of a sampler's word: a level bias, and an axis mirrored once or ending in a colour, which no
// sampler of WebGPU does. The numbers go with the constants of the stage that reads (`samplings`).
pub const BIASED: u32 = 1 << 30;
pub const AIMED: u32 = 1 << 31;
// Words of one sampler there: its border's colour, which axes mirror once, its bias.
pub const SAMPLING: usize = 8;
impl Bindings {
    // What of a draw's state its pipeline is kept by, in the order of `KEPT` (adapter.mjs): zero
    // where the rest leaves a word without effect, so that it makes no pipeline of its own.
    pub fn pipeline(&self, key: u32, stride: u32) -> [u32; KEPT_WORDS] {
        let when = |on: bool, word: u32| if on { word } else { 0 };
        // -0 is 0.
        let float = |word: u32| when(key & 2 != 0 && word << 1 != 0, word);
        let (blends, on) = (key & 0xff0000 != 0, self.stencil_on != 0);
        let tested = self.alpha_test != 0 && self.alpha_func != 8;
        [
            key,
            stride,
            when(on, self.stencil),
            when(on, self.stencil_read),
            when(on, self.stencil_write),
            when(on, if self.ccw & 65536 != 0 { self.ccw } else { self.stencil }),
            float(self.slope),
            self.bias_steps(key) as u32,
            when(blends && self.alpha_blend & 65536 != 0, self.alpha_blend),
            when(self.colors[1..] != [0; 3], self.masks),
            if blends { self.blend_op } else { 1 },
            tested as u32,
            self.shape,
            self.blend,
            // Whether the device clamps a bias: the adapter says.
            0,
        ]
    }
    // A depth bias in whole steps of the format, less than one being one, or each number is a
    // pipeline. In the pipeline, never by the shader: one that writes depth is tested late.
    fn bias_steps(&self, key: u32) -> i32 {
        let bias = f32::from_bits(self.bias) as f64;
        if key & 2 == 0 || bias == 0. || bias.is_nan() {
            return 0;
        }
        let short = color(self.depth, false).is_ok_and(|(_, format)| format == DEPTH | D16);
        let all = if short { 65536. } else { 16777216. };
        let steps = ((bias.abs() * all + 0.5) as i32).clamp(1, MOST_STEPS);
        if bias < 0. { -steps } else { steps }
    }
    // How many of a stage's samplers go with its constants: up to the last that has to.
    pub fn sampled(&self, vertex: bool) -> usize {
        let slots = if vertex { 16..20 } else { 0..16 };
        self.samplers[slots].iter().rposition(|s| s & (BIASED | AIMED) != 0).map_or(0, |i| i + 1)
    }
    pub const NEW: Self = Self {
        colors: [0; 4],
        depth: 0,
        textures: [0; 20],
        samplers: [1 | (1 << 2) | (1 << 4) | (1 << 6) | (1 << 8) | (1 << 12); 20],
        alpha_func: 8,
        alpha_ref: 0,
        alpha_test: 0,
        dither: 0,
        declaration: 0,
        stencil: 0x8111,
        stencil_read: 255,
        stencil_write: 255,
        stencil_reference: 0,
        slope: 0,
        blend_op: 1,
        stencil_on: 0,
        instances: 1,
        streams: [[0; 3]; 15],
        displacement: 0,
        bias: 0,
        alpha_blend: 0x112,
        masks: 0xfff,
        blend_factor: u32::MAX,
        ccw: 0x8111,
        fvf: 0,
        second_stage: 0,
        fog: 0,
        shape: 0,
        blend: 0,
    };
    pub fn texture(&mut self, stage: u32, texture: u32) -> Checked<()> {
        let slot = sampler_slot(stage)?;
        let mode = if texture == 0 {
            0
        } else {
            let image = crate::textures::lookup(texture)?;
            if image.kind == 1 {
                return Err(INVALID);
            }
            match image.format {
                75 | 77 | 80 => 1,
                crate::textures::INTZ => 64,
                111 | 114 => 2,
                34 | 112 | 115 => 3,
                _ if image.gpu == 17 => 32,
                _ => 0,
            }
        };
        if slot == 20 {
            self.displacement = texture;
            return Ok(());
        }
        self.samplers[slot] = (self.samplers[slot] & !(127 << 17)) | (mode << 17);
        self.textures[slot] = texture;
        Ok(())
    }
    // `row`: the sampler's states, this one among them. Whether its stage's constants change.
    pub fn sampler(&mut self, stage: u32, kind: u32, value: u32, row: &[u32]) -> Checked<bool> {
        let slot = sampler_slot(stage)?;
        if slot == 20 {
            return Ok(false);
        }
        let before = self.samplers[slot];
        self.sampler_word(slot, kind, value)?;
        let aimed = row[1..=3].contains(&5) || row[4] != 0 && row[1..=3].contains(&4);
        let word = &mut self.samplers[slot];
        *word = *word & !AIMED | aimed as u32 * AIMED;
        Ok((before | *word) & (BIASED | AIMED) != 0 && matches!(kind, 1..=4 | 8))
    }
    fn sampler_word(&mut self, slot: usize, kind: u32, value: u32) -> Checked<()> {
        let target = &mut self.samplers[slot];
        let value = match kind {
            1..=3 if value == 5 => 3,
            1..=3 if !(1..=4).contains(&value) => 1,
            5 | 6 if !(1..=3).contains(&value) => 1,
            7 if value > 2 => 1,
            10 => (value as i32).clamp(1, 16) as u32,
            // Whether there is a level bias: how much goes with the stage's constants.
            8 => (f32::from_bits(value).is_finite() && f32::from_bits(value) != 0.) as u32,
            4 | 12 | 13 => return Ok(()),
            11 => (value != 0) as u32,
            9 => value.min(31),
            _ => value,
        };
        let (shift, mask) = match kind {
            1..=3 if (1..=4).contains(&value) => ((kind - 1) * 2, 3),
            5 | 6 if (1..=3).contains(&value) => ((kind - 2) * 2, 3),
            7 if value <= 2 => (10, 3),
            9 => (24, 31),
            8 => (30, 1),
            11 => (29, 1), // D3DSAMP_SRGBTEXTURE, independent of MAXMIPLEVEL
            10 if (1..=16).contains(&value) => (12, 31),
            _ => return Err(UNSUPPORTED),
        };
        *target = (*target & !(mask << shift)) | ((value & mask) << shift);
        Ok(())
    }
    pub fn primary_format(&self) -> Checked<u32> {
        let id = self.colors[0];
        if id == 0 {
            return Ok(0);
        }
        if id == unsafe { DEFAULTS[0] } {
            return Ok(unsafe { COLOR_FORMAT });
        }
        Ok(crate::textures::lookup(id)?.format)
    }
    pub fn depth_size(&self) -> Checked<[u32; 2]> {
        if self.depth == unsafe { DEFAULTS[1] } {
            return Ok(unsafe { SIZE });
        }
        let z = crate::textures::lookup(self.depth)?;
        Ok([z.w, z.h])
    }
    // A clear is clipped to the viewport and each attachment, not just RT0.
    // The WebGPU pass covers their union. Narrower color slots copy back only
    // their own extent. A depth buffer smaller than RT0 uses a temporary.
    pub fn clear_size(&self, [mut w, mut h]: [u32; 2], flags: u32) -> Checked<[u32; 2]> {
        if flags & 1 != 0 {
            for &id in &self.colors[1..] {
                if id != 0 {
                    let [cw, ch] = color(id, false)?.0;
                    w = w.max(cw);
                    h = h.max(ch);
                }
            }
        }
        if flags & 6 != 0 && (self.depth != 0 || unsafe { DEFAULTS[1] } == 0) {
            let [dw, dh] = self.depth_size()?;
            if dw >= w && dh >= h {
                return Ok([dw, dh]);
            }
        }
        Ok([w, h])
    }
    pub fn target(&mut self, slot: u32, id: u32) -> Checked<[u32; 2]> {
        let defaults = unsafe { &*addr_of!(DEFAULTS) };
        let mut size = unsafe { *addr_of!(SIZE) };
        if id == 0 {
            if slot == 0 {
                return Err(INVALID);
            }
        } else if !(slot < 4 && id == defaults[0] || slot == 4 && id == defaults[1]) {
            let img = crate::textures::lookup(id)?;
            if img.kind != 1 || img.usage & if slot == 4 { 2 } else { 1 } == 0 {
                return Err(INVALID);
            }
            size = [img.w, img.h];
        }
        if slot == 4 {
            self.depth = id;
        } else {
            self.colors[slot as usize] = id;
        }
        Ok(size)
    }
}
pub fn sampler_slot(stage: u32) -> Checked<usize> {
    match stage {
        0..=15 => Ok(stage as usize),
        256 => Ok(20),
        257..=260 => Ok((stage - 241) as usize),
        _ => Err(INVALID),
    }
}
static mut DEFAULTS: [u32; 2] = [0; 2];
// The first back buffer's: whether it has alpha is no matter of its storage.
static mut COLOR_FORMAT: u32 = 0;
static mut DEPTH_FORMAT: u32 = 75;
pub const DEPTH: u32 = 1 << 31;
#[no_mangle]
pub unsafe extern "C" fn default_depth_format(format: u32) -> i32 {
    let gpu = crate::textures::depth_gpu(format);
    if gpu == 0 {
        return UNSUPPORTED;
    }
    DEPTH_FORMAT = format;
    gpu as i32
}
static mut SIZE: [u32; 2] = [0; 2];
pub unsafe fn reset(w: u32, h: u32) {
    *addr_of_mut!(SIZE) = [w, h];
    *addr_of_mut!(DEFAULTS) = [0; 2];
    COLOR_FORMAT = 0;
    DEPTH_FORMAT = 75;
}
#[no_mangle]
pub unsafe extern "C" fn default_surfaces(color: u32, depth: u32, format: u32) -> i32 {
    if color == 0 || color == depth {
        return INVALID;
    }
    *addr_of_mut!(DEFAULTS) = [color, depth];
    let device = &mut *addr_of_mut!(crate::DEVICE);
    COLOR_FORMAT = format;
    device.target_format = format;
    let b = &mut device.bindings;
    b.colors[0] = color;
    b.depth = depth;
    0
}

// Dimensions and WebGPU format token. The default
// backbuffer uses the same BGRA8 storage as D3DFMT_A8R8G8B8/X8R8G8B8.
pub fn color(id: u32, source: bool) -> Checked<([u32; 2], u32)> {
    if id == 0 {
        return Err(INVALID);
    }
    if id == unsafe { DEFAULTS[0] } {
        return Ok((unsafe { SIZE }, 1));
    }
    if id == unsafe { DEFAULTS[1] } {
        return Ok((unsafe { SIZE }, DEPTH | unsafe { DEPTH_FORMAT }));
    }
    let img = crate::textures::lookup(id)?;
    if img.kind == 1 && crate::textures::depth_gpu(img.format) != 0 {
        return Ok(([img.w, img.h], DEPTH | img.format));
    }
    // A non-target texture level is a valid StretchRect source. A scaled
    // destination still needs RENDER_ATTACHMENT usage.
    if img.kind != 1 || img.usage & 2 != 0 || !source && img.usage & 1 == 0 {
        return Err(UNSUPPORTED);
    }
    Ok(([img.w, img.h], img.gpu))
}
pub fn rect(size: [u32; 2], present: u32, words: &[u32]) -> Checked<[u32; 4]> {
    let [w, h] = size;
    if present == 0 {
        return Ok([0, 0, w, h]);
    }
    let [l, t, r, b] = words else {
        return Err(INVALID);
    };
    if l >= r || t >= b || *r > w || *b > h {
        return Err(INVALID);
    }
    Ok([*l, *t, r - l, b - t])
}
