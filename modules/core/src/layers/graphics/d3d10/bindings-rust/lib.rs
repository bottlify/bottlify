/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What a Direct3D 10 or 11 context holds bound, kept by one walk over the records of the
//! program's ring (`bindings.js`). `pipeline.js` is the reference it is held to. Each place is told
//! by a 32-bit word: a device's head, and a block for each context. An object is a number, 0 none,
//! with a row that says what of a resource a view reaches and how often it is bound.

#![no_std]

use core::ptr::{read, write};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/// The head: its rows, and how many; the table from the program's pointers to numbers, pairs of
/// words, and its mask; what its contexts keep alive (`KEEPS`); then what a walk tells.
const ROWS: u32 = 0;
const ROW_COUNT: u32 = 1;
const NAMES: u32 = 2;
const MASK: u32 = 3;
const KEEPS: u32 = 4;
/// What was bound otherwise than asked, a bit each (`SAID_`), and the calls past their slots, a
/// bit each by slot.
const SAID: u32 = 5;
const PAST: u32 = 6;
/// The records that are the host's too, by word, and the objects nothing holds bound any more.
const HOSTS: u32 = 10;
const LOOSE: u32 = 11;
const HOST_LIST: u32 = 16;
const LOOSE_LIST: u32 = HOST_LIST + LISTED;
const LISTED: u32 = 512;
/// Twice what one record may let go of: every target, the depth's and every view over one.
const MOST_LOOSE: u32 = TARGET_SLOTS + 1 + STAGES * VIEWS;
const LOOSE_ROOM: u32 = MOST_LOOSE * 2;
const HEAD: u32 = LOOSE_LIST + LOOSE_ROOM;

/// Direct3D 11's contexts hold all they bind, Direct3D 10's device its rasterizer state alone.
const KEEPS_ALL: u32 = 1;
const KEEPS_RASTERIZER: u32 = 2;

const SAID_SET_NONE: u32 = 1;
const SAID_UNBOUND: u32 = 2;

/// A row: how often it is bound, whether the program or its device still has it, the resource a
/// view is of, what it reaches of it, its `FLAG_`s, and a target's size and samples.
const HOLDS: u32 = 0;
const LIVE: u32 = 1;
const RESOURCE: u32 = 2;
const MIP: u32 = 3;
const LEVELS: u32 = 4;
const FIRST: u32 = 5;
const COUNT: u32 = 6;
const FLAGS: u32 = 7;
const WIDTH: u32 = 8;
const HEIGHT: u32 = 9;
const SAMPLES: u32 = 10;
const ROW: u32 = 12;
const FLAG_RANGE: u32 = 1;
const FLAG_VOLUME: u32 = 2;
const FLAG_STENCIL: u32 = 4;
const FLAG_KEEPS_DEPTH: u32 = 8;
const FLAG_KEEPS_STENCIL: u32 = 16;

/// A stage: its shader, constant buffers with the window of each, views and samplers.
const SHADER: u32 = 0;
const BUFFERS: u32 = 1;
const WINDOW_FIRST: u32 = BUFFERS + CONSTANTS;
const WINDOW_COUNT: u32 = WINDOW_FIRST + CONSTANTS;
const RESOURCES: u32 = WINDOW_COUNT + CONSTANTS;
const SAMPLERS: u32 = RESOURCES + VIEWS;
const STAGE: u32 = SAMPLERS + SAMPLED;
const CONSTANTS: u32 = 14;
const VIEWS: u32 = 128;
const SAMPLED: u32 = 16;
const WHOLE: u32 = 4096;
/// The stages, in this order.
const VS: u32 = 0;
const GS: u32 = 3;
const PS: u32 = 4;
const STAGES: u32 = 6;

/// A context's block, after its stages.
const LAYOUT: u32 = STAGES * STAGE;
const VERTICES: u32 = LAYOUT + 1;
const STRIDES: u32 = VERTICES + STREAMS;
const OFFSETS: u32 = STRIDES + STREAMS;
const STREAMS: u32 = 32;
const INDICES: u32 = OFFSETS + STREAMS;
const INDEX_FORMAT: u32 = INDICES + 1;
const INDEX_OFFSET: u32 = INDICES + 2;
const TOPOLOGY: u32 = INDICES + 3;
const RASTERIZER: u32 = INDICES + 4;
const TARGETS: u32 = INDICES + 5;
const TARGET_SLOTS: u32 = 8;
const DEPTH: u32 = TARGETS + TARGET_SLOTS;
const PIXEL_VIEWS: u32 = DEPTH + 1;
const COMPUTE_VIEWS: u32 = PIXEL_VIEWS + WRITTEN;
const WRITTEN: u32 = 64;
const BLEND: u32 = COMPUTE_VIEWS + WRITTEN;
const FACTOR: u32 = BLEND + 1;
const SAMPLE_MASK: u32 = FACTOR + 4;
const DEPTH_STATE: u32 = SAMPLE_MASK + 1;
const STENCIL_REF: u32 = DEPTH_STATE + 1;
const STREAMED: u32 = STENCIL_REF + 1;
const STREAMED_OFFSETS: u32 = STREAMED + STREAMED_SLOTS;
const STREAMED_SLOTS: u32 = 4;
const PREDICATE: u32 = STREAMED_OFFSETS + STREAMED_SLOTS;
const PREDICATE_VALUE: u32 = PREDICATE + 1;
const VIEWPORT_COUNT: u32 = PREDICATE + 2;
const SCISSOR_COUNT: u32 = PREDICATE + 3;
const SCISSORS: u32 = PREDICATE + 4;
const AREAS: u32 = 16;
/// Doubles from here on: a viewport's numbers, which are whole in one version and floats in the
/// other, and what the draws came to (`Totals`).
const VIEWPORTS: u32 = (SCISSORS + AREAS * 4 + 1) & !1;
const TOTALS: u32 = VIEWPORTS + AREAS * 12;
const BLOCK: u32 = TOTALS + 10;
const TOTAL_VERTICES: u32 = TOTALS;
const TOTAL_PRIMITIVES: u32 = TOTALS + 2;
const TOTAL_SHADED: u32 = TOTALS + 4;
const TOTAL_COLOURED: u32 = TOTALS + 6;
const TOTAL_SAMPLES: u32 = TOTALS + 8;

#[inline(always)]
unsafe fn get(at: u32) -> u32 {
    read((at as usize * 4) as *const u32)
}
#[inline(always)]
unsafe fn set(at: u32, value: u32) {
    write((at as usize * 4) as *mut u32, value)
}
#[inline(always)]
unsafe fn number(at: u32) -> f64 {
    read((at as usize * 4) as *const f64)
}
#[inline(always)]
unsafe fn set_number(at: u32, value: f64) {
    write((at as usize * 4) as *mut f64, value)
}
#[inline(always)]
unsafe fn row(head: u32, object: u32) -> u32 {
    get(head + ROWS) + object * ROW
}

// The program's pointers.

#[inline(always)]
fn hashed(pointer: u32) -> u32 {
    (pointer >> 2).wrapping_mul(0x9e37_79b1) >> 12
}
/// Where a pointer's pair is, or the empty one it would have.
#[inline(always)]
unsafe fn pair_of(head: u32, pointer: u32) -> u32 {
    let mask = get(head + MASK);
    let mut slot = hashed(pointer) & mask;
    loop {
        let at = get(head + NAMES) + slot * 2;
        let there = get(at);
        if there == pointer || there == 0 {
            return at;
        }
        slot = (slot + 1) & mask;
    }
}
/// The object a record names by the program's pointer; none for one that is no object's.
#[inline(always)]
unsafe fn named(head: u32, pointer: u32) -> u32 {
    if pointer == 0 { 0 } else { get(pair_of(head, pointer) + 1) }
}

/// The object a pointer names from now on, 0 for none. The table has always an empty pair.
#[no_mangle]
pub unsafe extern "C" fn name(head: u32, pointer: u32, object: u32) {
    let mut at = pair_of(head, pointer);
    if object != 0 {
        set(at, pointer);
        set(at + 1, object);
        return;
    }
    if get(at) == 0 {
        return;
    }
    // Those after it that were put past it come back over it: no pair is ever marked as gone.
    let (names, mask) = (get(head + NAMES), get(head + MASK));
    let mut slot = (at - names) / 2;
    loop {
        slot = (slot + 1) & mask;
        let from = names + slot * 2;
        let pointer = get(from);
        if pointer == 0 {
            break;
        }
        let home = hashed(pointer) & mask;
        let hole = (at - names) / 2;
        if slot.wrapping_sub(home) & mask >= slot.wrapping_sub(hole) & mask {
            set(at, pointer);
            set(at + 1, get(from + 1));
            at = from;
        }
    }
    set(at, 0);
    set(at + 1, 0);
}

// What is held.

#[inline(always)]
unsafe fn hold(head: u32, object: u32) {
    if object != 0 {
        let at = row(head, object) + HOLDS;
        set(at, get(at) + 1);
    }
}
#[inline(always)]
unsafe fn drop_hold(head: u32, object: u32) {
    if object == 0 {
        return;
    }
    let at = row(head, object) + HOLDS;
    let left = get(at) - 1;
    set(at, left);
    if left == 0 {
        let count = get(head + LOOSE);
        set(head + LOOSE_LIST + count, object);
        set(head + LOOSE, count + 1);
    }
}
#[inline(always)]
unsafe fn keeps(head: u32, what: u32) -> bool {
    get(head + KEEPS) & what != 0
}
/// Whether what a slot holds is there still: a context that keeps its bindings has none gone.
#[inline(always)]
unsafe fn alive(head: u32, object: u32) -> bool {
    object != 0 && { let at = row(head, object); get(at + LIVE) | get(at + HOLDS) != 0 }
}
/// One object in a place, held before the one there is let go of.
#[inline(always)]
unsafe fn swap(head: u32, at: u32, object: u32, keep: bool) {
    let old = get(at);
    if keep && old != object {
        hold(head, object);
        drop_hold(head, old);
    }
    set(at, object);
}

// A view and what is drawn into.

/// Whether a shader reading through `view` would read what `output` writes.
#[inline(always)]
unsafe fn reads(head: u32, view: u32, output: u32, depth: bool) -> bool {
    let (a, b) = (row(head, view), row(head, output));
    let resource = get(a + RESOURCE);
    if resource == 0 || resource != get(b + RESOURCE) {
        return false;
    }
    let (one, other) = (get(a + FLAGS), get(b + FLAGS));
    if one & other & FLAG_RANGE != 0 {
        let meet = |from: u32, count: u32| {
            get(a + from) < get(b + from) + get(b + count)
                && get(b + from) < get(a + from) + get(a + count)
        };
        if !meet(MIP, LEVELS) || (one | other) & FLAG_VOLUME == 0 && !meet(FIRST, COUNT) {
            return false;
        }
    }
    let kept = if one & FLAG_STENCIL != 0 { FLAG_KEEPS_STENCIL } else { FLAG_KEEPS_DEPTH };
    !depth || other & kept == 0
}
unsafe fn reads_target(head: u32, context: u32, view: u32) -> bool {
    for slot in 0..TARGET_SLOTS {
        let target = get(context + TARGETS + slot);
        if target != 0 && reads(head, view, target, false) {
            return true;
        }
    }
    let depth = get(context + DEPTH);
    depth != 0 && reads(head, view, depth, true)
}
/// Every stage's views over what is drawn into now, unbound, as the runtime does.
unsafe fn unbind_targets(head: u32, context: u32) {
    for stage in 0..STAGES {
        for slot in 0..VIEWS {
            let at = context + stage * STAGE + RESOURCES + slot;
            let view = get(at);
            if view != 0 && reads_target(head, context, view) {
                swap(head, at, 0, keeps(head, KEEPS_ALL));
                set(head + SAID, get(head + SAID) | SAID_UNBOUND);
            }
        }
    }
}

// The setters.

#[inline(always)]
fn past(start: u32, count: u32, slots: u32) -> bool {
    count > slots || start > slots - count
}
#[inline(always)]
unsafe fn say_past(head: u32, slot: u32) {
    let at = head + PAST + slot / 32;
    set(at, get(at) | 1 << (slot % 32));
}
/// A run of objects into places. All are held before one is let go of: what moves from a slot to
/// another is never loose between.
#[inline(always)]
unsafe fn put(head: u32, to: u32, count: u32, object: impl Fn(u32) -> u32) {
    let keep = keeps(head, KEEPS_ALL);
    if keep {
        for index in 0..count {
            hold(head, object(index));
        }
    }
    for index in 0..count {
        let old = get(to + index);
        set(to + index, object(index));
        if keep {
            drop_hold(head, old);
        }
    }
}
/// A run replacing all `slots` there are.
#[inline(always)]
unsafe fn replace(head: u32, to: u32, slots: u32, count: u32, object: impl Fn(u32) -> u32) {
    put(head, to, slots, |index| if index < count { object(index) } else { 0 });
}

/// A record's calls, by the slots of Direct3D 10's device, and the two past them (`commands.js`).
const VS_BUFFERS: u32 = 3;
const PS_RESOURCES: u32 = 4;
const PS_SHADER: u32 = 5;
const PS_SAMPLERS: u32 = 6;
const VS_SHADER: u32 = 7;
const DRAW_INDEXED: u32 = 8;
const DRAW: u32 = 9;
const PS_BUFFERS: u32 = 10;
const INPUT_LAYOUT: u32 = 11;
const VERTEX_BUFFERS: u32 = 12;
const INDEX_BUFFER: u32 = 13;
const DRAW_INDEXED_INSTANCED: u32 = 14;
const DRAW_INSTANCED: u32 = 15;
const GS_BUFFERS: u32 = 16;
const GS_SHADER: u32 = 17;
const PRIMITIVES: u32 = 18;
const VS_RESOURCES: u32 = 19;
const VS_SAMPLERS: u32 = 20;
const GS_RESOURCES: u32 = 22;
const GS_SAMPLERS: u32 = 23;
const RENDER_TARGETS: u32 = 24;
const BLEND_STATE: u32 = 25;
const DEPTH_STENCIL_STATE: u32 = 26;
const RASTERIZER_STATE: u32 = 29;
const SET_VIEWPORTS: u32 = 30;
const SET_SCISSORS: u32 = 31;
const UPDATE: u32 = 34;
const CLEAR_TARGET: u32 = 35;
const CLEAR_DEPTH: u32 = 36;
const BUFFER_UNMAP: u32 = 98;
const FLOAT_VIEWPORTS: u32 = 99;

/// The stage a record's call is of, and what of it: one past a stage's words where it is none's.
#[inline(always)]
fn of_stage(call: u32) -> (u32, u32) {
    if call == VS_SHADER { (VS, SHADER) }
    else if call == PS_SHADER { (PS, SHADER) }
    else if call == GS_SHADER { (GS, SHADER) }
    else if call == VS_BUFFERS { (VS, BUFFERS) }
    else if call == PS_BUFFERS { (PS, BUFFERS) }
    else if call == GS_BUFFERS { (GS, BUFFERS) }
    else if call == VS_RESOURCES { (VS, RESOURCES) }
    else if call == PS_RESOURCES { (PS, RESOURCES) }
    else if call == GS_RESOURCES { (GS, RESOURCES) }
    else if call == VS_SAMPLERS { (VS, SAMPLERS) }
    else if call == PS_SAMPLERS { (PS, SAMPLERS) }
    else if call == GS_SAMPLERS { (GS, SAMPLERS) }
    else { (0, STAGE) }
}

/// A stage's run of slots: constant buffers, views or samplers, by where they begin in it.
#[inline(always)]
unsafe fn stage_slots(head: u32, context: u32, call: u32, stage: u32, what: u32, start: u32,
    count: u32, object: impl Fn(u32) -> u32) {
    let slots = if what == BUFFERS { CONSTANTS } else if what == RESOURCES { VIEWS }
        else { SAMPLED };
    if past(start, count, slots) {
        return say_past(head, call);
    }
    let to = context + stage * STAGE + what + start;
    if what != RESOURCES {
        put(head, to, count, object);
        if what == BUFFERS {
            for index in 0..count {
                set(to + index + CONSTANTS, 0);
                set(to + index + CONSTANTS * 2, WHOLE);
            }
        }
        return;
    }
    // A view of what is drawn into is set as none, as the runtime forces it to.
    put(head, to, count, |index| {
        let view = object(index);
        if view != 0 && reads_target(head, context, view) {
            set(head + SAID, get(head + SAID) | SAID_SET_NONE);
            return 0;
        }
        view
    });
}

#[inline(always)]
unsafe fn targets(head: u32, context: u32, call: u32, count: u32, depth: u32,
    object: impl Fn(u32) -> u32) {
    if past(0, count, TARGET_SLOTS) {
        return say_past(head, call);
    }
    replace(head, context + TARGETS, TARGET_SLOTS, count, object);
    swap(head, context + DEPTH, depth, keeps(head, KEEPS_ALL));
    unbind_targets(head, context);
}

/// What the input assembler makes of so many vertices or indices.
#[inline(always)]
fn primitives(topology: u32, count: f64) -> f64 {
    let (taken, by) = if topology == 1 { (0.0, 1.0) }
        else if topology == 2 { (0.0, 2.0) }
        else if topology == 3 { (1.0, 1.0) }
        else if topology == 4 { (0.0, 3.0) }
        else if topology == 5 { (2.0, 1.0) }
        else if topology == 10 { (0.0, 4.0) }
        else if topology == 11 { (3.0, 1.0) }
        else if topology == 12 { (0.0, 6.0) }
        else if topology == 13 { return most(whole(count / 2.0) - 2.0, 0.0) }
        else { return 0.0 };
    most(whole((count - taken) / by), 0.0)
}
/// Of what is no less than zero.
#[inline(always)]
fn whole(of: f64) -> f64 {
    of as i64 as f64
}
#[inline(always)]
fn most(a: f64, b: f64) -> f64 {
    if a > b { a } else { b }
}
#[inline(always)]
fn least(a: f64, b: f64) -> f64 {
    if a < b { a } else { b }
}

/// A draw, by what queries are answered of it where nothing draws (`queries.js`).
#[no_mangle]
pub unsafe extern "C" fn drawn(head: u32, context: u32, count: u32, instances: u32) {
    let vertices = count as f64 * instances as f64;
    let add = |at: u32, more: f64| set_number(context + at, number(context + at) + more);
    let made = primitives(get(context + TOPOLOGY), count as f64) * instances as f64;
    add(TOTAL_VERTICES, vertices);
    add(TOTAL_PRIMITIVES, made);
    if alive(head, get(context + VS * STAGE + SHADER)) {
        add(TOTAL_SHADED, vertices);
    }
    let mut target = 0;
    for slot in 0..TARGET_SLOTS {
        let one = get(context + TARGETS + slot);
        if alive(head, one) {
            target = one;
            break;
        }
    }
    if target == 0 && alive(head, get(context + DEPTH)) {
        target = get(context + DEPTH);
    }
    if made == 0.0 || get(context + VIEWPORT_COUNT) == 0 || target == 0 {
        return;
    }
    let size = row(head, target);
    let side = |at: u32, wide: u32| {
        let from = number(context + VIEWPORTS + at);
        let length = number(context + VIEWPORTS + at + 4);
        most(least(get(size + wide) as f64, from + length) - most(from, 0.0), 0.0)
    };
    let covered = side(0, WIDTH) * side(2, HEIGHT) * get(size + SAMPLES) as f64 * instances as f64;
    add(TOTAL_SAMPLES, covered);
    if alive(head, get(context + PS * STAGE + SHADER)) {
        add(TOTAL_COLOURED, covered);
    }
}

/// The records of a ring from `at` on, before `end`, both words of the run's memory: what they
/// bind is bound. Where it stopped: `end`, before a record no routine writes, or before one that
/// the lists have no room for, which the host empties and goes on.
#[no_mangle]
pub unsafe extern "C" fn walk(head: u32, context: u32, at: u32, end: u32) -> u32 {
    let mut at = at;
    while at < end {
        let call = get(at);
        let length = get(at + 1) >> 2;
        if length < 2 || length > end - at || get(head + HOSTS) == LISTED
            || get(head + LOOSE) + MOST_LOOSE > LOOSE_ROOM {
            break;
        }
        let args = at + 2;
        let keep = keeps(head, KEEPS_ALL);
        let (stage, what) = of_stage(call);
        if what == SHADER {
            swap(head, context + stage * STAGE, named(head, get(args)), keep);
        } else if what != STAGE {
            stage_slots(head, context, call, stage, what, get(args), get(args + 1),
                |index| named(head, get(args + 2 + index)));
        } else if call == DRAW_INDEXED || call == DRAW {
            drawn(head, context, get(args), 1);
        } else if call == DRAW_INDEXED_INSTANCED || call == DRAW_INSTANCED {
            drawn(head, context, get(args), get(args + 1));
        } else if call == VERTEX_BUFFERS {
            let (start, count) = (get(args), get(args + 1));
            if past(start, count, STREAMS) {
                say_past(head, call);
            } else {
                put(head, context + VERTICES + start, count,
                    |index| named(head, get(args + 2 + index)));
                for index in 0..count {
                    set(context + STRIDES + start + index, get(args + 2 + count + index));
                    set(context + OFFSETS + start + index, get(args + 2 + count * 2 + index));
                }
            }
        } else if call == INPUT_LAYOUT {
            swap(head, context + LAYOUT, named(head, get(args)), keep);
        } else if call == INDEX_BUFFER {
            swap(head, context + INDICES, named(head, get(args)), keep);
            set(context + INDEX_FORMAT, get(args + 1));
            set(context + INDEX_OFFSET, get(args + 2));
        } else if call == PRIMITIVES {
            set(context + TOPOLOGY, get(args));
        } else if call == RENDER_TARGETS {
            targets(head, context, call, get(args), named(head, get(args + 1)),
                |index| named(head, get(args + 2 + index)));
        } else if call == BLEND_STATE {
            swap(head, context + BLEND, named(head, get(args)), keep);
            set(context + SAMPLE_MASK, get(args + 1));
            for index in 0..4 {
                set(context + FACTOR + index,
                    if get(args + 2) == 0 { 1f32.to_bits() } else { get(args + 3 + index) });
            }
        } else if call == DEPTH_STENCIL_STATE {
            swap(head, context + DEPTH_STATE, named(head, get(args)), keep);
            set(context + STENCIL_REF, get(args + 1));
        } else if call == RASTERIZER_STATE {
            swap(head, context + RASTERIZER, named(head, get(args)),
                keeps(head, KEEPS_ALL | KEEPS_RASTERIZER));
        } else if call == SET_VIEWPORTS || call == FLOAT_VIEWPORTS {
            let count = get(args);
            if past(0, count, AREAS) {
                say_past(head, SET_VIEWPORTS);
            } else {
                set(context + VIEWPORT_COUNT, count);
                for word in 0..count * 6 {
                    let given = get(args + 1 + word);
                    let part = word % 6;
                    set_number(context + VIEWPORTS + word * 2,
                        if call == FLOAT_VIEWPORTS || part > 3 { f32::from_bits(given) as f64 }
                        else if part < 2 { given as i32 as f64 } else { given as f64 });
                }
            }
        } else if call == SET_SCISSORS {
            let count = get(args);
            if past(0, count, AREAS) {
                say_past(head, call);
            } else {
                set(context + SCISSOR_COUNT, count);
                for word in 0..count * 4 {
                    set(context + SCISSORS + word, get(args + 1 + word));
                }
            }
        } else if call == BUFFER_UNMAP || call == UPDATE {
            let count = get(head + HOSTS);
            set(head + HOST_LIST + count, at);
            set(head + HOSTS, count + 1);
        } else if call != CLEAR_TARGET && call != CLEAR_DEPTH {
            break;
        }
        at += length;
    }
    at
}

// A context's life.

/// A fresh context's bindings. Nothing is let go of: `hold_all` first, of one that held any.
#[no_mangle]
pub unsafe extern "C" fn fresh(context: u32) {
    for word in 0..TOTALS {
        set(context + word, 0);
    }
    for stage in 0..STAGES {
        for slot in 0..CONSTANTS {
            set(context + stage * STAGE + WINDOW_COUNT + slot, WHOLE);
        }
    }
    for index in 0..4 {
        set(context + FACTOR + index, 1f32.to_bits());
    }
    set(context + SAMPLE_MASK, u32::MAX);
}

pub mod layout {
    macro_rules! told {
        ($($name:ident)*) => { $(
            #[allow(non_snake_case)]
            #[no_mangle]
            pub extern "C" fn $name() -> u32 { super::$name }
        )* };
    }
    told! { HEAD ROWS ROW_COUNT NAMES MASK KEEPS SAID PAST HOSTS LOOSE HOST_LIST LOOSE_LIST ROW
        HOLDS LIVE RESOURCE MIP LEVELS FIRST COUNT FLAGS WIDTH HEIGHT SAMPLES BLOCK STAGE SHADER BUFFERS
        WINDOW_FIRST WINDOW_COUNT RESOURCES SAMPLERS LAYOUT VERTICES STRIDES OFFSETS INDICES
        INDEX_FORMAT INDEX_OFFSET TOPOLOGY RASTERIZER TARGETS DEPTH PIXEL_VIEWS COMPUTE_VIEWS BLEND
        FACTOR SAMPLE_MASK DEPTH_STATE STENCIL_REF STREAMED STREAMED_OFFSETS PREDICATE
        PREDICATE_VALUE VIEWPORT_COUNT SCISSOR_COUNT SCISSORS VIEWPORTS TOTALS }
}
