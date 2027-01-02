/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Texels a GPU has no format of, as those of a wider one it keeps them in, and back.
use crate::decode;
use alloc::vec::Vec;
use core::ptr::addr_of_mut;

/// How a program's texels are kept.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Made {
    AsTheyAre,
    /// Four bytes, the last of which nobody uses: an alpha of one.
    Opaque,
    /// An alpha alone, of a colour of none.
    Alpha,
    /// Channels of sixteen bits as floats, which hold each code whole; as halves, which hold eleven
    /// bits of it, where a GPU filters no wider ones.
    Sixteen { signed: bool, half: bool },
    /// Three words with a fourth, which is one.
    Three { one: u32 },
    /// Blocks of four texels a side, by DXGI's number of their format, as texels of so many bytes.
    Blocks { format: u32, block: u32, texel: u32 },
}

/// The tables blocks are read by, made at the first of them.
fn tables() -> usize {
    static mut ROOM: [u32; decode::ROOM.div_ceil(4)] = [0; decode::ROOM.div_ceil(4)];
    // One thread has this memory.
    unsafe {
        let room = addr_of_mut!(ROOM) as usize;
        if decode::get::<u32>(room) == 0 {
            decode::open(room);
            decode::put(room, 1u32);
        }
        room
    }
}

/// Where a float that is a code of sixteen bits lies, by a code of one.
fn most(signed: bool) -> f64 {
    if signed { 32767.0 } else { 65535.0 }
}
/// The code nearest a float held to its range. None is none of a float that is no number.
fn code(value: f32, signed: bool) -> i32 {
    let value = if value.is_nan() { 0.0 } else { value as f64 };
    let value = value.clamp(if signed { -1.0 } else { 0.0 }, 1.0) * most(signed) + 0.5;
    let whole = value as i32;
    if whole as f64 > value { whole - 1 } else { whole }
}

/// The half nearest a float no larger than one.
fn to_half(value: f32) -> u16 {
    let (bits, sign) = (value.to_bits() & 0x7fff_ffff, (value.to_bits() >> 16 & 0x8000) as u16);
    // Below the least normal one a half is a count of 2^-24.
    if bits < 0x3880_0000 {
        let scaled = f32::from_bits(bits) * 16_777_216.0 + 0.5;
        let whole = scaled as u16;
        let even = whole as f32 == scaled && whole & 1 == 1;
        return sign | (whole - even as u16);
    }
    let (kept, rest) = (bits >> 13, bits & 0x1fff);
    sign | (kept + (rest > 0x1000 || (rest == 0x1000 && kept & 1 == 1)) as u32 - (112 << 10)) as u16
}
/// The float a half is.
fn of_half(half: u16) -> f32 {
    let (sign, bits) = ((half as u32 & 0x8000) << 16, half as u32 & 0x7fff);
    let value = if bits < 0x400 { (bits as f32 / 16_777_216.0).to_bits() }
        else if bits >= 0x7c00 { 0x7f80_0000 | (bits & 0x3ff) << 13 }
        else { (bits << 13) + (112 << 23) };
    f32::from_bits(sign | value)
}

impl Made {
    /// The rows of texels a row of the program's is kept as.
    pub fn rows(self) -> u32 {
        if let Made::Blocks { .. } = self { 4 } else { 1 }
    }
    /// The program's texels behind what is there, as the GPU keeps them.
    pub fn keep(self, texels: &[u8], into: &mut Vec<u8>) {
        match self {
            Made::AsTheyAre => into.extend_from_slice(texels),
            Made::Opaque => {
                for texel in texels.chunks_exact(4) {
                    into.extend_from_slice(&[texel[0], texel[1], texel[2], 255]);
                }
            }
            Made::Alpha => {
                for &alpha in texels {
                    into.extend_from_slice(&[0, 0, 0, alpha]);
                }
            }
            Made::Sixteen { signed, half } => {
                for pair in texels.chunks_exact(2) {
                    let bits = [pair[0], pair[1]];
                    let value = if signed { i16::from_le_bytes(bits) as f64 }
                        else { u16::from_le_bytes(bits) as f64 } / most(signed);
                    let value = value.max(-1.0) as f32;
                    if half {
                        into.extend_from_slice(&to_half(value).to_le_bytes());
                    } else {
                        into.extend_from_slice(&value.to_le_bytes());
                    }
                }
            }
            Made::Blocks { format, block, texel } => {
                let (block, texel) = (block as usize, texel as usize);
                let (width, at) = (texels.len() / block * 4, into.len());
                into.resize(at + width * 4 * texel, 0);
                // As many blocks are there as are asked for, and room for what they make.
                unsafe {
                    decode::blocks(tables(), format, block, texel, [width, 4],
                        (texels.as_ptr() as usize, texels.len()),
                        (into[at..].as_mut_ptr() as usize, width * texel));
                }
            }
            Made::Three { one } => {
                for texel in texels.chunks_exact(12) {
                    into.extend_from_slice(texel);
                    into.extend_from_slice(&one.to_le_bytes());
                }
            }
        }
    }
    /// A row of the GPU's `from` a place among bytes made the program's `row` at one before it, or
    /// at the same.
    pub fn give_back(self, all: &mut [u8], from: usize, to: usize, row: usize) {
        match self {
            Made::AsTheyAre | Made::Opaque => all.copy_within(from..from + row, to),
            Made::Alpha => {
                for at in 0..row {
                    all[to + at] = all[from + at * 4 + 3];
                }
            }
            Made::Sixteen { signed, half } => {
                for at in 0..row / 2 {
                    let value = if half {
                        of_half(u16::from_le_bytes([all[from + at * 2], all[from + at * 2 + 1]]))
                    } else {
                        f32::from_le_bytes(core::array::from_fn(|byte| all[from + at * 4 + byte]))
                    };
                    let code = code(value, signed) as u16;
                    all[to + at * 2..][..2].copy_from_slice(&code.to_le_bytes());
                }
            }
            // No texels are made blocks again: what would ask that is told before.
            Made::Blocks { .. } => (),
            Made::Three { .. } => {
                for at in 0..row / 12 {
                    all.copy_within(from + at * 16..from + at * 16 + 12, to + at * 12);
                }
            }
        }
    }
}
