/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Clear a buffer with one client pixel. Pixel store and unpack buffers do
//! not affect this transfer. Snapshot once before touching aliased mappings.
use super::*;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Unorm,
    Float,
    Signed,
    Unsigned,
}
use Kind::*;

struct Layout {
    count: usize,
    width: usize,
    kind: Kind,
}

fn layout(format: u32) -> Option<Layout> {
    let (count, width, kind) = match format {
        0x8229..=0x822c => (
            1 + ((format - 0x8229) >> 1),
            1 + ((format - 0x8229) & 1),
            Unorm,
        ),
        0x822d..=0x8230 => (
            1 + ((format - 0x822d) >> 1),
            2 << ((format - 0x822d) & 1),
            Float,
        ),
        0x8231..=0x823c => {
            let code = format - 0x8231;
            (
                1 + code / 6,
                1 << ((code % 6) / 2),
                if code & 1 == 0 { Signed } else { Unsigned },
            )
        }
        0x8058 => (4, 1, Unorm),
        0x805b => (4, 2, Unorm),
        0x881a => (4, 2, Float),
        0x8814 => (4, 4, Float),
        0x8815 => (3, 4, Float),
        0x8d70 => (4, 4, Unsigned),
        0x8d71 => (3, 4, Unsigned),
        0x8d76 => (4, 2, Unsigned),
        0x8d7c => (4, 1, Unsigned),
        0x8d82 => (4, 4, Signed),
        0x8d83 => (3, 4, Signed),
        0x8d88 => (4, 2, Signed),
        0x8d8e => (4, 1, Signed),
        _ => return None,
    };
    Some(Layout {
        count: count as usize,
        width: width as usize,
        kind,
    })
}

/// How a buffer texture's texels lie in its store: the bytes of each, and the format and type an
/// upload would name them by.
pub(crate) fn texels_of(internal: u32) -> Option<(u32, u32, u32)> {
    let Layout { count, width, kind } = layout(internal)?;
    let whole = matches!(kind, Signed | Unsigned);
    let format = if whole { [0x8d94, 0x8228, 0x8d98, 0x8d99] }
        else { [0x1903, 0x8227, 0x1907, 0x1908] }[count - 1];
    let wide = width.ilog2();
    let ty = match kind {
        Float if width == 2 => 0x140b,
        Float => 0x1406,
        Signed => 0x1400 + 2 * wide,
        Unorm | Unsigned => 0x1401 + 2 * wide,
    };
    Some(((count * width) as u32, format, ty))
}

// Both binary16 and the packed unsigned 11/10-bit components use bias 15.
fn mini_float(field: u32, bits: u32) -> f64 {
    let exp = field >> bits;
    let fraction = field & ((1 << bits) - 1);
    if exp == 31 {
        return if fraction == 0 {
            f64::INFINITY
        } else {
            f64::NAN
        };
    }
    let mantissa = if exp == 0 {
        fraction
    } else {
        fraction | (1 << bits)
    };
    mantissa as f64 * f64::from_bits(((1023 + exp.max(1) - 15 - bits) as u64) << 52)
}

// Shared by client texture uploads and glClearBufferData. RGB9_E5 has
// one exponent in the top five bits; R11F_G11F_B10F has one per field.
pub(crate) fn packed_float(word: u32, ty: u32, field: u32, bits: u32) -> f64 {
    match ty {
        0x8c3b => mini_float(field, bits - 5),
        0x8c3e => field as f64 * f64::from_bits(((1023 + (word >> 27) - 24) as u64) << 52),
        _ => unreachable!(),
    }
}

pub(crate) fn half(v: f32) -> u32 {
    if v.is_nan() {
        return 0x7e00;
    }
    let bits = v.to_bits();
    let sign = (bits >> 16) & 0x8000;
    let exp = ((bits >> 23) & 255) as i32 - 112;
    if exp >= 31 {
        return sign | 0x7c00;
    }
    if exp < -10 {
        return sign;
    }
    let shift = 13.max(14 - exp);
    let full = (bits & 0x7fffff) | 0x800000;
    // Round to nearest, ties to even, carrying into the exponent.
    let mantissa = (full + ((1 << (shift - 1)) - 1) + ((full >> shift) & 1)) >> shift;
    sign | ((((exp - 1).max(0) as u32) << 10) + mantissa)
}

pub(crate) fn scalar(v: u32, ty: u32, integer: bool) -> f64 {
    if ty == 0x1406 {
        return f32::from_bits(v) as f64;
    }
    if ty == 0x140b {
        let f = mini_float(v & 32767, 10);
        return if v & 32768 == 0 { f } else { -f };
    }
    let bits = 8 << ((ty - 0x1400) / 2);
    if ty & 1 == 0 {
        let i = ((v << (32 - bits)) as i32 >> (32 - bits)) as f64;
        if integer {
            i
        } else {
            (i / ((1u32 << (bits - 1)) - 1) as f64).max(-1.)
        }
    } else if integer {
        v as f64
    } else {
        v as f64 / (u32::MAX >> (32 - bits)) as f64
    }
}

// Packed components in client order, including their bit positions.
pub(crate) fn fields(ty: u32) -> Option<(usize, &'static [(u32, u32)])> {
    Some(match ty {
        0x8032 => (1, &[(5, 3), (2, 3), (0, 2)]),
        0x8362 => (1, &[(0, 3), (3, 3), (6, 2)]),
        0x8363 => (2, &[(11, 5), (5, 6), (0, 5)]),
        0x8364 => (2, &[(0, 5), (5, 6), (11, 5)]),
        0x8033 => (2, &[(12, 4), (8, 4), (4, 4), (0, 4)]),
        0x8365 => (2, &[(0, 4), (4, 4), (8, 4), (12, 4)]),
        0x8034 => (2, &[(11, 5), (6, 5), (1, 5), (0, 1)]),
        0x8366 => (2, &[(0, 5), (5, 5), (10, 5), (15, 1)]),
        0x8035 => (4, &[(24, 8), (16, 8), (8, 8), (0, 8)]),
        0x8367 => (4, &[(0, 8), (8, 8), (16, 8), (24, 8)]),
        0x8036 => (4, &[(22, 10), (12, 10), (2, 10), (0, 2)]),
        0x8368 => (4, &[(0, 10), (10, 10), (20, 10), (30, 2)]),
        0x8c3b => (4, &[(0, 11), (11, 11), (22, 10)]),
        0x8c3e => (4, &[(0, 9), (9, 9), (18, 9)]),
        _ => return None,
    })
}

unsafe fn pixel(dst: &Layout, format: u32, ty: u32, origin: u32, address: u32) -> Result<[u8; 16], u32> {
    let integer = matches!(format,0x8228|0x8d94..=0x8d96|0x8d98..=0x8d9b);
    let slots: &[usize] = match format {
        0x1903 | 0x8d94 | 0x1909 => &[0],
        0x1904 | 0x8d95 => &[1],
        0x1905 | 0x8d96 => &[2],
        0x1906 => &[3],
        0x190a => &[0, 3],
        0x8227 | 0x8228 => &[0, 1],
        0x1907 | 0x8d98 => &[0, 1, 2],
        0x80e0 | 0x8d9a => &[2, 1, 0],
        0x1908 | 0x8d99 => &[0, 1, 2, 3],
        0x80e1 | 0x8d9b => &[2, 1, 0, 3],
        0x1901 | 0x1902 | 0x84f9 => &[],
        _ => return Err(0x501),
    };
    let packed = fields(ty);
    let width = match ty {
        0x1400 | 0x1401 => 1,
        0x1402 | 0x1403 | 0x140b => 2,
        0x1404..=0x1406 => 4,
        0x84fa | 0x8dad => return Err(0x502),
        _ => packed.ok_or(0x501u32)?.0,
    };
    if slots.is_empty()
        || integer != matches!(dst.kind, Signed | Unsigned)
        || integer && matches!(ty, 0x1406 | 0x140b | 0x8c3b | 0x8c3e)
    {
        return Err(0x502);
    }
    let bytes = if let Some((_, parts)) = packed {
        if slots.len() != parts.len() || slots == [2, 1, 0] {
            return Err(0x502);
        }
        width
    } else {
        width * slots.len()
    };
    let mut raw = [0u8; 16];
    if address == 0 {
        return Ok(raw);
    }
    read_guest(origin, address, bytes as u32, raw.as_mut_ptr() as u32);
    if dst.kind == Float
        && dst.width == width
        && dst.count != 3
        && slots == &[0, 1, 2, 3][..dst.count]
        && matches!(ty, 0x140b | 0x1406)
    {
        return Ok(raw); // Native float storage preserves NaN payloads.
    }
    let mut values = [0., 0., 0., 1.];
    if let Some((_, parts)) = packed {
        let word = u32::from_le_bytes(raw[..4].try_into().unwrap());
        for (i, &(low, bits)) in parts.iter().enumerate() {
            let max = (1 << bits) - 1;
            let v = (word >> low) & max;
            values[slots[i]] = match ty {
                0x8c3b | 0x8c3e => packed_float(word, ty, v, bits),
                _ if integer => v as f64,
                _ => v as f64 / max as f64,
            };
        }
    } else {
        for (i, &slot) in slots.iter().enumerate() {
            let mut field = [0; 4];
            field[..width].copy_from_slice(&raw[i * width..(i + 1) * width]);
            values[slot] = scalar(u32::from_le_bytes(field), ty, integer);
        }
        if matches!(format, 0x1909 | 0x190a) {
            values[1] = values[0];
            values[2] = values[0];
        }
    }
    let width = dst.width;
    let max = u32::MAX >> (32 - width * 8);
    for (i, &v) in values[..dst.count].iter().enumerate() {
        let n = match dst.kind {
            Float if width == 2 => half(v as f32),
            Float => (v as f32).to_bits(),
            Signed => {
                let limit = (max >> 1) as f64;
                v.clamp(-limit - 1., limit) as i32 as u32
            }
            Unsigned => (v as u32).min(max),
            Unorm => (v.clamp(0., 1.) * max as f64 + 0.5) as u32,
        };
        raw[i * width..(i + 1) * width].copy_from_slice(&n.to_le_bytes()[..width]);
    }
    Ok(raw)
}

#[no_mangle]
pub unsafe extern "C" fn clear_buffer(
    s: &mut State,
    target: u32,
    internal: u32,
    start: u32,
    size: u32,
    format: u32,
    ty: u32,
    address: u32,
    whole: bool,
) {
    if s[immediate::ACTIVE] != 0 || s[PLAN] == 0 {
        fail(s, 0x502);
        return;
    }
    let Some(id) = bound(s, target) else {
        return;
    };
    let Some(dst) = layout(internal) else {
        fail(s, 0x500);
        return;
    };
    let e = &*(s[PLAN] as *const Encoder);
    let step = (dst.count * dst.width) as u32;
    let len = if whole { e.logical[id] } else { size };
    if start % step != 0
        || len % step != 0
        || start.checked_add(len).is_none_or(|v| v > e.logical[id])
    {
        fail(s, 0x501);
        return;
    }
    if e.stores[id].exclusive() {
        fail(s, 0x502);
        return;
    }
    let value = match pixel(&dst, format, ty, s[FAR], address) {
        Ok(bytes) => bytes,
        Err(code) => {
            fail(s, code);
            return;
        }
    };
    mapped::refresh_all(s);
    if len == 0 {
        return;
    }
    before_update(s, id);
    let e = &mut *(s[PLAN] as *mut Encoder);
    if e.given(id, [0; 2], 0) { return; }
    let end = (start + len + 3) & !3;
    let Some(at) = materialize(e, id, end, u32::MAX) else {
        fail(s, 0x505);
        return;
    };
    let to = (at + start) as *mut u8;
    if address == 0 || step == 1 {
        core::ptr::write_bytes(to, value[0], len as usize);
    } else {
        core::ptr::copy_nonoverlapping(value.as_ptr(), to, step as usize);
        let mut done = step;
        while done < len {
            let n = done.min(len - done);
            core::ptr::copy_nonoverlapping(to, to.add(done as usize), n as usize);
            done += n;
        }
    }
    dirty(e, id as u32, start & !3, end);
    mapped::mirror_write(&e.stores[id], start, start + len);
}

#[no_mangle]
pub unsafe extern "C" fn memory_barrier(s: &mut State, bits: u32, region: bool) {
    let allowed = if region { 0x2c2c } else { 0xffff };
    if s[immediate::ACTIVE] != 0 || s[PLAN] == 0 {
        fail(s, 0x502);
    } else if bits != u32::MAX && bits & !allowed != 0 {
        fail(s, 0x501);
    } else if bits != 0 {
        // A queue boundary orders submitted work. Mapped CPU writes are
        // sampled on the next access, even if they preceded this barrier.
        drain(s);
        emit(45, core::ptr::null(), 0, 0);
    }
}
