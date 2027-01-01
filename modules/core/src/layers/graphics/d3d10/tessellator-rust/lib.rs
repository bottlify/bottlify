/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! One D3D11 fixed-function patch, in the order of ../tessellator.js.
//! The caller lends all spans exclusively. No guest address survives the call.

#![no_std]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::mem::{offset_of, size_of};
use core::ptr::{read_unaligned, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

const ISOLINE: u32 = 0;
const TRI: u32 = 1;
const QUAD: u32 = 2;

const INTEGER: u32 = 0;
const FRACTIONAL_ODD: u32 = 2;
const FRACTIONAL_EVEN: u32 = 3;

const POINT: u32 = 0;
const LINE: u32 = 1;
const CW: u32 = 2;
const CCW: u32 = 3;

const UNSUPPORTED: i32 = -1;
const INVALID: i32 = -2;
const WRONG_ROOM: i32 = -3;
const FACTORS: u32 = 1;
const POINTS: u32 = 2;
const INDICES: u32 = 3;

const ONE: u32 = 1 << 16;
const HALF: u32 = ONE / 2;
const THIRD: u32 = ONE / 3;

// All needs are multiples of a word. The low two bits say which span to supply.
fn need(span: u32, bytes: u32) -> i32 {
    (bytes | span) as i32
}

#[derive(Clone, Copy)]
struct Span {
    start: u64,
    bytes: u32,
}

impl Span {
    #[inline(always)]
    fn new(lo: u32, hi: u32, bytes: u32) -> Self {
        Self { start: (hi as u64) << 32 | lo as u64, bytes }
    }

    #[inline(always)]
    fn fits(self) -> bool {
        let limit = (wasm::memory_size::<0>() as u64).saturating_mul(65536);
        (self.bytes == 0 || self.start != 0)
            && self.start.checked_add(self.bytes as u64).is_some_and(|end| end <= limit)
    }

    #[inline(always)]
    fn overlaps(self, other: Self) -> bool {
        self.bytes != 0 && other.bytes != 0
            && self.start < other.start + other.bytes as u64
            && other.start < self.start + self.bytes as u64
    }

    #[inline(always)]
    unsafe fn factor(self, index: usize) -> f32 {
        read_unaligned((self.start as usize + index * 4) as *const f32)
    }
}

// A factor is clamped before conversion. Its entire fixed-point range fits exactly
// in the significand of a float. INTEGER and POW2 both take the ceiling here.
#[derive(Clone, Copy)]
struct Factor {
    fixed: u32,
    segments: u32,
}

impl Factor {
    #[inline(always)]
    fn new(value: f32, partition: u32, inside: bool, raise: bool) -> Self {
        let odd = partition == FRACTIONAL_ODD;
        let low = if partition == FRACTIONAL_EVEN { 2.0 } else { 1.0 };
        let high = if odd { 63.0 } else { 64.0 };
        let clamped = if value > low { value.min(high) } else { low };
        if partition < FRACTIONAL_ODD {
            let floor = clamped as u32;
            let n = floor + (clamped > floor as f32) as u32;
            // A non-minimum patch with an inside factor of one has a centre row.
            return Self { fixed: n * ONE, segments: if inside { n.max(2) } else { n } };
        }
        let scaled = clamped * ONE as f32;
        let floor = scaled as u32;
        let tail = scaled - floor as f32;
        let nearest = floor + (tail > 0.5 || (tail == 0.5 && floor & 1 != 0)) as u32;
        let fixed = nearest.max(ONE + raise as u32);
        let half = (fixed + odd as u32 * ONE).div_ceil(2 * ONE);
        Self { fixed, segments: 2 * half - odd as u32 }
    }
}

// Split the half edge at the point inserted between the two adjacent segment counts.
#[repr(C)]
struct Edge {
    segments: u32,
    split: u32,
    fraction: u32,
    inv_floor: u32,
    inv_ceil: u32,
}

impl Edge {
    #[inline(always)]
    fn set(&mut self, f: Factor) {
        let odd = f.segments & 1;
        let half = f.fixed.div_ceil(2) + if odd != 0 || f.fixed == ONE { HALF } else { 0 };
        let floor = half >> 16;
        let fraction = half & (ONE - 1);
        let n = floor - odd;
        self.split = if fraction == 0 {
            floor + 1
        } else if n == 0 {
            0
        } else {
            2 * (n ^ (1 << (31 - n.leading_zeros()))) + 1
        };
        let segments = 2 * floor - odd;
        self.segments = f.segments;
        self.fraction = fraction;
        // Both divisors are positive. Keep panic metadata out of shared memory.
        self.inv_floor = (ONE + segments / 2) / segments.max(1);
        self.inv_ceil = (ONE + f.segments / 2) / f.segments.max(1);
    }

    #[inline(always)]
    fn place(&self, point: u32) -> u32 {
        let q = point.min(self.segments - point);
        if 2 * q == self.segments {
            return HALF;
        }
        let a = (q - (q > self.split) as u32) * self.inv_floor;
        let b = q * self.inv_ceil;
        let pos = (a * (ONE - self.fraction) + b * self.fraction + HALF) >> 16;
        if point == q { pos } else { ONE - pos }
    }
}

const LAYOUT: u32 = 0x5445_0001;

#[repr(C)]
struct Room {
    layout: u32,
    points: u32,
    indices: u32,
    u: Edge,
    v: Edge,
    left: Edge,
    bottom: Edge,
    right: Edge,
    top: Edge,
}

#[no_mangle]
pub extern "C" fn room_bytes() -> u32 {
    size_of::<Room>() as u32
}

#[no_mangle]
pub extern "C" fn counts_offset() -> u32 {
    offset_of!(Room, points) as u32
}

#[inline(always)]
fn storage(word: u32) -> Span {
    Span { start: word as u64 * 4, bytes: room_bytes() }
}

#[no_mangle]
pub unsafe extern "C" fn open(word: u32) -> i32 {
    let room = storage(word);
    if !room.fits() {
        return WRONG_ROOM;
    }
    let at = room.start as *mut Room;
    at.write_bytes(0, 1);
    (*at).layout = LAYOUT;
    0
}

impl Room {
    fn edge(&self, edge: u32) -> &Edge {
        match edge {
            0 => &self.left,
            1 => &self.bottom,
            2 => &self.right,
            _ => &self.top,
        }
    }

    fn axis(&self, tri: bool, edge: u32) -> &Edge {
        if tri || edge & 1 != 0 { &self.u } else { &self.v }
    }
}

// Counts use a read-only preflight. Euler's formula gives two triangles per
// interior point plus the boundary length minus two, even for a collapsed ring.
#[inline(always)]
unsafe fn patch(
    word: u32, domain: u32, partition: u32, output: u32,
    factors: Span, points: Span, indices: Span, count_only: bool,
) -> i32 {
    let scratch = storage(word);
    if !scratch.fits() || *(scratch.start as *const u32) != LAYOUT {
        return WRONG_ROOM;
    }
    if domain > QUAD || partition > FRACTIONAL_EVEN || output > CCW {
        return UNSUPPORTED;
    }
    if !factors.fits() || !points.fits() || !indices.fits()
        || factors.overlaps(scratch) || points.overlaps(scratch) || indices.overlaps(scratch)
        || factors.overlaps(points) || factors.overlaps(indices) || points.overlaps(indices)
    {
        return INVALID;
    }
    let input = (domain + 1) * 8;
    if factors.bytes < input {
        return need(FACTORS, input);
    }
    let room = &mut *(scratch.start as *mut Room);
    let lines = domain == ISOLINE;
    let quad = domain == QUAD;
    let a = factors.factor(0);
    let b = factors.factor(1);
    let c = if lines { 1.0 } else { factors.factor(2) };
    let d = if quad { factors.factor(3) } else { 1.0 };
    if !(a > 0.0 && b > 0.0 && c > 0.0 && d > 0.0) {
        room.points = 0;
        room.indices = 0;
        return 0;
    }
    let left = Factor::new(a, if lines { INTEGER } else { partition }, false, false);
    let bottom = Factor::new(b, partition, false, false);
    let right = Factor::new(c, partition, false, false);
    let top = Factor::new(d, partition, false, false);
    let x = if lines { 1.0 } else { factors.factor(if quad { 4 } else { 3 }) };
    let y = if quad { factors.factor(5) } else { x };
    let border_one = left.fixed == ONE && bottom.fixed == ONE && right.fixed == ONE
        && (!quad || top.fixed == ONE);
    // A quad's two inside factors can each raise the other past the first half-ulp.
    let threshold = 1.0 + 0.5 / ONE as f32;
    let raise = partition == FRACTIONAL_ODD
        && (!border_one || (quad && (x > threshold || y > threshold)));
    let u = Factor::new(x, partition, true, raise);
    let v = Factor::new(y, partition, true, raise);
    let minimum = border_one && u.fixed == ONE && v.fixed == ONE;
    let border = left.segments + bottom.segments + right.segments
        + if quad { top.segments } else { 0 };
    let total = if lines {
        left.segments * (bottom.segments + 1)
    } else if minimum {
        border
    } else if quad {
        border + (u.segments - 1) * (v.segments - 1)
    } else {
        let rings = (u.segments - 1) / 2;
        border + if u.segments & 1 == 0 {
            3 * rings * (rings + 1) + 1
        } else {
            3 * rings * rings
        }
    };
    let entries = if output == POINT {
        total
    } else if lines {
        2 * left.segments * bottom.segments
    } else if output == LINE {
        2 * (total - 1)
    } else {
        3 * (2 * total - border - 2)
    };
    if !count_only {
        if points.bytes < 8 * total {
            return need(POINTS, 8 * total);
        }
        if indices.bytes < 4 * entries {
            return need(INDICES, 4 * entries);
        }
    }
    room.points = total;
    room.indices = entries;
    if count_only {
        return 0;
    }
    let xy = points.start as usize;
    let list = indices.start as usize;
    if lines {
        room.left.set(left);
        room.bottom.set(bottom);
        room.isolines(xy, list, output);
    } else {
        if minimum {
            corners(xy, list, output, quad);
        } else {
            room.left.set(left);
            room.bottom.set(bottom);
            room.right.set(right);
            room.top.set(top);
            room.u.set(u);
            room.v.set(v);
            room.surface(xy, list, output, domain == TRI, border);
        }
        if output == POINT || output == LINE {
            sequence(list, 0, total, output);
        }
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn count(
    word: u32, domain: u32, partition: u32, output: u32,
    src_lo: u32, src_hi: u32, src_len: u32,
) -> i32 {
    let empty = Span::new(0, 0, 0);
    patch(word, domain, partition, output,
        Span::new(src_lo, src_hi, src_len), empty, empty, true)
}

#[no_mangle]
pub unsafe extern "C" fn tessellate(
    word: u32, domain: u32, partition: u32, output: u32,
    src_lo: u32, src_hi: u32, src_len: u32,
    xy_lo: u32, xy_hi: u32, xy_len: u32,
    idx_lo: u32, idx_hi: u32, idx_len: u32,
) -> i32 {
    patch(word, domain, partition, output, Span::new(src_lo, src_hi, src_len),
        Span::new(xy_lo, xy_hi, xy_len), Span::new(idx_lo, idx_hi, idx_len), false)
}

#[inline(always)]
unsafe fn point(at: usize, u: u32, v: u32) -> usize {
    write_unaligned(at as *mut f32, u as f32 / ONE as f32);
    write_unaligned((at + 4) as *mut f32, v as f32 / ONE as f32);
    at + 8
}

#[inline(always)]
unsafe fn index(at: usize, value: u32) -> usize {
    write_unaligned(at as *mut u32, value);
    at + 4
}

unsafe fn sequence(mut at: usize, start: u32, count: u32, output: u32) -> usize {
    if output == POINT {
        for p in start..start + count {
            at = index(at, p);
        }
    } else {
        for p in start + 1..start + count {
            at = index(index(at, p - 1), p);
        }
    }
    at
}

#[inline(always)]
unsafe fn triangle(at: usize, cw: bool, a: u32, b: u32, c: u32) -> usize {
    let second = if cw { b } else { c };
    let third = if cw { c } else { b };
    index(index(index(at, a), second), third)
}

unsafe fn corners(mut xy: usize, list: usize, output: u32, quad: bool) {
    let cw = output == CW;
    if !quad {
        xy = point(xy, 0, ONE);
    }
    xy = point(xy, 0, 0);
    xy = point(xy, ONE, 0);
    if quad {
        xy = point(xy, ONE, ONE);
        point(xy, 0, ONE);
    }
    if output >= CW {
        if quad {
            let at = triangle(list, cw, 0, 1, 3);
            triangle(at, cw, 1, 2, 3);
        } else {
            triangle(list, cw, 0, 1, 2);
        }
    }
}

impl Room {
    unsafe fn isolines(&self, mut xy: usize, mut list: usize, output: u32) {
        let count = self.bottom.segments + 1;
        for line in 0..self.left.segments {
            let v = self.left.place(line);
            for p in 0..count {
                xy = point(xy, self.bottom.place(p), v);
            }
            list = sequence(list, line * count, count, output);
        }
    }

    // One edge owns its start corner. Its neighbour owns its last point.
    unsafe fn side(&self, mut xy: usize, tri: bool, edge: u32, ring: u32) -> usize {
        let along = if ring == 0 { self.edge(edge) } else { self.axis(tri, edge) };
        let mut shift = 0;
        let perp = if tri {
            let distance = (self.u.place(ring) * (2 * THIRD) + HALF) >> 16;
            shift = distance.div_ceil(2);
            distance
        } else {
            let across = self.axis(false, edge ^ 1);
            across.place(if edge < 2 { ring } else { across.segments - ring })
        };
        let forward = edge == 1 || (!tri && edge == 2);
        for p in ring..along.segments - ring {
            let q = if forward { p } else { along.segments - p };
            let param = along.place(q) - shift;
            xy = if tri && edge == 2 {
                point(xy, param, ONE - param - perp)
            } else if edge & 1 == 0 {
                point(xy, perp, param)
            } else {
                point(xy, param, perp)
            };
        }
        xy
    }

    unsafe fn middle(&self, mut xy: usize, tri: bool, ring: u32) {
        if tri {
            point(xy, THIRD, THIRD);
        } else if self.u.segments > self.v.segments {
            for p in ring..=self.u.segments - ring {
                xy = point(xy, self.u.place(p), HALF);
            }
        } else {
            for p in (ring..=self.v.segments - ring).rev() {
                xy = point(xy, HALF, self.v.place(p));
            }
        }
    }
}

// Two rows of a strip advance independently. A row can run backwards along a
// collapsed centre, and the final edge of a ring closes at its first corner.
#[derive(Clone, Copy)]
struct Row {
    start: u32,
    segments: u32,
    end: u32,
    reverse: bool,
}

impl Row {
    #[inline(always)]
    fn at(self, p: u32) -> u32 {
        if p == self.segments {
            self.end
        } else if self.reverse {
            self.start - p
        } else {
            self.start + p
        }
    }
}

// Index j in the split order, with the initial endpoints handled separately.
// The odd positions occupy 16..31, then every other even one occupies 8..15, etc.
fn rank(j: u32) -> u32 {
    (32 + j) >> (j.trailing_zeros() + 1)
}

#[inline(always)]
unsafe fn transition(mut at: usize, cw: bool, inner: Row, outer: Row) -> usize {
    let mut i = 0;
    let mut o = 0;
    let inside = inner.segments / 2;
    let outside = outer.segments / 2;
    if outside != 0 {
        at = triangle(at, cw, outer.at(o), outer.at(o + 1), inner.at(i));
        o += 1;
    }
    for j in 1..32 {
        let position = rank(j);
        if position <= inside {
            at = triangle(at, cw, inner.at(i), outer.at(o), inner.at(i + 1));
            i += 1;
        }
        if position < outside {
            at = triangle(at, cw, outer.at(o), outer.at(o + 1), inner.at(i));
            o += 1;
        }
    }
    if inner.segments & 1 != 0 {
        at = triangle(at, cw, inner.at(i), outer.at(o), inner.at(i + 1));
        i += 1;
    }
    if outer.segments & 1 != 0 {
        at = triangle(at, cw, inner.at(i), outer.at(o), outer.at(o + 1));
        o += 1;
    }
    for j in (1..32).rev() {
        let position = rank(j);
        if position < outside {
            at = triangle(at, cw, outer.at(o), outer.at(o + 1), inner.at(i));
            o += 1;
        }
        if position <= inside {
            at = triangle(at, cw, inner.at(i), outer.at(o), inner.at(i + 1));
            i += 1;
        }
    }
    if outside != 0 {
        at = triangle(at, cw, outer.at(o), outer.at(o + 1), inner.at(i));
    }
    at
}

#[inline(always)]
unsafe fn regular(mut at: usize, cw: bool, inner: Row, outer: Row) -> usize {
    at = triangle(at, cw, outer.at(0), outer.at(1), inner.at(0));
    let n = inner.segments;
    for p in 0..n {
        let a = inner.at(p);
        let b = inner.at(p + 1);
        let c = outer.at(p + 1);
        let d = outer.at(p + 2);
        if p < n.div_ceil(2) {
            at = triangle(at, cw, c, b, a);
            at = triangle(at, cw, c, d, b);
        } else {
            at = triangle(at, cw, a, c, d);
            at = triangle(at, cw, a, d, b);
        }
    }
    triangle(at, cw, outer.at(n + 1), outer.at(n + 2), inner.at(n))
}

// The short axis is odd. Close the last strip between opposite edges of one ring.
unsafe fn strip(mut at: usize, cw: bool, base: u32, u: u32, v: u32) {
    let horizontal = u > v;
    let quads = u.abs_diff(v) + 1;
    let outer = base + horizontal as u32;
    let inner = outer + 2 * quads + 1;
    let special = !horizontal && v & 1 != 0;
    for p in 0..quads {
        let a = if horizontal && p == 0 { base } else { inner - p };
        let b = inner - p - 1;
        let c = outer + p;
        if special && p == quads / 2 {
            at = triangle(at, cw, c, b, a);
            at = triangle(at, cw, c, c + 1, b);
        } else {
            at = if special {
                triangle(at, cw, c, c + 1, a)
            } else {
                triangle(at, cw, a, c, c + 1)
            };
            at = triangle(at, cw, a, c + 1, b);
        }
    }
}

impl Room {
    unsafe fn surface(&self, mut xy: usize, mut list: usize, output: u32, tri: bool, border: u32) {
        let edges = if tri { 3 } else { 4 };
        let cw = output == CW;
        let short = self.u.segments.min(self.v.segments);
        let mut outer = 0;
        let mut inner = border;
        for edge in 0..edges {
            xy = self.side(xy, tri, edge, 0);
        }
        for ring in 1..=short / 2 {
            let collapsed = 2 * ring == short;
            if collapsed {
                self.middle(xy, tri, ring);
            }
            let first_outer = outer;
            let first_inner = inner;
            for edge in 0..edges {
                if !collapsed {
                    xy = self.side(xy, tri, edge, ring);
                }
                if output < CW {
                    continue;
                }
                let n = self.axis(tri, edge).segments - 2 * ring;
                let m = if ring == 1 { self.edge(edge).segments } else { n + 2 };
                let reverse = collapsed && edge >= 2;
                let last = edge + 1 == edges;
                let next = if reverse { inner - n } else { inner + n };
                let inside = Row {
                    start: inner, segments: n, reverse,
                    end: if last { first_inner } else { next },
                };
                let outside = Row {
                    start: outer, segments: m, reverse: false,
                    end: if last { first_outer } else { outer + m },
                };
                list = if ring == 1 {
                    transition(list, cw, inside, outside)
                } else {
                    regular(list, cw, inside, outside)
                };
                inner = next;
                outer += m;
            }
        }
        if output >= CW && short & 1 != 0 {
            if tri {
                triangle(list, cw, outer, outer + 1, outer + 2);
            } else {
                strip(list, cw, outer, self.u.segments, self.v.segments);
            }
        }
    }
}
