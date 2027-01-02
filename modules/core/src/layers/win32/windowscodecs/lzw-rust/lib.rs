/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A picture's rows in LZW's codes, as a GIF or a TIFF has them, or as they are: a TIFF's may be
//! put in the file's order of bytes, each said as how it differs from the pixel's before. `lzw.js`
//! gives the rows and takes what came of each. All of it is in one place of the run's memory:
//! `Work` at its head, then the row given, the row made ready and the bytes.

#![no_std]

use core::mem::{offset_of, size_of};
use core::ptr::{copy, write_bytes};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/// Codes of twelve bits at most, and a table of them twice as large and no less than half empty.
const CODES: u32 = 4096;
const SLOTS: usize = 8192;
/// Nothing in a slot; no string begun.
const NONE: u32 = u32::MAX;
/// Bytes are told of once there are so many.
const STRIP: usize = 32768;

/// The ways the codes lie.
const GIF: u32 = 1;
const TIFF: u32 = 2;

#[repr(C)]
struct Work {
    /// Bytes of a row in the file, of a pixel as it is given and of one in the file.
    row: u32,
    step: u32,
    unit: u32,
    /// Whether a byte is said as how it differs; GIF, TIFF, or 0 for no codes.
    differs: u32,
    way: u32,
    /// Bits of a byte's own code: 8, or fewer where a GIF has fewer colours.
    least: u32,
    /// Where in a pixel each byte of the file's lies.
    order: [u32; 8],
    begun: u32,
    /// The string read: its code; the next code, and the bits of one.
    string: u32,
    next: u32,
    size: u32,
    held: u32,
    bits: u32,
    /// Bytes made, and those of them told of. A GIF's lie in blocks of 255 at most, each after
    /// its length: where the block being made began, and its bytes so far.
    made: u32,
    told: u32,
    mark: u32,
    block: u32,
    /// A string and the byte after it, from bit 12, and the code of both.
    table: [u32; SLOTS],
}

macro_rules! fields {
    ($($name:ident),*) => {
        $(#[no_mangle]
        pub extern "C" fn $name() -> u32 {
            (offset_of!(Work, $name) / 4) as u32
        })*
    };
}
fields!(row, order);

const fn padded(length: usize) -> usize {
    (length + 7) & !7
}

#[no_mangle]
pub extern "C" fn given_at() -> u32 {
    size_of::<Work>() as u32
}

/// Where the bytes made are, for rows of `row` bytes made from rows of `given`.
#[no_mangle]
pub extern "C" fn result_at(row: u32, given: u32) -> u32 {
    (size_of::<Work>() + padded(given as usize) + padded(row as usize)) as u32
}

/// The bytes of a place: a byte becomes twelve bits at most, and 255 of those 256.
#[no_mangle]
pub extern "C" fn room(row: u32, given: u32) -> u32 {
    (result_at(row, given) as usize + STRIP + 2 * row as usize + 1024) as u32
}

#[inline(always)]
fn work(place: u32) -> &'static mut Work {
    unsafe { &mut *((place as usize * 4) as *mut Work) }
}

/// What was told of is taken: what was not goes where that was.
unsafe fn drop_told(w: &mut Work, out: usize) {
    if w.told != 0 {
        let left = w.made - w.told;
        copy((out + w.told as usize) as *const u8, out as *mut u8, left as usize);
        w.made = left;
        w.mark = 0;
        w.told = 0;
    }
}

/// The bytes that will not change: all but a block whose length is not known.
fn tell(w: &mut Work) -> u32 {
    w.told = if w.block != 0 { w.mark } else { w.made };
    w.told
}

/// A row, given where `given_at` says: the bytes made, none until there are enough of them.
#[no_mangle]
pub extern "C" fn take(place: u32, given: u32) -> u32 {
    let w = work(place);
    let base = place as usize * 4;
    let out = base + result_at(w.row, given) as usize;
    let source = base + size_of::<Work>();
    let ready = source + padded(given as usize);
    unsafe {
        drop_told(w, out);
        make_ready(w, source as *const u8, ready as *mut u8);
        if w.way == 0 {
            copy(ready as *const u8, (out + w.made as usize) as *mut u8, w.row as usize);
            w.made += w.row;
        } else {
            code_row(w, ready as *const u8, out);
        }
    }
    if w.made as usize >= STRIP { tell(w) } else { 0 }
}

unsafe fn make_ready(w: &Work, source: *const u8, to: *mut u8) {
    let (row, unit, step) = (w.row as usize, w.unit as usize, w.step as usize);
    let order = w.order.as_ptr();
    let (mut from, mut at) = (source, 0);
    while at < row {
        for c in 0..unit {
            *to.add(at + c) = *from.add(*order.add(c) as usize);
        }
        at += unit;
        from = from.add(step);
    }
    if w.differs != 0 {
        for at in (unit..row).rev() {
            *to.add(at) -= *to.add(at - unit);
        }
    }
}

/// The last string's code, the end's and the last bits: the bytes made.
#[no_mangle]
pub extern "C" fn finish(place: u32, given: u32) -> u32 {
    let w = work(place);
    let out = place as usize * 4 + result_at(w.row, given) as usize;
    unsafe {
        drop_told(w, out);
        if w.way != 0 {
            let end = (1 << w.least) + 1;
            emit(w, w.string, out);
            grow(w);
            emit(w, end, out);
            if w.bits > 0 {
                let byte = if w.way == GIF { w.held } else { w.held << (8 - w.bits) };
                put(w, byte as u8, out);
            }
            close(w, out);
        }
    }
    w.told = w.made;
    w.made
}

unsafe fn code_row(w: &mut Work, bytes: *const u8, out: usize) {
    if w.begun == 0 {
        w.begun = 1;
        w.string = NONE;
        start(w);
        emit(w, 1 << w.least, out);
    }
    for at in 0..w.row as usize {
        let byte = *bytes.add(at) as u32;
        if w.string == NONE {
            w.string = byte;
            continue;
        }
        let key = w.string << 8 | byte;
        let mut slot = (key.wrapping_mul(0x9e37_79b1) >> 19) as usize;
        let table = w.table.as_mut_ptr();
        let mut entry = *table.add(slot);
        while entry != NONE && entry >> 12 != key {
            slot = (slot + 1) & (SLOTS - 1);
            entry = *table.add(slot);
        }
        if entry != NONE {
            w.string = entry & 0xfff;
            continue;
        }
        emit(w, w.string, out);
        *table.add(slot) = key << 12 | (w.next & 0xfff);
        grow(w);
        w.string = byte;
        // A TIFF's reader widens a code early, and its table is never quite filled.
        let full = if w.way == TIFF { CODES - 2 } else { CODES };
        if w.next == full {
            emit(w, 1 << w.least, out);
            start(w);
        }
    }
}

/// An empty table.
unsafe fn start(w: &mut Work) {
    write_bytes(w.table.as_mut_ptr(), 0xff, SLOTS);
    w.next = (1 << w.least) + 2;
    w.size = w.least + 1;
}

/// The next code is taken; the codes after are a bit longer where the reader will say so: a GIF's
/// once a code of so many bits is past the size, a TIFF's one code before.
fn grow(w: &mut Work) {
    let over = w.next + (w.way == TIFF) as u32;
    if over == 1 << w.size && w.size < 12 {
        w.size += 1;
    }
    w.next += 1;
}

#[inline(always)]
unsafe fn emit(w: &mut Work, code: u32, out: usize) {
    if w.way == GIF {
        w.held |= code << w.bits;
        w.bits += w.size;
        while w.bits >= 8 {
            put(w, w.held as u8, out);
            w.held >>= 8;
            w.bits -= 8;
        }
    } else {
        w.held = w.held << w.size | code;
        w.bits += w.size;
        while w.bits >= 8 {
            w.bits -= 8;
            put(w, (w.held >> w.bits) as u8, out);
        }
        w.held &= (1 << w.bits) - 1;
    }
}

#[inline(always)]
unsafe fn put(w: &mut Work, byte: u8, out: usize) {
    if w.way == GIF {
        if w.block == 0 {
            w.mark = w.made;
            w.made += 1;
        }
        w.block += 1;
    }
    *((out + w.made as usize) as *mut u8) = byte;
    w.made += 1;
    if w.block == 255 {
        close(w, out);
    }
}

/// A GIF's block is as long as it is.
unsafe fn close(w: &mut Work, out: usize) {
    if w.block != 0 {
        *((out + w.mark as usize) as *mut u8) = w.block as u8;
        w.block = 0;
    }
}
