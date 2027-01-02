/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Immediate vertices snapshot their attributes when issued. Client array
//! bindings are not used or changed. Interleave all inputs in one GPU stream.
use super::*;

pub(super) const ACTIVE: usize = 8160;
const START: usize = ACTIVE + 1;
pub(super) const END: usize = ACTIVE + 2;
pub(super) const ADDRESS: usize = ACTIVE + 3;
const CAPACITY: usize = ACTIVE + 4;
pub(super) const LIMIT: u32 = 262144 * STRIDE;
const STRIDE: u32 = 44 * 4; // position, normal, colour, eight texture coordinates

const HAS_SECONDARY: u32 = 8192;
fn secondary(s: &State) -> bool {
    s[FLAGS] & HAS_SECONDARY != 0
}
fn stride(s: &State) -> u32 {
    STRIDE + 8 * fog::coordinate(s) as u32 + 16 * secondary(s) as u32
}
pub(super) const NAME: u32 = u32::MAX;

pub(super) unsafe fn begin(s: &mut State, mode: u32) -> bool {
    if s[ACTIVE] != 0 {
        return fail(s, 0x502);
    }
    if mode > 9 {
        return fail(s, 0x500);
    }
    if !takes(s, mode) { return fail(s, 0x502); }
    open(s, mode);
    true
}

// Unlike glBegin, a draw from arrays can have adjacency. Its ordered
// vertices use the same arena, then sequence() selects the visible ones.
unsafe fn open(s: &mut State, mode: u32) {
    rewind(s);
    let extra = s[FLAGS] & COLOR_SUM != 0 || assembly::secondary(s);
    toggle(s, FLAGS, HAS_SECONDARY, extra);
    s[ACTIVE] = mode + 1;
    s[START] = s[END];
}

pub(super) fn present(s: &mut State) {
    s[START] = 0;
    s[END] = 0;
}

/// Before a draw: past this much, what is drawn goes to the queue and its room is
/// taken again. A program may draw for ever and show nothing, and the room is the
/// program's memory. Not within a draw, which reads here what it asks more room for.
pub(super) unsafe fn rewind(s: &mut State) {
    const ENOUGH: u32 = 8 << 20;
    if s[ACTIVE] == 0 && s[END] > ENOUGH {
        drain(s);
        emit(45, core::ptr::null(), 1, 1);
        present(s);
    }
}

// START and END are byte offsets, so packed client draws can share the arena.
pub(super) unsafe fn space(s: &mut State, bytes: u32) -> Option<(u32, u32)> {
    let end = s[END].checked_add(bytes)?;
    if end > LIMIT { return None; }
    if end > s[CAPACITY] {
        let cap = (s[CAPACITY] * 2)
            .max(512 * STRIDE)
            .max(end)
            .min(LIMIT);
        drain(s);
        let at = emit(35, core::ptr::null(), cap, s[END]);
        if at == 0 || at % 4 != 0 {
            return None;
        }
        s[ADDRESS] = at;
        s[CAPACITY] = cap;
    }
    Some((s[END], s[ADDRESS] + s[END]))
}

pub(super) unsafe fn publish(s: &mut State, end: u32) {
    s[END] = end;
    emit(36, core::ptr::null(), end, 0);
}

pub(super) unsafe fn vertex(s: &mut State, values: &[u32], n: usize) -> bool {
    if values.len() < n {
        return false;
    }
    snapshot(s, |v| v[..n].copy_from_slice(&values[..n]))
}

unsafe fn snapshot(s: &mut State, write: impl FnOnce(&mut [u32])) -> bool {
    if s[ACTIVE] == 0 {
        return true;
    }
    if encoder::modelled(s) {
        // Only whether there was one is asked, by `end`.
        s[END] = s[START] + stride(s);
        return true;
    }
    let Some((_, address)) = space(s, stride(s)) else {
        // One primitive of more than there is room for is drawn without the rest.
        fail(s, 0x505);
        return false;
    };
    let v = core::slice::from_raw_parts_mut(address as *mut u32, (stride(s) / 4) as usize);
    v[2] = 0;
    v[3] = 1f32.to_bits();
    v[4..8].copy_from_slice(&s[CURRENT_NORMAL..CURRENT_NORMAL + 4]);
    v[8..12].copy_from_slice(&s[COLOR..COLOR + 4]);
    v[12..44].copy_from_slice(&s[CURRENT_UV..CURRENT_UV + 32]);
    if secondary(s) {
        let start = v.len() - 4;
        v[start..].copy_from_slice(&s[SECONDARY..SECONDARY + 4]);
    }
    if fog::coordinate(s) {
        v[44] = s[fog::PARAM + 3];
        v[45] = 0;
    }
    write(v);
    s[END] += stride(s);
    true
}

pub(super) fn layout(s: &mut State) {
    let start = s[START];
    for k in 0..16 {
        let at = ATTR + k * 8;
        let field = match k {
            0 => 0,
            2 => 1,
            3 => 2,
            4 if secondary(s) => {
                let step = stride(s);
                s[at..at + 6].copy_from_slice(&[NAME, start + step - 16, step, 4, 0x1406, 0]);
                continue;
            }
            5 if fog::coordinate(s) => {
                let step = stride(s);
                s[at..at + 6].copy_from_slice(&[NAME, start + STRIDE, step, 2, 0x1406, 0]);
                continue;
            }
            8..=15 => k - 5,
            _ => {
                s[at + 3] = 0;
                continue;
            }
        };
        let step = stride(s);
        s[at..at + 6].copy_from_slice(&[NAME, start + field as u32 * 16, step, 4, 0x1406, 0]);
    }
}

// A compiled array draw owns the conventional attributes, not pointers into
// a VAO or a guest buffer. Recreate the current immediate layout at playback:
// fog and secondary colour may have been enabled since compilation.
pub(super) unsafe fn assembled(s: &mut State, mode: u32, packet: &[u32]) -> bool {
    if packet.len() < 65 { return false; }
    let mask = packet[0];
    let row = mask.count_ones() as usize * 4;
    let data = &packet[65..];
    if mask & 1 == 0 || mask >> 16 != 0 || data.len() % row != 0 { return false; }
    if s[ACTIVE] != 0 || !takes(s, mode) { return fail(s, 0x502); }
    open(s, mode);
    if encoder::modelled(s) {
        s[END] += stride(s);
        return end(s);
    }
    let step = stride(s);
    let count = (data.len() / row) as u32;
    let Some((_, address)) = count.checked_mul(step).and_then(|bytes| space(s, bytes)) else {
        s[ACTIVE] = 0;
        return fail(s, 0x505);
    };
    let mut fields = [0; 64];
    fields.copy_from_slice(&packet[1..65]);
    let vertices = core::slice::from_raw_parts_mut(address as *mut u32, (step * count / 4) as usize);
    for (v, input) in vertices.chunks_exact_mut(step as usize / 4).zip(data.chunks_exact(row)) {
        let mut bits = mask;
        for value in input.chunks_exact(4) {
            let at = 4 * bits.trailing_zeros() as usize;
            bits &= bits - 1;
            fields[at..at + 4].copy_from_slice(value);
        }
        v[..4].copy_from_slice(&fields[..4]);
        v[4..12].copy_from_slice(&fields[8..16]);
        v[12..44].copy_from_slice(&fields[32..64]);
        if fog::coordinate(s) {
            v[44] = fields[20];
            v[45] = 0;
        }
        if secondary(s) {
            let last = v.len() - 4;
            v[last..].copy_from_slice(&fields[16..20]);
        }
    }
    s[END] += step * count;
    end(s)
}

pub(super) unsafe fn end(s: &mut State) -> bool {
    if s[ACTIVE] == 0 {
        return fail(s, 0x502);
    }
    let mode = s[ACTIVE] - 1;
    let count = (s[END] - s[START]) / stride(s);
    let ok = if count == 0 {
        true
    } else {
        if !encoder::modelled(s) { publish(s, s[END]); }
        arrays(s, mode, 0, count)
    };
    s[ACTIVE] = 0;
    ok
}

// Convert GL's legacy topologies to lists without allocating a temporary
// vector. A trailing incomplete line or quad is ignored.
pub(super) fn expanded(mode: u32, count: u32) -> Option<u32> {
    if count > INDEX_CAPACITY {
        return None;
    }
    Some(match mode {
        1 => count - count % 2,
        4 => count - count % 3,
        2 if count >= 2 => 2 * count,
        2 | 3 => 2 * count.saturating_sub(1),
        5 | 6 | 9 => 3 * count.saturating_sub(2),
        7 => 6 * (count / 4),
        8 => 6 * (count / 2).saturating_sub(1),
        10 => 2 * (count / 4),
        11 => 2 * count.saturating_sub(3),
        12 => 3 * (count / 6),
        13 => 3 * (count / 2).saturating_sub(2),
        _ => return None,
    })
}

pub(super) unsafe fn sequence(
    s: &mut State,
    mode: u32,
    first: u32,
    count: u32,
    indexed: bool,
) -> bool {
    let Some(n) = glsl::spread(s, mode, count) else {
        return false;
    };
    if n == 0 {
        return true;
    }
    let phase = buffer::feedback_phase(s);
    let through = glsl::through(s);
    if !through && raster::last(s) && phase == buffer::Phase::Both && buffer::feedback_running(s) {
        // What is captured is in the order of the primitives, and what is drawn starts each at the
        // vertex that gives its flat values.
        buffer::set_phase(s, buffer::Phase::Captured);
        let kept = sequence(s, mode, first, count, indexed);
        buffer::set_phase(s, buffer::Phase::Drawn);
        let drawn = kept && sequence(s, mode, first, count, indexed);
        buffer::set_phase(s, buffer::Phase::Both);
        return drawn;
    }
    if reserve(s, n).is_none() {
        return false;
    }
    let start = s[FIRST];
    // elements() already reserved room for both the original and expanded indices.
    if indexed && first.checked_add(count).is_none_or(|end| end > start) {
        return false;
    }

    let dest =
        core::slice::from_raw_parts_mut((s[INDICES] as *mut u32).add(start as usize), n as usize);
    // By default GL chooses the last vertex of each primitive, except a polygon
    // uses its first. WebGPU reads flat attributes from the first vertex.
    // Rotate triangles without changing winding or interpolated attributes.
    let flat = raster::last(s) && phase != buffer::Phase::Captured && !through;
    match mode {
        10..=13 if through => {
            for (k, to) in dest.iter_mut().enumerate() {
                *to = first + glsl::order(mode, count, k as u32);
            }
        }
        1 | 4 => {
            let width = if mode == 1 { 2 } else { 3 };
            for (k, primitive) in dest.chunks_exact_mut(width).enumerate() {
                let base = first + (k * width) as u32;
                if !flat {
                    primitive.iter_mut().zip(base..).for_each(|(to, v)| *to = v);
                    continue;
                }
                primitive[0] = base + width as u32 - 1;
                primitive[1] = base;
                if width == 3 {
                    primitive[2] = base + 1;
                }
            }
        }
        10 | 11 => {
            for (k, line) in dest.chunks_exact_mut(2).enumerate() {
                let v = first + 1 + k as u32 * if mode == 10 { 4 } else { 1 };
                line.copy_from_slice(&[v, v + 1]);
                if flat {
                    line.swap(0, 1);
                }
            }
        }
        12 | 13 => {
            for (k, tri) in dest.chunks_exact_mut(3).enumerate() {
                let v = first + k as u32 * if mode == 12 { 6 } else { 2 };
                tri.copy_from_slice(&[v, v + 2, v + 4]);
                if mode == 13 && k & 1 != 0 {
                    tri.swap(0, 1);
                }
                if flat {
                    tri.rotate_right(1);
                }
            }
        }
        2 | 3 => {
            for (k, line) in dest.chunks_exact_mut(2).enumerate() {
                let i = k as u32;
                line.copy_from_slice(&[
                    first + i,
                    if i + 1 == count { first } else { first + i + 1 },
                ]);
                if flat {
                    line.swap(0, 1);
                }
            }
        }
        5 | 6 | 9 => {
            for (k, tri) in dest.chunks_exact_mut(3).enumerate() {
                let i = first + k as u32;
                let order = if mode != 5 {
                    [first, i + 1, i + 2]
                } else if k & 1 == 0 {
                    [i, i + 1, i + 2]
                } else {
                    [i + 1, i, i + 2]
                };
                tri.copy_from_slice(&order);
                if flat && mode != 9 {
                    tri.rotate_right(1);
                }
            }
        }
        _ => {
            for (k, quad) in dest.chunks_exact_mut(6).enumerate() {
                let i = first + k as u32 * if mode == 7 { 4 } else { 2 };
                // Both triangles must contain the fourth vertex.
                let order = if flat && mode == 7 {
                    [i + 3, i, i + 1, i + 3, i + 1, i + 2]
                } else if flat {
                    [i + 3, i, i + 1, i + 3, i + 2, i]
                } else if mode == 7 {
                    [i, i + 1, i + 2, i, i + 2, i + 3]
                } else {
                    [i, i + 1, i + 3, i, i + 3, i + 2]
                };
                quad.copy_from_slice(&order);
            }
        }
    }
    if indexed {
        let src = s[INDICES] as *const u32;
        for i in dest {
            *i = *src.add(*i as usize);
        }
    }
    s[FIRST] += n;
    s[MADE_OF] = match mode { 7 | 8 => raster::QUADS, 9 => raster::POLYGON, _ => 0 };
    let list = if matches!(mode, 1..=3 | 10 | 11) { 1 } else { 4 };
    let drawn = draw(s, list, start, n, 0).is_some();
    s[MADE_OF] = 0;
    drawn
}

// A large point is one WebGPU instance. Instance-rate vertex fetch ignores
// indices, so gather once per index, never once per corner. Source offsets
// already account for any rebasing done when staging client arrays.
pub(super) unsafe fn point_instances(s: &mut State, first: u32, count: u32) -> Option<()> {
    if first.checked_add(count)? > s[FIRST] {
        return None;
    }
    let indices = core::slice::from_raw_parts(
        (s[INDICES] as *const u32).add(first as usize),
        count as usize,
    );
    let hi = *indices.iter().max()?;
    let mut stride = 0u32;
    let mut sizes = [0u32; 16];
    for (i, size) in sizes.iter_mut().enumerate() {
        let a = ATTR + i * 8;
        if s[a + 3] != 0 {
            *size = client::span(s[a + 3], s[a + 4]);
            stride += *size;
        }
    }
    if stride == 0 {
        return Some(());
    }
    let bytes = stride.checked_mul(count)?;
    let (start, addr) = space(s, bytes)?;
    let mut offset = 0;
    for (i, size) in sizes.iter().copied().enumerate() {
        if size == 0 {
            continue;
        }
        let a = ATTR + i * 8;
        let base = s[a + 1];
        let step = s[a + 2];
        let span = hi.checked_mul(step)?.checked_add(size)?;
        let from = if s[a] == NAME {
            if base.checked_add(span)? > start {
                return None;
            }
            s[ADDRESS] + base
        } else {
            let p = buffer::read_store(s, s[a] as usize, base, span);
            if p == 0 {
                return None;
            }
            p
        };
        let mut dest = (addr + offset) as *mut u8;
        for &idx in indices {
            core::ptr::copy_nonoverlapping((from + step * idx) as *const u8, dest, size as usize);
            dest = dest.wrapping_add(stride as usize);
        }
        s[a] = NAME;
        s[a + 1] = start + offset;
        s[a + 2] = stride;
        offset += size;
    }
    publish(s, start + bytes);
    Some(())
}

// Curve and surface evaluators. Only the grid and enables belong to GL_EVAL_BIT.
// The packed control points live for the context and are allocated on first use.
pub(crate) mod eval {
    use super::*;

    pub const ENABLED: usize = buffer::pixels::MODE + buffer::pixels::MODE_WORDS;
    pub const GRID: usize = ENABLED + 1;
    // Segment counts followed by four double endpoints (also for glMapGrid2d).
    pub const SEGMENTS: usize = GRID + 3;
    pub const DOMAIN: usize = SEGMENTS + 2;
    const MAPS: usize = DOMAIN + 8;
    pub const GRID_WORDS: usize = MAPS - GRID;
    pub const END: usize = MAPS + 1;
    type Maps = [u32; 2 * WIDTHS.len()];
    pub const MAX_ORDER: usize = 8;
    // MAP1_COLOR_4 through MAP1_VERTEX_4, including the colour-index target.
    const WIDTHS: [usize; 9] = [4, 1, 3, 1, 2, 3, 4, 3, 4];

    struct Map {
        order: [usize; 2],
        domain: [f64; 4],
        coefficients: [f64; MAX_ORDER * MAX_ORDER * 4],
    }

    fn initial(target: usize) -> [f64; 4] {
        match target {
            0 | 1 => [1.; 4],
            2 => [0., 0., 1., 1.],
            _ => [0., 0., 0., 1.],
        }
    }

    pub fn init(s: &mut State) {
        s[GRID] = 1;
        s[GRID + 2] = 1f32.to_bits();
        s[SEGMENTS..DOMAIN].fill(1);
        s[DOMAIN + 3] = (1f64.to_bits() >> 32) as u32;
        s[DOMAIN + 7] = s[DOMAIN + 3];
    }

    #[no_mangle]
    pub unsafe extern "C" fn release_curves(s: &mut State) {
        if let Some(maps) = (s[MAPS] as *const Maps).as_ref() {
            for &slot in maps { vao::give(slot); }
            vao::give(s[MAPS]);
            s[MAPS] = 0;
        }
    }

    // One pair of double endpoints, stride and order per axis, then the
    // presence word and packed doubles gathered at the caller's strides.
    pub unsafe fn define(s: &mut State, p: &[u32], surface: bool) -> bool {
        let axes = if surface { 2 } else { 1 };
        let mut order = [1; 2];
        let mut domain = [0., 1., 0., 1.];
        let points = 1 + axes * 6;
        if p[points] == 0 { return fail(s, 0x501); }
        for i in 0..axes {
            let axis = &p[1 + i * 6..];
            domain[2*i] = matrix::double(axis, 0);
            domain[2*i+1] = matrix::double(axis, 1);
            order[i] = axis[5] as usize;
            if domain[2*i] == domain[2*i+1] || !(1..=MAX_ORDER).contains(&order[i]) {
                return fail(s, 0x501);
            }
        }
        let target = p[0].wrapping_sub(if surface { 0xdb0 } else { 0xd90 }) as usize;
        let Some(&width) = WIDTHS.get(target) else { return fail(s, 0x500); };
        if (0..axes).any(|i| (p[5 + 6*i] as i32) < width as i32) { return fail(s, 0x501); }
        if s[UNIT] != 0 { return fail(s, 0x502); }
        if s[MAPS] == 0 {
            s[MAPS] = vao::zeroed::<Maps>(s);
            if s[MAPS] == 0 { return true; }
        }
        let maps = &mut *(s[MAPS] as *mut Maps);
        let slot = &mut maps[target + surface as usize * WIDTHS.len()];
        if *slot == 0 {
            *slot = vao::zeroed::<Map>(s);
            if *slot == 0 { return true; }
        }
        let map = &mut *(*slot as *mut Map);
        map.order = order;
        map.domain = domain;
        let values = &mut map.coefficients[..order[0] * order[1] * width];
        values.fill(0.);
        for (dst, src) in values.iter_mut().zip(p[points+1..].chunks_exact(2)) {
            *dst = matrix::double(src, 0);
        }
        true
    }

    #[no_mangle]
    pub unsafe extern "C" fn get_map(
        s: &mut State, key: u32, query: u32, ty: u32, out: *mut u8, limit: u32,
    ) -> u32 {
        // JS removes the unbounded names in core, but still accepts glGetnMap*.
        if s[ACTIVE] != 0 || (s[read_state::CORE] != 0 && limit == u32::MAX) {
            fail(s, 0x502);
            return 0;
        }
        let (axes, target) = match key {
            0xd90..=0xd98 => (1, (key - 0xd90) as usize),
            0xdb0..=0xdb8 => (2, (key - 0xdb0) as usize),
            _ => { fail(s, 0x500); return 0; }
        };
        let slot = target + (axes - 1) * WIDTHS.len();
        let map = (s[MAPS] as *const Maps).as_ref().and_then(|m| (m[slot] as *const Map).as_ref());
        let order = map.map_or([1, 1], |m| m.order);
        let orders = order.map(|n| n as f64);
        let default = initial(target);
        let values = match query {
            0xa00 => {
                let count = WIDTHS[target] * order[0] * order[1];
                &map.map_or(&default[..], |m| &m.coefficients[..])[..count]
            }
            0xa01 => &orders[..axes],
            0xa02 => &map.map_or(&[0., 1., 0., 1.], |m| &m.domain)[..2*axes],
            _ => { fail(s, 0x500); return 0; }
        };
        let width = if ty == 0x140a { 8 } else { 4 };
        let bytes = (values.len() * width) as u32;
        if bytes > limit { fail(s, 0x502); return 0; }
        // The bridge reserves at least 64 KiB. An 8x8 RGBA map uses at most 2 KiB.
        let scratch = core::slice::from_raw_parts_mut(out, bytes as usize);
        for (dst, &v) in scratch.chunks_exact_mut(width).zip(values) {
            match ty {
                0x140a => dst.copy_from_slice(&v.to_le_bytes()),
                0x1406 => dst.copy_from_slice(&(v as f32).to_le_bytes()),
                _ => {
                    let integer = (read_state::rounded(v) % 4294967296.) as i64 as i32;
                    dst.copy_from_slice(&integer.to_le_bytes());
                }
            }
        }
        bytes
    }

    pub fn grid(s: &mut State, n: i32, from: u32, to: u32) -> bool {
        if n < 1 { return fail(s, 0x501); }
        s[GRID..GRID + 3].copy_from_slice(&[n as u32, from, to]);
        true
    }

    pub fn point(s: &State, i: i32) -> f64 {
        let n = s[GRID] as i32;
        let from = f32::from_bits(s[GRID + 1]) as f64;
        let to = f32::from_bits(s[GRID + 2]) as f64;
        grid_point(i, n, from, to)
    }

    fn grid_point(i: i32, n: i32, from: f64, to: f64) -> f64 {
        if i == 0 { from } else if i == n { to } else { from + i as f64 * (to - from) / n as f64 }
    }

    pub fn grid2(s: &mut State, p: &[u32]) -> bool {
        if (p[0] as i32) < 1 || (p[5] as i32) < 1 { return fail(s, 0x501); }
        s[SEGMENTS..DOMAIN].copy_from_slice(&[p[0], p[5]]);
        s[DOMAIN..DOMAIN + 4].copy_from_slice(&p[1..5]);
        s[DOMAIN + 4..MAPS].copy_from_slice(&p[6..10]);
        true
    }

    pub fn point2(s: &State, i: i32, j: i32) -> (f64, f64) {
        let domain = &s[DOMAIN..MAPS];
        (grid_point(i, s[SEGMENTS] as i32, matrix::double(domain, 0), matrix::double(domain, 1)),
         grid_point(j, s[SEGMENTS + 1] as i32, matrix::double(domain, 2), matrix::double(domain, 3)))
    }

    // Enable bits follow the same curve-then-surface order as Maps.
    pub fn bit(key: u32) -> u32 {
        1 << if key < 0xdb0 { key - 0xd90 } else { key - 0xdb0 + WIDTHS.len() as u32 }
    }

    fn weights(degree: usize, t: f64) -> [f64; MAX_ORDER] {
        let mut complement = [1.; MAX_ORDER];
        for i in 1..=degree {
            complement[i] = complement[i - 1] * (1. - t);
        }
        let mut result = [0.; MAX_ORDER];
        let mut power = 1.;
        let mut binomial = 1.;
        for i in 0..=degree {
            result[i] = binomial * power * complement[degree - i];
            power *= t;
            binomial = binomial * (degree - i) as f64 / (i + 1) as f64;
        }
        result
    }

    fn slopes(degree: usize, t: f64) -> [f64; MAX_ORDER] {
        let mut result = [0.; MAX_ORDER];
        if degree != 0 {
            let lower = weights(degree - 1, t);
            let mut previous = 0.;
            for i in 0..=degree {
                result[i] = degree as f64 * (previous - lower[i]);
                previous = lower[i];
            }
        }
        result
    }

    impl Map {
        // Coefficients are packed with v varying fastest. Curves have v order one.
        fn sample(&self, width: usize, u: f64, v: f64, normal: Option<&mut [u32]>) -> [f64; 4] {
            let [a, b, c, d] = self.domain;
            let (u, v) = ((u - a) / (b - a), (v - c) / (d - c));
            let [nu, nv] = self.order;
            let bu = weights(nu - 1, u);
            let bv = weights(nv - 1, v);
            let sum = |x: &[f64], y: &[f64]| {
                let mut value = [0.; 4];
                for i in 0..nu {
                    for j in 0..nv {
                        let at = (i * nv + j) * width;
                        for k in 0..width {
                            value[k] += x[i] * y[j] * self.coefficients[at + k];
                        }
                    }
                }
                value
            };
            let value = sum(&bu, &bv);
            if let Some(out) = normal {
                // Differentiate in the unit domain, projecting homogeneous
                // tangents before taking the cross product (the w² cancels).
                let mut du = sum(&slopes(nu - 1, u), &bv);
                let mut dv = sum(&bu, &slopes(nv - 1, v));
                if width == 4 {
                    for i in 0..3 {
                        du[i] = du[i] * value[3] - value[i] * du[3];
                        dv[i] = dv[i] * value[3] - value[i] * dv[3];
                    }
                }
                let n = matrix::normalized(du[1]*dv[2] - du[2]*dv[1],
                    du[2]*dv[0] - du[0]*dv[2], du[0]*dv[1] - du[1]*dv[0]);
                out.copy_from_slice(&n.map(|x| (x as f32).to_bits()));
            }
            value
        }
    }

    fn position_map(mask: u32) -> Option<usize> {
        (7..=8).rev().find(|&i| mask & (1 << i) != 0)
    }

    // Reserve all strips before drawing. Either inclusive axis can span 2^32 points.
    unsafe fn begin_mesh(s: &mut State, primitive: u32, count: u64) -> bool {
        if !begin(s, primitive) { return false; }
        let bytes = count.saturating_mul(stride(s) as u64);
        if bytes > LIMIT as u64 || space(s, bytes as u32).is_none() {
            s[ACTIVE] = 0;
            return false;
        }
        true
    }

    pub unsafe fn mesh(s: &mut State, mode: u32, first: i32, last: i32) -> bool {
        let primitive = match mode {
            0x1b00 => 0, // POINTS
            0x1b01 => 3, // LINE_STRIP
            _ => return fail(s, 0x500),
        };
        if first > last || position_map(s[ENABLED]).is_none() {
            return true;
        }
        let count = (last as i64 - first as i64 + 1) as u64;
        if !begin_mesh(s, primitive, count) { return false; }
        for i in first..=last {
            if !vertex(s, point(s, i), None) {
                s[ACTIVE] = 0;
                s[super::END] = s[START];
                return false;
            }
        }
        end(s)
    }

    pub unsafe fn mesh2(s: &mut State, mode: u32, i1: i32, i2: i32, j1: i32, j2: i32) -> bool {
        let primitive = match mode {
            0x1b00 => 0, // POINTS
            0x1b01 => 3, // LINE_STRIP
            0x1b02 => 8, // QUAD_STRIP
            _ => return fail(s, 0x500),
        };
        if i1 > i2 || j1 > j2 || position_map(s[ENABLED] >> WIDTHS.len()).is_none() {
            return true;
        }
        let width = (i2 as i64 - i1 as i64 + 1) as u64;
        let height = (j2 as i64 - j1 as i64 + 1) as u64;
        let rows = match primitive {
            0 => height,
            3 => 2 * height, // Each point occurs in both a row and a column.
            _ => 2 * (height - 1),
        };
        if rows == 0 { return true; }
        if !begin_mesh(s, primitive, width.saturating_mul(rows)) { return false; }
        let sample = |s: &mut State, i, j| {
            let (u, v) = point2(s, i, j);
            if vertex(s, u, Some(v)) { return true; }
            s[ACTIVE] = 0;
            s[super::END] = s[START];
            false
        };
        let next_strip = |s: &mut State| end(s) && begin(s, primitive);
        let last_row = if primitive == 8 { j2 - 1 } else { j2 };
        for j in j1..=last_row {
            if primitive != 0 && j != j1 && !next_strip(s) { return false; }
            for i in i1..=i2 {
                if !sample(s, i, j) { return false; }
                if primitive == 8 && !sample(s, i, j + 1) { return false; }
            }
        }
        if primitive == 3 {
            for i in i1..=i2 {
                if !next_strip(s) { return false; }
                for j in j1..=j2 {
                    if !sample(s, i, j) { return false; }
                }
            }
        }
        end(s)
    }

    pub unsafe fn vertex(s: &mut State, u: f64, v: Option<f64>) -> bool {
        let base = if v.is_some() { WIDTHS.len() } else { 0 };
        let mask = s[ENABLED] >> base;
        let on = |i: usize| mask & (1 << i) != 0;
        let Some(position) = position_map(mask) else { return true; };
        let auto = v.is_some() && raster::capability(s, 0xd80) == Some(true);
        let maps = (s[MAPS] as *const Maps).as_ref();
        let evaluate = |target: usize, out: &mut [u32], normal: Option<&mut [u32]>| {
            let width = WIDTHS[target];
            let value = match maps.and_then(|m| (m[base + target] as *const Map).as_ref()) {
                Some(map) => map.sample(width, u, v.unwrap_or(0.), normal),
                None => {
                    if let Some(n) = normal { n.fill(0); }
                    initial(target)
                }
            };
            for i in 0..width { out[i] = (value[i] as f32).to_bits(); }
        };
        // Override only this vertex's snapshot. RGBA draws have no index input.
        snapshot(s, |vertex| {
            let (pos, attrs) = vertex.split_at_mut(4);
            let normal = &mut attrs[..3];
            if !auto && on(2) { evaluate(2, normal, None); }
            evaluate(position, pos, auto.then_some(normal));
            if on(0) { evaluate(0, &mut vertex[8..12], None); }
            if let Some(tex) = (3..=6).rev().find(|&i| on(i)) {
                vertex[12..16].copy_from_slice(&[0, 0, 0, 1f32.to_bits()]);
                evaluate(tex, &mut vertex[12..16], None);
            }
        })
    }
}
