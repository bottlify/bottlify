/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A raw deflate stream (RFC 1951) unpacked from one place of the run's memory into another, with
//! nothing made of it on the way: a browser's own answers with an array for each piece. Its tables
//! lie in a room the caller gives. What the stream says is taken as said by nobody: a code past a
//! table, a distance past what was written or a byte past the room ends it.

#![no_std]

use core::ptr::{read_unaligned, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/// A code's table: what the short codes say, a `u32` by their bits as they come (`entry`); then
/// how many codes each length has, and the symbols in their codes' order, for the long ones; and
/// what it is made by.
const FAST_BITS: u32 = 11;
const FAST: usize = 1 << FAST_BITS;
const MOST_BITS: usize = 15;
const SYMBOLS: usize = 288;
const COUNTS: usize = FAST * 4;
const NEXT: usize = COUNTS + (MOST_BITS + 1 + SYMBOLS) * 2;
const TABLE: usize = NEXT + (MOST_BITS + 1) * 4;
/// The room: a table of the literals and lengths, one of the distances, and a code's lengths.
const LENGTHS: usize = TABLE * 2;
const END: u32 = 256;
/// What `inflate` answers for a stream that is no deflate, or longer than its room.
const BROKEN: usize = usize::MAX;

/// What a code stands for: a byte, or a code's length; a length or a distance, its least and how
/// many bits more it takes; the block's end; nothing there may be.
const BYTE: u32 = 0x100;
/// In a byte's count of bits more, which it has none of: another byte's code lies whole behind it
/// in the short bits, so the value is both, and the code's length both codes'.
const PAIR: u32 = 1 << 4;
const BASE: u32 = 0x200;
const STOP: u32 = 0x400;
const NOTHING: u32 = 0x800;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Literals,
    Distances,
    Lengths,
}

/// A symbol as its table says it: the value from bit 16, one of the four above, how many bits more
/// from bit 4, and below them, put there by the table, how many its code has.
#[inline(always)]
fn entry(kind: Kind, symbol: u32) -> u32 {
    match kind {
        Kind::Lengths => symbol << 16 | BYTE,
        Kind::Literals => match symbol {
            0..=255 => symbol << 16 | BYTE,
            END => STOP,
            257..=264 => (symbol - 254) << 16 | BASE,
            265..=284 => {
                let at = symbol - 257;
                let more = (at >> 2) - 1;
                (((4 + (at & 3)) << more) + 3) << 16 | BASE | more << 4
            }
            285 => 258 << 16 | BASE,
            _ => NOTHING,
        },
        Kind::Distances => match symbol {
            0..=3 => (symbol + 1) << 16 | BASE,
            4..=29 => {
                let more = (symbol >> 1) - 1;
                (((2 + (symbol & 1)) << more) + 1) << 16 | BASE | more << 4
            }
            _ => NOTHING,
        },
    }
}

struct Broken;

#[derive(Clone, Copy)]
struct Table(usize);

impl Table {
    #[inline(always)]
    unsafe fn fast(self, bits: u64) -> u32 {
        read_unaligned((self.0 + (bits as usize & (FAST - 1)) * 4) as *const u32)
    }
    fn count_at(self, length: usize) -> *mut u16 {
        (self.0 + COUNTS + length * 2) as *mut u16
    }
    fn next_at(self, length: usize) -> *mut u32 {
        (self.0 + NEXT + length * 4) as *mut u32
    }
    fn symbol_at(self, at: usize) -> *mut u16 {
        (self.0 + COUNTS + (MOST_BITS + 1 + at) * 2) as *mut u16
    }

    /// Of `count` codes whose lengths lie at `lengths`, a byte each. Codes that say some bits
    /// twice are refused, and those that leave some unsaid, but for one code alone of a distance
    /// or of a literal, as zlib has it, and the fixed distances.
    #[inline(never)]
    unsafe fn build(self, kind: Kind, lengths: usize, count: usize, whole: bool)
        -> Result<(), Broken> {
        for length in 0..=MOST_BITS {
            write_unaligned(self.count_at(length), 0);
        }
        for at in 0..count {
            let length = self.count_at(byte(lengths + at) as usize);
            write_unaligned(length, read_unaligned(length) + 1);
        }
        write_unaligned(self.count_at(0), 0);
        for at in 0..FAST {
            write_unaligned((self.0 + at * 4) as *mut u32, 0);
        }
        // Of each length, its next code and where that code's symbol goes, a `u16` each.
        let mut code = 0u32;
        let mut first = 0u32;
        let mut left = 1i32;
        for length in 1..=MOST_BITS {
            let many = read_unaligned(self.count_at(length)) as u32;
            left = left * 2 - many as i32;
            if left < 0 {
                return Err(Broken);
            }
            write_unaligned(self.next_at(length), first << 16 | code);
            first += many;
            code = (code + many) << 1;
        }
        for symbol in 0..count {
            let length = byte(lengths + symbol) as usize;
            if length == 0 {
                continue;
            }
            let next = read_unaligned(self.next_at(length));
            write_unaligned(self.next_at(length), next + 0x1_0001);
            write_unaligned(self.symbol_at((next >> 16) as usize), symbol as u16);
            if length <= FAST_BITS as usize {
                let said = entry(kind, symbol as u32) | length as u32;
                let mut at = ((next & 0xffff).reverse_bits() >> (32 - length)) as usize;
                while at < FAST {
                    write_unaligned((self.0 + at * 4) as *mut u32, said);
                    at += 1 << length;
                }
            }
        }
        // One code of one bit leaves the other unsaid; none at all, all of them.
        let alone = kind != Kind::Lengths && (first == 0 && kind == Kind::Distances
            || first == 1 && read_unaligned(self.count_at(1)) == 1);
        if whole && left > 0 && !alone {
            return Err(Broken);
        }
        if kind == Kind::Literals {
            self.pair();
        }
        Ok(())
    }

    /// Puts two bytes in an entry where both their codes are short. From the last to the first:
    /// what follows a code is a lesser entry, or the same, which says one byte yet.
    unsafe fn pair(self) {
        for at in (0..FAST).rev() {
            let one = self.fast(at as u64);
            let next = self.fast((at >> (one & 15)) as u64);
            let both = (one & 15) + (next & 15);
            if one & next & BYTE != 0 && both <= FAST_BITS {
                write_unaligned((self.0 + at * 4) as *mut u32,
                    (next >> 16) << 24 | (one >> 16) << 16 | BYTE | PAIR | both);
            }
        }
    }
}

unsafe fn byte(at: usize) -> u8 {
    read_unaligned(at as *const u8)
}

/// Where the stream is read. It lies in no memory, which has no place for a stack: all that has
/// it is made one with `inflate`.
struct Stream {
    at: usize,
    end: usize,
    bits: u64,
    held: u32,
}

impl Stream {
    /// At least 48 bits, or all there are and zeros past them.
    #[inline(always)]
    unsafe fn fill(&mut self) {
        if self.end - self.at >= 8 {
            self.bits |= read_unaligned(self.at as *const u64) << self.held;
            let more = (63 - self.held) >> 3;
            self.at += more as usize;
            self.held += more * 8;
            return;
        }
        while self.held <= 48 && self.at < self.end {
            self.bits |= (byte(self.at) as u64) << self.held;
            self.at += 1;
            self.held += 8;
        }
    }
    #[inline(always)]
    fn drop(&mut self, count: u32) -> Result<(), Broken> {
        if count > self.held {
            return Err(Broken);
        }
        self.bits >>= count;
        self.held -= count;
        Ok(())
    }
    #[inline(always)]
    fn take(&mut self, count: u32) -> Result<u32, Broken> {
        let value = (self.bits & ((1u64 << count) - 1)) as u32;
        self.drop(count)?;
        Ok(value)
    }
    /// What the next code says, its bits held already and not taken.
    #[inline(always)]
    unsafe fn ahead(&self, table: Table, kind: Kind) -> Result<u32, Broken> {
        let short = table.fast(self.bits);
        if short != 0 {
            return Ok(short);
        }
        match long(self.bits, table, kind) {
            0 => Err(Broken),
            said => Ok(said),
        }
    }
    /// The byte or the two `ahead` said, put at `to`, where there is room for two: where it ends.
    #[inline(always)]
    unsafe fn bytes(&mut self, said: u32, to: usize) -> Result<usize, Broken> {
        write_unaligned(to as *mut u16, (said >> 16) as u16);
        self.drop(said & 15)?;
        Ok(to + 1 + (said >> 4 & 1) as usize)
    }
    /// The value of what `ahead` said, taken with its code.
    #[inline(always)]
    fn value(&mut self, said: u32) -> Result<u32, Broken> {
        self.drop(said & 15)?;
        Ok((said >> 16) + self.take(said >> 4 & 15)?)
    }
}

/// `ahead` of a code past the short ones; 0 where there is none, which says nothing.
#[inline(never)]
unsafe fn long(bits: u64, table: Table, kind: Kind) -> u32 {
    let mut code = 0u32;
    let mut first = 0u32;
    let mut index = 0u32;
    for length in 1..=MOST_BITS {
        code |= (bits >> (length - 1)) as u32 & 1;
        let count = read_unaligned(table.count_at(length)) as u32;
        if code < first + count {
            let symbol = read_unaligned(table.symbol_at((index + code - first) as usize)) as u32;
            return entry(kind, symbol) | length as u32;
        }
        index += count;
        first = (first + count) << 1;
        code <<= 1;
    }
    0
}

/// The lengths of a fixed block's codes.
unsafe fn fixed(lengths: usize, literals: Table, distances: Table) -> Result<(), Broken> {
    for symbol in 0..SYMBOLS {
        let length = match symbol {
            0..=143 => 8,
            144..=255 => 9,
            256..=279 => 7,
            _ => 8,
        };
        write_unaligned((lengths + symbol) as *mut u8, length);
    }
    literals.build(Kind::Literals, lengths, SYMBOLS, true)?;
    for symbol in 0..30 {
        write_unaligned((lengths + symbol) as *mut u8, 5);
    }
    distances.build(Kind::Distances, lengths, 30, false)
}

/// A block's own codes, read off its head.
#[inline(always)]
unsafe fn dynamic(from: &mut Stream, lengths: usize, literals: Table, distances: Table)
    -> Result<(), Broken> {
    from.fill();
    let literal = from.take(5)? as usize + 257;
    let distance = from.take(5)? as usize + 1;
    let coded = from.take(4)? as usize + 4;
    if literal > 286 || distance > 30 {
        return Err(Broken);
    }
    for symbol in 0..19 {
        write_unaligned((lengths + symbol) as *mut u8, 0);
    }
    for at in 0..coded {
        // The order they come in: 16 17 18 0, then 8 7 9 6 10 5 11 4 12 3 13 2 14 1 15.
        let symbol = match at {
            0..=2 => 16 + at,
            3 => 0,
            _ if at & 1 == 0 => 8 + (at - 4) / 2,
            _ => 7 - (at - 5) / 2,
        };
        from.fill();
        write_unaligned((lengths + symbol) as *mut u8, from.take(3)? as u8);
    }
    literals.build(Kind::Lengths, lengths, 19, true)?;
    let total = literal + distance;
    let mut at = 0;
    while at < total {
        from.fill();
        let said = from.ahead(literals, Kind::Lengths)?;
        let symbol = from.value(said)?;
        let (value, times) = match symbol {
            0..=15 => (symbol as u8, 1),
            16 => {
                if at == 0 {
                    return Err(Broken);
                }
                (byte(lengths + at - 1), 3 + from.take(2)? as usize)
            }
            17 => (0, 3 + from.take(3)? as usize),
            _ => (0, 11 + from.take(7)? as usize),
        };
        if at + times > total {
            return Err(Broken);
        }
        for _ in 0..times {
            write_unaligned((lengths + at) as *mut u8, value);
            at += 1;
        }
    }
    if byte(lengths + END as usize) == 0 {
        return Err(Broken);
    }
    literals.build(Kind::Literals, lengths, literal, true)?;
    distances.build(Kind::Distances, lengths + literal, distance, true)
}

/// `length` bytes from `distance` before `to`. With `loose` there is room for 32 bytes more.
#[inline(always)]
unsafe fn repeat(mut to: usize, distance: usize, length: usize, loose: bool) {
    let last = to + length;
    if loose && distance >= 16 {
        while to < last {
            write_unaligned(to as *mut u128, read_unaligned((to - distance) as *const u128));
            to += 16;
        }
    } else if loose && distance >= 8 {
        while to < last {
            write_unaligned(to as *mut u64, read_unaligned((to - distance) as *const u64));
            to += 8;
        }
    } else if distance == 1 {
        core::ptr::write_bytes(to as *mut u8, byte(to - 1), length);
    } else {
        while to < last {
            write_unaligned(to as *mut u8, byte(to - distance));
            to += 1;
        }
    }
}

/// What `codes` leaves off its quick loop by: the longest match and what `repeat` writes past it,
/// and all that two fills read.
const NEAR_END: usize = 258 + 32;
const NEAR_LAST: usize = 16;

/// A block of codes into [to, end): where it ended.
#[inline(always)]
unsafe fn codes(from: &mut Stream, start: usize, mut to: usize, end: usize, literals: Table,
    distances: Table) -> Result<usize, Broken> {
    // Far from either end: 56 bits at each fill, a long code's and three short ones' at least,
    // the last a length's with what is said beside it.
    while end - to > NEAR_END && from.end - from.at > NEAR_LAST {
        from.fill();
        let mut said = from.ahead(literals, Kind::Literals)?;
        if said & BYTE != 0 {
            to = from.bytes(said, to)?;
            said = literals.fast(from.bits);
            if said & BYTE != 0 {
                to = from.bytes(said, to)?;
                said = literals.fast(from.bits);
                if said & BYTE != 0 {
                    to = from.bytes(said, to)?;
                    said = literals.fast(from.bits);
                    if said & BYTE != 0 {
                        to = from.bytes(said, to)?;
                        continue;
                    }
                }
            }
            // One not among the short codes is looked at anew, its bits held.
            if said == 0 {
                continue;
            }
        }
        if said & BASE == 0 {
            from.drop(said & 15)?;
            return if said & STOP != 0 { Ok(to) } else { Err(Broken) };
        }
        let length = from.value(said)? as usize;
        from.fill();
        let said = from.ahead(distances, Kind::Distances)?;
        if said & BASE == 0 {
            return Err(Broken);
        }
        let distance = from.value(said)? as usize;
        if distance > to - start {
            return Err(Broken);
        }
        repeat(to, distance, length, true);
        to += length;
    }
    loop {
        from.fill();
        let mut said = from.ahead(literals, Kind::Literals)?;
        if said & (BYTE | PAIR) == BYTE | PAIR {
            // One at a time: there may be room for one alone.
            said = long(from.bits, literals, Kind::Literals);
        }
        if said & BYTE != 0 {
            from.drop(said & 15)?;
            if to == end {
                return Err(Broken);
            }
            write_unaligned(to as *mut u8, (said >> 16) as u8);
            to += 1;
            continue;
        }
        if said & BASE == 0 {
            from.drop(said & 15)?;
            return if said & STOP != 0 { Ok(to) } else { Err(Broken) };
        }
        let length = from.value(said)? as usize;
        from.fill();
        let said = from.ahead(distances, Kind::Distances)?;
        if said & BASE == 0 {
            return Err(Broken);
        }
        let distance = from.value(said)? as usize;
        if distance > to - start || length > end - to {
            return Err(Broken);
        }
        repeat(to, distance, length, false);
        to += length;
    }
}

#[inline(always)]
unsafe fn blocks(from: &mut Stream, start: usize, end: usize, room: usize)
    -> Result<usize, Broken> {
    let (literals, distances) = (Table(room), Table(room + TABLE));
    let mut to = start;
    loop {
        from.fill();
        let last = from.take(1)? == 1;
        match from.take(2)? {
            0 => {
                from.drop(from.held & 7)?;
                from.fill();
                let length = from.take(16)?;
                if from.take(16)? != length ^ 0xffff {
                    return Err(Broken);
                }
                // Back to whole bytes: those held came from just before.
                from.at -= (from.held >> 3) as usize;
                from.bits = 0;
                from.held = 0;
                let length = length as usize;
                if length > from.end - from.at || length > end - to {
                    return Err(Broken);
                }
                core::ptr::copy(from.at as *const u8, to as *mut u8, length);
                from.at += length;
                to += length;
            }
            kind @ 1..=2 => {
                if kind == 1 {
                    fixed(room + LENGTHS, literals, distances)?;
                } else {
                    dynamic(from, room + LENGTHS, literals, distances)?;
                }
                to = codes(from, start, to, end, literals, distances)?;
            }
            _ => return Err(Broken),
        }
        if last {
            return Ok(to);
        }
    }
}

/// `packed` bytes at `from` unpacked to `to`, `length` bytes there at most, with `room` for the
/// tables (`ROOM_BYTES` in `inflate.js`): how many bytes they made, or `BROKEN`.
///
/// # Safety
/// The four places are whole in memory and apart, and nothing else writes them meanwhile.
#[no_mangle]
pub unsafe extern "C" fn inflate(from: usize, packed: usize, to: usize, length: usize, room: usize)
    -> usize {
    let mut stream = Stream { at: from, end: from + packed, bits: 0, held: 0 };
    match blocks(&mut stream, to, to + length, room) {
        Ok(end) => end - to,
        Err(Broken) => BROKEN,
    }
}
