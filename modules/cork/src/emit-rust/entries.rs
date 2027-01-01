//! entries - the entry map: an address and an x87 top, and the translated function that starts a
//! block there with the block's label in it. A region without x87 instructions is entered with any
//! top. The functions themselves are the host's, by the row an entry has (`entries-rust.js`); all
//! else is here, in pages of the run's memory that the host hands over as they are asked for.
//! `entries.js` is its reference.

use crate::places::{entry_hash, entry_slot};
use crate::run_machine::Place;
use core::ptr::null_mut;

const PAGE_SHIFT: u32 = 14;
const PAGE_WORDS: u32 = 1 << PAGE_SHIFT;
const PAGE_MASK: u32 = PAGE_WORDS - 1;

/// A row's words. MARKS: its label, top and empty code. LIFE: the generation of its last entry,
/// from 1, and over it one more than where the region's facts lie. NEXT: the next free row's
/// number plus one, of a free row. What a translator of another thread reads (`rowIn`) lies as
/// the reference has it.
const EIP: u32 = 0;
const TABLE: u32 = 1;
const MARKS: u32 = 2;
const SLOT: u32 = 3;
const HEAT: u32 = 4;
const NEXT: u32 = 5;
/// Whether the row has an entry.
const LIVE: u32 = 6;
const LIFE: u32 = 7;
const ROW_SHIFT: u32 = 3;

const INDEX_ROWS: u32 = 22;
const ROW_OF: u32 = (1 << INDEX_ROWS) - 1;
const GENERATIONS: u32 = 0xff;
const FACTS_SHIFT: u32 = 8;
const FACTS_MOST: u32 = (1 << (32 - FACTS_SHIFT)) - 1;
const ANY_TOP: u32 = entry_hash::ANY_TOP as u32;

const REMOVED: u32 = u32::MAX;
/// A removed slot's top, with an empty code of 0: none an entry has.
const REMOVED_TOP: u16 = 0xff;

const NONE: i32 = -1;
/// What an add answers below every index and its inverse: it is asked again once pages were given;
/// the hash was written by something else; the map holds no more.
const WANTS_PAGE: i32 = i32::MIN;
const HASH_LOST: i32 = i32::MIN + 1;
const FULL: i32 = i32::MIN + 2;

/// Pages of words by number, in the order they were given.
#[repr(C)]
struct Words<const MOST: usize> {
    pages: [*mut u32; MOST],
    count: u32,
}

impl<const MOST: usize> Words<MOST> {
    #[inline(always)]
    unsafe fn at(&self, word: u32) -> *mut u32 {
        (*self.pages.get_unchecked((word >> PAGE_SHIFT) as usize)).add((word & PAGE_MASK) as usize)
    }

    /// Room for so many words, out of the pages at hand.
    unsafe fn reach(&mut self, words: u32, spare: &mut Spare) -> bool {
        let wanted = words.div_ceil(PAGE_WORDS);
        if wanted as usize > MOST || wanted.saturating_sub(self.count) > spare.count {
            return false;
        }
        while self.count < wanted {
            self.pages[self.count as usize] = spare.take();
            self.count += 1;
        }
        true
    }
}

const SPARE_MOST: usize = 512;
/// Pages given and not in use: those asked for, and what a table that grew left.
#[repr(C)]
struct Spare {
    pages: [*mut u32; SPARE_MOST],
    count: u32,
    /// How many more the last ask that failed needs.
    wanted: u32,
}

impl Spare {
    unsafe fn take(&mut self) -> *mut u32 {
        self.count -= 1;
        let page = self.pages[self.count as usize];
        core::ptr::write_bytes(page, 0, PAGE_WORDS as usize);
        page
    }

    unsafe fn put(&mut self, page: *mut u32) {
        self.pages[self.count as usize] = page;
        self.count += 1;
    }

    fn lacks(&mut self, pages: u32) -> bool {
        self.wanted = pages.saturating_sub(self.count);
        self.wanted > 0
    }
}

/// Addresses that are only added: open-addressed words, a quarter of them free. 0 is a free place,
/// and the address 0 apart.
#[repr(C)]
struct Addresses {
    words: Words<SET_PAGES>,
    mask: u32,
    count: u32,
    zero: bool,
}

const SET_PAGES: usize = 256;

impl Addresses {
    unsafe fn place_of(&self, address: u32) -> *mut u32 {
        let mut at = address.wrapping_mul(0x9e37_79b1) >> 8 & self.mask;
        loop {
            let there = self.words.at(at);
            if *there == address || *there == 0 {
                return there;
            }
            at = at + 1 & self.mask;
        }
    }

    unsafe fn has(&self, address: u32) -> bool {
        if address == 0 || self.count == 0 {
            return address == 0 && self.zero;
        }
        *self.place_of(address) != 0
    }

    /// How many pages it needs to take one more.
    fn needs(&self) -> u32 {
        if self.words.count == 0 {
            1
        } else if 4 * (self.count + 1) > 3 * (self.mask + 1) {
            2 * self.words.count
        } else {
            0
        }
    }

    /// Adds one, the pages it `needs` at hand.
    unsafe fn add(&mut self, address: u32, spare: &mut Spare) {
        if address == 0 {
            self.zero = true;
            return;
        }
        if self.words.count == 0 {
            self.words.reach(self.mask + 1, spare);
        } else if self.needs() > 0 {
            let old = core::ptr::read(&self.words);
            self.words.count = 0;
            self.mask = self.mask * 2 + 1;
            self.words.reach(self.mask + 1, spare);
            for k in 0..old.count {
                for i in 0..PAGE_WORDS {
                    let held = *old.pages[k as usize].add(i as usize);
                    if held != 0 {
                        *self.place_of(held) = held;
                    }
                }
            }
            for k in 0..old.count {
                spare.put(old.pages[k as usize]);
            }
        }
        let place = self.place_of(address);
        if *place == 0 {
            *place = address;
            self.count += 1;
        }
    }
}

const ROW_PAGES: usize = 1024;
const KEY_PAGES: usize = 512;

/// One runtime's, at the start of a page of its own (`entriesAt`).
#[repr(C)]
pub struct Entries {
    /// The entry hash translated code probes, null for none; 32 less the bits of a slot's number;
    /// and how many of its slots may live.
    hash: *mut u8,
    shift: u32,
    load: u32,
    in_hash: u32,
    removed: u32,
    rows: Words<ROW_PAGES>,
    /// Rows by address, open-addressed: a row plus one, 0 for none. Never past half full.
    keys: Words<KEY_PAGES>,
    key_mask: u32,
    /// Rows that ever had an entry, and the first free of them plus one.
    length: u32,
    free: u32,
    live: u32,
    /// Addresses with an entry compiled for some top, and block starts some region holds but
    /// cannot enter itself: a miss at either is a candidate for a region of its own.
    specialised: Addresses,
    blocked: Addresses,
    spare: Spare,
    /// The last entry found: the interpreter stops at an address it finds one for, and the host
    /// asks for the same one next.
    last_eip: u32,
    last_top: u32,
    last: i32,
}

const _: () = assert!(core::mem::size_of::<Entries>() <= 4 * PAGE_WORDS as usize);

impl Entries {
    #[inline(always)]
    unsafe fn word(&self, row: u32, word: u32) -> *mut u32 {
        self.rows.at(row << ROW_SHIFT | word)
    }

    #[inline(always)]
    unsafe fn get(&self, row: u32, word: u32) -> u32 {
        *self.word(row, word)
    }

    /// Rows of one address lie in one probe, whatever their tops.
    #[inline(always)]
    fn home(&self, eip: u32) -> u32 {
        let mixed = eip.wrapping_mul(0x9e37_79b1);
        (mixed ^ mixed >> 15) & self.key_mask
    }

    unsafe fn index_of(&self, row: u32) -> i32 {
        (((self.get(row, LIFE) & GENERATIONS) - 1) << INDEX_ROWS | row) as i32
    }

    /// The row of an address at a top, else at `other`.
    unsafe fn row_at(&self, eip: u32, top: u32, other: u32) -> Option<u32> {
        if self.live == 0 {
            return None;
        }
        let mut second = None;
        let mut at = self.home(eip);
        loop {
            let key = *self.keys.at(at);
            if key == 0 {
                return second;
            }
            let row = key - 1;
            if self.get(row, EIP) == eip {
                let its = self.get(row, MARKS) >> 16 & 0xff;
                if its == top {
                    return Some(row);
                }
                if its == other {
                    second = Some(row);
                }
            }
            at = at + 1 & self.key_mask;
        }
    }

    /// A live entry's row.
    unsafe fn row_of(&self, index: i32) -> Option<u32> {
        let row = index as u32 & ROW_OF;
        (index >= 0 && row < self.length && self.get(row, LIVE) != 0
            && self.index_of(row) == index).then_some(row)
    }

    unsafe fn place_key(&self, row: u32) {
        let mut at = self.home(self.get(row, EIP));
        while *self.keys.at(at) != 0 {
            at = at + 1 & self.key_mask;
        }
        *self.keys.at(at) = row + 1;
    }

    /// Takes a row's key out, those its probe pushed on moved back over the gap.
    unsafe fn drop_key(&self, gone: u32) {
        let mut gap = self.home(self.get(gone, EIP));
        while *self.keys.at(gap) != gone + 1 {
            gap = gap + 1 & self.key_mask;
        }
        let mut at = gap;
        loop {
            at = at + 1 & self.key_mask;
            let key = *self.keys.at(at);
            if key == 0 {
                *self.keys.at(gap) = 0;
                return;
            }
            // Moved where its own home is not past the gap.
            let from_home = at.wrapping_sub(self.home(self.get(key - 1, EIP))) & self.key_mask;
            if from_home >= at.wrapping_sub(gap) & self.key_mask {
                *self.keys.at(gap) = key;
                gap = at;
            }
        }
    }

    fn slots(&self) -> u32 {
        1 << (32 - self.shift)
    }

    fn slot_of(&self, eip: u32) -> u32 {
        const FACTOR: u32 = entry_hash::FACTOR as u32;
        (eip >> entry_hash::BLOCK).wrapping_mul(FACTOR) >> self.shift & !(entry_hash::WITHIN as u32)
            | eip.wrapping_mul(FACTOR) >> 22
    }

    fn next_slot(&self, slot: u32, looks: u32) -> u32 {
        slot + (if looks < entry_hash::NEAR as u32 { 1 } else { entry_hash::WITHIN as u32 + 2 })
            & self.slots() - 1
    }

    unsafe fn slot_at(&self, slot: u32) -> *mut u8 {
        self.hash.add((slot * entry_slot::BYTES) as usize)
    }

    unsafe fn clear_hash(&mut self) {
        core::ptr::write_bytes(self.hash, 0, (self.slots() * entry_slot::BYTES) as usize);
        self.in_hash = 0;
        self.removed = 0;
    }

    /// Writes a row into the hash, its slot into the row: -1 where it has none.
    unsafe fn insert(&mut self, row: u32, mine: bool) -> bool {
        let (eip, table) = (self.get(row, EIP), self.get(row, TABLE));
        *self.word(row, SLOT) = NONE as u32;
        // A sentinel would give two entries the same slot on the next collision.
        if self.hash.is_null() || (table as i32) < 0 || self.in_hash >= self.load || eip == 0
            || eip == REMOVED || !mine {
            return true;
        }
        let mut slot = self.slot_of(eip);
        // Every slot at most once: the hash lies where a store of the guest's may reach, and a
        // probe over slots it filled would hold the thread for ever.
        for tried in 1..=self.slots() + entry_hash::NEAR as u32 {
            let at = self.slot_at(slot);
            let key = *(at.add(entry_slot::KEY as usize) as *mut u32);
            if key == 0 || key == REMOVED {
                let marks = self.get(row, MARKS);
                *(at.add(entry_slot::KEY as usize) as *mut u32) = eip;
                *(at.add(entry_slot::INDEX as usize) as *mut u32) = table;
                *(at.add(entry_slot::LABEL as usize) as *mut u16) = marks as u16;
                *at.add(entry_slot::TOP as usize) = (marks >> 16) as u8;
                *at.add(entry_slot::EMPTY as usize) = (marks >> 24) as u8;
                self.in_hash += 1;
                self.removed -= (key == REMOVED) as u32;
                *self.word(row, SLOT) = slot;
                return true;
            }
            slot = self.next_slot(slot, tried);
        }
        false
    }

    unsafe fn add(&mut self, eip: u32, label: u32, top: u32, table: u32, empty: u32, mine: bool)
        -> i32 {
        if let Some(known) = self.row_at(eip, top, top) {
            return !self.index_of(known);
        }
        let grows = 2 * self.live > self.key_mask;
        let fresh = self.free == 0;
        let specialises = top != ANY_TOP && !self.specialised.has(eip);
        let row_page = (fresh && (self.length + 1) << ROW_SHIFT > self.rows.count << PAGE_SHIFT)
            as u32;
        let key_pages = if self.keys.count == 0 { 1 } else if grows { 2 * self.keys.count }
            else { 0 };
        let set_pages = if specialises { self.specialised.needs() } else { 0 };
        if self.spare.lacks(row_page + key_pages + set_pages) {
            return WANTS_PAGE;
        }
        if self.keys.count == 0 {
            self.keys.reach(self.key_mask + 1, &mut self.spare);
        } else if grows {
            self.grow_keys();
        }
        let row = if fresh {
            if self.length > ROW_OF
                || !self.rows.reach((self.length + 1) << ROW_SHIFT, &mut self.spare) {
                return FULL;
            }
            self.length += 1;
            self.length - 1
        } else {
            let row = self.free - 1;
            self.free = self.get(row, NEXT);
            row
        };
        *self.word(row, EIP) = eip;
        *self.word(row, TABLE) = table;
        *self.word(row, MARKS) = label | top << 16 | empty << 24;
        *self.word(row, HEAT) = 0;
        *self.word(row, LIFE) = (self.get(row, LIFE) & GENERATIONS) % GENERATIONS + 1;
        *self.word(row, LIVE) = 1;
        if !self.insert(row, mine) {
            return HASH_LOST;
        }
        self.place_key(row);
        // One for the top alone comes before one for any top.
        self.last = NONE;
        if specialises {
            self.specialised.add(eip, &mut self.spare);
        }
        self.live += 1;
        self.index_of(row)
    }

    unsafe fn grow_keys(&mut self) {
        let old = core::ptr::read(&self.keys);
        self.keys.count = 0;
        self.key_mask = self.key_mask * 2 + 1;
        self.keys.reach(self.key_mask + 1, &mut self.spare);
        for row in 0..self.length {
            if self.get(row, LIVE) != 0 {
                self.place_key(row);
            }
        }
        for k in 0..old.count {
            self.spare.put(old.pages[k as usize]);
        }
    }

    unsafe fn remove(&mut self, row: u32, mine: bool) -> bool {
        let slot = self.get(row, SLOT) as i32;
        self.drop_key(row);
        *self.word(row, LIVE) = 0;
        *self.word(row, NEXT) = self.free;
        self.free = row + 1;
        self.last = NONE;
        self.live -= 1;
        if slot < 0 || !mine {
            return true;
        }
        let at = self.slot_at(slot as u32);
        *(at.add(entry_slot::KEY as usize) as *mut u32) = REMOVED;
        // Translated calls test the top and empty code as one halfword, which a call to address
        // all ones must not find in a removed slot.
        *(at.add(entry_slot::TOP as usize) as *mut u16) = REMOVED_TOP;
        self.in_hash -= 1;
        self.removed += 1;
        if self.removed > self.slots() / 4 {
            // Removed slots lengthen every probe: the hash is made anew of the live entries.
            self.clear_hash();
            for kept in 0..self.length {
                if self.get(kept, LIVE) != 0 && !self.insert(kept, true) {
                    return false;
                }
            }
        }
        true
    }

    pub unsafe fn entry_of(&mut self, eip: u32, top: u32) -> i32 {
        if self.last != NONE && eip == self.last_eip && top == self.last_top {
            return self.last;
        }
        match self.row_at(eip, top, ANY_TOP) {
            None => NONE,
            Some(row) => {
                (self.last_eip, self.last_top) = (eip, top);
                self.last = self.index_of(row);
                self.last
            }
        }
    }

    /// Whether the address has an entry at a top it was not asked for at, or is a block some region
    /// holds and cannot enter.
    pub unsafe fn elsewhere(&self, eip: u32) -> bool {
        self.specialised.has(eip) || self.blocked.has(eip)
    }

    /// Where an entry's region is in the function table, all ones for nowhere.
    #[cfg(target_arch = "wasm32")]
    pub unsafe fn table_of(&self, index: i32) -> u32 {
        self.get(index as u32 & ROW_OF, TABLE)
    }

    /// Of an entry that lives, its label and its region's place in the function table, entered
    /// once more.
    #[cfg(target_arch = "wasm32")]
    pub unsafe fn enter(&mut self, index: i32) -> (u32, u32) {
        let row = index as u32 & ROW_OF;
        *self.word(row, HEAT) += 1;
        (self.get(row, MARKS) & 0xffff, self.get(row, TABLE))
    }
}

/// A runtime's entries, `at` a page of zeros and the hash of empty slots. `load`: how many of
/// those may live.
#[no_mangle]
pub unsafe extern "C" fn entriesAt(at: *mut Entries, hash: Place, shift: u32, load: u32) {
    let e = &mut *at;
    e.hash = if hash == 0 { null_mut() } else { hash as *mut u8 };
    e.shift = shift;
    e.load = load;
    e.key_mask = PAGE_MASK;
    e.specialised.mask = PAGE_MASK;
    e.blocked.mask = PAGE_MASK;
    e.last = NONE;
}

/// How many pages the last call that answered `WANTS_PAGE` lacks.
#[no_mangle]
pub unsafe extern "C" fn entriesWant(e: *const Entries) -> u32 {
    (*e).spare.wanted
}

#[no_mangle]
pub unsafe extern "C" fn entriesGive(e: *mut Entries, page: Place) {
    (*e).spare.put(page as *mut u32);
}

/// A page of its own taken back, one a call, the runtime at its end: 0 once it has none.
#[no_mangle]
pub unsafe extern "C" fn entriesTaken(e: *mut Entries) -> Place {
    let e = &mut *e;
    e.live = 0;
    e.last = NONE;
    let (pages, count): (*mut *mut u32, &mut u32) = if e.spare.count > 0 {
        (e.spare.pages.as_mut_ptr(), &mut e.spare.count)
    } else if e.rows.count > 0 {
        (e.rows.pages.as_mut_ptr(), &mut e.rows.count)
    } else if e.keys.count > 0 {
        (e.keys.pages.as_mut_ptr(), &mut e.keys.count)
    } else if e.specialised.words.count > 0 {
        (e.specialised.words.pages.as_mut_ptr(), &mut e.specialised.words.count)
    } else if e.blocked.words.count > 0 {
        (e.blocked.words.pages.as_mut_ptr(), &mut e.blocked.words.count)
    } else {
        return 0;
    };
    *count -= 1;
    *pages.add(*count as usize) as Place
}

/// Adds an entry: its index, the inverse of the one that has the address at this top already, or
/// why there is none. `mine`: whether the hash is this runtime's to write.
#[no_mangle]
pub unsafe extern "C" fn entryAdd(e: *mut Entries, eip: u32, label: u32, top: u32, table: u32,
    empty: u32, mine: u32) -> i32 {
    (*e).add(eip, label, top, table, empty, mine != 0)
}

/// Whether the hash was as it should be.
#[no_mangle]
pub unsafe extern "C" fn entryRemove(e: *mut Entries, index: i32, mine: u32) -> u32 {
    match (*e).row_of(index) {
        Some(row) => (*e).remove(row, mine != 0) as u32,
        None => 1,
    }
}

/// The entry for an address at a top, compiled for that top or for any.
#[no_mangle]
pub unsafe extern "C" fn entryOf(e: *mut Entries, eip: u32, top: u32) -> i32 {
    (*e).entry_of(eip, top)
}

/// Whether an address with no entry at the top asked has one at another, or is a block some region
/// holds and cannot enter.
#[no_mangle]
pub unsafe extern "C" fn entryElsewhere(e: *const Entries, eip: u32) -> u32 {
    (*e).elsewhere(eip) as u32
}

/// An entry the address has, whatever top it is for.
#[no_mangle]
pub unsafe extern "C" fn entryHeld(e: *const Entries, eip: u32) -> i32 {
    let e = &*e;
    if !e.specialised.has(eip) {
        return NONE;
    }
    (0..ANY_TOP).find_map(|top| e.row_at(eip, top, ANY_TOP)).map_or(NONE, |row| e.index_of(row))
}

#[no_mangle]
pub unsafe extern "C" fn entrySpecialised(e: *const Entries, eip: u32) -> u32 {
    (*e).specialised.has(eip) as u32
}

#[no_mangle]
pub unsafe extern "C" fn entryBlocked(e: *const Entries, eip: u32) -> u32 {
    (*e).blocked.has(eip) as u32
}

/// Notes a block start with no entry of its own: 0, or that it wants pages first.
#[no_mangle]
pub unsafe extern "C" fn entryNoteStart(e: *mut Entries, eip: u32) -> i32 {
    let e = &mut *e;
    if eip != 0 && e.blocked.has(eip) {
        return 0;
    }
    if e.spare.lacks(if eip == 0 { 0 } else { e.blocked.needs() }) {
        return WANTS_PAGE;
    }
    e.blocked.add(eip, &mut e.spare);
    0
}

/// The label of an entry the host enters once more, which its heat counts: -1 where it is gone.
#[no_mangle]
pub unsafe extern "C" fn entryEnter(e: *mut Entries, index: i32) -> i32 {
    match (*e).row_of(index) {
        Some(row) => {
            *(*e).word(row, HEAT) += 1;
            ((*e).get(row, MARKS) & 0xffff) as i32
        }
        None => NONE,
    }
}

/// How often an entry was entered since this was last asked.
#[no_mangle]
pub unsafe extern "C" fn entryTakeHeat(e: *mut Entries, index: i32) -> u32 {
    (*e).row_of(index).map_or(0, |row| core::ptr::replace((*e).word(row, HEAT), 0))
}

/// Moves an entry to another place in the function table, in the hash too.
#[no_mangle]
pub unsafe extern "C" fn entryRetable(e: *mut Entries, index: i32, table: u32, mine: u32) -> u32 {
    let e = &mut *e;
    let Some(row) = e.row_of(index) else { return 0 };
    *e.word(row, TABLE) = table;
    let slot = e.get(row, SLOT) as i32;
    if slot >= 0 && mine != 0 {
        *(e.slot_at(slot as u32).add(entry_slot::INDEX as usize) as *mut u32) = table;
    }
    1
}

/// Where the facts of the region it enters lie, for a reader with these tables alone.
#[no_mangle]
pub unsafe extern "C" fn entryHold(e: *mut Entries, index: i32, facts: u32) {
    if let Some(row) = (*e).row_of(index) {
        let over = if facts < FACTS_MOST { (facts + 1) << FACTS_SHIFT } else { 0 };
        *(*e).word(row, LIFE) = (*e).get(row, LIFE) & GENERATIONS | over;
    }
}

/// Those facts of the region with an entry at an address and top, -1 for none.
#[no_mangle]
pub unsafe extern "C" fn entryHolder(e: *const Entries, eip: u32, top: u32) -> i32 {
    (*e).row_at(eip, top, ANY_TOP).map_or(NONE, |row| ((*e).get(row, LIFE) >> FACTS_SHIFT) as i32 - 1)
}

/// Whether an index is of an entry that lives.
#[no_mangle]
pub unsafe extern "C" fn entryLives(e: *const Entries, index: i32) -> u32 {
    (*e).row_of(index).is_some() as u32
}

/// A word of a row that had an entry.
#[no_mangle]
pub unsafe extern "C" fn entryWord(e: *const Entries, row: u32, word: u32) -> u32 {
    (*e).get(row, word)
}

/// A count of the whole, by number (`COUNTS` of entries-rust.js).
#[no_mangle]
pub unsafe extern "C" fn entriesCount(e: *const Entries, which: u32) -> u32 {
    let e = &*e;
    match which {
        0 => e.live,
        1 => e.in_hash,
        2 => e.length,
        3 => e.key_mask,
        4 => e.rows.count,
        5 => e.keys.count,
        6 => e.specialised.words.count + e.blocked.words.count + e.spare.count,
        _ => 0,
    }
}

/// A page of the rows, or of the keys: what a translator of another thread reads them by.
#[no_mangle]
pub unsafe extern "C" fn entriesPage(e: *const Entries, keys: u32, k: u32) -> Place {
    (if keys != 0 { (*e).keys.pages[k as usize] } else { (*e).rows.pages[k as usize] }) as Place
}
