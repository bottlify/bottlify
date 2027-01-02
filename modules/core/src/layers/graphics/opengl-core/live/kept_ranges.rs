/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The lists of indices a program draws by out of its own memory, kept where they are drawn and
//! taken again only once the clock of its writes says so: a mesh drawn from there thousands of
//! times a frame. The side of the program and the side that draws walk one list of them in the
//! order of the draws, so both keep the same ones. A record of the ring has a copy of its own,
//! which stands for the list while it was not written since; a list no draw keeps yet is watched
//! apart, by the side that asks.
use super::*;
use alloc::{boxed::Box, vec::Vec};

/// The bytes each side keeps, past which the ones drawn longest ago go.
pub const MOST_BYTES: u32 = 32 << 20;
/// The frames one is kept for with no draw of it.
pub const MOST_FRAMES: u32 = 60;
/// How many are watched at most, as each costs a record.
pub const MOST_WATCHED: u32 = 8192;

/// None in place of a record's number.
const NONE: u32 = u32::MAX;
const FIRST_HEADS: usize = 256;
const MOST_HEADS: usize = 0x10000;

/// What the clock said of a list last.
#[derive(Clone, Copy, PartialEq)]
enum Look {
    Never,
    /// There is no clock.
    Blind,
    At(u64),
}

/// A list's copy in the run's memory, and where the encoder has it: of which context, in which
/// round of its index room, and from which index.
#[derive(Clone, Copy, Default)]
pub struct Copy {
    pub address: u32,
    pub size: u32,
    pub owner: u32,
    pub round: u32,
    pub first: u32,
}

#[derive(Clone, Copy)]
struct Range {
    address: u64,
    length: u32,
    /// The bytes of an index.
    width: u32,
    look: Look,
    /// The look since which it was not written.
    from: u32,
    drawn_in: u32,
    stale: bool,
    copy: Copy,
    /// The ones drawn before and after it, and the next under its address's head.
    older: u32,
    newer: u32,
    sibling: u32,
}

const EMPTY: Range = Range {
    address: 0,
    length: 0,
    width: 0,
    look: Look::Never,
    from: 0,
    drawn_in: 0,
    stale: false,
    copy: Copy { address: 0, size: 0, owner: 0, round: 0, first: 0 },
    older: NONE,
    newer: NONE,
    sibling: NONE,
};

/// Some of the records, found by what they are of and in the order they were last drawn.
struct Chain {
    heads: Vec<u32>,
    oldest: u32,
    newest: u32,
    count: u32,
    bytes: u32,
}

impl Chain {
    fn new() -> Chain {
        Chain { heads: Vec::new(), oldest: NONE, newest: NONE, count: 0, bytes: 0 }
    }

    /// Lists lie at words, often a power of two apart.
    fn head(&self, address: u64) -> usize {
        ((address as u32 >> 2).wrapping_mul(0x9e37_79b1) >> 16) as usize & (self.heads.len() - 1)
    }

    fn find(&self, all: &[Range], (width, address, length): Of) -> Option<u32> {
        if self.heads.is_empty() { return None; }
        let mut at = self.heads[self.head(address)];
        while at != NONE {
            let one = &all[at as usize];
            if (one.width, one.address, one.length) == (width, address, length) { return Some(at); }
            at = one.sibling;
        }
        None
    }

    fn append(&mut self, all: &mut [Range], id: u32) {
        all[id as usize].older = self.newest;
        all[id as usize].newer = NONE;
        if self.newest == NONE { self.oldest = id } else { all[self.newest as usize].newer = id }
        self.newest = id;
    }

    fn unlink(&mut self, all: &mut [Range], id: u32) {
        let Range { older, newer, .. } = all[id as usize];
        if older == NONE { self.oldest = newer } else { all[older as usize].newer = newer }
        if newer == NONE { self.newest = older } else { all[newer as usize].older = older }
    }

    fn touch(&mut self, all: &mut [Range], id: u32) {
        if id == self.newest { return; }
        self.unlink(all, id);
        self.append(all, id);
    }

    fn head_up(&mut self, all: &mut [Range], id: u32) {
        let head = self.head(all[id as usize].address);
        all[id as usize].sibling = core::mem::replace(&mut self.heads[head], id);
    }

    fn add(&mut self, all: &mut [Range], id: u32) {
        if self.heads.is_empty() { self.heads.resize(FIRST_HEADS, NONE); }
        self.append(all, id);
        self.head_up(all, id);
        self.count += 1;
        self.bytes += all[id as usize].length;
        if self.count as usize > self.heads.len() && self.heads.len() < MOST_HEADS {
            let wide = self.heads.len() * 2;
            self.heads.clear();
            self.heads.resize(wide, NONE);
            let mut at = self.oldest;
            while at != NONE {
                self.head_up(all, at);
                at = all[at as usize].newer;
            }
        }
    }

    fn remove(&mut self, all: &mut [Range], id: u32) {
        self.unlink(all, id);
        let (head, next) = (self.head(all[id as usize].address), all[id as usize].sibling);
        if self.heads[head] == id {
            self.heads[head] = next;
        } else {
            let mut at = self.heads[head];
            while all[at as usize].sibling != id { at = all[at as usize].sibling; }
            all[at as usize].sibling = next;
        }
        self.count -= 1;
        self.bytes -= all[id as usize].length;
    }
}

/// A list: the bytes of its indices, where it lies and its length.
pub type Of = (u32, u64, u32);

/// Whether a record's copy of a list is its bytes still.
#[derive(Clone, Copy, PartialEq)]
pub enum Still {
    /// Nobody knows.
    Unknown,
    /// Both sides have them: the draw may name it by its address.
    Kept,
    /// The copy is to be handed over.
    Handed,
    Written,
}

/// How a draw has its list.
#[derive(Clone, Copy, PartialEq)]
pub enum By {
    /// In the program's memory, as it is now.
    Place,
    /// As it was kept.
    Name,
    /// In its record.
    Copy,
}

/// What a side asks of the world: what the clock says of a list's last write, none without one; and
/// of the side that draws, whether the call was lent it, `None` for the side that lends.
pub trait World {
    fn wrote(&mut self, address: u64, length: u32) -> Option<u64>;
    fn lent(&mut self, address: u64, length: u32) -> Option<bool>;
    /// Nobody has a copy any more.
    fn rest(&mut self, copy: Copy);
}

pub struct Kept {
    all: Vec<Range>,
    free: u32,
    kept: Chain,
    watched: Chain,
    frames: u32,
    /// The looks at the clock so far, which a copy's own is compared with.
    pub looks: u32,
    aged: u32,
    aged_bytes: u32,
}

impl Kept {
    pub fn new() -> Kept {
        Kept {
            all: Vec::new(),
            free: NONE,
            kept: Chain::new(),
            watched: Chain::new(),
            frames: 0,
            looks: 0,
            aged: 0,
            aged_bytes: 0,
        }
    }

    fn record(&mut self, (width, address, length): Of) -> u32 {
        let made = Range { address, length, width, ..EMPTY };
        if self.free == NONE {
            self.all.push(made);
            return self.all.len() as u32 - 1;
        }
        let id = self.free;
        self.free = self.all[id as usize].sibling;
        self.all[id as usize] = made;
        id
    }

    fn release(&mut self, id: u32) {
        self.all[id as usize].sibling = self.free;
        self.free = id;
    }

    /// Whether the clock has another word of a list than it had, which is kept.
    fn changed(&mut self, id: u32, world: &mut impl World) -> bool {
        let one = &mut self.all[id as usize];
        if one.look == Look::Blind { return true; }
        let now = world.wrote(one.address, one.length).map_or(Look::Blind, Look::At);
        let was = core::mem::replace(&mut one.look, now);
        now == Look::Blind || now != was
    }

    /// Whether a copy of a list made after the look `since` is its bytes still. It moves nothing
    /// that both sides keep.
    pub fn still(&mut self, of: Of, since: u32, world: &mut impl World) -> Still {
        let entry = self.kept.find(&self.all, of);
        let Some(id) = entry.or_else(|| self.watched.find(&self.all, of)) else {
            if let Some(tick) = world.wrote(of.1, of.2) {
                // Watched from now on: what is taken later is what it is compared with.
                let id = self.record(of);
                self.looks += 1;
                self.all[id as usize].look = Look::At(tick);
                self.all[id as usize].from = self.looks;
                self.watched.add(&mut self.all, id);
                while self.watched.bytes > MOST_BYTES || self.watched.count > MOST_WATCHED {
                    let old = self.watched.oldest;
                    self.watched.remove(&mut self.all, old);
                    self.release(old);
                }
            }
            return Still::Unknown;
        };
        if matches!(self.all[id as usize].look, Look::Never | Look::Blind) { return Still::Unknown; }
        if entry.is_none() { self.watched.touch(&mut self.all, id); }
        if self.changed(id, world) {
            // The write is the next draw's, which takes the list again.
            self.looks += 1;
            let one = &mut self.all[id as usize];
            one.from = self.looks;
            one.stale |= entry.is_some();
            return Still::Written;
        }
        let one = &self.all[id as usize];
        if one.from > since {
            Still::Written
        } else if entry.is_some() && !one.stale {
            Still::Kept
        } else {
            Still::Handed
        }
    }

    fn let_go(&mut self, id: u32, world: &mut impl World) -> u32 {
        self.kept.remove(&mut self.all, id);
        let Range { copy, length, .. } = self.all[id as usize];
        if copy.address != 0 { world.rest(copy); }
        self.release(id);
        length
    }

    /// A draw by a list: its record, and whether its bytes are to be taken from where `by` says.
    pub fn keep(&mut self, of: Of, by: By, world: &mut impl World) -> (u32, bool) {
        let id = match self.kept.find(&self.all, of) {
            Some(id) => {
                self.kept.touch(&mut self.all, id);
                id
            }
            None => {
                let id = self.record(of);
                self.kept.add(&mut self.all, id);
                id
            }
        };
        self.all[id as usize].drawn_in = self.frames;
        while self.kept.bytes > MOST_BYTES && self.kept.oldest != id {
            self.let_go(self.kept.oldest, world);
        }
        match by {
            By::Place => {
                if let Some(lent) = world.lent(of.1, of.2) { return (id, lent); }
                self.looks += 1;
                let changed = self.changed(id, world);
                let one = &mut self.all[id as usize];
                if !changed && !one.stale { return (id, false); }
                one.stale = false;
                one.from = self.looks;
                (id, true)
            }
            By::Name => (id, false),
            By::Copy => {
                // The copy has been the list's bytes since the look its watch has.
                if let Some(watched) = self.watched.find(&self.all, of) {
                    self.watched.remove(&mut self.all, watched);
                    let Range { look, from, .. } = self.all[watched as usize];
                    self.release(watched);
                    self.all[id as usize].look = look;
                    self.all[id as usize].from = from;
                }
                self.all[id as usize].stale = false;
                (id, true)
            }
        }
    }

    pub fn copy(&mut self, id: u32) -> &mut Copy {
        &mut self.all[id as usize].copy
    }

    /// A frame is over: what was not drawn for so many goes.
    pub fn frame(&mut self, world: &mut impl World) {
        self.frames += 1;
        while let Some(old) = self.all.get(self.kept.oldest as usize) {
            if self.frames - old.drawn_in < MOST_FRAMES { break; }
            self.aged += 1;
            self.aged_bytes += self.let_go(self.kept.oldest, world);
        }
    }

    /// The other side lacks one of them: each is taken again at its next draw.
    pub fn doubt(&mut self) {
        let mut at = self.kept.oldest;
        while at != NONE {
            self.all[at as usize].stale = true;
            at = self.all[at as usize].newer;
        }
    }

    /// How many and how many bytes are kept; gone by their age; drawn in this frame or the last; and
    /// drawn before that.
    pub fn figures(&self) -> [u32; 8] {
        let mut ages = [[0; 2]; 2];
        let mut at = self.kept.oldest;
        while at != NONE {
            let one = &self.all[at as usize];
            let age = &mut ages[(self.frames - one.drawn_in > 1) as usize];
            age[0] += 1;
            age[1] += one.length;
            at = one.newer;
        }
        let [[last, last_bytes], [old, old_bytes]] = ages;
        [self.kept.count, self.kept.bytes, self.aged, self.aged_bytes, last, last_bytes, old,
            old_bytes]
    }

    /// Everything goes, as its root does.
    pub fn close(&mut self, world: &mut impl World) {
        while self.kept.oldest != NONE { self.let_go(self.kept.oldest, world); }
    }
}

/// Asked of the adapter of a list: the clock's word of its last write, whether the call was lent it;
/// and told: it is to be lent, and that a draw names one this side has not.
const WROTE: u32 = 104;
const LENT: u32 = 105;
const LENDS: u32 = 106;
const LACKS: u32 = 107;
/// The bytes of copies nobody has that wait for the next lists, as a program that draws by new ones
/// each frame lets a frame's worth go and takes as many.
const MOST_RESTED: u32 = 2 << 20;
const LEAST: u32 = 64;

/// The lists of a root, whose contexts share them, and what the side they are of needs.
pub struct Root {
    kept: Kept,
    host: Host,
    /// The look the records of the run being played are newer than, and what came of each asked.
    since: u32,
    named: [u32; 3],
}

/// Whose the lists are: the program's side, which lends them to the one that draws; that one; or a
/// context's that draws for the program where it is.
#[derive(Clone, Copy, PartialEq)]
enum Side {
    Lends,
    Lent,
    Own,
}

struct Host {
    side: Side,
    /// The contexts so far, each known by its number to the copies it has in its index room.
    contexts: u32,
    /// Copies at rest, by the power of two of their size.
    rested: [Vec<u32>; 32],
    bytes: u32,
}

impl Host {
    fn asked(&self, what: u32, address: u64, length: u32) -> u32 {
        unsafe { emit(what, [address as u32, (address >> 32) as u32].as_ptr(), length, 0) }
    }

    /// Room for a list, in whole words as a draw's are.
    fn take(&mut self, length: u32) -> Copy {
        let size = length.max(LEAST).next_power_of_two();
        let address = match self.rested[size.ilog2() as usize].pop() {
            Some(address) => {
                self.bytes -= size;
                address
            }
            None => unsafe { emit(38, core::ptr::null(), size, 0) },
        };
        Copy { address, size, ..Copy::default() }
    }

    fn close(&mut self) {
        for address in self.rested.iter_mut().flat_map(core::mem::take) {
            unsafe { emit(39, core::ptr::null(), address, 0) };
        }
        self.bytes = 0;
    }
}

impl World for Host {
    fn wrote(&mut self, address: u64, length: u32) -> Option<u64> {
        // The answer lies where the question did.
        let mut packet = [address as u32, (address >> 32) as u32];
        let packet = packet.as_mut_ptr();
        unsafe {
            (emit(WROTE, packet, length, 0) != 0).then(|| {
                let [low, high] = packet.cast::<[u32; 2]>().read_volatile();
                low as u64 | (high as u64) << 32
            })
        }
    }

    fn lent(&mut self, address: u64, length: u32) -> Option<bool> {
        (self.side == Side::Lent).then(|| self.asked(LENT, address, length) != 0)
    }

    fn rest(&mut self, copy: Copy) {
        if self.bytes + copy.size > MOST_RESTED {
            unsafe { emit(39, core::ptr::null(), copy.address, 0) };
            return;
        }
        self.rested[copy.size.ilog2() as usize].push(copy.address);
        self.bytes += copy.size;
    }
}

impl Root {
    fn new(side: Side) -> Root {
        let host = Host { side, contexts: 0, rested: [const { Vec::new() }; 32], bytes: 0 };
        Root { kept: Kept::new(), host, since: 0, named: [0; 3] }
    }

    /// Of a list named by a run's record, as `play_ring` has it: 1 kept, 2 handed, 0 by its record.
    pub fn still(&mut self, of: Of) -> u32 {
        let how = self.kept.still(of, self.since, &mut self.host);
        if how != Still::Unknown { self.named[how as usize - 1] += 1; }
        match how {
            Still::Kept => 1,
            Still::Handed => 2,
            _ => 0,
        }
    }

    pub fn keep(&mut self, of: Of, by: By) -> (u32, bool) {
        self.kept.keep(of, by, &mut self.host)
    }

    /// A list's copy, made where there is none.
    pub fn copy(&mut self, id: u32) -> &mut Copy {
        if self.kept.copy(id).address == 0 {
            let length = self.kept.all[id as usize].length;
            *self.kept.copy(id) = self.host.take(length);
        }
        self.kept.copy(id)
    }

    pub fn has_copy(&mut self, id: u32) -> bool {
        self.kept.copy(id).address != 0
    }
}

#[no_mangle]
pub extern "C" fn kept_open(side: usize) -> *mut Root {
    Box::into_raw(Box::new(Root::new([Side::Lends, Side::Lent, Side::Own][side])))
}

/// Has the instances of a run keep their lists there, null for none.
#[no_mangle]
pub unsafe extern "C" fn kept_share(root: *mut Root) {
    *heap::lists() = root;
}

fn here<'a>() -> Option<&'a mut Root> {
    unsafe { heap::lists().as_ref().and_then(|at| at.as_mut()) }
}

/// The list of a draw: its type, its count and where it lies are among its arguments.
fn of(s: &State, p: &[u32], bytes: u32) -> Of {
    (instances::index_size(p[2]), ((s[FAR] as u64) << 16) + p[3] as u64, bytes)
}

/// How a draw is played: by its name (1), by its record's copy (2), else by where it lies.
fn by(mode: u32) -> By {
    match mode {
        1 => By::Name,
        2 => By::Copy,
        _ => By::Place,
    }
}

unsafe fn copied(from: u32, to: u32, bytes: u32) {
    core::ptr::copy_nonoverlapping(from as *const u8, to as *mut u8, bytes as usize);
}

/// The draw's list put into the index room from `first` on, or where it is there already: LACKED
/// where it was neither handed over nor kept. `changes`: the draw has a copy of its own, which no
/// later one may take for the list.
pub unsafe fn retained(s: &mut State, p: &[u32], first: u32, mode: u32, changes: bool) -> u32 {
    let bytes = p[1] * instances::index_size(p[2]);
    let to = s[INDICES] + first * 4;
    let root = here().filter(|root| root.host.side != Side::Own || !changes);
    let Some(root) = root else {
        // The program's own thread lends nothing: its memory is as the call left it.
        if !changes { return LACKED; }
        read_guest(s[FAR], p[3], bytes, to);
        return first;
    };
    let list = of(s, p, bytes);
    let (id, taken) = root.keep(list, by(mode));
    if !taken && !root.has_copy(id) {
        root.host.asked(LACKS, list.1, bytes);
        return LACKED;
    }
    let place = encoder::place_of(s, &mut root.host.contexts);
    let copy = root.copy(id);
    if taken {
        if by(mode) == By::Place { read_guest(s[FAR], p[3], bytes, to); }
        copied(to, copy.address, bytes);
    } else if !changes && [copy.owner, copy.round] == place {
        return copy.first;
    } else {
        copied(copy.address, to, bytes);
    }
    [copy.owner, copy.round] = if changes { [0; 2] } else { place };
    copy.first = first;
    first
}

/// The list of a draw that was not made, or is made elsewhere: each side counts it as kept all the
/// same, and the one it is of lends what was written.
pub unsafe fn left(s: &State, p: &[u32], bytes: u32, mode: u32) {
    let Some(root) = here() else { return };
    let list = of(s, p, bytes);
    match root.host.side {
        Side::Own => (),
        Side::Lends => {
            if root.keep(list, by(mode)).1 && by(mode) == By::Place {
                root.host.asked(LENDS, list.1, bytes);
            }
        }
        Side::Lent => {
            let (id, taken) = root.keep(list, by(mode));
            if !taken { return; }
            let copy = root.copy(id);
            if mode == 2 {
                copied(p.as_ptr().add(4) as u32, copy.address, bytes);
            } else {
                read_guest(s[FAR], p[3], bytes, copy.address);
            }
            copy.owner = 0;
        }
    }
}

/// Of a list named by the run being played (`ring_words.rs` still).
pub fn still(s: &State, width: u32, offset: u32, bytes: u32) -> u32 {
    let address = ((s[FAR] as u64) << 16) + offset as u64;
    here().map_or(0, |root| root.still((width, address, bytes)))
}

#[no_mangle]
pub unsafe extern "C" fn kept_close(root: *mut Root) {
    let mut root = Box::from_raw(root);
    let Root { kept, host, .. } = &mut *root;
    kept.close(host);
    host.close();
}

/// Where the looks are now: a range written after this is found by a later one.
#[no_mangle]
pub extern "C" fn kept_looks(root: &Root) -> u32 {
    root.kept.looks
}

/// What the records of the next run are newer than.
#[no_mangle]
pub extern "C" fn kept_asks(root: &mut Root, since: u32) {
    root.since = since;
}

#[no_mangle]
pub extern "C" fn kept_still(root: &mut Root, width: u32, low: u32, high: u32, length: u32) -> u32 {
    root.still((width, low as u64 | (high as u64) << 32, length))
}

/// Whether the bytes of a draw's list are to be taken: out of its place (0), its name (1) or its
/// record (2).
#[no_mangle]
pub extern "C" fn kept_draw(
    root: &mut Root, width: u32, low: u32, high: u32, length: u32, by: u32,
) -> bool {
    let by = [By::Place, By::Name, By::Copy][by as usize];
    let (id, taken) = root.keep((width, low as u64 | (high as u64) << 32, length), by);
    if taken && root.host.side != Side::Lends { root.copy(id); }
    taken
}

#[no_mangle]
pub extern "C" fn kept_frame(root: &mut Root) {
    let Root { kept, host, .. } = root;
    kept.frame(host);
}

#[no_mangle]
pub extern "C" fn kept_doubt(root: &mut Root) {
    root.kept.doubt();
}

/// `Kept::figures`, and how the lists named by runs came out: kept, handed and written.
#[no_mangle]
pub unsafe extern "C" fn kept_figures(root: &Root, out: *mut u32) {
    let all = root.kept.figures();
    core::ptr::copy_nonoverlapping(all.as_ptr(), out, all.len());
    core::ptr::copy_nonoverlapping(root.named.as_ptr(), out.add(all.len()), 3);
}
