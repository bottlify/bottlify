/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The pipelines made, by what each was made for. One is never moved, as the draws waiting, the
//! page and the groups of its textures know it by its number: where a table is full another of twice
//! its size follows it, and its numbers go on from there. The first is the state's own. Where no
//! other fits the last is filled up, and before the next draw all are let go of: a draw is made for
//! more time, never lost.
use super::*;

pub const WORDS_EACH: usize = 256; // the key's length, the key, what its draws gather
const TABLES: usize = 7;
const FIRST: usize = 512;
/// Their number, which has sixteen bits of a draw's word.
const MOST: usize = (FIRST << TABLES) - FIRST;
const _: () = assert!(MOST < 1 << 16);

#[derive(Clone, Copy)]
pub struct Table {
    at: *mut u32,
    used: usize,
}

pub struct More {
    tables: [Table; TABLES],
    /// How many streams of vertices each reads, and bytes of parameters, of the first table.
    layouts: [[u32; 2]; FIRST],
    crowded: bool,
}

/// The table a pipeline is in, and its place there.
fn split(id: usize) -> (usize, usize) {
    let table = ((id + FIRST) / FIRST).ilog2() as usize;
    (table, id + FIRST - (FIRST << table))
}

impl More {
    // Behind the records of its table.
    unsafe fn layout_at(&mut self, id: usize) -> Option<*mut [u32; 2]> {
        let (table, place) = split(id);
        if table == 0 { return Some(&raw mut self.layouts[place]); }
        let at = self.tables.get(table)?.at;
        if at.is_null() { return None; }
        Some((at.add((FIRST << table) * WORDS_EACH) as *mut [u32; 2]).add(place))
    }

    pub unsafe fn layout(&mut self, id: usize) -> Option<[u32; 2]> { self.layout_at(id).map(|at| *at) }

    pub unsafe fn set_layout(&mut self, id: usize, to: [u32; 2]) {
        if let Some(at) = self.layout_at(id) { *at = to; }
    }

    pub unsafe fn close(&mut self) {
        self.crowded = false;
        self.tables[0].used = 0;
        for table in &mut self.tables[1..] {
            if !table.at.is_null() { emit(39, core::ptr::null(), table.at as u32, 0); }
            *table = Table { at: core::ptr::null_mut(), used: 0 };
        }
    }

    unsafe fn open(&mut self, table: usize) -> bool {
        if table == TABLES { return false; }
        if table == 0 || !self.tables[table].at.is_null() { return true; }
        let bytes = (FIRST << table) * (WORDS_EACH + 2) * 4;
        let at = emit(38, core::ptr::null(), bytes as u32, 0);
        if at == 0 { return false; }
        (at as *mut u8).write_bytes(0, bytes);
        self.tables[table].at = at as *mut u32;
        true
    }
}

/// What the draws of a pipeline gather (`shader.rs` link), or LOST.
pub unsafe fn slots(s: &State, id: usize) -> *const u32 {
    if id < FIRST { return s[PIPELINES + id * WORDS_EACH + WORDS_EACH - 1] as *const u32; }
    let (table, place) = split(id);
    let records = (*(s[buffer::PLAN] as *const encoder::Encoder)).pipelines.tables[table].at;
    *records.add(place * WORDS_EACH + WORDS_EACH - 1) as *const u32
}

/// Before a draw looks for its first: all are let go of where there was no room for more of them.
pub unsafe fn make_room(s: &mut State) {
    let e = s[buffer::PLAN] as *mut encoder::Encoder;
    if e.is_null() || !(*e).pipelines.crowded { return; }
    drain(s);
    glsl::lose("no room for another pipeline: all are let go of and made again");
    s[GROUPS..texture::NAMES].fill(0);
    emit(15, s.as_ptr(), 0, 1);
    (*e).pipelines.close();
    s[PIPELINES..GROUPS].fill(0);
    (*e).forget_pipeline();
}

/// The pipeline of the state's key, `s[KEY..end]`, made where there is none.
pub unsafe fn find(s: &mut State, end: usize) -> Option<usize> {
    let words = end - KEY;
    let h = hash(&s[KEY..end]);
    let e = s[buffer::PLAN] as *mut encoder::Encoder;
    let tables = if e.is_null() { 1 } else { TABLES };
    for table in 0..tables {
        let places = FIRST << table;
        if table != 0 && !(*e).pipelines.open(table) { break; }
        // With a quarter of it empty what is not there is soon known not to be.
        let mut full = !e.is_null() && (*e).pipelines.tables[table].used >= places / 4 * 3;
        if full && !(*e).pipelines.open(table + 1) {
            full = false;
            (*e).pipelines.crowded = true;
        }
        let records = if table == 0 { s.as_mut_ptr().add(PIPELINES) } else { (*e).pipelines.tables[table].at };
        for step in 0..places {
            let place = (h + step) & (places - 1);
            let record = records.add(place * WORDS_EACH);
            if *record == 0 {
                let id = place + places - FIRST;
                if full { break; }
                *record = words as u32;
                core::ptr::copy_nonoverlapping(s.as_ptr().add(KEY), record.add(1), words);
                if !e.is_null() { (*e).pipelines.tables[table].used += 1; }
                // What waits goes first: the page may have to end the commands it has open for one
                // that comes later.
                if !e.is_null() { drain(s); }
                let made = emit(13, s.as_ptr(), 0, id as u32);
                *record.add(WORDS_EACH - 1) = made;
                return (made != 0).then_some(id);
            }
            if *record as usize == words
                && core::slice::from_raw_parts(record.add(1), words) == &s[KEY..end]
                && same_channels(s, *record.add(WORDS_EACH - 1) as *const u32)
            {
                return Some(place + places - FIRST);
            }
        }
    }
    glsl::lose("a draw: there is no room for another pipeline");
    None
}
