/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A clear of what a shader writes through: the values as the view's format holds them, whole
//! numbers by their low bits and floats converted. A buffer takes them as bytes; a texture by a run
//! over its texels where a GPU stores the format, by a pass's clear where it draws into it, and as
//! bytes where it does neither.
use crate::declare;
use crate::device::Device;
use crate::frame::Grid;
use crate::objects::{Object, Range, Target};
use crate::stages::Patch;
use crate::passes::{Pass, CLEARED};
use crate::staged::Bytes;
use crate::table::*;
use crate::textures::Part;
use crate::wgsl::{line, Text};
use crate::writes::{stored, Seen, Written};
use alloc::format;
use alloc::vec::Vec;

#[derive(Clone, Copy, PartialEq)]
enum Type {
    Float,
    Unorm,
    Snorm,
    Uint,
    Sint,
}
/// A format's channels from the lowest bit up, each as the value it takes and its bits; none of one
/// with shared exponents, of blocks or in sRGB.
fn channels(format: u32) -> Option<(&'static [(usize, u32)], Type)> {
    use Type::*;
    const RED: usize = 0;
    const GREEN: usize = 1;
    const BLUE: usize = 2;
    const ALPHA: usize = 3;
    const fn four(bits: u32) -> [(usize, u32); 4] {
        [(RED, bits), (GREEN, bits), (BLUE, bits), (ALPHA, bits)]
    }
    const WIDE: &[(usize, u32)] = &four(32);
    const HALVES: &[(usize, u32)] = &four(16);
    const BYTES: &[(usize, u32)] = &four(8);
    const TENS: &[(usize, u32)] = &[(RED, 10u32), (GREEN, 10), (BLUE, 10), (ALPHA, 2)];
    let (all, ty) = match format {
        2 => (WIDE, Float),
        3 => (WIDE, Uint),
        4 => (WIDE, Sint),
        6 => (&WIDE[..3], Float),
        7 => (&WIDE[..3], Uint),
        8 => (&WIDE[..3], Sint),
        10 => (HALVES, Float),
        11 => (HALVES, Unorm),
        12 => (HALVES, Uint),
        13 => (HALVES, Snorm),
        14 => (HALVES, Sint),
        16 => (&WIDE[..2], Float),
        17 => (&WIDE[..2], Uint),
        18 => (&WIDE[..2], Sint),
        24 => (TENS, Unorm),
        25 => (TENS, Uint),
        26 => (&[(RED, 11u32), (GREEN, 11), (BLUE, 10)] as &[_], Float),
        28 => (BYTES, Unorm),
        30 => (BYTES, Uint),
        31 => (BYTES, Snorm),
        32 => (BYTES, Sint),
        34 => (&HALVES[..2], Float),
        35 => (&HALVES[..2], Unorm),
        36 => (&HALVES[..2], Uint),
        37 => (&HALVES[..2], Snorm),
        38 => (&HALVES[..2], Sint),
        41 => (&WIDE[..1], Float),
        42 => (&WIDE[..1], Uint),
        43 => (&WIDE[..1], Sint),
        49 => (&BYTES[..2], Unorm),
        50 => (&BYTES[..2], Uint),
        51 => (&BYTES[..2], Snorm),
        52 => (&BYTES[..2], Sint),
        54 => (&HALVES[..1], Float),
        56 => (&HALVES[..1], Unorm),
        57 => (&HALVES[..1], Uint),
        58 => (&HALVES[..1], Snorm),
        59 => (&HALVES[..1], Sint),
        61 => (&BYTES[..1], Unorm),
        62 => (&BYTES[..1], Uint),
        63 => (&BYTES[..1], Snorm),
        64 => (&BYTES[..1], Sint),
        65 => (&BYTES[3..], Unorm),
        85 => (&[(BLUE, 5u32), (GREEN, 6), (RED, 5)] as &[_], Unorm),
        86 => (&[(BLUE, 5u32), (GREEN, 5), (RED, 5), (ALPHA, 1)] as &[_], Unorm),
        87 => (&[(BLUE, 8u32), (GREEN, 8), (RED, 8), (ALPHA, 8)] as &[_], Unorm),
        115 => (&[(BLUE, 4u32), (GREEN, 4), (RED, 4), (ALPHA, 4)] as &[_], Unorm),
        _ => return None,
    };
    Some((all, ty))
}

/// A float in fewer bits, by five of exponent, rounded to the nearest and of two to the even: past
/// the range an infinity.
fn half(value: f32) -> u32 {
    let bits = value.to_bits();
    let sign = bits >> 16 & 0x8000;
    let (exponent, mantissa) = ((bits >> 23 & 0xff) as i32, bits & 0x7f_ffff);
    if exponent == 0xff {
        return sign | 0x7c00 | if mantissa != 0 { 0x200 } else { 0 };
    }
    let even = |kept: u32, rest: u32, middle: u32| {
        kept + (rest > middle || (rest == middle && kept & 1 == 1)) as u32
    };
    match exponent - 127 + 15 {
        0x1f.. => sign | 0x7c00,
        ..=-11 => sign,
        low @ ..=0 => {
            let full = mantissa | 0x80_0000;
            let shift = (14 - low) as u32;
            sign | even(full >> shift, full & ((1 << shift) - 1), 1 << (shift - 1))
        }
        high => sign | even((high as u32) << 10 | mantissa >> 13, mantissa & 0x1fff, 0x1000),
    }
}
/// One with no sign and so many bits of mantissa, from the half: what is negative is zero.
fn unsigned(value: f32, mantissa: u32) -> u32 {
    if value.is_nan() {
        return 0x1f << mantissa | 1;
    }
    if !(value > 0.0) {
        return 0;
    }
    let (half, drop) = (half(value), 10 - mantissa);
    let (kept, rest, middle) = (half >> drop, half & ((1 << drop) - 1), 1 << (drop - 1));
    (kept + (rest > middle || (rest == middle && kept & 1 == 1)) as u32).min(0x1f << mantissa)
}
fn of_half(bits: u32) -> f32 {
    let sign = if bits & 0x8000 != 0 { -1.0 } else { 1.0 };
    let (exponent, mantissa) = (bits >> 10 & 31, bits & 0x3ff);
    if exponent == 31 && mantissa != 0 {
        return f32::NAN;
    }
    sign * match exponent {
        0 => mantissa as f32 * f32::from_bits(0x3380_0000),
        31 => f32::INFINITY,
        _ => f32::from_bits((exponent + 112) << 23 | mantissa << 13),
    }
}
/// The nearest whole number, of two the one above.
fn round(value: f64) -> i64 {
    let (up, whole) = (value + 0.5, (value + 0.5) as i64);
    if (whole as f64) > up { whole - 1 } else { whole }
}

/// What a clear writes: each channel's bits, by the value it took.
struct Cleared {
    channels: &'static [(usize, u32)],
    ty: Type,
    bits: [u32; 4],
}
impl Cleared {
    /// None where the clear does nothing to the format: floats to whole numbers.
    fn of(format: u32, values: [u32; 4], float: bool) -> Option<Self> {
        let (channels, ty) = channels(format)?;
        if float && matches!(ty, Type::Uint | Type::Sint) {
            return None;
        }
        let mut all = [0; 4];
        for (to, &(value, bits)) in all.iter_mut().zip(channels) {
            let top = (1u64 << bits) as u32;
            let mask = top.wrapping_sub(1);
            let given = values[value];
            let number = f32::from_bits(given);
            let within = |least: f64| (if number.is_nan() { 0.0 } else { number as f64 }).clamp(least, 1.0);
            *to = match ty {
                _ if !float => given & mask,
                Type::Unorm => round(within(0.0) * mask as f64) as u32,
                Type::Snorm => round(within(-1.0) * (mask >> 1) as f64) as u32 & mask,
                _ => match bits {
                    32 => given,
                    16 => half(number),
                    _ => unsigned(number, bits - 5),
                },
            };
        }
        Some(Self { channels, ty, bits: all })
    }
    /// An element's bytes, and how many it has.
    fn bytes(&self) -> ([u8; 16], usize) {
        let (mut all, mut at) = (0u128, 0);
        for (&bits, &(_, count)) in self.bits.iter().zip(self.channels) {
            all |= (bits as u128) << at;
            at += count;
        }
        (all.to_le_bytes(), at.div_ceil(8) as usize)
    }
    /// The four values a shader stores for it, as their bits: of a float, or a whole number.
    fn texel(&self) -> [u32; 4] {
        let mut texel = [0; 4];
        for (&bits, &(value, count)) in self.bits.iter().zip(self.channels) {
            let signed = (bits << (32 - count)) as i32 >> (32 - count);
            let most = ((1u64 << count) - 1) as f64;
            texel[value] = match self.ty {
                Type::Uint => bits,
                Type::Sint => signed as u32,
                Type::Unorm => ((bits as f64 / most) as f32).to_bits(),
                Type::Snorm => ((signed as f64 / (most as u32 >> 1) as f64).max(-1.0) as f32).to_bits(),
                Type::Float => match count {
                    32 => bits,
                    16 => of_half(bits).to_bits(),
                    _ => of_half(bits << (15 - count)).to_bits(),
                },
            };
        }
        texel
    }
}

/// What stores one value in every texel of a level.
fn text(format: Format, volume: bool) -> Text {
    let name = Format::NAMES[format as usize];
    let scalar = if name.ends_with("uint") { "u32" } else if name.ends_with("sint") { "i32" }
        else { "f32" };
    let mut text = Text::default();
    line!(text, "@group(0) @binding(0) var cleared: texture_storage_{}<{name}, write>;",
        if volume { "3d" } else { "2d_array" });
    text.add("@group(0) @binding(1) var<uniform> value: vec4<u32>;
@compute @workgroup_size(8, 8, 1)
fn computeMain(@builtin(global_invocation_id) id: vec3<u32>) {
    let size = textureDimensions(cleared);
");
    line!(text, "    if (id.x >= size.x || id.y >= size.y{}) {{ return; }}",
        if volume { " || id.z >= size.z" } else { "" });
    line!(text, "    textureStore(cleared, {}, bitcast<vec4<{scalar}>>(value));",
        if volume { "id" } else { "id.xy, id.z" });
    text.add("}");
    text
}

impl Device {
    /// All a view reaches, in its turn.
    pub fn clear_written(&mut self, number: u32, values: [u32; 4], float: bool) {
        let Object::Written(Written { from, seen, .. }) = &self.objects[number as usize].object else {
            return;
        };
        let from = *from;
        let kind = if float { "Float" } else { "Uint" };
        match seen {
            Seen::Elements([format, first, count, bytes], _) => {
                // One of structures or of bytes is of words.
                let words = *format == 0 || *bytes == 4 && channels(*format).is_none();
                let (format, start, all) = (*format, first * bytes, count * bytes);
                let cleared = if words {
                    (!float).then(|| (u128::from(values[0]).to_le_bytes(), 4))
                } else {
                    Cleared::of(format, values, float).map(|one| one.bytes())
                };
                let Some((element, size)) = cleared else {
                    self.said.diverge(&format!("a {kind} clear of a buffer view in format {format} \
                        writes nothing"));
                    return;
                };
                self.fill(from, start, &element[..size], all);
            }
            Seen::Texels(texels) => {
                let (of, asked) = (texels.of, texels.asked);
                match Cleared::of(asked, values, float) {
                    Some(cleared) if self.clear_texels(number, from, &of, &cleared) => (),
                    _ => self.said.diverge(&format!("a {kind} clear of a texture view in format \
                        {asked} writes nothing")),
                }
            }
        }
    }
    /// Whether it could be.
    fn clear_texels(&mut self, number: u32, from: u32, of: &Range, cleared: &Cleared) -> bool {
        self.reach(from, of, true, true);
        let Object::Image(image) = &self.objects[from as usize].object else { return false };
        let (format, level) = (image.kept.format, of.levels.0);
        let size = [image.side(level, 0), image.side(level, 1), image.depth(level)];
        let (volume, drawn, serial) = (image.volume, image.drawn, image.serial);
        if stored(format) {
            self.frame.settle(serial, &mut self.said);
            self.store(number, format, volume, cleared.texel(), [size[0].div_ceil(8),
                size[1].div_ceil(8), if volume { size[2] } else { of.layers.1 }]);
            self.touch(from);
            return true;
        }
        if drawn && !volume {
            let whole = matches!(cleared.ty, Type::Uint | Type::Sint);
            let colour = cleared.texel().map(|bits| {
                if whole { bits as i32 as f32 } else { f32::from_bits(bits) }
            });
            for layer in of.layers.0..of.layers.0 + of.layers.1 {
                let Object::Image(image) = &self.objects[from as usize].object else { return false };
                let view = self.blits.level(image, crate::blits::Level { level, layer, format,
                    aspect: Aspect::All }, &mut self.frame);
                let target = Target { image: view, from, format, width: size[0], height: size[1],
                    samples: 1, slice: None, mask: 15, of: Range { layers: (layer, 1), ..*of },
                    read_only: 0 };
                self.frame.clear_colour(target, colour);
            }
            self.touch(from);
            return true;
        }
        let (element, bytes) = cleared.bytes();
        if !image.carried() || image.kept.bytes as usize != bytes {
            return false;
        }
        let pitch = size[0] * bytes as u32;
        let layers = if volume { (0, 1) } else { of.layers };
        for layer in layers.0..layers.0 + layers.1 {
            let part = Part { level, corner: [0, 0, layer], size };
            self.put_texels(from, &part, [pitch, pitch * size[1]], Bytes::Again(&element[..bytes]),
                pitch * size[1] * size[2]);
        }
        true
    }
    /// A value into every texel of a level's layers or slices, by a run over them.
    fn store(&mut self, number: u32, format: Format, volume: bool, texel: [u32; 4], grid: Size) {
        let shape = if volume { ViewDimension::Three } else { ViewDimension::TwoArray };
        let Some(view) = crate::writes::texels(number, shape, format, &mut self.objects,
            &mut self.frame.numbers, &mut self.said) else { return };
        let key: Vec<u32> = [CLEARED, format as u32, volume as u32].into();
        if !self.passes.contains_key(&key) {
            let entry = |binding, kind| LayoutEntry { binding, visibility: declare::COMPUTE, kind };
            let given = self.groups.layout(Words::layout(&[
                entry(0, Binding::Storage(Access::Write, shape, format)),
                entry(1, Binding::Buffer(BufferBinding::Uniform, 0, true))]),
                &mut self.frame.numbers);
            let pipeline = self.compile(text(format, volume).as_str(), &[given]);
            self.passes.insert(key.clone(), Ok(Pass { pipeline, own: None, given,
                streams: Vec::new(), patch: Patch::default() }));
        }
        let Ok(pass) = &self.passes[&key] else { return };
        let words = texel.map(u32::to_le_bytes);
        let (page, offset) = self.frame.lay(words.as_flattened(), 16);
        let group = self.groups.group(Words::group(pass.given, &[(0, Bound::Object(view)),
            (1, Bound::Buffer(page, 0, 16))]), &mut self.frame);
        self.frame.compute(pass.pipeline, &[(group, &[offset])], Grid::Of(grid));
    }
}
