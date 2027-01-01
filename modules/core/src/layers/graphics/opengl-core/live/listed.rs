/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What a display list keeps of calls that are no records: a call's own words and bytes, done
//! again by the function they were given to, and a draw with its arrays as they were.
use super::*;

/// A list's entries of this file, past the numbers of any record.
pub const CALL: u32 = 1101;
pub const DRAW: u32 = 1102;

#[derive(Clone, Copy, PartialEq)]
#[repr(u32)]
pub enum Listed {
    DrawBuffers, ClearBuffer, Uniform, Subroutines, Feedback, Attribute, Packed, RestartIndex,
    PixelZoom, PixelTransfer, PixelMap, Stipple, Bitmap, CopyPixels, DrawPixels,
    Blocks, TextureParameter,
}
use Listed::*;
const ALL: [Listed; 17] = [
    DrawBuffers, ClearBuffer, Uniform, Subroutines, Feedback, Attribute, Packed, RestartIndex,
    PixelZoom, PixelTransfer, PixelMap, Stipple, Bitmap, CopyPixels, DrawPixels,
    Blocks, TextureParameter,
];

/// A double as two words of a call.
pub fn halves(v: f64) -> [u32; 2] {
    let bits = v.to_bits();
    [bits as u32, (bits >> 32) as u32]
}

/// Keeps a call in the list being made: whether that is all there is to do. What it has wrong it
/// is refused for when the list is called.
pub unsafe fn keep(s: &mut State, call: Listed, head: &[u32], data: *const u8, bytes: usize) -> bool {
    if s[lists::INDEX] == 0 || lists::playing(s) { return false; }
    // Refused between glBegin and glEnd, where only the current values may be given.
    if s[immediate::ACTIVE] != 0 && !matches!(call, Attribute | Packed) { return false; }
    let Some(payload) = lists::packet(s, CALL, call as u32, head.len() + bytes.div_ceil(4)) else {
        fail(s, 0x505);
        return true;
    };
    payload[..head.len()].copy_from_slice(head);
    core::ptr::copy_nonoverlapping(data, payload[head.len()..].as_mut_ptr().cast(), bytes);
    s[lists::MODE] == 0x1300
}

/// `keep` of a call that is words alone.
pub unsafe fn keep_words(s: &mut State, call: Listed, words: &[u32]) -> bool {
    keep(s, call, words, core::ptr::null(), 0)
}

/// A kept call, done.
pub unsafe fn again(s: &mut State, call: u32, p: &[u32]) -> bool {
    let n = |at: usize| matrix::double(&p[at..], 0);
    match ALL[call as usize] {
        DrawBuffers => framebuffer::draw_buffers(s, p.as_ptr(), p.len()),
        ClearBuffer => framebuffer::clear_output(s, p[0], p[1], p[2], n(3), n(5), n(7), n(9)),
        Uniform => glsl::glsl_write(s, false, 0, p[0] as i32, p[1] as i32, p[2] as u8, p[3] as u8,
            p[4] as u8, p[5] != 0, p[6..].as_ptr(), p.len() - 6),
        Subroutines => glsl::glsl_choose_subroutines(s, p[0], p[1..].as_ptr(), p.len() - 1),
        Feedback => return buffer::draw_feedback(s, p[0], p[1] as usize, p[2], p[3] as i32),
        Attribute => vao::set_attrib(s, p[0] as usize, n(1), n(3), n(5), n(7)),
        Packed => client::packed_attribute(s, p[0], p[1] as usize, p[2], p[3] != 0, p[4], p[5]),
        RestartIndex => instances::restart_index(s, p[0]),
        PixelZoom => buffer::pixels::pixel_zoom(s, n(0), n(2)),
        PixelTransfer => if buffer::pixels::pixel_transfer(s, p[0], n(1)) {
            glsl::lose("a pixel transfer of indices, stencil or depth in a display list is applied to nothing");
        },
        PixelMap => buffer::pixels::pixel_map(s, p[0], p[1] as usize, p[2..].as_ptr() as u32, 0x140a),
        Stipple => buffer::pixels::stipple_words(s, p.as_ptr()),
        Bitmap => if raster::bitmap_move(s, p[0] as i32, p[1] as i32, n(2), n(4)) {
            glsl::lose("glBitmap in a display list advances the raster position without drawing glyphs");
        },
        CopyPixels => match buffer::pixels::copy_pixels(s, p[0] as i32, p[1] as i32, p[2] as i32,
            p[3] as i32, p[4]) {
            0 => return false,
            2 => glsl::lose("glCopyPixels of depth or stencil in a display list copied nothing"),
            _ => (),
        },
        TextureParameter => return texture::set_texture_parameter(s, p[0], p[1], false, p[2] != 0,
            p[3] as usize, n(4), n(6), n(8), n(10)),
        Blocks => {
            s[framebuffer::IMAGE_HERE] = 1;
            let data = if p.len() > 12 { p[12..].as_ptr() as u32 } else { 0 };
            texture::compressed_volume(s, p[0], p[1], p[2], p[3], p[4], p[5], p[6], data, p[7] != 0,
                p[8], p[9], p[10], p[11] != 0);
            s[framebuffer::IMAGE_HERE] = 0;
        },
        DrawPixels => match buffer::pixels::draw_pixels(s, p[0] as i32, p[1] as i32, p[2],
            p[4..].as_ptr().cast(), p[3] as usize) {
            0 => return false,
            2 => glsl::lose("glDrawPixels of indices or depth in a display list drew nothing"),
            _ => (),
        },
    }
    true
}

/// How a draw's instances are counted and what its vertices begin from.
#[derive(Clone, Copy)]
pub struct Instances {
    pub count: u32,
    pub base: i32,
    pub start: u32,
}
pub const ONE: Instances = Instances { count: 1, base: 0, start: 0 };

/// Whether the arrays are a shader's own: of types, numbers or places that the vertices a list
/// assembles for fixed functions have no room for.
pub fn own_arrays(s: &State) -> bool {
    glsl::running(s) || s[GENERIC_MASK] != 0 || s[VERTEX_MASK] & 1 == 0
        || (0..16).any(|i| s[VERTEX_MASK] & (1 << i) != 0 && s[ARRAYS + 128 + 8 * i + 6] != 0)
}

const HEAD: usize = 11;
/// Of each array: its record, its binding's, and the bytes kept of it.
const ROW: usize = 17;
/// Of each array at a replay, where it was and how long: as a record's carried arrays are told.
const RUN: usize = 2;
/// The index that ends a primitive, in the indices kept.
const ENDED: u32 = u32::MAX;

struct Strip {
    array: usize,
    first: u32,
    rows: u32,
    span: u32,
    step: u32,
    at: u32,
}

/// Keeps a draw with the rows of its arrays that it reads. `index` is asked for the indices, none
/// for a draw by a range from `first`; `marker` ends a primitive.
pub unsafe fn draw(
    s: &mut State, primitive: u32, first: u32, count: u32, index: Option<&dyn Fn(u32) -> u32>,
    marker: Option<u32>, how: Instances,
) -> Result<(), u32> {
    let (mut lo, mut hi) = (first as i64, first as i64 + count as i64 - 1);
    if let Some(index) = index {
        (lo, hi) = (i64::MAX, i64::MIN);
        for v in (0..count).map(index).filter(|&v| Some(v) != marker) {
            lo = lo.min(v as i64 + how.base as i64);
            hi = hi.max(v as i64 + how.base as i64);
        }
        if lo > hi { return Ok(()); }
    }
    if lo < 0 || hi >= u32::MAX as i64 { return Err(0x501); }
    let mask = s[VERTEX_MASK] | s[GENERIC_MASK];
    let mut strips: [Option<Strip>; 16] = [const { None }; 16];
    // Each array stands apart where the replay looks for it, its rows with no room between.
    let (mut place, mut bytes) = (16u64, 0u64);
    for i in (0..16).filter(|i| mask & (1 << i) != 0) {
        let a = &s[ARRAYS + 8 * i..ARRAYS + 8 * i + 8];
        let span = client::span(a[3], a[4]);
        if span == 0 || !(1..=4).contains(&a[3]) { return Err(0x502); }
        let (from, rows) = match a[7] {
            0 => (lo as u32, (hi - lo) as u32 + 1),
            d => (how.start, (how.count - 1) / d + 1),
        };
        // An array of no stride is one row, whichever is asked for.
        let (from, rows, step) = if a[2] == 0 { (0, 1, 0) } else { (from, rows, (span + 3) & !3) };
        strips[i] = Some(Strip { array: i, first: from, rows, span, step, at: place as u32 });
        place += (from as u64 + rows as u64) * step.max(span) as u64 + 16;
        place = (place + 3) & !3;
        bytes += rows as u64 * ((span as u64 + 3) & !3);
    }
    if place > u32::MAX as u64 || bytes > 1 << 30 { return Err(0x505); }
    let rows = mask.count_ones() as usize;
    // With the words of a record of glDrawElements before them.
    let indices = if index.is_some() { 4 + count as usize } else { 0 };
    let words = HEAD + rows * (ROW + RUN) + indices + bytes as usize / 4;
    let payload = lists::packet(s, DRAW, primitive, words).ok_or(0x505u32)? as *mut [u32];
    let payload = &mut *payload;
    let (head, rest) = payload.split_at_mut(HEAD);
    head.copy_from_slice(&[index.is_some() as u32, first, count, how.count, how.base as u32,
        how.start, s[instances::IDS + 3], s[VERTEX_MASK], s[GENERIC_MASK], marker.is_some() as u32,
        rows as u32]);
    let (table, rest) = rest.split_at_mut(rows * ROW);
    let (runs, rest) = rest.split_at_mut(rows * RUN);
    let (list, data) = rest.split_at_mut(indices);
    if let Some(index) = index {
        list[..4].copy_from_slice(&[primitive, count, 0x1405, 0]);
        for (k, to) in list[4..].iter_mut().enumerate() {
            let v = index(k as u32);
            *to = if Some(v) == marker { ENDED } else { v };
        }
    }
    let mut to = data.as_mut_ptr() as u32;
    for ((strip, row), run) in strips.iter().flatten().zip(table.chunks_exact_mut(ROW))
        .zip(runs.chunks_exact_mut(RUN)) {
        let i = strip.array;
        let at = ARRAYS + 8 * i;
        let (name, offset, stride) = (s[at], s[at + 1], s[at + 2]);
        row[..8].copy_from_slice(&s[at..at + 8]);
        row[8..16].copy_from_slice(&s[at + 128..at + 136]);
        row[..3].copy_from_slice(&[0, strip.at, strip.step]);
        row[8..11].copy_from_slice(&[0, strip.at, strip.step]);
        // Its own binding, of the program's memory.
        row[12] = i as u32;
        row[13] = 0;
        row[15] = 0;
        row[16] = i as u32;
        let room = (strip.span + 3) & !3;
        run.copy_from_slice(&[strip.at + strip.first * strip.step, strip.rows * room]);
        for k in 0..strip.rows {
            let from = (strip.first + k).checked_mul(stride).and_then(|v| v.checked_add(offset))
                .filter(|v| v.checked_add(strip.span - 1).is_some()).ok_or(0x501u32)?;
            if name == 0 {
                client::snapshot(s, i, from, strip.span, to);
            } else {
                let held = buffer::read_element(s, name as usize, from, strip.span);
                if held == 0 { return Err(0x502); }
                core::ptr::copy_nonoverlapping(held as *const u8, to as *mut u8, strip.span as usize);
            }
            to += room;
        }
    }
    Ok(())
}

/// A kept draw, made from its own arrays; the program's stand as they were.
pub unsafe fn drawn(s: &mut State, primitive: u32, p: &[u32]) -> bool {
    let (head, rest) = p.split_at(HEAD);
    let [indexed, first, count, times, base, start, number, vertex, generic, ends, rows] = *head
        else { return false };
    let (table, rest) = rest.split_at(rows as usize * ROW);
    let (runs, rest) = rest.split_at(rows as usize * RUN);
    let (list, data) = rest.split_at(if indexed != 0 { 4 + count as usize } else { 0 });
    let held = vao::Image::of(s);
    let old = [s[instances::RESTART], s[instances::MARKER], s[instances::IDS + 3]];
    for row in table.chunks_exact(ROW) {
        let at = ARRAYS + 8 * row[16] as usize;
        s[at..at + 8].copy_from_slice(&row[..8]);
        s[at + 128..at + 136].copy_from_slice(&row[8..16]);
    }
    vao::only(s, vertex, generic);
    s[instances::RESTART] = ends;
    s[instances::MARKER] = ENDED;
    s[instances::IDS + 3] = number;
    let how = Instances { count: times, base: base as i32, start };
    let done = carried(s, rows, runs.as_ptr(), data.as_ptr(), |s| if indexed == 0 {
        instances::made(s, false, &[primitive, count, 0, first], 0, how)
    } else {
        instances::made(s, true, list, HERE, how)
    });
    [s[instances::RESTART], s[instances::MARKER], s[instances::IDS + 3]] = old;
    held.restore(s);
    done
}
