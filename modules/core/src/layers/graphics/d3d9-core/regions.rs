/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

use core::ptr::addr_of;

// A managed AddDirtyRect can share its packet with draws on both sides.
// The adapter opts in to a synchronous texture update at a submit boundary.
// No additional GPU import, no guest pointer and no change to the wire ABI.
static mut TRACK: bool = false;
static mut MANAGED: [u32; 6] = [0; 6];

#[no_mangle]
pub unsafe extern "C" fn managed_region() -> *const u32 {
    TRACK = true;
    addr_of!(MANAGED).cast()
}

pub fn tracked() -> bool {
    unsafe { TRACK }
}

pub unsafe fn publish(id: u32, levels: u32, area: &[u32]) {
    MANAGED = [id, levels, area[0], area[1], area[2], area[3]];
    crate::submit();
    MANAGED[0] = 0;
}

// One synchronous result per device. The adapter stores it alongside the
// pending bit for that texture, face and level until the next sample.
static mut PART: [u32; 4] = [0; 4];

#[no_mangle]
pub extern "C" fn image_part(
    id: u32, level: u32, from_top: u32,
    left: u32, top: u32, right: u32, bottom: u32,
    x: u32, y: u32, width: u32, height: u32, block_rows: u32,
) -> usize {
    let Ok(img) = crate::textures::lookup(id) else { return 0 };
    if !matches!(img.kind, 2 | 3) || level >= img.levels
        || (img.block != 1 && block_rows == 0) {
        return 0;
    }
    let w = (img.w >> level).max(1);
    let h = (img.h >> level).max(1);
    // Locks use level coordinates. AddDirtyRect describes the top level and
    // touches the outward-rounded part of each smaller level.
    let scale = if from_top == 0 { 1 } else { 1 << level };
    let mut l = left / scale;
    let mut t = top / scale;
    let mut r = right.div_ceil(scale);
    let mut b = bottom.div_ceil(scale);
    if from_top != 0 {
        r = r.min(w);
        b = b.min(h);
    }
    if width != 0 {
        l = l.min(x);
        t = t.min(y);
        r = r.max(x.saturating_add(width));
        b = b.max(y.saturating_add(height));
    }
    if w * h <= 16 || l >= r || t >= b || r > w || b > h
        || (l == 0 && t == 0 && r == w && b == h)
    {
        return 0;
    }
    // A block update carries the entire affected rows. Decoding the other
    // rows could expose an earlier lock that requested no dirty update.
    if img.block != 1 {
        l = 0;
        r = w;
        t &= !3;
        b = b.next_multiple_of(4).min(h);
    }
    unsafe { PART = [l, t, r - l, b - t] };
    addr_of!(PART) as usize
}

// UpdateTexture consumes this per-face mark even for a SYSTEMMEM source
// that has never been sampled and has no GPU image. COM owns the lifetime
// of the six numbers. The scratch result is consumed synchronously, with
// no callbacks, no allocation and no read of the texture's guest bytes.
// Doubles retain JS's signed rectangle / unsigned box ranges before
// checking the bounds, including synthetic out-of-range arguments.
static mut DIRTY: [f64; 6] = [0.0; 6];

/// The area given and the one held, which `merge_dirty` is called over.
static mut MERGED: [[f64; 6]; 2] = [[0.0; 6]; 2];
#[no_mangle]
pub extern "C" fn merged_areas() -> usize {
    addr_of!(MERGED) as usize
}
#[no_mangle]
pub extern "C" fn merge_dirty(
    width: u32, height: u32, depth: u32, faces: u32, face: f64, level: i32,
    given: u32,
) -> usize {
    let [[left, top, right, bottom, front, back], [old_l, old_t, old_r, old_b, old_f, old_z]] =
        unsafe { MERGED };
    if face < 0.0 || face >= faces as f64 || !(-1..32).contains(&level) {
        return 0;
    }
    let volume = depth != 0;
    let shift = level.max(0) as u32;
    let limit = |size: u32| (size >> shift).max(1) as f64;
    let valid = left < right && top < bottom && right <= limit(width) && bottom <= limit(height)
        && if volume {
            // D3DBOX fields are UINT. Mirror boxWithin for direct calls.
            front < back && back <= limit(depth)
        } else {
            left >= 0.0 && top >= 0.0
        };
    let mut next = [0.0, 0.0, width as f64, height as f64, 0.0, depth as f64];
    if given != 0 {
        if level == -1 {
            // An invalid explicit AddDirty* must leave the previous mark intact.
            if !valid {
                return 0;
            }
            next = [left, top, right, bottom, front, back];
        } else if valid {
            // A write at a smaller mip is reported in top-level coordinates.
            // A malformed implicit rectangle dirties the entire face.
            let up = |v: f64| ((v as i32) << shift) as f64;
            next = [up(left), up(top), up(right).min(next[2]), up(bottom).min(next[3]),
                    up(front), up(back).min(next[5])];
        }
    }
    // Already covered. The adapter can keep the current object verbatim.
    if old_l <= next[0] && old_t <= next[1] && old_r >= next[2] && old_b >= next[3]
        && (!volume || old_f <= next[4] && old_z >= next[5])
    {
        return 1;
    }
    unsafe {
        DIRTY = [old_l.min(next[0]), old_t.min(next[1]), old_r.max(next[2]),
                 old_b.max(next[3]), old_f.min(next[4]), old_z.max(next[5])];
    }
    addr_of!(DIRTY) as usize
}

// UpdateTexture reports at most one guest move per (face, mip) on a 2D
// texture or cube. Resolve the moves against actual guest base addresses,
// not a guessed packed chain: faces need not even be allocated in order.
// Reuse the texture upload transient after the previous submission drained.
#[no_mangle]
pub extern "C" fn texture_update_numbers() -> *mut f64 {
    let bytes = crate::textures::texels();
    bytes.wrapping_add(bytes.align_offset(8)).cast()
}

// Each input slot starts with its base and pitch. The following two numbers
// are reserved. Each move contains destination, pitch, row bytes and rows.
// A double holds an address of a 64-bit process whole.
// Output per slot is [left, top, right, bottom], all zeros if untouched.
#[no_mangle]
pub unsafe extern "C" fn texture_updates(id: u32, slots: usize, moves: usize) -> i32 {
    let Ok(img) = crate::textures::lookup(id) else { return crate::INVALID };
    let faces = if img.kind == 3 { 6 } else { 1 };
    if !matches!(img.kind, 2 | 3) || slots != faces * img.levels as usize
        || slots > 90 || moves == 0 || moves > slots
    {
        return crate::INVALID;
    }
    let table = core::slice::from_raw_parts_mut(texture_update_numbers(), 4 * (slots + moves));
    let (levels, copies) = table.split_at_mut(4 * slots);
    let mut hits = 0;
    for (place, slot) in levels.chunks_exact_mut(4).enumerate() {
        let level = place % img.levels as usize;
        let w = (img.w >> level).max(1);
        let h = (img.h >> level).max(1);
        let (base, pitch) = (slot[0] as u64, slot[1] as u32);
        if pitch == 0 || pitch > 16384 * 16 {
            return crate::INVALID;
        }
        let rows = h.div_ceil(img.block);
        let mut area = [w, h, 0, 0];
        for m in copies.chunks_exact(4) {
            let Some(delta) = (m[0] as u64).checked_sub(base) else { continue };
            let m = [0, m[1] as u32, m[2] as u32, m[3] as u32];
            if delta >= pitch as u64 * rows as u64 {
                continue;
            }
            let delta = delta as u32;
            let y = delta / pitch;
            let at = delta % pitch;
            let x = at / img.unit;
            let width = m[2] / img.unit;
            // Keep the existing whole-level policy for BC surfaces and for
            // any move that cannot be represented by a valid texel rectangle.
            if img.block != 1 || m[1] != pitch || at % img.unit != 0 || m[2] % img.unit != 0
                || width == 0 || m[3] == 0 || x >= w || width > w - x || m[3] > h - y
                || m[2] > pitch - at
            {
                area = [0, 0, w, h];
                break;
            }
            area = [area[0].min(x), area[1].min(y), area[2].max(x + width), area[3].max(y + m[3])];
        }
        if area[2] == 0 {
            slot.fill(0.);
        } else {
            slot.copy_from_slice(&area.map(f64::from));
            hits += 1;
        }
    }
    hits
}
