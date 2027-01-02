/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Per-context query names and measurements. Draw lists carry measurement
//! serials so late GPU replies cannot change a reused name.
use super::*;

const TABLE: usize = sync::END;
const LEN: usize = TABLE + 1;
const CAP: usize = LEN + 1;
const SERIAL: usize = CAP + 1;
const ENDS: usize = SERIAL + 1;
const CONDITION: usize = ENDS + 1;
const WAITING: usize = CONDITION + 1;
const RETIRED: usize = WAITING + 1;
const ACTIVE: usize = RETIRED + 1;
const LIST_IDS: usize = ACTIVE + 12;
pub(super) const END: usize = LIST_IDS + 3;
const SAMPLES: u32 = 0x8914;
const ANY: u32 = 0x8c2f;
const CONSERVATIVE: u32 = 0x8d6a;
const ELAPSED: u32 = 0x88bf;
const GENERATED: u32 = 0x8c87;
const WRITTEN: u32 = 0x8c88;
const TIMESTAMP: u32 = 0x8e28;
// A recorded context receives one complete count from its twin instead
// of one partial count per local GPU pass.
const UNTOLD: u32 = u32::MAX;
const LIMIT: usize = 1 << 20;

#[derive(Default, Clone, Copy)]
struct Query {
    name: u32,
    target: u32, // zero for a reserved name
    serial: u32,
    ended: u32,
    pending: u32,
    readers: u32,
    value: u64,
}

fn enter(s: &mut State) -> bool {
    if s[immediate::ACTIVE] == 0 {
        return true;
    }
    fail(s, 0x502);
    false
}

fn occlusion(target: u32) -> bool {
    matches!(target, SAMPLES | ANY | CONSERVATIVE)
}

// Three occlusion slots, one timer and four streams for each primitive target.
fn slot(s: &mut State, target: u32, index: u32) -> Option<usize> {
    let base = match target {
        SAMPLES => 0,
        ANY => 1,
        CONSERVATIVE => 2,
        ELAPSED => 3,
        GENERATED => 4,
        WRITTEN => 8,
        _ => {
            fail(s, 0x500);
            return None;
        }
    };
    let streams = if base >= 4 { 4 } else { 1 };
    if index >= streams {
        fail(s, 0x501);
        return None;
    }
    Some(ACTIVE + base + index as usize)
}

// The sorted prefix holds live names. The tail keeps retired measurements
// until the last GPU reply and any callers already waiting for it arrive.
unsafe fn table(s: &mut State) -> &mut [Query] {
    if s[LEN] == 0 {
        return &mut [];
    }
    core::slice::from_raw_parts_mut(s[TABLE] as *mut Query, s[LEN] as usize)
}

fn live(s: &State) -> usize {
    (s[LEN] - s[RETIRED]) as usize
}

unsafe fn position(s: &mut State, id: u32) -> Result<usize, usize> {
    let n = live(s);
    table(s)[..n].binary_search_by_key(&id, |q| q.name)
}

// These callers already validated the name. Unwrapping the Result directly
// pulls in Debug formatting for the insertion index and a Wasm table import.
unsafe fn live_index(s: &mut State, id: u32) -> usize {
    position(s, id).ok().expect("missing live query")
}

unsafe fn reserve_names(s: &mut State, n: usize) -> bool {
    let needed = s[LEN] as usize + n;
    if needed <= s[CAP] as usize {
        return true;
    }
    if needed > LIMIT {
        fail(s, 0x505);
        return false;
    }
    let cap = needed.max(16).next_power_of_two();
    let bytes = (cap * core::mem::size_of::<Query>()) as u32;
    let at = emit(38, core::ptr::null(), bytes, 0);
    if at == 0 {
        fail(s, 0x505);
        return false;
    }
    if s[TABLE] != 0 {
        core::ptr::copy_nonoverlapping(s[TABLE] as *const Query, at as *mut Query, s[LEN] as usize);
        emit(39, core::ptr::null(), s[TABLE], 0);
    }
    s[TABLE] = at;
    s[CAP] = cap as u32;
    true
}

unsafe fn retire(s: &mut State, i: usize) {
    let rows = table(s);
    let old = rows[i];
    rows.copy_within(i + 1.., i);
    if old.pending != 0 || old.readers != 0 {
        *rows.last_mut().unwrap() = old;
        s[RETIRED] += 1;
    } else {
        s[LEN] -= 1;
    }
}

unsafe fn collect(s: &mut State, i: usize) {
    if i >= live(s) && table(s)[i].pending == 0 && table(s)[i].readers == 0 {
        let last = s[LEN] as usize - 1;
        table(s).swap(i, last);
        s[RETIRED] -= 1;
        s[LEN] -= 1;
    }
}

unsafe fn insert(s: &mut State, i: usize, q: Query) {
    let p = (s[TABLE] as *mut Query).add(i);
    core::ptr::copy(p, p.add(1), s[LEN] as usize - i);
    p.write(q);
    s[LEN] += 1;
}

#[no_mangle]
pub unsafe extern "C" fn gen_queries(
    s: &mut State, target: u32, create: bool, count: i32, out: *mut u32,
) -> bool {
    if !enter(s) || (create && target != TIMESTAMP && slot(s, target, 0).is_none()) {
        return false;
    }
    if count < 0 {
        fail(s, 0x501);
        return false;
    }
    if !reserve_names(s, count as usize) {
        return false;
    }
    let mut i = 0;
    for k in 0..count as usize {
        while i < live(s) && table(s)[i].name == i as u32 + 1 {
            i += 1;
        }
        let name = i as u32 + 1;
        insert(s, i, Query {
            name,
            target: if create { target } else { 0 },
            ..Query::default()
        });
        out.add(k).write(name);
        i += 1;
    }
    true
}

#[no_mangle]
pub unsafe extern "C" fn is_query(s: &mut State, id: u32) -> bool {
    enter(s) && position(s, id).is_ok_and(|i| table(s)[i].target != 0)
}

fn busy(s: &State, id: u32) -> bool {
    s[ACTIVE..LIST_IDS].contains(&id)
}

// Preserve outstanding readers and late replies across reuse, including
// consecutive glQueryCounter calls on the same timestamp name.
unsafe fn measurement(s: &mut State, id: u32, pos: Result<usize, usize>) -> Option<usize> {
    let i = match pos {
        Ok(i) if table(s)[i].pending == 0 && table(s)[i].readers == 0 => i,
        other => {
            if !reserve_names(s, 1) {
                return None;
            }
            if let Ok(i) = other {
                retire(s, i);
            }
            let i = other.unwrap_or_else(|i| i);
            insert(s, i, Query { name: id, ..Query::default() });
            i
        }
    };
    s[SERIAL] = s[SERIAL].wrapping_add(1).max(1);
    Some(i)
}

#[no_mangle]
pub unsafe extern "C" fn begin_query(
    s: &mut State, target: u32, index: u32, id: u32, now: f64, twin: bool,
) {
    if !enter(s) {
        return;
    }
    let Some(at) = slot(s, target, index) else { return };
    let pos = position(s, id);
    let held = pos.map_or(0, |i| table(s)[i].target);
    if id == 0 || s[at] != 0 || busy(s, id)
        || (index == 0 && pos.is_err() && s[read_state::CORE] != 0)
        || (held != 0 && held != target && !(occlusion(held) && occlusion(target)))
    {
        fail(s, 0x502);
        return;
    }
    let Some(i) = measurement(s, id, pos) else { return };
    if occlusion(target) {
        drain(s);
    }
    table(s)[i] = Query {
        name: id, target, serial: s[SERIAL],
        pending: if twin && index == 0 { UNTOLD } else { 0 },
        value: if target == ELAPSED { now as u64 } else { 0 },
        ..Query::default()
    };
    s[at] = id;
}

unsafe fn finish(s: &mut State, i: usize) -> u64 {
    let q = &mut table(s)[i];
    if matches!(q.target, ANY | CONSERVATIVE) {
        q.value = (q.value != 0) as u64;
    }
    // Deliver both halves and the measurement number to the worker.
    let serial = q.serial;
    let value = q.value;
    emit(90, &q.ended, value as u32, (value >> 32) as u32);
    if serial != 0 && s[WAITING] == serial {
        s[WAITING] = 0;
        decide(s, value, s[CONDITION] == 4);
    }
    collect(s, i);
    value
}

unsafe fn end(s: &mut State, at: usize, now: f64) {
    let id = s[at];
    if id == 0 {
        fail(s, 0x502);
        return;
    }
    if at < ACTIVE + 3 {
        drain(s);
    }
    s[at] = 0;
    // The recorded twin numbers stream zero only. No other stream emits.
    if at > ACTIVE + 4 && at != ACTIVE + 8 {
        return;
    }
    s[ENDS] += 1;
    let ended = s[ENDS];
    let i = live_index(s, id);
    let q = &mut table(s)[i];
    q.ended = ended;
    if q.target == ELAPSED {
        q.value = (now as u64).saturating_sub(q.value);
    }
    if q.pending == 0 {
        finish(s, i);
    }
}

#[no_mangle]
pub unsafe extern "C" fn end_query(s: &mut State, target: u32, index: u32, now: f64) {
    if enter(s) {
        if let Some(at) = slot(s, target, index) {
            end(s, at, now);
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn delete_queries(s: &mut State, ids: *const u32, n: usize, now: f64) {
    if !enter(s) {
        return;
    }
    for &id in core::slice::from_raw_parts(ids, n) {
        let Ok(i) = position(s, id) else { continue };
        if let Some(k) = s[ACTIVE..LIST_IDS].iter().position(|&x| x == id) {
            end(s, ACTIVE + k, now);
        }
        retire(s, i);
    }
}

#[no_mangle]
pub unsafe extern "C" fn query_counter(s: &mut State, id: u32, target: u32, now: f64, twin: bool) {
    if !enter(s) {
        return;
    }
    if target != TIMESTAMP {
        fail(s, 0x500);
        return;
    }
    let Ok(i) = position(s, id) else {
        fail(s, 0x502);
        return;
    };
    if !matches!(table(s)[i].target, 0 | TIMESTAMP) {
        fail(s, 0x502);
        return;
    }
    let Some(i) = measurement(s, id, Ok(i)) else { return };
    s[ENDS] += 1;
    table(s)[i] = Query {
        name: id, target, serial: s[SERIAL], ended: s[ENDS],
        pending: if twin { UNTOLD } else { 0 },
        value: now as u64,
        ..Query::default()
    };
    if !twin {
        finish(s, i);
    }
}

// Poll by live name, but accept replies by end number even after retirement.
#[no_mangle]
pub unsafe extern "C" fn count_waited(s: &mut State, id: u32, target: *mut u32) -> u32 {
    let Ok(i) = position(s, id) else { return 0 };
    let q = table(s)[i];
    if q.pending != UNTOLD || q.ended == 0 {
        return 0;
    }
    target.write(q.target);
    q.ended
}

#[no_mangle]
pub unsafe extern "C" fn count_told(s: &mut State, ended: u32, value: f64) -> f64 {
    if ended == 0 {
        return -1.;
    }
    let Some(i) = table(s).iter().position(|q| q.ended == ended && q.pending == UNTOLD) else {
        return -1.;
    };
    let q = &mut table(s)[i];
    q.pending = 0;
    q.value = value as u64;
    finish(s, i) as f64
}

#[no_mangle]
pub extern "C" fn query_info(s: &mut State, target: u32, index: u32, key: u32, indexed: bool) -> f64 {
    if !enter(s) {
        return -1.;
    }
    if target == TIMESTAMP && !indexed && key == 0x8864 {
        return 64.;
    }
    let Some(at) = slot(s, target, index) else { return -1. };
    match key {
        0x8864 => if matches!(target, ANY | CONSERVATIVE) { 1. } else { 64. },
        0x8865 => s[at] as f64,
        _ => {
            fail(s, 0x500);
            -1.
        }
    }
}

// -1 leaves the caller's destination untouched. A lower value encodes the
// serial to resume after readback, even if the name has since been reused.
#[no_mangle]
pub unsafe extern "C" fn query_result(
    s: &mut State, id: u32, key: u32, buffered: bool,
    dst: usize, offset: i32, wide: bool, signed: bool, resume: u32,
) -> f64 {
    if resume == 0 && !enter(s) {
        return -1.;
    }
    let q = if resume != 0 {
        let Some(i) = table(s).iter().position(|q| q.serial == resume && q.readers > 0) else {
            return -1.;
        };
        table(s)[i].readers -= 1;
        let q = table(s)[i];
        collect(s, i);
        q
    } else {
        let Ok(i) = position(s, id) else {
            fail(s, 0x502);
            return -1.;
        };
        let q = table(s)[i];
        // JS permits nonblocking object polls of higher streams while
        // active. Buffer writes always require an ended measurement.
        if !buffered && (s[ACTIVE + 5..ACTIVE + 8].contains(&id)
            || s[ACTIVE + 9..LIST_IDS].contains(&id))
        {
            match key {
                0x8867 => return 0.,
                0x9194 => return -1.,
                0x8866 => {}
                _ => {
                    fail(s, 0x500);
                    return -1.;
                }
            }
        }
        if q.target == 0 || busy(s, id) {
            fail(s, 0x502);
            return -1.;
        }
        q
    };
    let size = if wide { 8 } else { 4 };
    if buffered && !buffer::query_range(s, dst, offset, size) {
        return -1.;
    }
    let value = match key {
        0x8867 => (q.pending == 0) as u64,
        0x8866 if q.pending != 0 => {
            let i = live_index(s, id);
            table(s)[i].readers += 1;
            return -1. - q.serial as f64;
        }
        0x9194 if q.pending != 0 => return -1.,
        0x8866 | 0x9194 => q.value,
        _ => {
            fail(s, 0x500);
            return -1.;
        }
    };
    if buffered {
        let max = if signed { i32::MAX as u64 } else { u32::MAX as u64 };
        let v = if wide { value } else { value.min(max) };
        buffer::write_query(s, dst, offset as u32, &v.to_le_bytes()[..size as usize]);
    }
    value as f64
}

fn decide(s: &mut State, value: u64, inverted: bool) {
    s[CONDITION] = if (value != 0) ^ inverted { 1 } else { 2 };
}

#[no_mangle]
pub unsafe extern "C" fn conditional_render(s: &mut State, id: u32, mode: u32, begin: bool) -> bool {
    if !enter(s) {
        return false;
    }
    if !begin {
        if s[CONDITION] == 0 {
            fail(s, 0x502);
        }
        s[CONDITION] = 0;
        s[WAITING] = 0;
        return false;
    }
    if !(0x8e13..=0x8e1a).contains(&mode) {
        fail(s, 0x500);
        return false;
    }
    let Ok(i) = position(s, id) else {
        fail(s, 0x501);
        return false;
    };
    let q = table(s)[i];
    if !occlusion(q.target) {
        fail(s, 0x501);
        return false;
    }
    if s[CONDITION] != 0 || busy(s, id) {
        fail(s, 0x502);
        return false;
    }
    let inverted = mode >= 0x8e17;
    if q.pending != 0 {
        s[CONDITION] = if inverted { 4 } else { 3 };
        s[WAITING] = q.serial;
        return true;
    }
    decide(s, q.value, inverted);
    false
}

pub(super) fn skip(s: &State) -> bool {
    s[CONDITION] == 2
}

pub(super) unsafe fn generated(s: &mut State, mode: u32, count: u32) {
    let id = s[ACTIVE + 4];
    if id == 0 {
        return;
    }
    // Count expanded lists before clipping, face splitting and point sprites.
    let n = match mode {
        0 => count,
        1 => count / 2,
        4 => count / 3,
        2 | 3 | 10 | 11 => immediate::expanded(mode, count).unwrap_or(0) / 2,
        _ => immediate::expanded(mode, count).unwrap_or(0) / 3,
    };
    let primitives = n as u64 * (s[instances::COUNT] as u64 + 1);
    // JS excludes draws whose count comes from the device's feedback counter.
    if id != 0 && !buffer::replaying(s) {
        let i = live_index(s, id);
        table(s)[i].value += primitives;
    }
}

/// Whether a query counts primitives.
pub(super) fn primitives(s: &State) -> bool {
    s[ACTIVE + 4] | s[ACTIVE + 8] != 0
}

/// The measurements of those the device will tell what a draw made and kept, 0 for none.
pub(super) unsafe fn told_later(s: &mut State) -> [u32; 2] {
    [4, 8].map(|k| {
        let id = s[ACTIVE + k];
        if id == 0 { return 0; }
        let i = live_index(s, id);
        let q = &mut table(s)[i];
        if q.pending == UNTOLD { return 0; }
        q.pending += 1;
        q.serial
    })
}

/// Primitives transform feedback had room for.
pub(super) unsafe fn written(s: &mut State, primitives: u32) {
    let id = s[ACTIVE + 8];
    if id != 0 {
        let i = live_index(s, id);
        table(s)[i].value += primitives as u64;
    }
}

pub(super) unsafe fn record(s: &mut State) -> u32 {
    if s[ACTIVE..ACTIVE + 3] == [0; 3] {
        return 0;
    }
    for k in 0..3 {
        let id = s[ACTIVE + k];
        s[LIST_IDS + k] = if let Ok(i) = position(s, id) {
            let q = &mut table(s)[i];
            if q.pending == UNTOLD {
                return 0;
            }
            q.pending += 1;
            q.serial
        } else {
            0
        };
    }
    s.as_ptr().add(LIST_IDS) as u32
}

#[no_mangle]
pub unsafe extern "C" fn query_samples(s: &mut State, serial: u32, first: u64, second: u64) {
    if serial == glsl::ASKED { return glsl::asked(s, first as u32, (first >> 32) as u32); }
    if let Some(i) = table(s).iter().position(|q| q.serial == serial && q.pending > 0 && q.pending != UNTOLD) {
        let q = &mut table(s)[i];
        q.value += match q.target {
            WRITTEN => first & 0xffff_ffff,
            GENERATED => first >> 32,
            _ => first + second,
        };
        q.pending -= 1;
        if q.pending == 0 && q.ended != 0 {
            finish(s, i);
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn release_queries(s: &mut State) {
    if s[TABLE] != 0 {
        emit(39, core::ptr::null(), s[TABLE], 0);
        s[TABLE..LIST_IDS + 3].fill(0);
    }
}
