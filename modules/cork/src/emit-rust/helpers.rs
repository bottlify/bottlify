/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! helpers - whether a function a call goes to is a runtime's that a region makes as an operation
//! (`helperAt` of `helpers.js`): the list a runtime forms by, told once in words, each function by
//! the print of its code.

use crate::arena::T;
use crate::tables::ROUTINES;

/// The guest's bytes, as forming reads them.
pub trait Bytes {
    fn read(&mut self, address: u32) -> u8;
    /// The byte there, not noted as read.
    fn glance(&self, address: u32) -> u8;
}

/// What a function is told by: the lanes of its first bytes, where it has them, and of all its
/// spans, each an offset and a length, the bytes at `masks` read as zeros.
#[derive(Clone, Copy)]
struct Print {
    hash: [u32; 2],
    quick: Option<[u32; 2]>,
    spans: T<[i32; 2]>,
    masks: T<i32>,
}

/// One of the list: how a call of it is made (`ROUTINES`), where its code lies from its entry,
/// where in it the word it was linked with, and the code a displacement in it leads to, which
/// tells it from others alike to the byte.
#[derive(Clone, Copy)]
pub struct Helper {
    pub kind: u8,
    pub first: i32,
    pub end: i32,
    pub word: Option<i32>,
    print: Print,
    via: Option<(i32, i32, Print)>,
    /// Which of the looks at a head tells of it (`Look`), or that all of it is looked at.
    look: u8,
}

/// Functions with first bytes of one length and masked alike are looked for by one hash of a
/// target's head.
#[derive(Clone, Copy, PartialEq)]
struct Look {
    length: u8,
    masks: u16,
}

const HEAD: usize = 16;
const FNV: u32 = 0x01000193;
const LOOKS: usize = 24;
const WHOLE: u8 = 255;
/// Of those told by their whole code from its first byte on, which one pass tells at once.
const PLAIN: usize = 32;

/// Where one of those ends, which of them it is, and its hash.
#[derive(Clone, Copy)]
struct Plain {
    length: u32,
    nth: u8,
    hash: [u32; 2],
}

/// The words of the bits a head's hash is looked for in.
const KNOWN: usize = 128;

/// The word and the bit of a head's hash.
fn known(fnv: u32) -> (usize, u32) {
    let at = fnv ^ fnv >> 16;
    ((at >> 5) as usize % KNOWN, 1 << (at & 31))
}

struct List {
    all: T<Helper>,
    looks: [Look; LOOKS],
    count: usize,
    /// The bytes of a head the looks take, a bit each.
    head: u16,
    /// Those told by their whole code, the shortest first.
    plain: [Plain; PLAIN],
    plains: usize,
    /// By a head's hash, a bit for each a helper may have: most targets are none.
    known: [u32; KNOWN],
    /// Some are told by all of their code, no head of theirs hashed apart.
    whole: bool,
    /// Whether calls are looked at at all.
    any: bool,
}

static mut LIST: List = List { all: T::none(), looks: [Look { length: 0, masks: 0 }; LOOKS],
    count: 0, head: 0, plain: [Plain { length: 0, nth: 0, hash: [0; 2] }; PLAIN], plains: 0,
    known: [0; KNOWN], whole: false, any: false };

/// Whether the calls of a region are looked at.
pub fn any() -> bool {
    unsafe { (*core::ptr::addr_of!(LIST)).any }
}

/// The words a list is told in, read in their order (`helperWords` of `emit-rust-former.js`).
struct Words {
    all: T<u32>,
    at: usize,
}

impl Words {
    fn next(&mut self) -> u32 {
        self.at += 1;
        self.all[self.at - 1]
    }

    /// The next `count` items of so many words each, where they lie.
    fn items<E: Copy>(&mut self, width: usize) -> T<E> {
        let count = self.next() as usize;
        let from = self.all.part(self.at, width * count);
        self.at += width * count;
        T::over(from.address() as usize as *mut E, count)
    }

    fn print(&mut self) -> Print {
        let hash = [self.next(), self.next()];
        let quick = (self.next() != 0).then(|| [self.next(), self.next()]);
        Print { hash, quick, spans: self.items(2), masks: self.items(1) }
    }
}

impl Print {
    /// All of it one span, nothing masked and no first bytes apart: how long.
    fn plain(&self) -> Option<i32> {
        match self.spans.items() {
            &[[0, length]] if self.quick.is_none() && self.masks.len() == 0 => Some(length),
            _ => None,
        }
    }
}

/// Takes the list, `all` the room for so many. False where it has more looks or whole functions
/// than there is room for. `any` false: a call is a call.
pub fn take(words: T<u32>, all: T<Helper>, any: bool) -> bool {
    let list = unsafe { &mut *core::ptr::addr_of_mut!(LIST) };
    (list.all, list.any) = (all, any);
    (list.count, list.head, list.plains) = (0, 0, 0);
    list.known.fill(0);
    list.whole = false;
    let mut words = Words { all: words, at: 0 };
    for one in list.all.items_mut() {
        let (kind, word) = (words.next() as u8, words.next() as i32);
        let (first, end) = (words.next() as i32, words.next() as i32);
        let print = words.print();
        let via = (words.next() != 0)
            .then(|| (words.next() as i32, words.next() as i32, words.print()));
        let mut look = WHOLE;
        if let Some([_, fnv]) = print.quick {
            let (word, bit) = known(fnv);
            list.known[word] |= bit;
            let length = print.head();
            let masks = print.masks.items().iter().filter(|&&mask| mask < length as i32)
                .fold(0, |all, mask| all | 1 << mask);
            let its = Look { length: length as u8, masks };
            let at = list.looks[..list.count].iter().position(|&one| one == its);
            look = at.unwrap_or(list.count) as u8;
            if at.is_none() {
                if list.count == LOOKS {
                    return false;
                }
                list.looks[list.count] = its;
                list.count += 1;
                list.head |= (((1u32 << length) - 1) as u16) & !masks;
            }
        }
        if let Some(length) = print.plain().filter(|_| via.is_none()) {
            if list.plains == PLAIN {
                return false;
            }
            list.plain[list.plains] =
                Plain { length: length as u32, nth: list.plains as u8, hash: print.hash };
            list.plains += 1;
        }
        list.whole |= look == WHOLE;
        *one = Helper { kind, first, end, word: (word >= 0).then_some(word), print, via, look };
        if kind as usize >= ROUTINES.len() {
            return false;
        }
    }
    list.plain[..list.plains].sort_unstable_by_key(|one| one.length);
    true
}

/// The lanes a print is taken in, the position's first (`maskedHash`).
#[derive(Clone, Copy)]
struct Lanes {
    position: u32,
    fnv: u32,
    at: u32,
}

impl Lanes {
    const START: Lanes = Lanes { position: 0x050c5d1f, fnv: 0x811c9dc5, at: 0 };

    fn step(&mut self, byte: u8) {
        self.fnv = (self.fnv ^ byte as u32).wrapping_mul(FNV);
        self.position = (self.position ^ byte as u32 ^ self.at & 0xff).wrapping_mul(FNV);
        self.at += 1;
    }

    fn are(&self, hash: [u32; 2]) -> bool {
        [self.position, self.fnv] == hash
    }
}

impl Print {
    /// How many bytes its quick lanes are of.
    fn head(&self) -> u32 {
        (self.spans[0][1] as usize).min(HEAD) as u32
    }

    /// The lanes of the code at `target` over its spans, or of the first `most` bytes of them.
    fn lanes(&self, bytes: &mut impl Bytes, target: u32, most: u32) -> Lanes {
        let mut lanes = Lanes::START;
        let mut masks = self.masks.items().iter().peekable();
        for &[offset, length] in self.spans.items() {
            for place in offset..offset + length {
                if lanes.at == most {
                    return lanes;
                }
                while masks.next_if(|&&mask| mask < place).is_some() {}
                let masked = masks.peek() == Some(&&place);
                lanes.step(if masked { 0 } else {
                    bytes.read(target.wrapping_add(place as u32))
                });
            }
        }
        lanes
    }

    /// Whether the code at `target` is all of it, its first bytes looked at before.
    fn is_at(&self, bytes: &mut impl Bytes, target: u32) -> bool {
        self.quick.is_none_or(|quick| self.lanes(bytes, target, self.head()).are(quick))
            && self.lanes(bytes, target, u32::MAX).are(self.hash)
    }
}

pub fn dword(bytes: &mut impl Bytes, at: u32) -> u32 {
    (0..4).fold(0, |all, k| all | (bytes.read(at.wrapping_add(k)) as u32) << (8 * k))
}

impl Helper {
    fn is_at(&self, bytes: &mut impl Bytes, target: u32) -> bool {
        if !self.print.is_at(bytes, target) {
            return false;
        }
        let Some((at, offset, print)) = &self.via else { return true };
        let at = target.wrapping_add(*at as u32);
        let to = at.wrapping_add(4).wrapping_add(dword(bytes, at)).wrapping_add(*offset as u32);
        print.is_at(bytes, to)
    }
}

/// The helper whose code lies at `target`: the first of the list.
pub fn helper_at(bytes: &mut impl Bytes, target: u32) -> Option<Helper> {
    let list = unsafe { &*core::ptr::addr_of!(LIST) };
    let mut head = [0; HEAD];
    for (at, byte) in head.iter_mut().enumerate().filter(|(at, _)| list.head >> at & 1 != 0) {
        *byte = bytes.read(target.wrapping_add(at as u32));
    }
    let looks = &list.looks[..list.count];
    let byte = |look: &Look, at: usize| if look.masks >> at & 1 != 0 { 0 } else { head[at] };
    if !list.whole && !looks.iter().any(|look| {
        let (word, bit) = known((0..look.length as usize).fold(Lanes::START.fnv, |fnv, at| {
            (fnv ^ byte(look, at) as u32).wrapping_mul(FNV)
        }));
        list.known[word] & bit != 0
    }) {
        return None;
    }
    let mut seen = [Lanes::START; LOOKS];
    for (look, lanes) in looks.iter().zip(&mut seen) {
        (0..look.length as usize).for_each(|at| lanes.step(byte(look, at)));
    }
    // Those told by their whole code, all by one pass over it, made as the first is come to.
    let mut plain: Option<[bool; PLAIN]> = None;
    let (mut nth, mut noted) = (0, 0);
    for one in list.all.items() {
        let is = if let Some(length) = one.print.plain().filter(|_| one.via.is_none()) {
            let is = plain.get_or_insert_with(|| list.plain_at(bytes, target))[nth];
            nth += 1;
            while noted < length {
                bytes.read(target.wrapping_add(noted as u32));
                noted += 1;
            }
            is
        } else {
            let quick = one.print.quick;
            quick.is_none_or(|quick| seen[one.look as usize].are(quick)) && one.is_at(bytes, target)
        };
        if is {
            return Some(*one);
        }
    }
    None
}

impl List {
    fn plain_at(&self, bytes: &impl Bytes, target: u32) -> [bool; PLAIN] {
        let mut is = [false; PLAIN];
        let mut lanes = Lanes::START;
        for one in &self.plain[..self.plains] {
            while lanes.at < one.length {
                lanes.step(bytes.glance(target.wrapping_add(lanes.at)));
            }
            is[one.nth as usize] = lanes.are(one.hash);
        }
        is
    }
}
