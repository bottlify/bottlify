/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Capture guest arrays at draw time. Never keep a guest pointer in the GPU list.
//! The transient vertex stream is shared with immediate mode and uploaded at submit.
use super::*;

// Native bindings support aligned float vectors and four normalised bytes.
// A buffer source is read from the Rust store, never through a guest pointer.
pub(super) fn needs_stage(s: &State, at: usize) -> bool {
    let size = s[at + 3];
    let native = match s[at + 4] {
        0x1406 => (1..=4).contains(&size),
        0x1401 => size == 4 && s[at + 5] != 0,
        _ => false,
    };
    // A native zero-stride stream fetches the same element on every vertex.
    let stride = s[at + 2];
    let bytes = if s[at + 4] == 0x1401 { 4 } else { size * 4 };
    s[at] == 0
        || !native
        || (s[at + 1] | stride) & 3 != 0
        || stride > 2048
        || (stride != 0 && stride < bytes)
}
pub(super) fn enabled(s: &State) -> bool {
    let generic = if glsl::running(s) || s[FLAGS] & VERT != 0 {
        s[GENERIC_MASK]
    } else {
        0
    };
    let mut mask = s[VERTEX_MASK] | generic;
    while mask != 0 {
        let i = mask.trailing_zeros() as usize;
        if needs_stage(s, ARRAYS + 8 * i) {
            return true;
        }
        mask &= mask - 1;
    }
    false
}

pub(super) fn width(ty: u32) -> u32 {
    match ty {
        0x1400 | 0x1401 => 1,
        0x1402 | 0x1403 | 0x140b => 2,
        0x1404..=0x1406 | 0x140c | 0x8368 | 0x8d9f => 4,
        0x140a => 8,
        _ => 0,
    }
}

fn packed(ty: u32) -> bool {
    matches!(ty, 0x8368 | 0x8d9f)
}

pub(super) fn span(size: u32, ty: u32) -> u32 {
    if packed(ty) {
        4
    } else {
        size.saturating_mul(width(ty))
    }
}

pub(super) fn pointer(
    s: &mut State,
    slot: usize,
    size: u32,
    ty: u32,
    stride: u32,
    at: u32,
) -> bool {
    let extra = match slot {
        2 => ty == 0x1400,
        3 => matches!(ty, 0x1400..=0x1405),
        _ => false,
    };
    if !extra && !packed(ty) && !matches!(ty, 0x1402 | 0x1404 | 0x1406 | 0x140a | 0x140b) {
        return fail(s, 0x500);
    }
    let min = match slot {
        0 => 2,
        2 | 3 => 3,
        _ => 1,
    };
    if (stride as i32) < 0 || !(min..=4).contains(&size) {
        return fail(s, 0x501);
    }
    if packed(ty) && size != 4 && slot != 2 {
        return fail(s, 0x502);
    }
    array(s, slot, size, ty, stride, at, matches!(slot, 2 | 3) as u32);
    true
}

unsafe fn unpack(src: u32, index: u32, ty: u32, norm: bool) -> f64 {
    unpack_word((src as *const u32).read_unaligned(), index, ty, norm)
}

fn unpack_word(word: u32, index: u32, ty: u32, norm: bool) -> f64 {
    let bits = if index == 3 { 2 } else { 10 };
    let limit = (1 << bits) - 1;
    let raw = (word >> (10 * index)) & limit;
    let signed = ty == 0x8d9f;
    let value = if signed {
        (((raw << (32 - bits)) as i32) >> (32 - bits)) as f64
    } else {
        raw as f64
    };
    if !norm {
        value
    } else if signed {
        (2. * value + 1.) / limit as f64
    } else {
        value / limit as f64
    }
}

#[no_mangle]
pub unsafe extern "C" fn packed_attribute(
    s: &mut State,
    kind: u32,
    index: usize,
    ty: u32,
    norm: bool,
    n: u32,
    word: u32,
) {
    if listed::keep_words(s, Listed::Packed, &[kind, index as u32, ty, norm as u32, n, word]) { return; }
    if !packed(ty) {
        fail(
            s,
            if s[immediate::ACTIVE] != 0 {
                0x502
            } else {
                0x500
            },
        );
        return;
    }
    let mut values = [0., 0., 0., 1.];
    for i in 0..n.min(4) {
        values[i as usize] = unpack_word(word, i, ty, norm);
    }
    let at = match kind {
        0 => return vao::set_attrib(s, index, values[0], values[1], values[2], values[3]),
        1 => {
            if !immediate::vertex(s, &values.map(|v| (v as f32).to_bits()), 4) {
                fail(s, 0x505);
            }
            return;
        }
        2 if (0x84c0..0x84d0).contains(&index) => CURRENT_UV + 4 * (index - 0x84c0),
        3 => CURRENT_NORMAL,
        4 => COLOR,
        5 => SECONDARY,
        _ => {
            fail(s, 0x500);
            return;
        }
    };
    for i in 0..if kind == 3 || kind == 5 { 3 } else { 4 } {
        attribute(s, at, i, values[i]);
    }
}

unsafe fn scalar(p: *const u8, ty: u32, norm: bool) -> f32 {
    let (x, m) = match ty {
        0x1400 => (*p as i8 as f32, 127.),
        0x1401 => (*p as f32, 255.),
        0x1402 => (p.cast::<i16>().read_unaligned() as f32, 32767.),
        0x1403 => (p.cast::<u16>().read_unaligned() as f32, 65535.),
        0x1404 => (p.cast::<i32>().read_unaligned() as f32, 2147483647.),
        0x1405 => (p.cast::<u32>().read_unaligned() as f32, 4294967295.),
        0x140b => {
            let h = p.cast::<u16>().read_unaligned() as u32;
            let sign = (h & 0x8000) << 16;
            let exp = (h >> 10) & 31;
            let frac = h & 1023;
            let bits = match exp {
                0 => ((frac as f32) * (1. / 16777216.)).to_bits(),
                31 => 0x7f800000 | (frac << 13),
                _ => ((exp + 112) << 23) | (frac << 13),
            };
            return f32::from_bits(sign | bits);
        }
        0x140c => return p.cast::<i32>().read_unaligned() as f32 / 65536.,
        0x140a => return p.cast::<f64>().read_unaligned() as f32,
        _ => return p.cast::<f32>().read_unaligned(),
    };
    if norm {
        (x / m).max(-1.)
    } else {
        x
    }
}

/// Where array `i`'s record is, and the origin of a pointer set with it.
pub(super) fn record(i: usize) -> (usize, usize) {
    (ARRAYS + 8 * i, ARRAYS + 128 + 8 * i + 7)
}

// The rows of client array `i`, whose binding has the origin of its pointer.
pub(super) unsafe fn snapshot(s: &State, i: usize, from: u32, bytes: u32, to: u32) {
    let binding = s[ARRAYS + 128 + 8 * i + 4] as usize;
    let origin = s[ARRAYS + 128 + 8 * binding + 7];
    if origin == 0 {
        let table = s[CARRIED + 1] as *const u32;
        let mut data = s[CARRIED + 2];
        for k in 0..s[CARRIED] as usize {
            let (at, length) = (*table.add(2 * k), *table.add(2 * k + 1));
            let into = from.wrapping_sub(at);
            if into as u64 + bytes as u64 <= length as u64 {
                core::ptr::copy_nonoverlapping((data + into) as *const u8, to as *mut u8,
                    bytes as usize);
                return;
            }
            data += (length + 3) & !3;
        }
    }
    read_guest(origin, from, bytes, to);
}

/// Where the context that draws is another thread's: what its draw reads of the program's memory is
/// lent to it, of each enabled array the rows from `lo` to `hi`, or of its instances. Arrays that
/// lie in one vertex are one range.
pub(super) unsafe fn lend(s: &State, lo: u32, hi: u32) {
    // Between glBegin and glEnd, and where a record brings them, no array is read.
    if s[immediate::ACTIVE] != 0 || s[CARRIED] != 0 {
        return;
    }
    let generic = if glsl::running(s) || s[FLAGS] & VERT != 0 { s[GENERIC_MASK] } else { 0 };
    // Of each: where its first row begins and ends, the step, the divisor and the origin.
    let of = |i: usize| {
        let a = &s[ARRAYS + 8 * i..ARRAYS + 8 * i + 8];
        let origin = s[ARRAYS + 128 + 8 * s[ARRAYS + 128 + 8 * i + 4] as usize + 7];
        (a[1] as u64, a[1] as u64 + span(a[3], a[4]) as u64, [a[2], a[7], origin])
    };
    let mut left = (0..16).filter(|&i| (s[VERTEX_MASK] | generic) >> i & 1 != 0
        && s[ARRAYS + 8 * i] == 0).fold(0u32, |bits, i| bits | 1 << i);
    while left != 0 {
        let (mut at, mut end, how) = of(left.trailing_zeros() as usize);
        left &= left - 1;
        for i in 0..16 {
            if left >> i & 1 == 0 { continue; }
            let (from, to, same) = of(i);
            if same == how && end.max(to) - at.min(from) <= how[0] as u64 {
                (at, end) = (at.min(from), end.max(to));
                left &= !(1 << i);
            }
        }
        let [step, divisor, origin] = how;
        let (from, to) = match divisor {
            0 => (lo, hi),
            d => (s[instances::IDS + 2], s[instances::IDS + 2] + s[instances::COUNT] / d),
        };
        at += from as u64 * step as u64;
        end += to as u64 * step as u64;
        if end <= u32::MAX as u64 { emit(67, [at as u32, origin].as_ptr(), (end - at) as u32, 0); }
    }
}

/// A draw by indices lends them by their range, which the one that draws keeps as this side does,
/// and the rows they name.
pub(super) unsafe fn lend_elements(s: &mut State, p: &[u32], mode: u32, width: u32, taken: &mut bool)
    -> bool {
    let (count, bytes) = (p[1], p[1] * width);
    // A ring's draw reads no array of the program's, by what its routine saw.
    if mode < LENT || !enabled_of_program(s) { return true; }
    let here = s[ELEMENT] == 0;
    let list = if here {
        *taken = true;
        emit(38, core::ptr::null(), bytes, 0)
    } else {
        buffer::read_current(s, s[ELEMENT] as usize, p[3], bytes)
    };
    if list == 0 { return false; }
    if here {
        kept_ranges::left(s, p, bytes, mode);
        read_guest(s[FAR], p[3], bytes, list);
    }
    let marker = match s[instances::RESTART] {
        0 => None,
        on if on & 2 != 0 => Some(u32::MAX >> (32 - 8 * width)),
        _ => Some(s[instances::MARKER]),
    };
    let (mut lo, mut hi) = (i64::MAX, i64::MIN);
    for k in 0..count {
        let at = list + k * width;
        let v = match width {
            1 => *(at as *const u8) as u32,
            2 => (at as *const u16).read_unaligned() as u32,
            _ => (at as *const u32).read_unaligned(),
        };
        if Some(v) != marker {
            lo = lo.min(v as i64);
            hi = hi.max(v as i64);
        }
    }
    if here { emit(39, core::ptr::null(), list, 0); }
    let base = s[instances::IDS + 1] as i32 as i64;
    if lo <= hi && lo + base >= 0 && hi + base <= u32::MAX as i64 {
        lend(s, (lo + base) as u32, (hi + base) as u32);
    }
    true
}

fn enabled_of_program(s: &State) -> bool {
    (0..16).any(|i| (s[VERTEX_MASK] | s[GENERIC_MASK]) >> i & 1 != 0 && s[ARRAYS + 8 * i] == 0)
}

// Rebase indices in WASM for WebKit index validation. Keep shared
// resident indices immutable, including when a second draw changes its arrays.
pub(super) unsafe fn stage(s: &mut State, first: &mut u32, count: u32, source: u32) -> Option<()> {
    let mut fields = 0;
    let mut only = 0;
    for i in 0..16 {
        let at = ATTR + i * 8;
        if s[at + 3] != 0 && needs_stage(s, at) {
            fields += 1;
            only = at;
        }
    }
    if fields == 0 {
        return Some(());
    }
    let (lo, hi, bias) = match source {
        NON_INDEXED => {
            let lo = *first;
            *first = 0;
            (lo, lo.checked_add(count - 1)?, 0)
        }
        0 => {
            if first.checked_add(count)? > s[FIRST] {
                return None;
            }
            let ptr = (s[INDICES] as *const u32).add(*first as usize);
            let mut lo = u32::MAX;
            let mut hi = 0;
            for &i in core::slice::from_raw_parts(ptr, count as usize) {
                lo = lo.min(i);
                hi = hi.max(i);
            }

            (lo, hi, lo)
        }
        // Element buffers with client attributes were already expanded.
        _ => return None,
    };
    s[instances::IDS] = lo;
    let rows = (hi - lo).checked_add(1)?;
    let tight = fields == 1
        && s[only] == 0
        && s[only + 4] == 0x1406
        && (2..=4).contains(&s[only + 3])
        && s[only + 2] == 4 * s[only + 3];
    let pitch = if tight { s[only + 2] } else { fields * 16 };
    let bytes = rows.checked_mul(pitch)?;

    for i in 0..16 {
        let at = ATTR + i * 8;
        if s[at + 3] == 0 || s[instances::MASK] & (1 << i) != 0 {
            continue;
        }
        let stride = s[at + 2];
        let base = s[at + 1];
        s[at + 1] = base.checked_add(lo.checked_mul(stride)?)?;
        if !needs_stage(s, at) {
            continue;
        }
        let size = s[at + 3];
        let unit = width(s[at + 4]);
        if (base == 0 && s[at] == 0) || unit == 0 || size > 4 {
            return None;
        }
        base.checked_add(hi.checked_mul(stride)?)?
            .checked_add(span(size, s[at + 4]) - 1)?;
    }
    let bound = bytes.checked_add(if tight { 0 } else { WINDOW })?;
    let (start, addr) = immediate::space(s, bound)?;
    let scratch = addr + bytes;
    let mut offset = 0;
    for i in 0..16 {
        let at = ATTR + i * 8;
        if !needs_stage(s, at) || s[at + 3] == 0 {
            continue;
        }
        let base = s[at + 1];
        let size = s[at + 3];
        if tight {
            snapshot(s, i, base, bytes, addr);
        } else {
            convert(s, at, addr + offset, scratch, pitch, rows, 1)?;
        }
        s[at..at + 6].copy_from_slice(&[
            immediate::NAME,
            start + offset,
            pitch,
            if tight { size } else { 4 },
            0x1406,
            0,
        ]);
        offset += 16;
    }
    immediate::publish(s, start + bytes);
    if bias != 0 {
        // A wrap submits and invalidates the resident cache. The old bytes
        // are still present, so the overlapping case needs memmove semantics.
        reserve(s, count)?;
        let ptr = s[INDICES] as *mut u32;
        let dst = ptr.add(s[FIRST] as usize);
        core::ptr::copy(ptr.add(*first as usize), dst, count as usize);
        for i in core::slice::from_raw_parts_mut(dst, count as usize) {
            *i -= bias;
        }
        *first = s[FIRST];
        s[FIRST] += count;
    }
    Some(())
}

// glArrayElement changes the conventional current values before emitting an
// immediate vertex. Keep the compatibility conversions in double precision
// for glGetDoublev. The staged draw path only needs a float for the GPU.
unsafe fn component(p: *const u8, ty: u32, norm: bool) -> f64 {
    let (value, limit, signed) = match ty {
        0x1400 => (*p as i8 as f64, 255., true),
        0x1401 => (*p as f64, 255., false),
        0x1402 => (p.cast::<i16>().read_unaligned() as f64, 65535., true),
        0x1403 => (p.cast::<u16>().read_unaligned() as f64, 65535., false),
        0x1404 => (p.cast::<i32>().read_unaligned() as f64, 4294967295., true),
        0x1405 => (p.cast::<u32>().read_unaligned() as f64, 4294967295., false),
        0x140c => return p.cast::<i32>().read_unaligned() as f64 / 65536.,
        0x140a => return p.cast::<f64>().read_unaligned(),
        _ => return scalar(p, ty, false) as f64,
    };
    if !norm {
        value
    } else if signed {
        (2. * value + 1.) / limit
    } else {
        value / limit
    }
}

pub(super) type Fields = [[f64; 4]; 16];

pub(super) unsafe fn gather(
    s: &mut State, index: u32, mask: u32, divided: bool, values: &mut Fields,
) -> Result<(), u32> {
    let mut fields = mask;
    let mut scratch = [0u64; 4];
    while fields != 0 {
        let i = fields.trailing_zeros() as usize;
        fields &= fields - 1;
        let at = ARRAYS + 8 * i;
        let ty = s[at + 4];
        let unit = width(ty);
        let size = s[at + 3];
        if unit == 0 || !(1..=4).contains(&size) {
            return Err(0x502);
        }
        let row = if divided && s[at + 7] != 0 { 0 } else { index };
        let Some(base) = row
            .checked_mul(s[at + 2])
            .and_then(|v| v.checked_add(s[at + 1]))
        else {
            return Err(0x501);
        };
        let n = span(size, ty);
        if base.checked_add(n - 1).is_none() {
            return Err(0x501);
        }
        let src = if s[at] == 0 {
            let ptr = scratch.as_mut_ptr() as u32;
            snapshot(s, i, base, n, ptr);
            ptr
        } else {
            let ptr = buffer::read_element(s, s[at] as usize, base, n);
            if ptr == 0 {
                return Err(0x502);
            }
            ptr
        };
        for j in 0..size {
            values[i][j as usize] = if packed(ty) {
                unpack(src, j, ty, s[at + 5] != 0)
            } else {
                component((src + j * unit) as *const u8, ty, s[at + 5] != 0)
            };
        }
    }
    Ok(())
}

pub(super) unsafe fn element(s: &mut State, index: u32) -> bool {
    if (index as i32) < 0 {
        return fail(s, 0x501);
    }
    let mask = s[VERTEX_MASK];
    let mut values = [[0., 0., 0., 1.]; 16];
    if let Err(code) = gather(s, index, mask, false, &mut values) {
        return fail(s, code);
    }
    emit_element(s, mask, &values)
}

pub(super) unsafe fn emit_element(s: &mut State, mask: u32, values: &Fields) -> bool {
    let mut fields = mask & !1;
    while fields != 0 {
        let i = fields.trailing_zeros() as usize;
        fields &= fields - 1;
        let at = match i {
            2 => CURRENT_NORMAL,
            3 => COLOR,
            4 => SECONDARY,
            5 => {
                let b = values[i][0].to_bits();
                fog::set(s, 1023, &[b as u32, (b >> 32) as u32]);
                continue;
            }
            8..=15 => CURRENT_UV + 4 * (i - 8),
            _ => return false,
        };
        for j in 0..if i == 2 { 3 } else { 4 } {
            attribute(s, at, j, values[i][j]);
        }
    }
    mask & 1 == 0 || immediate::vertex(s, &values[0].map(|v| (v as f32).to_bits()), 4)
}

// T, C, N and V appear in that order. Byte colours occupy a single word.
pub(super) fn interleaved(s: &mut State, format: u32, stride: u32, base: u32) -> bool {
    let (tex, col, normal, pos) = match format {
        0x2a20 => (0, 0, false, 2),
        0x2a21 => (0, 0, false, 3),
        0x2a22 => (0, 1, false, 2),
        0x2a23 => (0, 1, false, 3),
        0x2a24 => (0, 3, false, 3),
        0x2a25 => (0, 0, true, 3),
        0x2a26 => (0, 4, true, 3),
        0x2a27 => (2, 0, false, 3),
        0x2a28 => (4, 0, false, 4),
        0x2a29 => (2, 1, false, 3),
        0x2a2a => (2, 3, false, 3),
        0x2a2b => (2, 0, true, 3),
        0x2a2c => (2, 4, true, 3),
        0x2a2d => (4, 4, true, 4),
        _ => return fail(s, 0x500),
    };
    if (stride as i32) < 0 {
        return fail(s, 0x501);
    }
    let color_at = tex * 4;
    let normal_at = color_at + 4 * col;
    let position_at = normal_at + 12 * normal as u32;
    let stride = if stride == 0 {
        position_at + 4 * pos
    } else {
        stride
    };
    let unit = 8 + s[CLIENT] as usize;
    s[vao::EXTRA] = 0;
    s[VERTEX_MASK] &= !(0x3c | (1 << unit));
    if tex != 0 {
        array(s, unit, tex, 0x1406, stride, base, 0);
        s[VERTEX_MASK] |= 1 << unit;
    }
    if col != 0 {
        let (size, ty) = if col == 1 { (4, 0x1401) } else { (col, 0x1406) };
        array(s, 3, size, ty, stride, base.wrapping_add(color_at), 1);
        s[VERTEX_MASK] |= 1 << 3;
    }
    if normal {
        array(s, 2, 3, 0x1406, stride, base.wrapping_add(normal_at), 1);
        s[VERTEX_MASK] |= 1 << 2;
    }
    array(s, 0, pos, 0x1406, stride, base.wrapping_add(position_at), 0);
    s[VERTEX_MASK] |= 1;
    true
}

pub(super) fn query(s: &State, key: u32) -> Option<i32> {
    let tex = 8 + s[CLIENT] as usize;
    let (slot, field) = match key {
        0x807a..=0x807c => (0, [3, 4, 6][(key - 0x807a) as usize]),
        0x807e..=0x807f => (2, if key == 0x807e { 4 } else { 6 }),
        0x8081..=0x8083 => (3, [3, 4, 6][(key - 0x8081) as usize]),
        0x8088..=0x808a => (tex, [3, 4, 6][(key - 0x8088) as usize]),
        0x8896 => (0, 0),
        0x8897 => (2, 0),
        0x8898 => (3, 0),
        0x889a => (tex, 0),
        _ => return None,
    };
    let value = s[ARRAYS + 8 * slot + field];
    Some(match (field, value) {
        (3, 0) => 4,
        (4, 0) => 0x1406,
        _ => value as i32,
    })
}

const WINDOW: u32 = 65536;

// Convert each distinct source element once. A divisor repeats converted
// elements in the destination stream without rereading guest memory.
unsafe fn convert(
    s: &mut State,
    at: usize,
    out: u32,
    scratch: u32,
    pitch: u32,
    rows: u32,
    divisor: u32,
) -> Option<()> {
    let base = s[at + 1];
    let stride = s[at + 2];
    let size = s[at + 3];
    let ty = s[at + 4];
    let norm = s[at + 5] != 0;
    let unit = width(ty);
    let span = span(size, ty);
    if (s[at] == 0 && base == 0) || unit == 0 || !(1..=4).contains(&size) {
        return None;
    }
    let sources = (rows - 1) / divisor + 1;
    let bytes = (sources - 1).checked_mul(stride)?.checked_add(span)?;
    base.checked_add(bytes - 1)?;
    let block = if stride == 0 {
        sources
    } else {
        1 + (WINDOW - span) / stride
    };
    let resident = if s[at] != 0 {
        if buffer::only_on_device(s, s[at] as usize) {
            glsl::lose("an array of a type converted here, in a buffer a shader wrote: what it held before is drawn");
        }
        let p = buffer::read_store(s, s[at] as usize, base, bytes);
        if p == 0 {
            return None;
        }
        p
    } else {
        0
    };
    let mut row = 0;
    while row < sources {
        let n = block.min(sources - row);
        let src = if resident == 0 {
            snapshot(s, (at - ATTR) / 8, base + row * stride, (n - 1) * stride + span, scratch);
            scratch
        } else {
            resident + row * stride
        };
        for k in 0..n {
            let first = (row + k) * divisor;
            let p = src + k * stride;
            let mut value = [0f32, 0., 0., 1.];
            for j in 0..size {
                value[j as usize] = if packed(ty) {
                    unpack(p, j, ty, norm) as f32
                } else {
                    scalar((p + j * unit) as *const u8, ty, norm)
                };
            }
            for r in first..first + divisor.min(rows - first) {
                ((out + r * pitch) as *mut [f32; 4]).write(value);
            }
        }
        row += n;
    }
    Some(())
}

// A GL binding with rate d reads baseInstance + floor(instance/d).
// Fetch aligned unit-rate buffers directly. Only the other fields need
// conversion, packed together into one stream for the whole draw.
pub(super) unsafe fn instance_inputs(s: &mut State) -> Option<()> {
    let rows = s[instances::COUNT] + 1;
    let mut mask = s[instances::MASK];
    let mut staged = 0u32;
    let mut varying = 0u32;
    while mask != 0 {
        let i = mask.trailing_zeros() as usize;
        mask &= mask - 1;
        let a = ATTR + i * 8;
        let d = s[ARRAYS + i * 8 + 7];
        let first = s[instances::IDS + 2].checked_add(s[instances::ORDINAL] / d)?;
        s[a + 1] = s[a + 1].checked_add(first.checked_mul(s[a + 2])?)?;
        if rows <= d {
            s[a + 2] = 0;
        }
        if needs_stage(s, a) || (d > 1 && s[a + 2] != 0) {
            staged |= 1 << i;
            if s[a + 2] != 0 {
                varying |= 1 << i;
            }
        }
    }
    if staged != 0 {
        // A divisor at least as large as this draw reads one value. Keep
        // such fields in a separate zero-stride prefix, even for client data.
        let constants = (staged & !varying).count_ones() * 16;
        let pitch = varying.count_ones() * 16;
        let bytes = rows.checked_mul(pitch)?.checked_add(constants)?;
        let (start, addr) = immediate::space(s, bytes.checked_add(WINDOW)?)?;
        let mut fixed = 0;
        let mut dynamic = constants;
        while staged != 0 {
            let i = staged.trailing_zeros() as usize;
            staged &= staged - 1;
            let a = ATTR + i * 8;
            let (offset, step, n) = if varying & (1 << i) == 0 {
                fixed += 16;
                (fixed - 16, 0, 1)
            } else {
                dynamic += 16;
                (dynamic - 16, pitch, rows)
            };
            let divisor = s[ARRAYS + i * 8 + 7];
            convert(s, a, addr + offset, addr + bytes, step, n, divisor)?;
            s[a..a + 6].copy_from_slice(&[immediate::NAME, start + offset, step, 4, 0x1406, 0]);
        }
        immediate::publish(s, start + bytes);
    }
    if rows == 1 {
        s[instances::MASK] = 0;
    }
    Some(())
}
