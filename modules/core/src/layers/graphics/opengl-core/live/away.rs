/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The bytes of buffer objects where the context that draws is another thread's: it alone keeps
//! them, and here a store is away until a call asks for it. What the program gives one is lent to
//! the thread that draws; a store asked for once is kept from then on, but what the device may have
//! written is asked for each time.

use super::*;

const AWAY: u16 = 1 << 12;
/// Kept through a new definition of the store.
pub(super) const ASKED: u16 = 1 << 13;
const MAPS: u32 = 1;
const NAMED: u32 = 2;
const RANGE: u32 = 4;
/// What a call reads stores for (`storesAsked`), past the bits above of one buffer's.
const ELEMENT_OF_ARRAYS: u32 = 8;
const PACK_OF_PIXELS: u32 = 9;
const UNPACK_OF_PIXELS: u32 = 10;
const COMMANDS: u32 = 12;
const COUNTED_COMMANDS: u32 = 13;

impl Store {
    pub(super) fn away(&self) -> bool { self.flags & AWAY != 0 }
    /// Nothing was written into it since it was made: zeros, which need no asking.
    pub(super) fn blank(&self) -> bool { self.away() && self.ready == 0 }
}

impl Encoder {
    /// A store of `size` bytes just defined: away, but where its bytes were asked for before.
    pub(super) unsafe fn defined(&mut self, id: usize, asked: u16) {
        if self.models {
            self.stores[id].flags |= asked | if asked == 0 { AWAY } else { 0 };
            if asked == 0 { release_store(self, id); }
        }
    }
    /// Whether what is written into it goes to the thread that draws alone: then it is lent, where
    /// it is the program's memory.
    pub(super) unsafe fn given(&mut self, id: usize, [at, origin]: [u32; 2], bytes: u32) -> bool {
        if !self.stores[id].away() { return false; }
        if at != 0 && bytes != 0 { emit(67, [at, origin].as_ptr(), bytes, 0); }
        self.written(id);
        self.stores[id].ready = 1;
        true
    }
    /// The thread that draws, or its device, writes it from here on.
    pub(super) unsafe fn leave(&mut self, id: usize) {
        if self.models && id != 0 && !named::own(id) && self.stores[id].usage > RESERVED {
            if self.stores[id].map == 0 { release_store(self, id); }
            self.stores[id].flags |= AWAY;
            self.stores[id].ready = 1;
            self.written(id);
        }
    }
}

/// The names of the buffers a call made now would read and this side has no bytes of, in the words
/// of an answer: how many. `first` and `bits` are the call's target or name and its access.
#[no_mangle]
pub unsafe extern "C" fn stores_asked(s: &mut State, what: u32, first: u32, bits: u32) -> usize {
    let Some(e) = (s[PLAN] as *const Encoder).as_ref() else { return 0; };
    let mut names = [0; 32];
    let mut count = 0;
    let mut ask = |name: u32| {
        let Some(o) = Some(&e.stores[name as usize]).filter(|o| name != 0 && o.usage > RESERVED)
            else { return; };
        if (o.away() || o.flags & DEVICE_NEWER != 0) && !names[..count].contains(&name) {
            names[count] = name;
            count += 1;
        }
    };
    match what {
        ELEMENT_OF_ARRAYS => {
            if (first as i32) < 0 { return 0; }
            let mut on = s[VERTEX_MASK] | s[GENERIC_MASK];
            while on != 0 {
                ask(s[ARRAYS + 8 * on.trailing_zeros() as usize]);
                on &= on - 1;
            }
        }
        PACK_OF_PIXELS => ask(s[pixels::PACK]),
        UNPACK_OF_PIXELS => ask(s[pixels::UNPACK]),
        what if what < ELEMENT_OF_ARRAYS => {
            let name = if what & NAMED != 0 { first } else { binding(first).map_or(0, |at| s[at]) };
            let fresh = what & MAPS != 0 && (what & RANGE != 0 && bits & mapped::DISCARD != 0
                || [&e.stores[name as usize]]
                    .iter().any(|o| o.blank() && o.flags & DEVICE_NEWER == 0));
            if !fresh { ask(name); }
        }
        // A draw: which rows of the program's memory its indices reach is found here.
        _ => {
            let on = s[VERTEX_MASK] | s[GENERIC_MASK];
            if (0..16).any(|i| on >> i & 1 != 0 && s[ARRAYS + 8 * i] == 0) { ask(s[ELEMENT]); }
            if what >= COMMANDS { ask(binding(0x8f3f).map_or(0, |at| s[at])); }
            if what == COUNTED_COMMANDS { ask(binding(0x80ee).map_or(0, |at| s[at])); }
        }
    }
    s[read_state::RESULT..read_state::RESULT + count].copy_from_slice(&names[..count]);
    count
}

/// The number of a store's last write, which a later one changes.
#[no_mangle]
pub unsafe extern "C" fn store_version(s: &mut State, id: usize) -> u32 {
    match (s[PLAN] as *mut Encoder).as_mut() {
        Some(e) if !named::own(id) => e.version(id),
        _ => 0,
    }
}

/// Where a store's bytes, come from the thread that draws, are to be put; 0 where it was written
/// or made again since they were asked for.
#[no_mangle]
pub unsafe extern "C" fn take_store(s: &mut State, id: usize, bytes: u32, version: u32) -> u32 {
    let Some(e) = (s[PLAN] as *mut Encoder).as_mut() else { return 0; };
    if id == 0 || named::own(id) || e.stores[id].usage <= RESERVED || e.logical[id] != bytes
        || bytes == 0 || e.version(id) != version
    {
        return 0;
    }
    e.stores[id].ready = 0;
    let Some(at) = materialize(e, id, (bytes + 3) & !3, 0) else { return 0; };
    e.stores[id].flags = e.stores[id].flags & !AWAY | ASKED;
    at
}
