/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The pipelines made, by what each was made for. One is never moved, as the draws waiting, the
//! page and the groups of its textures know it by its number: where a table is full another of twice
//! its size follows it, and its numbers go on from there. The first is the state's own. Where no
//! other fits the last is filled up, and before the next draw all are let go of: a draw is made for
//! more time, never lost. Those of a program that is gone are let go of before the next draw, and
//! another is made in their place.
use super::*;
use alloc::{collections::{BTreeMap, VecDeque}, vec::Vec};
use core::cell::{Cell, RefCell};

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

/// In the place of a key's length: one was here, and those looked for past it may be.
const GONE: u32 = u32::MAX;

/// The programs a share group has of one kind, known by what each is made of: one made anew of the
/// same has the number, and so the pipelines, of the one before. A number that no program has is
/// kept for the last `RESTING` of them, as a game lets go of all it has and makes it again; then it
/// goes, and each context lets go of its pipelines when it next looks, or of all it has where it
/// has missed some.
#[derive(Default)]
pub struct Executables {
    by: RefCell<BTreeMap<u64, Known>>,
    made: Cell<u32>,
    resting: RefCell<VecDeque<u64>>,
    ended: Cell<u32>,
    gone: RefCell<Vec<u32>>,
}
/// How pipelines' keys name it, and how many programs are it.
struct Known {
    word: u32,
    alive: u32,
}
const WENT: usize = 1024;
/// A quarter of the first table, so that they alone open no second.
const RESTING: usize = 128;

impl Executables {
    /// The word of a program of this, with what its kind adds.
    pub fn starts(&self, of: u64, kind: u32) -> u32 {
        let mut by = self.by.borrow_mut();
        let one = by.entry(of).or_insert_with(|| {
            self.made.set(self.made.get() + 1);
            Known { word: kind | self.made.get(), alive: 0 }
        });
        if one.alive == 0 { self.resting.borrow_mut().retain(|&at| at != of); }
        one.alive += 1;
        one.word
    }

    pub fn ends(&self, of: u64) {
        let mut by = self.by.borrow_mut();
        let Some(one) = by.get_mut(&of) else { return };
        one.alive -= 1;
        if one.alive != 0 { return; }
        let mut resting = self.resting.borrow_mut();
        resting.push_back(of);
        if resting.len() <= RESTING { return; }
        if let Some(one) = resting.pop_front().and_then(|of| by.remove(&of)) { self.goes(one.word); }
    }

    fn goes(&self, program: u32) {
        let at = self.ended.get() as usize % WENT;
        let mut gone = self.gone.borrow_mut();
        if at < gone.len() { gone[at] = program; } else { gone.push(program); }
        self.ended.set(self.ended.get().wrapping_add(1));
    }

    /// The last `count`, in order.
    fn last(&self, count: usize) -> Vec<u32> {
        let (now, gone) = (self.ended.get() as usize, self.gone.borrow());
        let mut all: Vec<u32> = (1..=count)
            .filter_map(|k| gone.get(now.wrapping_sub(k) % WENT).copied()).collect();
        all.sort_unstable();
        all
    }
}

pub struct More {
    tables: [Table; TABLES],
    /// How many programs had gone when this context last looked.
    ended: u32,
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

/// Lets go of the pipelines of programs that went since the last look.
unsafe fn let_go(s: &mut State, e: *mut encoder::Encoder) {
    let Some(group) = glsl::executables(s) else { return };
    let now = group.ended.get();
    let count = now.wrapping_sub((*e).pipelines.ended) as usize;
    if count == 0 { return; }
    (*e).pipelines.ended = now;
    if count > WENT { return all_go(s, e); }
    let went = group.last(count);
    let mut found = false;
    for table in 0..TABLES {
        let records = if table == 0 { s.as_mut_ptr().add(PIPELINES) } else { (*e).pipelines.tables[table].at };
        if records.is_null() { break; }
        let mut some = false;
        for place in 0..FIRST << table {
            let record = records.add(place * WORDS_EACH);
            if matches!(*record, 0 | GONE) || ![1, 2].iter()
                .any(|&k| went.binary_search(&*record.add(k)).is_ok()) { continue; }
            some = true;
            if !found {
                // Those that wait are of its groups, and the groups of its textures.
                drain(s);
                forget_groups(s);
                (*e).forget_pipeline();
                found = true;
            }
            let id = place + (FIRST << table) - FIRST;
            if slots(s, id) as u32 > 1 { emit(103, core::ptr::null(), id as u32, 0); }
            *record = GONE;
        }
        // One with an empty place after it has nothing to be looked for past it: it is empty too.
        // Twice, as the last place is before the first.
        let places = FIRST << table;
        for place in if some { 0..2 * places } else { 0..0 }.rev() {
            let [here, next] = [place, place + 1].map(|k| records.add((k & (places - 1)) * WORDS_EACH));
            if *here == GONE && *next == 0 {
                *here = 0;
                (*e).pipelines.tables[table].used -= 1;
            }
        }
    }
}

unsafe fn forget_groups(s: &mut State) {
    s[GROUPS..texture::NAMES].fill(0);
    emit(15, s.as_ptr(), 0, 0);
}

/// Before a draw looks for its first: what no draw asks for again goes, and all do where there was
/// no room for more of them.
pub unsafe fn make_room(s: &mut State) {
    let e = s[buffer::PLAN] as *mut encoder::Encoder;
    if e.is_null() { return; }
    let_go(s, e);
    if !(*e).pipelines.crowded { return; }
    glsl::lose("no room for another pipeline: all are let go of and made again");
    all_go(s, e);
}

unsafe fn all_go(s: &mut State, e: *mut encoder::Encoder) {
    drain(s);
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
        // The first place one went from, which another takes before an empty one.
        let mut left = None;
        for step in 0..places {
            let place = (h + step) & (places - 1);
            let record = records.add(place * WORDS_EACH);
            if *record == GONE { left = left.or(Some(place)); }
            if *record == 0 {
                if full && left.is_none() { break; }
                let place = left.unwrap_or(place);
                let record = records.add(place * WORDS_EACH);
                let id = place + places - FIRST;
                *record = words as u32;
                core::ptr::copy_nonoverlapping(s.as_ptr().add(KEY), record.add(1), words);
                if !e.is_null() && left.is_none() { (*e).pipelines.tables[table].used += 1; }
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
