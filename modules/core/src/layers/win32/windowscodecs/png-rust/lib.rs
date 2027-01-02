/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A PNG's picture data, written: a row of pixels put in the file's order of bytes and through
//! the filter that leaves it smallest, and the rows deflated (RFC 1951) a block of 32 KiB at a
//! time. `png.js` gives the rows and takes what came of each. All of it is in one place of the
//! run's memory: `Work` at its head, then four rows and the bytes made.

#![no_std]

use core::mem::{offset_of, size_of};
use core::ptr::{copy, copy_nonoverlapping, read_unaligned, write_bytes, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/// What a match may reach back, and a block's bytes.
const BLOCK: usize = 32768;
const HASHES: usize = 1 << 15;
const LITERALS: usize = 286;
const DISTANCES: usize = 30;
/// The codes that say the lengths of the others.
const LENGTHS: usize = 19;
const END: usize = 256;
/// A match is looked for at so many places; one of GOOD bytes is taken without looking at the next
/// byte's, and three bytes from further than NEAR cost more than they save.
const TRIES: u32 = 4;
const GOOD: u32 = 48;
const NEAR: u32 = 4096;
const LONGEST: usize = 258;

#[repr(C)]
struct Work {
    /// Bytes of a row in the file, of a pixel as it is given and of one in the file.
    row: u32,
    step: u32,
    unit: u32,
    /// Whether rows are filtered: not where a byte is a palette's number or several pixels.
    filtered: u32,
    /// Where in a pixel each byte of the file's lies.
    order: [u32; 8],
    /// The last row's filter, as the byte before it.
    filter: u32,
    /// Rows taken; bytes in the blocks before, and in this one.
    rows: u32,
    total: u32,
    have: u32,
    made: u32,
    /// Adler-32's two sums, the first from 1.
    sum: u32,
    sums: u32,
    bits: u32,
    symbols: u32,
    held: u64,
    often: [u32; LITERALS + 2],
    far: [u32; DISTANCES + 2],
    runs: [u32; LENGTHS + 1],
    /// A symbol's code, its bits turned about, from bit 8, and its length below.
    often_codes: [u32; LITERALS + 2],
    far_codes: [u32; DISTANCES + 2],
    runs_codes: [u32; LENGTHS + 1],
    /// A tree being made: the symbols by their weight, the nodes' weights, and their parents.
    sorted: [u32; LITERALS + 2],
    weights: [u32; 2 * LITERALS + 2],
    parents: [u32; 2 * LITERALS + 2],
    counts: [u32; 16],
    next: [u32; 16],
    /// The lengths of both tables said by runs: a symbol, and its bits more from bit 8.
    said: [u32; LITERALS + DISTANCES + 4],
    /// The last place of each hash, and the one before each place: from 1, 0 none.
    heads: [u32; HASHES],
    before: [u32; BLOCK],
    /// The block's bytes, and its matches: `length << 16 | distance`.
    found: [u32; BLOCK],
    window: [u8; 2 * BLOCK + 8],
}

macro_rules! fields {
    ($($name:ident),*) => {
        $(#[no_mangle]
        pub extern "C" fn $name() -> u32 {
            (offset_of!(Work, $name) / 4) as u32
        })*
    };
}
fields!(row, order, sum);

const fn rows_at() -> usize {
    size_of::<Work>()
}

/// A row's room: read a word past its end.
const fn padded(length: usize) -> usize {
    (length + 15) & !7
}

/// Where the bytes made are: after the row given, two rows in the file's order, and two filtered.
const fn made_at(row: usize, given: usize) -> usize {
    rows_at() + padded(given) + 4 * padded(row)
}

/// The bytes of a place for rows of `row` bytes made from rows of `given`.
#[no_mangle]
pub extern "C" fn room(row: u32, given: u32) -> u32 {
    let blocks = (row as usize + 1) / BLOCK + 3;
    (made_at(row as usize, given as usize) + blocks * (BLOCK + 16)) as u32
}

/// Where the row goes, in bytes from a place.
#[no_mangle]
pub extern "C" fn given_at() -> u32 {
    rows_at() as u32
}

/// Where what is made of it is.
#[no_mangle]
pub extern "C" fn result_at(row: u32, given: u32) -> u32 {
    made_at(row as usize, given as usize) as u32
}

#[inline(always)]
unsafe fn get(table: *const u32, at: usize) -> u32 {
    *table.add(at)
}

#[inline(always)]
unsafe fn set(table: *mut u32, at: usize, value: u32) {
    *table.add(at) = value;
}

#[inline(always)]
fn work(place: u32) -> &'static mut Work {
    unsafe { &mut *((place as usize * 4) as *mut Work) }
}

/// A zlib stream's first bytes: deflate over 32 KiB, and no dictionary.
const ZLIB: u32 = 0x9c78;

/// Bytes told of are taken, and the next lie where they did.
fn drop_told(w: &mut Work) {
    if w.made as usize >= BLOCK {
        w.made = 0;
    }
}

/// A row, given where `given_at` says: the bytes made, none until there are enough of them.
#[no_mangle]
pub extern "C" fn take(place: u32, given: u32) -> u32 {
    let w = work(place);
    let base = place as usize * 4;
    let (row, unit) = (w.row as usize, w.unit as usize);
    let out = base + made_at(row, given as usize);
    let rows = base + rows_at() + padded(given as usize);
    let part = |n: u32| (rows + n as usize * padded(row)) as *mut u8;
    drop_told(w);
    unsafe {
        let (now, last) = (part(w.rows & 1), part(w.rows & 1 ^ 1));
        let source = (base + rows_at()) as *const u8;
        if unit == 1 && w.step == 1 {
            copy_nonoverlapping(source, now, row);
        } else {
            let mut from = source;
            let mut to = now;
            let end = now.add(row);
            while to < end {
                for c in 0..unit {
                    *to.add(c) = *from.add(get(w.order.as_ptr(), c) as usize);
                }
                to = to.add(unit);
                from = from.add(w.step as usize);
            }
        }
        if w.rows == 0 {
            write_bytes(last, 0, row);
            put(w, ZLIB, 16, out);
        }
        w.rows += 1;
        let (mut best, mut trial) = (part(2), part(3));
        let mut chosen = 0;
        if w.filtered != 0 {
            let mut least = u64::MAX;
            for filter in 0..5 {
                let size = filter_row(filter, now, last, trial, row, unit);
                if size < least {
                    least = size;
                    chosen = filter;
                    (best, trial) = (trial, best);
                }
            }
        } else {
            best = now;
        }
        w.filter = chosen;
        let chosen = &raw const w.filter as *const u8;
        append(w, chosen, 1, out);
        append(w, best, row, out);
    }
    if w.made as usize >= BLOCK { w.made } else { 0 }
}

/// The last block and the sums: the bytes made.
#[no_mangle]
pub extern "C" fn finish(place: u32, given: u32) -> u32 {
    let w = work(place);
    let out = place as usize * 4 + made_at(w.row as usize, given as usize);
    drop_told(w);
    unsafe {
        block(w, true, out);
        align(w, out);
        let sums = w.sums << 16 | w.sum;
        write_unaligned((out + w.made as usize) as *mut u32, sums.swap_bytes());
    }
    w.made += 4;
    w.made
}

/// A row through a filter of PNG's, and how far its bytes are from nothing, taken as signed: the
/// smallest is the likeliest to be made small.
#[inline(always)]
unsafe fn filter_row(filter: u32, now: *const u8, last: *const u8, to: *mut u8, row: usize,
    unit: usize) -> u64 {
    match filter {
        0 => each(now, last, to, row, unit, |_, _, _| 0),
        1 => each(now, last, to, row, unit, |a, _, _| a),
        2 => each(now, last, to, row, unit, |_, b, _| b),
        3 => each(now, last, to, row, unit, |a, b, _| (a + b) >> 1),
        _ => each(now, last, to, row, unit, |a, b, c| {
            let (p, q) = (b - c, a - c);
            let (pa, pb, pc) = (p.abs(), q.abs(), (p + q).abs());
            if pa <= pb && pa <= pc { a } else if pb <= pc { b } else { c }
        }),
    }
}

#[inline(always)]
unsafe fn each(now: *const u8, last: *const u8, to: *mut u8, row: usize, unit: usize,
    guess: impl Fn(i16, i16, i16) -> i16) -> u64 {
    let mut size = 0u32;
    for x in 0..unit {
        let value = *now.add(x) - guess(0, *last.add(x) as i16, 0) as u8;
        *to.add(x) = value;
        size += (value as i8).unsigned_abs() as u32;
    }
    for x in unit..row {
        let value = *now.add(x) - guess(*now.add(x - unit) as i16, *last.add(x) as i16,
            *last.add(x - unit) as i16) as u8;
        *to.add(x) = value;
        size += (value as i8).unsigned_abs() as u32;
    }
    size as u64
}

/// Bytes put in the block, which is made when it is whole and more is to come.
unsafe fn append(w: &mut Work, mut from: *const u8, mut count: usize, out: usize) {
    while count > 0 {
        if w.have as usize == BLOCK {
            block(w, false, out);
        }
        let part = count.min(BLOCK - w.have as usize);
        let to = w.window.as_mut_ptr().add(BLOCK + w.have as usize);
        copy_nonoverlapping(from, to, part);
        w.have += part as u32;
        from = from.add(part);
        count -= part;
    }
}

#[inline(always)]
unsafe fn put(w: &mut Work, value: u32, count: u32, out: usize) {
    w.held |= (value as u64) << w.bits;
    w.bits += count;
    if w.bits >= 32 {
        write_unaligned((out + w.made as usize) as *mut u32, w.held as u32);
        w.made += 4;
        w.held >>= 32;
        w.bits -= 32;
    }
}

/// To a whole byte, with every bit held written.
unsafe fn align(w: &mut Work, out: usize) {
    write_unaligned((out + w.made as usize) as *mut u32, w.held as u32);
    w.made += (w.bits + 7) >> 3;
    w.held = 0;
    w.bits = 0;
}

#[inline(always)]
unsafe fn hash(w: &Work, at: usize) -> usize {
    let bytes = read_unaligned(w.window.as_ptr().add(BLOCK + at) as *const u32) & 0xff_ffff;
    (bytes.wrapping_mul(0x9e37_79b1) >> 17) as usize
}

/// A place of the block known for those after it.
#[inline(always)]
unsafe fn know(w: &mut Work, at: usize, slot: usize) {
    let place = w.total as usize + at;
    let last = get(w.heads.as_ptr(), slot);
    set(w.before.as_mut_ptr(), place & (BLOCK - 1), last);
    set(w.heads.as_mut_ptr(), slot, place as u32 + 1);
}

/// The longest match of a place longer than `least`, or 0; and the place known.
unsafe fn find(w: &mut Work, at: usize, least: u32) -> u32 {
    let left = w.have as usize - at;
    if left < 3 {
        return 0;
    }
    let slot = hash(w, at);
    let here = w.window.as_ptr().add(BLOCK + at);
    let most = left.min(LONGEST);
    let mut length = least as usize;
    let mut found = 0;
    let mut place = get(w.heads.as_ptr(), slot);
    let mut tries = TRIES;
    while place != 0 && tries > 0 && length < most {
        let distance = w.total as usize + at + 1 - place as usize;
        if distance >= BLOCK {
            break;
        }
        let there = here.sub(distance);
        if *there.add(length) == *here.add(length) {
            let mut same = 0;
            while same < most && *there.add(same) == *here.add(same) {
                same += 1;
            }
            if same > length && (same > 3 || distance as u32 <= NEAR) {
                length = same;
                found = (same << 16 | distance) as u32;
            }
        }
        place = get(w.before.as_ptr(), (place as usize - 1) & (BLOCK - 1));
        tries -= 1;
    }
    know(w, at, slot);
    found
}

#[inline(always)]
fn log2(value: u32) -> u32 {
    31 - value.leading_zeros()
}

/// A length's symbol, with how many bits more it has from bit 16: each run of four symbols has one
/// bit more than the last, but the longest's own.
#[inline(always)]
fn length_symbol(length: u32) -> u32 {
    let n = length - 3;
    if length as usize == LONGEST {
        285
    } else if n < 8 {
        257 + n
    } else {
        let more = log2(n) - 2;
        (257 + (more << 2) + (n >> more)) | more << 16
    }
}

/// A distance's: two symbols each run.
#[inline(always)]
fn distance_symbol(distance: u32) -> u32 {
    let n = distance - 1;
    if n < 4 {
        n
    } else {
        let more = log2(n) - 1;
        ((more << 1) + (n >> more)) | more << 16
    }
}

/// The codes of `count` symbols from their weights, none longer than `most`.
unsafe fn codes(w: &mut Work, weights: *const u32, to: *mut u32, count: usize, most: u32) {
    let sorted = w.sorted.as_mut_ptr();
    let mut used = 0;
    for symbol in 0..count {
        set(to, symbol, 0);
        let weight = get(weights, symbol);
        if weight == 0 {
            continue;
        }
        // In its place among those before: there are some hundreds at most.
        let entry = weight << 9 | symbol as u32;
        let mut at = used;
        while at > 0 && get(sorted, at - 1) > entry {
            set(sorted, at, get(sorted, at - 1));
            at -= 1;
        }
        set(sorted, at, entry);
        used += 1;
    }
    if used == 0 {
        return;
    }
    let counts = w.counts.as_mut_ptr();
    for length in 0..16 {
        set(counts, length, 0);
    }
    if used == 1 {
        set(counts, 1, 1);
    } else {
        tree(w, used, most);
    }
    // The rarest have the longest.
    let mut at = 0;
    for length in (1..=most).rev() {
        for _ in 0..get(counts, length as usize) {
            set(to, (get(sorted, at) & 511) as usize, length);
            at += 1;
        }
    }
    number(w, to, count);
}

/// How many codes of each length a tree of the sorted weights has: the two lightest under one
/// until one is left, and then no longer than `most`.
unsafe fn tree(w: &mut Work, used: usize, most: u32) {
    let (weights, parents) = (w.weights.as_mut_ptr(), w.parents.as_mut_ptr());
    let counts = w.counts.as_mut_ptr();
    for at in 0..used {
        set(weights, at, get(w.sorted.as_ptr(), at) >> 9);
    }
    let (mut leaf, mut node, root) = (0, used, 2 * used - 2);
    for made in used..=root {
        let mut weight = 0;
        for _ in 0..2 {
            let of_leaf = leaf < used
                && (node >= made || get(weights, leaf) <= get(weights, node));
            let lightest = if of_leaf { leaf } else { node };
            if of_leaf {
                leaf += 1;
            } else {
                node += 1;
            }
            weight += get(weights, lightest);
            set(parents, lightest, made as u32);
        }
        set(weights, made, weight);
    }
    // From the root down, what was a parent is a depth.
    set(parents, root, 0);
    for at in (0..root).rev() {
        let depth = get(parents, get(parents, at) as usize) + 1;
        set(parents, at, depth);
        if at < used {
            let length = depth.min(most) as usize;
            set(counts, length, get(counts, length) + 1);
        }
    }
    let mut over = 0;
    for length in 1..=most {
        over += get(counts, length as usize) << (most - length);
    }
    // Each step frees one of the longest: a shorter code gives way to two a bit longer.
    while over > 1 << most {
        let mut length = most as usize - 1;
        while get(counts, length) == 0 {
            length -= 1;
        }
        set(counts, most as usize, get(counts, most as usize) - 1);
        set(counts, length, get(counts, length) - 1);
        set(counts, length + 1, get(counts, length + 1) + 2);
        over -= 1;
    }
}

/// The codes of lengths, in their order, each turned about: its first bit is written first.
unsafe fn number(w: &mut Work, to: *mut u32, count: usize) {
    let (counts, next) = (w.counts.as_mut_ptr(), w.next.as_mut_ptr());
    for length in 0..16 {
        set(counts, length, 0);
    }
    for symbol in 0..count {
        let length = get(to, symbol) as usize;
        set(counts, length, get(counts, length) + 1);
    }
    set(counts, 0, 0);
    set(next, 0, 0);
    for length in 1..16 {
        set(next, length, (get(next, length - 1) + get(counts, length - 1)) << 1);
    }
    for symbol in 0..count {
        let length = get(to, symbol);
        if length != 0 {
            let code = get(next, length as usize);
            set(next, length as usize, code + 1);
            set(to, symbol, (code.reverse_bits() >> (32 - length)) << 8 | length);
        }
    }
}

/// The matches and the bytes of a block, and how often each symbol is.
unsafe fn look(w: &mut Work) {
    write_bytes(w.often.as_mut_ptr(), 0, LITERALS + 2);
    write_bytes(w.far.as_mut_ptr(), 0, DISTANCES + 2);
    w.symbols = 0;
    let size = w.have as usize;
    let mut at = 0;
    let mut found = find(w, 0, 2);
    while at < size {
        let length = found >> 16;
        let seen = length < GOOD && at + 1 < size;
        let next = if seen { find(w, at + 1, length.max(2)) } else { 0 };
        let entry = if length != 0 && next == 0 {
            let distance = distance_symbol(found & 0xffff) as usize & 31;
            w.far[distance] += 1;
            let symbol = length_symbol(length) as usize & 0xffff;
            set(w.often.as_mut_ptr(), symbol, get(w.often.as_ptr(), symbol) + 1);
            let end = at + length as usize;
            for passed in at + 1 + seen as usize..end {
                if passed + 3 <= size {
                    let slot = hash(w, passed);
                    know(w, passed, slot);
                }
            }
            at = end;
            let entry = found;
            found = if at < size { find(w, at, 2) } else { 0 };
            entry
        } else {
            let byte = *w.window.as_ptr().add(BLOCK + at) as usize;
            set(w.often.as_mut_ptr(), byte, get(w.often.as_ptr(), byte) + 1);
            at += 1;
            found = next;
            byte as u32
        };
        set(w.found.as_mut_ptr(), w.symbols as usize, entry);
        w.symbols += 1;
    }
    set(w.often.as_mut_ptr(), END, 1);
}

/// The lengths of both tables by runs, into `said`: how many of them there are.
unsafe fn say(w: &mut Work, literals: usize, distances: usize) -> usize {
    write_bytes(w.runs.as_mut_ptr(), 0, LENGTHS + 1);
    let whole = literals + distances;
    let (often, far) = (w.often_codes.as_ptr(), w.far_codes.as_ptr());
    let length = |at: usize| {
        (if at < literals { get(often, at) } else { get(far, at - literals) }) & 0xff
    };
    let (mut at, mut said) = (0, 0);
    while at < whole {
        let value = length(at);
        let mut run = 1;
        while at + run < whole && length(at + run) == value && run < 138 {
            run += 1;
        }
        // No run, or the last again 3 to 6 times, or zeros: 3 to 10 and 11 to 138.
        let repeats = value != 0 && at > 0 && length(at - 1) == value;
        let entry = if value == 0 && run >= 11 {
            18 | (run as u32 - 11) << 8
        } else if value == 0 && run >= 3 {
            17 | (run as u32 - 3) << 8
        } else if repeats && run >= 3 {
            run = run.min(6);
            16 | (run as u32 - 3) << 8
        } else {
            run = 1;
            value
        };
        let symbol = (entry & 0xff) as usize;
        set(w.runs.as_mut_ptr(), symbol, get(w.runs.as_ptr(), symbol) + 1);
        set(w.said.as_mut_ptr(), said, entry);
        said += 1;
        at += run;
    }
    said
}

/// Where a length of the code of lengths is said: those of runs, none, and then from 8 outward.
#[inline(always)]
fn place_of(at: usize) -> usize {
    if at < 3 {
        16 + at
    } else if at == 3 {
        0
    } else if at & 1 == 0 {
        8 + (at - 4) / 2
    } else {
        7 - (at - 5) / 2
    }
}

/// How many bits symbols take by their codes.
unsafe fn cost(weights: *const u32, codes: *const u32, count: usize) -> u32 {
    let mut bits = 0;
    for symbol in 0..count {
        bits += get(weights, symbol) * (get(codes, symbol) & 0xff);
    }
    bits
}

/// The block that is, by whichever of deflate's three ways is smallest.
unsafe fn block(w: &mut Work, last: bool, out: usize) {
    let size = w.have as usize;
    let bytes = w.window.as_ptr().add(BLOCK);
    add_up(w, bytes, size);
    look(w);
    let (often, far) = (w.often.as_ptr(), w.far.as_ptr());
    let (often_codes, far_codes) = (w.often_codes.as_mut_ptr(), w.far_codes.as_mut_ptr());
    codes(w, often, often_codes, LITERALS, 15);
    codes(w, far, far_codes, DISTANCES, 15);
    let (mut literals, mut distances) = (LITERALS, DISTANCES);
    while get(often_codes, literals - 1) == 0 {
        literals -= 1;
    }
    while distances > 1 && get(far_codes, distances - 1) == 0 {
        distances -= 1;
    }
    let said = say(w, literals, distances);
    let (runs, runs_codes) = (w.runs.as_ptr(), w.runs_codes.as_mut_ptr());
    codes(w, runs, runs_codes, LENGTHS, 7);
    let mut lengths = LENGTHS;
    while get(runs_codes, place_of(lengths - 1)) == 0 {
        lengths -= 1;
    }
    // The bits more of a length or a distance are the same in every way but the stored one.
    let own = 14 + 3 * lengths as u32 + cost(runs, runs_codes, LENGTHS) + 2 * get(runs, 16)
        + 3 * get(runs, 17) + 7 * get(runs, 18) + cost(often, often_codes, LITERALS)
        + cost(far, far_codes, DISTANCES);
    let mut fixed = 0;
    for symbol in 0..LITERALS {
        fixed += get(often, symbol) * fixed_length(symbol);
    }
    let mut more = 0;
    for symbol in 0..DISTANCES {
        fixed += get(far, symbol) * 5;
        more += get(far, symbol) * (symbol as u32 >> 1).saturating_sub(1);
    }
    for symbol in 265..285 {
        more += get(often, symbol) * ((symbol as u32 - 261) >> 2);
    }
    let end = last as u32;
    if 8 * size as u32 + 35 < own.min(fixed) + more {
        put(w, end, 3, out);
        align(w, out);
        write_unaligned((out + w.made as usize) as *mut u32, size as u32 | !(size as u32) << 16);
        copy_nonoverlapping(bytes, (out + w.made as usize + 4) as *mut u8, size);
        w.made += 4 + size as u32;
    } else {
        if own < fixed {
            put(w, end | 2 << 1, 3, out);
            put(w, (literals - 257) as u32 | (distances as u32 - 1) << 5
                | (lengths as u32 - 4) << 10, 14, out);
            for at in 0..lengths {
                put(w, get(runs_codes, place_of(at)) & 0xff, 3, out);
            }
            for at in 0..said {
                let entry = get(w.said.as_ptr(), at);
                let symbol = (entry & 0xff) as usize;
                let code = get(runs_codes, symbol);
                put(w, code >> 8, code & 0xff, out);
                if symbol >= 16 {
                    let bits = if symbol == 18 { 7 } else { symbol as u32 - 14 };
                    put(w, entry >> 8, bits, out);
                }
            }
        } else {
            put(w, end | 1 << 1, 3, out);
            for symbol in 0..288 {
                set(often_codes, symbol, fixed_length(symbol));
            }
            number(w, often_codes, 288);
            for symbol in 0..32 {
                set(far_codes, symbol, 5);
            }
            number(w, far_codes, 32);
        }
        write(w, out);
    }
    copy(w.window.as_ptr().add(size), w.window.as_mut_ptr(), BLOCK);
    w.total += size as u32;
    w.have = 0;
}

/// The length of a symbol's code where the block says none.
#[inline(always)]
fn fixed_length(symbol: usize) -> u32 {
    if symbol < 144 {
        8
    } else if symbol < 256 {
        9
    } else if symbol < 280 {
        7
    } else {
        8
    }
}

unsafe fn write(w: &mut Work, out: usize) {
    for at in 0..w.symbols as usize {
        let entry = get(w.found.as_ptr(), at);
        let length = entry >> 16;
        if length == 0 {
            let code = get(w.often_codes.as_ptr(), entry as usize);
            put(w, code >> 8, code & 0xff, out);
            continue;
        }
        let symbol = length_symbol(length);
        let code = get(w.often_codes.as_ptr(), symbol as usize & 0xffff);
        let more = symbol >> 16;
        put(w, code >> 8 | ((length - 3) & ((1 << more) - 1)) << (code & 0xff),
            (code & 0xff) + more, out);
        let distance = entry & 0xffff;
        let symbol = distance_symbol(distance);
        let code = get(w.far_codes.as_ptr(), symbol as usize & 0xffff);
        let more = symbol >> 16;
        put(w, code >> 8 | ((distance - 1) & ((1 << more) - 1)) << (code & 0xff),
            (code & 0xff) + more, out);
    }
    let code = get(w.often_codes.as_ptr(), END);
    put(w, code >> 8, code & 0xff, out);
}

/// Adler-32's sums over a block's bytes: so many fit before the larger would pass 32 bits.
unsafe fn add_up(w: &mut Work, bytes: *const u8, size: usize) {
    let (mut sum, mut sums) = (w.sum, w.sums);
    let mut at = 0;
    while at < size {
        let end = (at + 5552).min(size);
        while at < end {
            sum += *bytes.add(at) as u32;
            sums += sum;
            at += 1;
        }
        sum %= 65521;
        sums %= 65521;
    }
    (w.sum, w.sums) = (sum, sums);
}
