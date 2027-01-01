/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Counted paths and shared volumes. Each thread owns its current directories and scratch.
//! Only a finished answer leaves the work area, even when it replaces either input.

#![no_std]
#![feature(wasm_target_feature)]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::ptr::{copy, read, write, write_bytes};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

// The cold entry reads the numbers from its own instance. Keep the values distinct.
// Aliased exports make the PIC linker import an otherwise unused function table.
macro_rules! numbers {
    ($($name:ident = $value:expr),+ $(,)?) => {$(
        #[allow(non_snake_case)]
        #[no_mangle]
        pub extern "C" fn $name() -> i32 { $value }
    )+};
}

numbers! {
    VERSION = 0x465302, BAD_LAYOUT = -1001, BAD_RANGE = -1002, UNSUPPORTED = -1003,
    NEED_A = -1004, NEED_B = -1005, NEED_OUT = -1006, INVALID_PATH = -1007, NO_ROOM = -1008,
    INVALID_NAME = -123, INVALID_PARAMETER = -87, NOT_FOUND = -2, PATH_NOT_FOUND = -3,
    PARSE = 101, RESOLVE = 102, CHDIR = 103, FOLD = 104, SLASHES = 105, SETTLE = 106,
    FULL = 107, SHORT = 108, SPLIT = 109, EXPRESSION = 110, CANONICAL = 111,
    COMBINE = 112, APPEND = 113, RELATIVE = 114,
    CLASSIFY = 115, LEGAL_83 = 116, IS_LONG = 117, MATCH = 118, NATIVE = 119,
    HAS_DRIVE = 1, DRIVE_ROOT = 2, ABSOLUTE = 4, TRAILING = 8, WILD = 16, PLAIN = 32,
    ROOTED = 256, PATTERN = 512, FROM_DIR = 64, TO_DIR = 128, EXISTS = 1024, PARENT_EXISTS = 2048,
    INFO = 28, DEVICE = 29, LIMIT = 32767, MASK_LIMIT = 4096,
    CASE_PROBE = 0x0277,
}

const PROBE_UPPER_18: i32 = 0xa7dd;

// Word offsets. Directory tails share a packed pool, in letter order.
const ACTIVE: usize = 1;
const LENGTHS: usize = 2;
const POOL: usize = 32;
const UNITS: usize = 32768;
const UPPER: usize = POOL + UNITS / 2;
const LOWER: usize = UPPER + UNITS;
const TEMP: usize = LOWER + UNITS;
const WORK: usize = TEMP + 2;
const WORDS: usize = WORK + UNITS + 8;

#[no_mangle]
pub extern "C" fn bytes() -> u32 {
    (WORDS * 4) as u32
}

const BS: u16 = 92;
const SLASH: u16 = 47;
const COLON: u16 = 58;
const DOT: u16 = 46;
const SPACE: u16 = 32;
const STAR: u16 = 42;
const QM: u16 = 63;

fn sep(u: u16) -> bool { u == BS || u == SLASH }
fn wild(u: u16) -> bool { u == STAR || u == QM }
fn trim(u: u16) -> bool { u == SPACE || u == DOT }
fn ascii_upper(u: u16) -> u16 {
    if (97..=122).contains(&u) { u - 32 } else { u }
}

// Endpoints are checked in bytes before any conversion to the target width.
fn fits(at: u64, size: u64) -> bool {
    // The exclusive end of the last wasm32 page is one past usize::MAX.
    let pages = wasm::memory_size::<0>() as u64;
    at <= usize::MAX as u64 && at.checked_add(size).is_some_and(|end| {
        end <= pages.saturating_mul(65536)
    })
}

fn address(lo: u32, hi: u32) -> u64 { (hi as u64) << 32 | lo as u64 }

#[derive(Clone, Copy)]
struct Room(usize);

impl Room {
    fn valid(self) -> bool {
        self.0 != 0 && fits(self.0 as u64, bytes() as u64)
    }
    fn get(self, word: usize) -> usize {
        unsafe { read((self.0 + 4 * word) as *const u32) as usize }
    }
    fn put(self, word: usize, v: usize) {
        unsafe { write((self.0 + 4 * word) as *mut u32, v as u32) }
    }
    fn area(self, word: usize) -> Text {
        Text { p: self.0 + 4 * word, n: 0 }
    }
    fn fold(self, u: u16) -> u16 {
        if u < 128 { ascii_upper(u) } else { self.area(UPPER).unit(u as usize) }
    }
    fn lower(self, u: u16) -> u16 { self.area(LOWER).unit(u as usize) }
    fn span(self, at: u64, units: u32, ready: u32) -> bool {
        let size = (units as u64) * 2;
        ready <= units && at & 1 == 0 && (at != 0 || units == 0) && fits(at, size)
            && (at + size <= self.0 as u64 || at >= self.0 as u64 + bytes() as u64)
    }
    fn directory(self, drive: usize) -> Text {
        let mut offset = 0;
        for i in 65..drive {
            offset += self.get(LENGTHS + i - 65);
        }
        self.area(POOL).part(offset, self.get(LENGTHS + drive - 65))
    }
    fn remember(self, drive: usize, tail: Text) -> i32 {
        let mut total = 0;
        for i in 0..26 { total += self.get(LENGTHS + i); }
        let old = self.directory(drive);
        if total - old.n + tail.n > UNITS { return NO_ROOM(); }
        let rest = total - (old.p - self.area(POOL).p) / 2 - old.n;
        old.part(old.n, rest).send(old, tail.n);
        tail.send(old, 0);
        self.put(LENGTHS + drive - 65, tail.n);
        self.put(ACTIVE, drive);
        0
    }
}

fn room(word: u32) -> Room {
    Room((word as usize).checked_mul(4).unwrap_or(0))
}

#[no_mangle]
pub extern "C" fn start(word: u32, version: i32, probe_upper: i32) -> i32 {
    let r = room(word);
    if !r.valid() || version != VERSION() { return BAD_LAYOUT(); }
    if probe_upper != CASE_PROBE() && probe_upper != PROBE_UPPER_18 { return UNSUPPORTED(); }
    unsafe { write_bytes(r.0 as *mut u8, 0, bytes() as usize); }
    init_case(r, probe_upper == PROBE_UPPER_18);
    r.put(ACTIVE, 67);
    r.put(0, version as usize);
    0
}

// A borrow of a checked range. The private destination can hold two maximum paths,
// a root, a separator and a terminator. All indices inside a call are bounded by these.
#[derive(Clone, Copy)]
struct Text { p: usize, n: usize }

impl Text {
    fn part(self, start: usize, n: usize) -> Text {
        // Only an empty suffix can begin one past the last byte.
        Text { p: self.p.checked_add(2 * start).unwrap_or(0), n }
    }
    fn take(self, n: usize) -> Text { self.part(0, n) }
    fn after(self, i: usize) -> Text { self.part(i.min(self.n), self.n.saturating_sub(i)) }
    fn unit(self, i: usize) -> u16 { unsafe { read((self.p + i * 2) as *const u16) } }
    fn set(self, i: usize, u: u16) { unsafe { write((self.p + i * 2) as *mut u16, u) } }
    fn at(self, i: usize) -> u16 { if i < self.n { self.unit(i) } else { 0 } }
    fn last(self) -> u16 { if self.n == 0 { 0 } else { self.unit(self.n - 1) } }
    fn send(self, to: Text, i: usize) -> usize {
        if self.n != 0 {
            unsafe { copy(self.p as *const u16, (to.p + i * 2) as *mut u16, self.n); }
        }
        i + self.n
    }
    fn cut(self, either: bool) -> usize {
        let mut i = self.n;
        while i > 0 {
            let u = self.unit(i - 1);
            if u == BS || (either && u == SLASH) { break; }
            i -= 1;
        }
        i
    }
    fn trimmed(self) -> Text {
        let mut n = self.n;
        while n > 0 && trim(self.unit(n - 1)) { n -= 1; }
        self.take(n)
    }
    fn drive(self) -> u16 {
        let d = ascii_upper(self.at(0));
        if (65..=90).contains(&d) && self.at(1) == COLON { d } else { 0 }
    }
    fn unc(self) -> bool { self.at(0) == BS && self.at(1) == BS }
    fn literal(self) -> bool { self.unc() && self.at(2) == QM && self.at(3) == BS }
    fn dots(self) -> bool {
        self.at(0) == DOT && (self.n == 1 || (self.n == 2 && self.at(1) == DOT))
    }
    fn pattern(self) -> bool { (0..self.n).any(|i| wild(self.unit(i))) }
}

fn classify(a: Text) -> i32 {
    let drive = a.drive() != 0;
    let absolute = drive && a.at(2) == BS;
    let mut plain = absolute && a.n > 3 && !trim(a.last()) && a.last() != BS;
    let mut pattern = false;
    for i in 0..a.n {
        let u = a.unit(i);
        pattern |= wild(u);
        if i >= 3 && (u == SLASH || (u == BS && (a.unit(i - 1) == BS || trim(a.unit(i - 1))))) {
            plain = false;
        }
    }
    drive as i32 * HAS_DRIVE() | (drive && a.n == 3 && sep(a.at(2))) as i32 * DRIVE_ROOT()
        | (absolute || a.unc()) as i32 * ABSOLUTE() | sep(a.last()) as i32 * TRAILING()
        | pattern as i32 * WILD() | plain as i32 * PLAIN()
}

// The device is an ASCII tag in little-endian order, independent of the path's case.
fn device(a: Text) -> usize {
    if !(3..=4).contains(&a.n) { return 0; }
    let mut tag = 0;
    for i in 0..a.n {
        let u = ascii_upper(a.unit(i));
        if u > 127 { return 0; }
        tag |= (u as usize) << (8 * i);
    }
    // CON, PRN, AUX and NUL, or COM and LPT with one digit from 1 through 9.
    let base = tag & 0x00ffffff;
    if (a.n == 3 && matches!(base, 0x4e4f43 | 0x4e5250 | 0x585541 | 0x4c554e))
        || (matches!(base, 0x4d4f43 | 0x54504c) && (49..=57).contains(&a.last())) {
        tag
    } else { 0 }
}

fn file_device(a: Text) -> usize {
    let mut end = a.n;
    while end > 0 && sep(a.unit(end - 1)) { end -= 1; }
    let last = a.take(end).after(a.take(end).cut(true));
    let dot = (0..last.n).find(|&i| last.unit(i) == DOT);
    device(last.take(dot.unwrap_or(last.n - (last.last() == COLON) as usize)).trimmed())
}

fn pop(out: Text, root: usize, n: usize) -> usize {
    let cut = out.part(root, n - root).cut(false);
    root + cut.saturating_sub(1)
}

fn parse(r: Room, a: Text, op: i32, out: Text) -> i32 {
    let literal = a.literal();
    let path = a.after(if literal { 4 } else { 0 });
    let mut drive = path.drive() as usize;
    let rest = path.after(if drive != 0 { 2 } else { 0 });
    if a.n == 0 || (literal && (drive == 0 || (rest.n != 0 && rest.at(0) != BS)))
        || (drive == 0 && sep(rest.at(0)) && sep(rest.at(1))) {
        return INVALID_PATH();
    }
    let rooted = literal || sep(rest.at(0));
    let dev = if literal { 0 } else { file_device(rest) };
    let resolve = op != PARSE();
    let root = if resolve { 3 } else { 0 };
    let mut n = root;
    if resolve {
        if drive == 0 { drive = r.get(ACTIVE); }
        out.set(0, drive as u16);
        out.set(1, COLON);
        out.set(2, BS);
        if !rooted { n = r.directory(drive).send(out, n); }
    }
    let mut pattern = false;
    let mut i = if dev != 0 { rest.n } else { 0 };
    while i < rest.n {
        let start = i;
        let mut mask = false;
        while i < rest.n {
            let u = rest.unit(i);
            if u == BS || (!literal && u == SLASH) { break; }
            if u < SPACE || matches!(u, 34 | 47 | 58 | 60 | 62 | 124) { return INVALID_PATH(); }
            mask |= wild(u);
            i += 1;
        }
        let mut part = rest.part(start, i - start);
        i += 1;
        if part.n == 0 { continue; }
        if part.dots() {
            if literal { return INVALID_PATH(); }
            if resolve {
                if part.n == 2 { n = pop(out, root, n); }
                continue;
            }
        } else if !literal && !mask {
            part = part.trimmed();
            if part.n == 0 { return INVALID_PATH(); }
        }
        pattern |= mask;
        if n > root { out.set(n, BS); n += 1; }
        n = part.send(out, n);
    }
    if op == CHDIR() {
        if pattern || dev != 0 { return INVALID_PATH(); }
        return r.remember(drive, out.part(root, n - root));
    }
    r.put(TEMP, drive | (rooted as usize * ROOTED() as usize)
        | (pattern as usize * PATTERN() as usize));
    r.put(TEMP + 1, dev);
    n as i32
}


// Reduce in place. Shell paths keep empty components and protect the share.
// Kernel paths trim the final name differently from a folder or a pattern.
const SHELL: u32 = 0;
const KERNEL: u32 = 1;
const LOCAL: u32 = 2;

fn reduce(path: Text, root: usize, style: u32) -> usize {
    let mut n = root;
    let mut count = 0;
    let mut i = root;
    while i <= path.n {
        let start = i;
        while i < path.n && path.unit(i) != BS { i += 1; }
        let mut part = path.part(start, i - start);
        let last = i == path.n;
        i += 1;
        if part.dots() {
            if part.n == 2 && count != 0 {
                n = pop(path, root, n);
                count -= 1;
            }
            continue;
        }
        if style == LOCAL || (style == KERNEL && !part.pattern()) {
            if last {
                part = part.trimmed();
            } else if style == KERNEL && part.n > 1 && part.last() == DOT
                && part.unit(part.n - 2) != DOT {
                part.n -= 1;
            }
        }
        if part.n == 0 && style != SHELL { continue; }
        if count > 0 { path.set(n, BS); n += 1; }
        n = part.send(path, n);
        count += 1;
    }
    n
}

fn shell_root(a: Text) -> usize {
    if a.drive() != 0 && a.at(2) == BS { return 3; }
    if a.unc() {
        let mut i = 2;
        for _ in 0..2 {
            let start = i;
            while i < a.n && a.unit(i) != BS { i += 1; }
            if i == start { return 1; }
            if i < a.n { i += 1; }
        }
        return i;
    }
    (a.at(0) == BS) as usize
}

fn compose(a: Text, mut b: Text, op: i32, out: Text) -> i32 {
    if op == COMBINE() && a.p == 0 && b.p == 0 { return INVALID_PATH(); }
    if op == APPEND() && b.at(0) == BS && !b.unc() { b = b.after(1); }
    let mut n;
    if op == CANONICAL() || b.n == 0 {
        n = a.send(out, 0);
    } else if a.n == 0 || b.drive() != 0 || b.unc() {
        n = b.send(out, 0);
    } else if b.at(0) == BS {
        n = b.after(1).send(out, a.take(shell_root(a)).send(out, 0));
    } else {
        n = a.send(out, 0);
        if a.last() != BS { out.set(n, BS); n += 1; }
        n = b.send(out, n);
    }
    if n >= 260 { return INVALID_PATH(); }
    let path = out.take(n);
    n = reduce(path, shell_root(path), SHELL);
    if n == 0 { out.set(0, BS); n = 1; }
    n as i32
}

fn parent(a: Text, is_dir: bool) -> Text {
    if is_dir { return a; }
    let mut i = 0;
    while i < 2 && a.at(i) == BS { i += 1; }
    let mut cut = i;
    while i < a.n {
        let u = a.unit(i);
        if u == BS { cut = i; }
        if u == COLON {
            if a.at(i + 1) == BS { i += 1; }
            cut = i + 1;
        }
        i += 1;
    }
    a.take(cut)
}

fn relative(r: Room, a: Text, b: Text, flags: i32, out: Text) -> i32 {
    let start = parent(a.take(a.n.min(259)), flags & FROM_DIR() != 0);
    let target = b.take(b.n.min(259));
    let end = parent(target, flags & TO_DIR() != 0);
    if start.unc() != end.unc() { return INVALID_PATH(); }
    let mut shared = 0;
    for i in (if start.unc() { 2 } else { 0 })..=start.n.min(end.n) {
        if (i == start.n || start.at(i) == BS) && (i == end.n || end.at(i) == BS) {
            shared = i;
        }
        if r.lower(start.at(i)) != r.lower(end.at(i)) { break; }
    }
    if shared == 0 { return INVALID_PATH(); }
    if shared == 2 { shared = 3; }
    let mut n = 0;
    let mut in_part = false;
    for i in shared..start.n {
        let here = start.unit(i) != BS;
        if here && !in_part {
            if n != 0 { out.set(n, BS); n += 1; }
            out.set(n, DOT);
            out.set(n + 1, DOT);
            n += 2;
        }
        in_part = here;
    }
    if n == 0 { out.set(0, DOT); n = 1; }
    n = target.after(shared).send(out, n);
    if n >= 260 { INVALID_PATH() } else { n as i32 }
}

fn slashes(a: Text, out: Text, start: usize) -> usize {
    for i in 0..a.n {
        let u = a.unit(i);
        out.set(start + i, if u == SLASH { BS } else { u });
    }
    start + a.n
}

fn dos_device(a: Text) -> Text {
    if a.at(0) == BS && a.at(1) == QM && a.at(2) == QM && a.at(3) == BS {
        return a.take(0);
    }
    let mut cut = a.cut(true);
    if cut == 0 && a.at(1) == COLON { cut = 2; }
    let mut name = a.after(cut);
    while trim(name.last()) || name.last() == COLON { name.n -= 1; }
    if device(name) != 0 { return name; }
    if (name.n == 6 || name.n == 7) && device(name.take(3)) == 0x4e4f43 {
        let mut tag = 0;
        for i in 3..name.n {
            let u = ascii_upper(name.unit(i));
            if u > 127 { return a.take(0); }
            tag = (tag << 8) | u as u32;
        }
        // The DOS interface also recognises CONIN$ and CONOUT$.
        if tag == 0x494e24 || tag == 0x4f555424 { return name; }
    }
    a.take(0)
}

// Place an ordinary path as kernel32 does. Only the active drive supplies a base here.
fn place(r: Room, a: Text, out: Text) -> usize {
    let active = r.get(ACTIVE);
    let drive = a.drive() as usize;
    let has_drive = drive != 0;
    let rest = a.after(if has_drive { 2 } else { 0 });
    let unc = !has_drive && sep(a.at(0)) && sep(a.at(1));
    let mut n;
    if unc {
        n = slashes(a, out, 0);
    } else {
        let rooted = sep(rest.at(0));
        let current = !has_drive || (!rooted && drive == active);
        out.set(0, if current { active as u16 } else { a.at(0) });
        out.set(1, COLON);
        out.set(2, BS);
        n = 3;
        if !rooted && current {
            n = r.directory(active).send(out, n);
            if n > 3 && rest.n > 0 { out.set(n, BS); n += 1; }
        }
        n = slashes(rest, out, if rooted { 2 } else { n });
    }
    reduce(out.take(n), if unc { 2 } else { 3 }, KERNEL)
}

fn full(r: Room, mut a: Text, out: Text) -> i32 {
    if a.n == 0 { return INVALID_NAME(); }
    let mut part = true;
    let mut n;
    let unc = sep(a.at(0)) && sep(a.at(1));
    let local = unc && (a.at(2) == QM || a.at(2) == DOT) && (a.n == 3 || sep(a.at(3)));
    if a.literal() {
        n = a.send(out, 0);
    } else if local {
        out.set(0, BS);
        out.set(1, BS);
        out.set(2, a.at(2));
        out.set(3, BS);
        n = reduce(out.take(slashes(a.after(4), out, 4)), 4, LOCAL);
        if n > 4 && sep(a.last()) { out.set(n, BS); n += 1; }
    } else {
        let dev = if unc { a.take(0) } else { dos_device(a) };
        if dev.n > 0 {
            out.set(0, BS);
            out.set(1, BS);
            out.set(2, DOT);
            out.set(3, BS);
            n = dev.send(out, 4);
            part = false;
        } else {
            let last = a.after(a.cut(true));
            let tail = last.after(if last.drive() == 0 { 0 } else { 2 });
            if tail.n > 0 && !tail.dots() { a = a.trimmed(); }
            let directory = a.n == 0 || sep(a.last());
            n = place(r, a, out);
            if directory && out.unit(n - 1) != BS { out.set(n, BS); n += 1; }
            if unc && out.take(n).cut(false) <= 2 { part = false; }
        }
    }
    let cut = out.take(n).cut(false);
    r.put(TEMP, if part && cut != n { cut } else { u32::MAX as usize });
    n as i32
}

fn hex(a: Text, start: usize, n: usize) -> u32 {
    let mut value = 0;
    for i in start..start + n {
        let digit = ascii_upper(a.unit(i));
        let v = match digit {
            48..=57 => digit - 48,
            65..=70 => digit - 55,
            _ => return u32::MAX,
        };
        value = (value << 4) | v as u32;
    }
    value
}

// drives.js gives each drive a GUID derived from its serial and ASCII letter.
// Both local namespace prefixes accept it. An unknown GUID keeps its original spelling.
fn volume_letter(a: Text) -> u16 {
    const SERIAL: u32 = 0xb0771f42;
    if a.n < 48 || !a.unc() || !matches!(a.unit(2), QM | DOT) || a.unit(3) != BS
        || ascii_upper(a.unit(4)) != 86 || ascii_upper(a.unit(5)) != 79
        || ascii_upper(a.unit(6)) != 76 || ascii_upper(a.unit(7)) != 85
        || ascii_upper(a.unit(8)) != 77 || ascii_upper(a.unit(9)) != 69
        || a.unit(10) != 123 || a.unit(47) != 125 || (a.n != 48 && a.unit(48) != BS)
        || a.unit(19) != 45 || a.unit(24) != 45 || a.unit(29) != 45 || a.unit(34) != 45 {
        return 0;
    }
    let letter = hex(a, 35, 4);
    if (65..=90).contains(&letter) && hex(a, 11, 8) == SERIAL ^ letter
        && hex(a, 20, 4) == 0xb077 && hex(a, 25, 4) == 0x11ef
        && hex(a, 30, 4) == 0x8000 && hex(a, 39, 8) == SERIAL {
        letter as u16
    } else { 0 }
}

fn short(r: Room, a: Text, flags: i32, out: Text) -> i32 {
    if a.p == 0 { return INVALID_PARAMETER(); }
    let drive = volume_letter(a);
    let path = if drive != 0 {
        out.set(0, drive);
        out.set(1, COLON);
        out.set(2, BS);
        let n = slashes(a.after(49), out, 3);
        out.take(reduce(out.take(n), 3, KERNEL))
    } else if a.literal() || a.n == 0 { a } else { out.take(place(r, a, out)) };
    if path.after(path.cut(false)).pattern() { return INVALID_NAME(); }
    if flags & EXISTS() == 0 {
        return if flags & PARENT_EXISTS() != 0 { NOT_FOUND() } else { PATH_NOT_FOUND() };
    }
    a.send(out, 0) as i32
}

fn legal(a: Text, long_test: bool) -> i32 {
    if !long_test && a.dots() { return 1; }
    let mut dot = a.n;
    let mut space = false;
    let mut illegal = false;
    for i in 0..a.n {
        let u = a.unit(i);
        if u == DOT {
            if dot < a.n { return long_test as i32; }
            dot = i;
        }
        space |= u == SPACE;
        illegal |= u < 32 || matches!(u, 34 | 42..=44 | 47 | 58..=63 | 91..=93 | 124);
    }
    let shape = dot <= 8 && a.n <= dot + 4;
    if long_test { return (!shape || space) as i32; }
    if !shape || illegal || dot == 0 || a.n == dot + 1 || a.at(0) == SPACE
        || a.unit(dot - 1) == SPACE || a.last() == SPACE { return 0; }
    1 | (space as i32 * 2)
}

fn expression(a: Text, out: Text) -> i32 {
    let end = a.trimmed().n;
    let n = end + (a.last() == DOT) as usize;
    let at = |i| if i < end { a.unit(i) } else if i < n { DOT } else { 0 };
    if n == 3 && at(0) == STAR && at(1) == DOT && at(2) == STAR {
        out.set(0, STAR);
        return 1;
    }
    for i in 0..n {
        let c = at(i);
        let next = at(i + 1);
        out.set(i, if c == QM { 62 }
            else if c == DOT && (wild(next) || i + 1 == n) { 34 }
            else if c == STAR && next == DOT { 60 } else { c });
    }
    n as i32
}


// Run-length encoding of the one-unit round trips in system/text.js.
// A pair also installs its inverse for the shell's comparison.
#[inline(never)]
fn pairs(r: Room, first: usize, last: usize, step: usize, upper: usize) {
    let mut i = first;
    while i <= last {
        let u = upper + (i - first);
        r.area(UPPER).set(i, u as u16);
        r.area(LOWER).set(u, i as u16);
        i += step;
    }
}

fn init_case(r: Room, unicode18: bool) {
    pairs(r, 0, 0xffff, 1, 0);
    pairs(r, 0x0061, 0x007a, 1, 0x0041);
    pairs(r, 0x00e0, 0x00f6, 1, 0x00c0);
    pairs(r, 0x00f8, 0x00fe, 1, 0x00d8);
    pairs(r, 0x00ff, 0x00ff, 1, 0x0178);
    pairs(r, 0x0101, 0x012f, 2, 0x0100);
    pairs(r, 0x0133, 0x0137, 2, 0x0132);
    pairs(r, 0x013a, 0x0148, 2, 0x0139);
    pairs(r, 0x014b, 0x0177, 2, 0x014a);
    pairs(r, 0x017a, 0x017e, 2, 0x0179);
    pairs(r, 0x0180, 0x0180, 1, 0x0243);
    pairs(r, 0x0183, 0x0185, 2, 0x0182);
    pairs(r, 0x0188, 0x0188, 1, 0x0187);
    pairs(r, 0x018c, 0x018c, 1, 0x018b);
    pairs(r, 0x0192, 0x0192, 1, 0x0191);
    pairs(r, 0x0195, 0x0195, 1, 0x01f6);
    pairs(r, 0x0199, 0x0199, 1, 0x0198);
    pairs(r, 0x019a, 0x019a, 1, 0x023d);
    pairs(r, 0x019b, 0x019b, 1, 0xa7dc);
    pairs(r, 0x019e, 0x019e, 1, 0x0220);
    pairs(r, 0x01a1, 0x01a5, 2, 0x01a0);
    pairs(r, 0x01a8, 0x01a8, 1, 0x01a7);
    pairs(r, 0x01ad, 0x01ad, 1, 0x01ac);
    pairs(r, 0x01b0, 0x01b0, 1, 0x01af);
    pairs(r, 0x01b4, 0x01b6, 2, 0x01b3);
    pairs(r, 0x01b9, 0x01b9, 1, 0x01b8);
    pairs(r, 0x01bd, 0x01bd, 1, 0x01bc);
    pairs(r, 0x01bf, 0x01bf, 1, 0x01f7);
    pairs(r, 0x01c6, 0x01c6, 1, 0x01c4);
    pairs(r, 0x01c9, 0x01c9, 1, 0x01c7);
    pairs(r, 0x01cc, 0x01cc, 1, 0x01ca);
    pairs(r, 0x01ce, 0x01dc, 2, 0x01cd);
    pairs(r, 0x01dd, 0x01dd, 1, 0x018e);
    pairs(r, 0x01df, 0x01ef, 2, 0x01de);
    pairs(r, 0x01f3, 0x01f3, 1, 0x01f1);
    pairs(r, 0x01f5, 0x01f5, 1, 0x01f4);
    pairs(r, 0x01f9, 0x021f, 2, 0x01f8);
    pairs(r, 0x0223, 0x0233, 2, 0x0222);
    pairs(r, 0x023c, 0x023c, 1, 0x023b);
    pairs(r, 0x023f, 0x0240, 1, 0x2c7e);
    pairs(r, 0x0242, 0x0242, 1, 0x0241);
    pairs(r, 0x0247, 0x024f, 2, 0x0246);
    pairs(r, 0x0250, 0x0250, 1, 0x2c6f);
    pairs(r, 0x0251, 0x0251, 1, 0x2c6d);
    pairs(r, 0x0252, 0x0252, 1, 0x2c70);
    pairs(r, 0x0253, 0x0253, 1, 0x0181);
    pairs(r, 0x0254, 0x0254, 1, 0x0186);
    pairs(r, 0x0256, 0x0257, 1, 0x0189);
    pairs(r, 0x0259, 0x0259, 1, 0x018f);
    pairs(r, 0x025b, 0x025b, 1, 0x0190);
    pairs(r, 0x025c, 0x025c, 1, 0xa7ab);
    pairs(r, 0x0260, 0x0260, 1, 0x0193);
    pairs(r, 0x0261, 0x0261, 1, 0xa7ac);
    pairs(r, 0x0263, 0x0263, 1, 0x0194);
    pairs(r, 0x0264, 0x0264, 1, 0xa7cb);
    pairs(r, 0x0265, 0x0265, 1, 0xa78d);
    pairs(r, 0x0266, 0x0266, 1, 0xa7aa);
    pairs(r, 0x0268, 0x0268, 1, 0x0197);
    pairs(r, 0x0269, 0x0269, 1, 0x0196);
    pairs(r, 0x026a, 0x026a, 1, 0xa7ae);
    pairs(r, 0x026b, 0x026b, 1, 0x2c62);
    pairs(r, 0x026c, 0x026c, 1, 0xa7ad);
    pairs(r, 0x026f, 0x026f, 1, 0x019c);
    pairs(r, 0x0271, 0x0271, 1, 0x2c6e);
    pairs(r, 0x0272, 0x0272, 1, 0x019d);
    pairs(r, 0x0275, 0x0275, 1, 0x019f);
    pairs(r, 0x027d, 0x027d, 1, 0x2c64);
    pairs(r, 0x0280, 0x0280, 1, 0x01a6);
    pairs(r, 0x0282, 0x0282, 1, 0xa7c5);
    pairs(r, 0x0283, 0x0283, 1, 0x01a9);
    pairs(r, 0x0287, 0x0287, 1, 0xa7b1);
    pairs(r, 0x0288, 0x0288, 1, 0x01ae);
    pairs(r, 0x0289, 0x0289, 1, 0x0244);
    pairs(r, 0x028a, 0x028b, 1, 0x01b1);
    pairs(r, 0x028c, 0x028c, 1, 0x0245);
    pairs(r, 0x0292, 0x0292, 1, 0x01b7);
    pairs(r, 0x029d, 0x029d, 1, 0xa7b2);
    pairs(r, 0x029e, 0x029e, 1, 0xa7b0);
    pairs(r, 0x0371, 0x0373, 2, 0x0370);
    pairs(r, 0x0377, 0x0377, 1, 0x0376);
    pairs(r, 0x037b, 0x037d, 1, 0x03fd);
    pairs(r, 0x03ac, 0x03ac, 1, 0x0386);
    pairs(r, 0x03ad, 0x03af, 1, 0x0388);
    pairs(r, 0x03b1, 0x03c1, 1, 0x0391);
    pairs(r, 0x03c3, 0x03cb, 1, 0x03a3);
    pairs(r, 0x03cc, 0x03cc, 1, 0x038c);
    pairs(r, 0x03cd, 0x03ce, 1, 0x038e);
    pairs(r, 0x03d7, 0x03d7, 1, 0x03cf);
    pairs(r, 0x03d9, 0x03ef, 2, 0x03d8);
    pairs(r, 0x03f2, 0x03f2, 1, 0x03f9);
    pairs(r, 0x03f3, 0x03f3, 1, 0x037f);
    pairs(r, 0x03f8, 0x03f8, 1, 0x03f7);
    pairs(r, 0x03fb, 0x03fb, 1, 0x03fa);
    pairs(r, 0x0430, 0x044f, 1, 0x0410);
    pairs(r, 0x0450, 0x045f, 1, 0x0400);
    pairs(r, 0x0461, 0x0481, 2, 0x0460);
    pairs(r, 0x048b, 0x04bf, 2, 0x048a);
    pairs(r, 0x04c2, 0x04ce, 2, 0x04c1);
    pairs(r, 0x04cf, 0x04cf, 1, 0x04c0);
    pairs(r, 0x04d1, 0x052f, 2, 0x04d0);
    pairs(r, 0x0561, 0x0586, 1, 0x0531);
    pairs(r, 0x10d0, 0x10fa, 1, 0x1c90);
    pairs(r, 0x10fd, 0x10ff, 1, 0x1cbd);
    pairs(r, 0x13f8, 0x13fd, 1, 0x13f0);
    pairs(r, 0x1c8a, 0x1c8a, 1, 0x1c89);
    pairs(r, 0x1d79, 0x1d79, 1, 0xa77d);
    pairs(r, 0x1d7d, 0x1d7d, 1, 0x2c63);
    pairs(r, 0x1d8e, 0x1d8e, 1, 0xa7c6);
    pairs(r, 0x1e01, 0x1e95, 2, 0x1e00);
    pairs(r, 0x1ea1, 0x1eff, 2, 0x1ea0);
    pairs(r, 0x1f00, 0x1f07, 1, 0x1f08);
    pairs(r, 0x1f10, 0x1f15, 1, 0x1f18);
    pairs(r, 0x1f20, 0x1f27, 1, 0x1f28);
    pairs(r, 0x1f30, 0x1f37, 1, 0x1f38);
    pairs(r, 0x1f40, 0x1f45, 1, 0x1f48);
    pairs(r, 0x1f51, 0x1f57, 2, 0x1f59);
    pairs(r, 0x1f60, 0x1f67, 1, 0x1f68);
    pairs(r, 0x1f70, 0x1f71, 1, 0x1fba);
    pairs(r, 0x1f72, 0x1f75, 1, 0x1fc8);
    pairs(r, 0x1f76, 0x1f77, 1, 0x1fda);
    pairs(r, 0x1f78, 0x1f79, 1, 0x1ff8);
    pairs(r, 0x1f7a, 0x1f7b, 1, 0x1fea);
    pairs(r, 0x1f7c, 0x1f7d, 1, 0x1ffa);
    pairs(r, 0x1f80, 0x1f87, 1, 0x1f88);
    pairs(r, 0x1f90, 0x1f97, 1, 0x1f98);
    pairs(r, 0x1fa0, 0x1fa7, 1, 0x1fa8);
    pairs(r, 0x1fb0, 0x1fb1, 1, 0x1fb8);
    pairs(r, 0x1fb3, 0x1fb3, 1, 0x1fbc);
    pairs(r, 0x1fc3, 0x1fc3, 1, 0x1fcc);
    pairs(r, 0x1fd0, 0x1fd1, 1, 0x1fd8);
    pairs(r, 0x1fe0, 0x1fe1, 1, 0x1fe8);
    pairs(r, 0x1fe5, 0x1fe5, 1, 0x1fec);
    pairs(r, 0x1ff3, 0x1ff3, 1, 0x1ffc);
    pairs(r, 0x214e, 0x214e, 1, 0x2132);
    pairs(r, 0x2170, 0x217f, 1, 0x2160);
    pairs(r, 0x2184, 0x2184, 1, 0x2183);
    pairs(r, 0x24d0, 0x24e9, 1, 0x24b6);
    pairs(r, 0x2c30, 0x2c5f, 1, 0x2c00);
    pairs(r, 0x2c61, 0x2c61, 1, 0x2c60);
    pairs(r, 0x2c65, 0x2c65, 1, 0x023a);
    pairs(r, 0x2c66, 0x2c66, 1, 0x023e);
    pairs(r, 0x2c68, 0x2c6c, 2, 0x2c67);
    pairs(r, 0x2c73, 0x2c73, 1, 0x2c72);
    pairs(r, 0x2c76, 0x2c76, 1, 0x2c75);
    pairs(r, 0x2c81, 0x2ce3, 2, 0x2c80);
    pairs(r, 0x2cec, 0x2cee, 2, 0x2ceb);
    pairs(r, 0x2cf3, 0x2cf3, 1, 0x2cf2);
    pairs(r, 0x2d00, 0x2d25, 1, 0x10a0);
    pairs(r, 0x2d27, 0x2d27, 1, 0x10c7);
    pairs(r, 0x2d2d, 0x2d2d, 1, 0x10cd);
    pairs(r, 0xa641, 0xa66d, 2, 0xa640);
    pairs(r, 0xa681, 0xa69b, 2, 0xa680);
    pairs(r, 0xa723, 0xa72f, 2, 0xa722);
    pairs(r, 0xa733, 0xa76f, 2, 0xa732);
    pairs(r, 0xa77a, 0xa77c, 2, 0xa779);
    pairs(r, 0xa77f, 0xa787, 2, 0xa77e);
    pairs(r, 0xa78c, 0xa78c, 1, 0xa78b);
    pairs(r, 0xa791, 0xa793, 2, 0xa790);
    pairs(r, 0xa794, 0xa794, 1, 0xa7c4);
    pairs(r, 0xa797, 0xa7a9, 2, 0xa796);
    pairs(r, 0xa7b5, 0xa7c3, 2, 0xa7b4);
    pairs(r, 0xa7c8, 0xa7ca, 2, 0xa7c7);
    pairs(r, 0xa7cd, 0xa7db, 2, 0xa7cc);
    pairs(r, 0xa7f6, 0xa7f6, 1, 0xa7f5);
    pairs(r, 0xab53, 0xab53, 1, 0xa7b3);
    pairs(r, 0xab70, 0xabbf, 1, 0x13a0);
    pairs(r, 0xff41, 0xff5a, 1, 0xff21);
    if unicode18 {
        let probe = CASE_PROBE() as usize;
        pairs(r, probe, probe, 1, PROBE_UPPER_18 as usize);
        pairs(r, 0x027c, 0x027c, 1, 0xa7e2);
        pairs(r, 0xab4b, 0xab4c, 1, 0xab6c);
    }
    // Extra lower-case mappings of individual units in PathRelativePathTo.
    r.area(LOWER).set(0x01c5, 0x01c6);
    r.area(LOWER).set(0x01c8, 0x01c9);
    r.area(LOWER).set(0x01cb, 0x01cc);
    r.area(LOWER).set(0x01f2, 0x01f3);
    r.area(LOWER).set(0x03f4, 0x03b8);
    r.area(LOWER).set(0x1e9e, 0x00df);
    r.area(LOWER).set(0x2126, 0x03c9);
    r.area(LOWER).set(0x212a, 0x006b);
    r.area(LOWER).set(0x212b, 0x00e5);
}

// Native expressions use full Unicode uppercase, including expansions.
#[rustfmt::skip]
fn native_case(r: Room, u: u32) -> u64 {
    if u == 0x00b5 { return 0x039c; }
    if u == 0x00df { return 0x0053_0053; }
    if u == 0x0131 { return 0x0049; }
    if u == 0x0149 { return 0x004e_02bc; }
    if u == 0x017f { return 0x0053; }
    if u == 0x01c5 { return 0x01c4; }
    if u == 0x01c8 { return 0x01c7; }
    if u == 0x01cb { return 0x01ca; }
    if u == 0x01f0 { return 0x030c_004a; }
    if u == 0x01f2 { return 0x01f1; }
    if u == 0x0345 { return 0x0399; }
    if u == 0x0390 { return 0x0301_0308_0399; }
    if u == 0x03b0 { return 0x0301_0308_03a5; }
    if u == 0x03c2 { return 0x03a3; }
    if u == 0x03d0 { return 0x0392; }
    if u == 0x03d1 { return 0x0398; }
    if u == 0x03d5 { return 0x03a6; }
    if u == 0x03d6 { return 0x03a0; }
    if u == 0x03f0 { return 0x039a; }
    if u == 0x03f1 { return 0x03a1; }
    if u == 0x03f5 { return 0x0395; }
    if u == 0x0587 { return 0x0552_0535; }
    if u == 0x1c80 { return 0x0412; }
    if u == 0x1c81 { return 0x0414; }
    if u == 0x1c82 { return 0x041e; }
    if u == 0x1c83 { return 0x0421; }
    if u == 0x1c84 { return 0x0422; }
    if u == 0x1c85 { return 0x0422; }
    if u == 0x1c86 { return 0x042a; }
    if u == 0x1c87 { return 0x0462; }
    if u == 0x1c88 { return 0xa64a; }
    if u == 0x1e96 { return 0x0331_0048; }
    if u == 0x1e97 { return 0x0308_0054; }
    if u == 0x1e98 { return 0x030a_0057; }
    if u == 0x1e99 { return 0x030a_0059; }
    if u == 0x1e9a { return 0x02be_0041; }
    if u == 0x1e9b { return 0x1e60; }
    if u == 0x1f50 { return 0x0313_03a5; }
    if u == 0x1f52 { return 0x0300_0313_03a5; }
    if u == 0x1f54 { return 0x0301_0313_03a5; }
    if u == 0x1f56 { return 0x0342_0313_03a5; }
    if u == 0x1f80 { return 0x0399_1f08; }
    if u == 0x1f81 { return 0x0399_1f09; }
    if u == 0x1f82 { return 0x0399_1f0a; }
    if u == 0x1f83 { return 0x0399_1f0b; }
    if u == 0x1f84 { return 0x0399_1f0c; }
    if u == 0x1f85 { return 0x0399_1f0d; }
    if u == 0x1f86 { return 0x0399_1f0e; }
    if u == 0x1f87 { return 0x0399_1f0f; }
    if u == 0x1f88 { return 0x0399_1f08; }
    if u == 0x1f89 { return 0x0399_1f09; }
    if u == 0x1f8a { return 0x0399_1f0a; }
    if u == 0x1f8b { return 0x0399_1f0b; }
    if u == 0x1f8c { return 0x0399_1f0c; }
    if u == 0x1f8d { return 0x0399_1f0d; }
    if u == 0x1f8e { return 0x0399_1f0e; }
    if u == 0x1f8f { return 0x0399_1f0f; }
    if u == 0x1f90 { return 0x0399_1f28; }
    if u == 0x1f91 { return 0x0399_1f29; }
    if u == 0x1f92 { return 0x0399_1f2a; }
    if u == 0x1f93 { return 0x0399_1f2b; }
    if u == 0x1f94 { return 0x0399_1f2c; }
    if u == 0x1f95 { return 0x0399_1f2d; }
    if u == 0x1f96 { return 0x0399_1f2e; }
    if u == 0x1f97 { return 0x0399_1f2f; }
    if u == 0x1f98 { return 0x0399_1f28; }
    if u == 0x1f99 { return 0x0399_1f29; }
    if u == 0x1f9a { return 0x0399_1f2a; }
    if u == 0x1f9b { return 0x0399_1f2b; }
    if u == 0x1f9c { return 0x0399_1f2c; }
    if u == 0x1f9d { return 0x0399_1f2d; }
    if u == 0x1f9e { return 0x0399_1f2e; }
    if u == 0x1f9f { return 0x0399_1f2f; }
    if u == 0x1fa0 { return 0x0399_1f68; }
    if u == 0x1fa1 { return 0x0399_1f69; }
    if u == 0x1fa2 { return 0x0399_1f6a; }
    if u == 0x1fa3 { return 0x0399_1f6b; }
    if u == 0x1fa4 { return 0x0399_1f6c; }
    if u == 0x1fa5 { return 0x0399_1f6d; }
    if u == 0x1fa6 { return 0x0399_1f6e; }
    if u == 0x1fa7 { return 0x0399_1f6f; }
    if u == 0x1fa8 { return 0x0399_1f68; }
    if u == 0x1fa9 { return 0x0399_1f69; }
    if u == 0x1faa { return 0x0399_1f6a; }
    if u == 0x1fab { return 0x0399_1f6b; }
    if u == 0x1fac { return 0x0399_1f6c; }
    if u == 0x1fad { return 0x0399_1f6d; }
    if u == 0x1fae { return 0x0399_1f6e; }
    if u == 0x1faf { return 0x0399_1f6f; }
    if u == 0x1fb2 { return 0x0399_1fba; }
    if u == 0x1fb3 { return 0x0399_0391; }
    if u == 0x1fb4 { return 0x0399_0386; }
    if u == 0x1fb6 { return 0x0342_0391; }
    if u == 0x1fb7 { return 0x0399_0342_0391; }
    if u == 0x1fbc { return 0x0399_0391; }
    if u == 0x1fbe { return 0x0399; }
    if u == 0x1fc2 { return 0x0399_1fca; }
    if u == 0x1fc3 { return 0x0399_0397; }
    if u == 0x1fc4 { return 0x0399_0389; }
    if u == 0x1fc6 { return 0x0342_0397; }
    if u == 0x1fc7 { return 0x0399_0342_0397; }
    if u == 0x1fcc { return 0x0399_0397; }
    if u == 0x1fd2 { return 0x0300_0308_0399; }
    if u == 0x1fd3 { return 0x0301_0308_0399; }
    if u == 0x1fd6 { return 0x0342_0399; }
    if u == 0x1fd7 { return 0x0342_0308_0399; }
    if u == 0x1fe2 { return 0x0300_0308_03a5; }
    if u == 0x1fe3 { return 0x0301_0308_03a5; }
    if u == 0x1fe4 { return 0x0313_03a1; }
    if u == 0x1fe6 { return 0x0342_03a5; }
    if u == 0x1fe7 { return 0x0342_0308_03a5; }
    if u == 0x1ff2 { return 0x0399_1ffa; }
    if u == 0x1ff3 { return 0x0399_03a9; }
    if u == 0x1ff4 { return 0x0399_038f; }
    if u == 0x1ff6 { return 0x0342_03a9; }
    if u == 0x1ff7 { return 0x0399_0342_03a9; }
    if u == 0x1ffc { return 0x0399_03a9; }
    if u == 0xfb00 { return 0x0046_0046; }
    if u == 0xfb01 { return 0x0049_0046; }
    if u == 0xfb02 { return 0x004c_0046; }
    if u == 0xfb03 { return 0x0049_0046_0046; }
    if u == 0xfb04 { return 0x004c_0046_0046; }
    if u == 0xfb05 { return 0x0054_0053; }
    if u == 0xfb06 { return 0x0054_0053; }
    if u == 0xfb13 { return 0x0546_0544; }
    if u == 0xfb14 { return 0x0535_0544; }
    if u == 0xfb15 { return 0x053b_0544; }
    if u == 0xfb16 { return 0x0546_054e; }
    if u == 0xfb17 { return 0x053d_0544; }
    if u <= 0xffff { return r.fold(u as u16) as u64; }
    if (0x10428..=0x1044f).contains(&u) { return pair(u - 40); }
    if (0x104d8..=0x104fb).contains(&u) { return pair(u - 40); }
    if (0x10597..=0x105a1).contains(&u) { return pair(u - 39); }
    if (0x105a3..=0x105b1).contains(&u) { return pair(u - 39); }
    if (0x105b3..=0x105b9).contains(&u) { return pair(u - 39); }
    if (0x105bb..=0x105bc).contains(&u) { return pair(u - 39); }
    if (0x10cc0..=0x10cf2).contains(&u) { return pair(u - 64); }
    if (0x10d70..=0x10d85).contains(&u) { return pair(u - 32); }
    if (0x118c0..=0x118df).contains(&u) { return pair(u - 32); }
    if (0x16e60..=0x16e7f).contains(&u) { return pair(u - 32); }
    if (0x16ebb..=0x16ed3).contains(&u) { return pair(u - 27); }
    // Only the native matcher sees supplementary characters as single code points.
    // The installed probe pair identifies this instance's case table.
    if (0x1df41..=0x1df95).contains(&u) && r.fold(CASE_PROBE() as u16) == PROBE_UPPER_18 as u16 {
        if u == 0x1df95 { return 0x0053_0053; }
        if matches!(u, 0x1df41 | 0x1df49 | 0x1df4b | 0x1df4e | 0x1df52 | 0x1df69 |
            0x1df6b | 0x1df6d | 0x1df6f | 0x1df73 | 0x1df75 | 0x1df77 | 0x1df79 |
            0x1df7b | 0x1df7d | 0x1df7f) {
            return pair(u - 1);
        }
    }
    if (0x1e922..=0x1e943).contains(&u) { return pair(u - 34); }
    pair(u)
}

fn pair(u: u32) -> u64 {
    let v = u - 0x10000;
    (0xd800 + (v >> 10)) as u64 | (((0xdc00 + (v & 1023)) as u64) << 16)
}

fn upper_text(r: Room, a: Text, out: Text) -> usize {
    let mut i = 0;
    let mut n = 0;
    while i < a.n {
        let mut u = a.unit(i) as u32;
        i += 1;
        if (0xd800..=0xdbff).contains(&u) && (0xdc00..=0xdfff).contains(&a.at(i)) {
            u = 0x10000 + ((u - 0xd800) << 10) + (a.unit(i) as u32 - 0xdc00);
            i += 1;
        }
        let mut units = native_case(r, u);
        loop {
            out.set(n, units as u16);
            n += 1;
            units >>= 16;
            if units == 0 { break; }
        }
    }
    n
}

// Work backwards over one row. The next column of the old row and the new one
// are enough to advance a wildcard, even a DOS_STAR stopped at the last dot.
fn matches(r: Room, p: Text, name: Text, row: Text, native: bool) -> bool {
    let end = name.n;
    let dot = (0..end).rev().find(|&j| name.unit(j) == DOT).unwrap_or(end);
    for j in 0..end { row.set(j, 0); }
    row.set(end, 1);
    for i in (0..p.n).rev() {
        let c = if native { p.unit(i) } else { r.fold(p.unit(i)) };
        let next = p.at(i + 1);
        let at_dot = row.unit(dot) != 0;
        let at_end = row.unit(end) != 0;
        let mut diagonal = false;
        let mut right = false;
        for j in (0..=end).rev() {
            let below = row.unit(j) != 0;
            let u = name.at(j);
            right = if c == STAR {
                if !native && next == DOT {
                    if j <= dot { at_dot } else { at_end }
                } else { below || right }
            } else if native {
                match c {
                    QM => diagonal,
                    60 => below || if j == dot { diagonal } else { right },
                    62 => if j == end || u == DOT { below } else { diagonal },
                    34 => if j == end { below } else { u == DOT && diagonal },
                    _ => c == u && diagonal,
                }
            } else if c == QM {
                diagonal || ((j == end || j == dot) && below)
            } else {
                (diagonal && c == r.fold(u)) || (c == DOT && below &&
                    (i + 1 == p.n || (i + 2 == p.n && next == STAR)))
            };
            row.set(j, right as u16);
            diagonal = below;
        }
    }
    row.unit(0) != 0
}

fn search(r: Room, a: Text, b: Text, work: Text, native: bool) -> i32 {
    if a.n == 1 && a.at(0) == STAR { return 1; }
    if !native {
        if !a.pattern() && a.last() != DOT {
            return (a.n == b.n && (0..a.n).all(|i| r.fold(a.unit(i)) == r.fold(b.unit(i)))) as i32;
        }
        return matches(r, a, b, work, false) as i32;
    }
    let pattern = work.take(upper_text(r, a, work));
    let name = work.part(pattern.n, 0);
    let name = name.take(upper_text(r, b, name));
    let row = name.part(name.n, 0);
    if name.dots() {
        return (matches(r, pattern, name.take(1), row, true)
            || matches(r, pattern, name.take(0), row, true)) as i32;
    }
    matches(r, pattern, name, row, true) as i32
}

fn execute(r: Room, op: i32, arg: i32, a: Text, b: Text, out: Text) -> i32 {
    if op <= CHDIR() { return parse(r, a, op, out); }
    if op == FOLD() {
        for i in 0..a.n { out.set(i, r.fold(a.unit(i))); }
        return a.n as i32;
    }
    if op == SLASHES() { return slashes(a, out, 0) as i32; }
    if op == SETTLE() {
        a.send(out, 0);
        return reduce(out.take(a.n), if a.unc() { 2 } else { a.n.min(3) }, KERNEL) as i32;
    }
    if op == FULL() { return full(r, a, out); }
    if op == SHORT() { return short(r, a, arg, out); }
    if op == SPLIT() {
        let cut = a.cut(true);
        if !a.after(cut).pattern() {
            r.put(TEMP, u32::MAX as usize);
            return a.send(out, 0) as i32;
        }
        let n = if cut == 0 {
            out.set(0, DOT);
            1
        } else {
            a.take(cut).send(out, 0)
        };
        out.set(n, 0);
        r.put(TEMP, n + 1);
        return a.after(cut).send(out, n + 1) as i32;
    }
    if op == EXPRESSION() { return expression(a, out); }
    if op <= APPEND() { return compose(a, b, op, out); }
    if op == RELATIVE() { return relative(r, a, b, arg, out); }
    if op == CLASSIFY() { return classify(a); }
    if op == LEGAL_83() || op == IS_LONG() { return legal(a, op == IS_LONG()); }
    search(r, a, b, out, op == NATIVE())
}

// No descriptor is retained. A missing span is identified by its argument number,
// so its original two-word address and resident prefix survive an interrupted call.
#[no_mangle]
pub extern "C" fn path(
    word: u32, op: i32, arg: i32,
    alo: u32, ahi: u32, an: u32, ar: u32,
    blo: u32, bhi: u32, bn: u32, br: u32,
    lo: u32, hi: u32, cap: u32, ready: u32,
) -> i32 {
    let r = room(word);
    if !r.valid() || r.get(0) != VERSION() as usize { return BAD_LAYOUT(); }
    if op < PARSE() || op > NATIVE() { return UNSUPPORTED(); }
    let allowed = if op == SHORT() { EXISTS() | PARENT_EXISTS() }
        else if op == RELATIVE() { FROM_DIR() | TO_DIR() } else { 0 };
    if arg & !allowed != 0 { return UNSUPPORTED(); }
    let limit = (if op >= MATCH() { MASK_LIMIT() } else { LIMIT() }) as u32;
    if an > limit || bn > limit { return UNSUPPORTED(); }
    let aa = address(alo, ahi);
    let ba = address(blo, bhi);
    let dest = address(lo, hi);
    if !r.span(aa, an, ar) || !r.span(ba, bn, br) || !r.span(dest, cap, ready) {
        return BAD_RANGE();
    }
    let text = op < CLASSIFY() && op != CHDIR();
    if ar < an { return NEED_A(); }
    if br < bn { return NEED_B(); }
    if text && ready < cap { return NEED_OUT(); }
    if op == CANONICAL() && aa == 0 { return INVALID_PARAMETER(); }
    if (op == APPEND() || op == RELATIVE()) && (aa == 0 || ba == 0) {
        return INVALID_PATH();
    }
    let a = Text { p: aa as usize, n: an as usize };
    let b = Text { p: ba as usize, n: bn as usize };
    let work = r.area(WORK);
    // Clear just the region this operation can touch. No work survives a retry.
    let mut used = a.n + b.n + 8;
    if op == RESOLVE() || op == CHDIR() || op == FULL() || op == SHORT() {
        let active = r.get(ACTIVE);
        if !(65..=90).contains(&active) { return BAD_LAYOUT(); }
        let mut total = 0;
        for i in 0..26 {
            let len = r.get(LENGTHS + i);
            if len > UNITS - total { return BAD_LAYOUT(); }
            total += len;
        }
        let drive = a.drive() as usize;
        let base = if op <= CHDIR() && drive != 0 { drive } else { active };
        used = a.n + r.get(LENGTHS + base - 65) + 8;
    } else if op == CLASSIFY() || op == LEGAL_83() || op == IS_LONG() {
        used = 0;
    } else if op == MATCH() {
        used = b.n + 1;
    } else if op == NATIVE() {
        used = 3 * a.n + 6 * b.n + 1;
    } else if op == RELATIVE() {
        used = 3 * a.n.min(259) + b.n.min(259) + 1;
    }
    if used > 2 * (WORDS - WORK) { return NO_ROOM(); }
    let mut answer = execute(r, op, arg, a, b, work);
    // Only these two shell handlers clear a valid destination on semantic failure.
    // A missing span, invalid pointer or size query must never reach this store.
    if answer == INVALID_PATH() && cap != 0 && (op == COMBINE() || op == RELATIVE()) {
        unsafe { write(dest as *mut u16, 0); }
    } else if text && answer >= 0 {
        let n = answer as usize;
        if n >= cap as usize {
            answer += 1;
        } else {
            work.set(n, 0);
            work.take(n + 1).send(Text { p: dest as usize, n: cap as usize }, 0);
            r.put(INFO() as usize, r.get(TEMP));
            r.put(DEVICE() as usize, r.get(TEMP + 1));
        }
    }
    unsafe { write_bytes(r.area(TEMP).p as *mut u8, 0, (WORK - TEMP) * 4 + 2 * used); }
    answer
}

// A volume lives beyond the thread that mounted it. Only the case tables and the
// matcher's row belong to a caller. No lock is held across calls, even on a miss.
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

numbers! {
    TREE_VERSION = 0x465403, BUSY = -1010, ALREADY_EXISTS = -183, ACCESS_DENIED = -5,
    NOT_A_DIRECTORY = -267, DIRECTORY_NOT_EMPTY = -145, SHARING_VIOLATION = -32,
    WRITE_PROTECTED = -19, IS_A_DIRECTORY = -1011,
    STAT = 201, LIST = 202, FILE_ID = 203, PATH_OF_ID = 204, CREATE_FILE = 205,
    CREATE_DIR = 206, RENAME = 207, REPLACE_FILE = 208, REMOVE_FILE = 209,
    REMOVE_DIR = 210, SET_ATTR = 211, CLEAR_ATTR = 212, SET_MODIFIED = 213,
    INDEX_FILE = 214, INDEX_DIR = 215, SEAL = 216,
    ENTRY_ATTRIBUTES = 0, ENTRY_ID = 9, ENTRY_RAW = 10, ENTRY_SET = 11,
    ENTRY_MS = 12, ENTRY_LENGTH = 14, ENTRY_PATH = 15,
    OPEN_FILE = 301, DUPLICATE = 302, CLOSE_FILE = 303, POSITION = 304, FILE_SIZE = 305,
    SEEK = 306, SET_END = 307, LOCK_RANGE = 308, UNLOCK_RANGE = 309, GRANTED = 310,
    DELETE_PENDING = 311, MOVE_HELD = 312, IS_OPEN = 313, LOCK_SHARED = 314,
    HANDLE_ID = 315, READ_FILE = 316, WRITE_FILE = 317,
    INVALID_HANDLE = -6, FILE_EXISTS = -80, NEGATIVE_SEEK = -131,
    LOCK_VIOLATION = -33, NOT_LOCKED = -158, PRIVILEGE_NOT_HELD = -1314,
    OPEN_ASYNC = 318, FLUSH_FILE = 319, SEEK_LONG = 320, LEGACY_SEEK = 321,
    PAGE_READ = 401, PAGE_WRITE = 402, READ_AT = 403, WRITE_AT = 404,
    LEGACY_READ = 405, LEGACY_WRITE = 406, PAGE_INFO = 407, PAGE_SAVED = 408,
    CREATE_MAPPING = 409, CLOSE_MAPPING = 410, MAP_VIEW = 411, DIRTY_VIEW = 412,
    FLUSH_VIEW = 413, UNMAP_VIEW = 414, VIEW_INFO = 415, SETTLE_VIEWS = 416,
    NEED_PAGE = -1012, USER_MAPPED_FILE = -1224, INVALID_ADDRESS = -487,
    MAPPED_ALIGNMENT = -1132, NEED_REPLY = -1013, NOT_ENOUGH_MEMORY = -8,
    DISK_FULL = -112, IO_DEVICE = -1117, IO_PENDING = -997, NO_ACCESS = -998,
    INVALID_USER_BUFFER = -1784,
    LOAN_WORDS = 7, IO_WORDS = 6, PAGE_MASK = PAGE as i32 - 1, VIEW_LIMIT = MAX_VIEW as i32,
}

// Immutable placement, admission and allocation. Slot zero is the absent link.
const TREE_AT: usize = 1;
const SLOTS: usize = 2;
const PROFILE: usize = 3;
const LOCK: usize = 4;
const USERS: usize = 5;
const TICKET: usize = 6;
const HIGH: usize = 7;
const FREE: usize = 8;
const NEXT_ID: usize = 9;
const SEALED: usize = 10;
const OPEN_HIGH: usize = 11;
const LOCK_HIGH: usize = 12;
const WORK_HIGH: usize = 13;
const WORKERS: usize = 14;
const ATTACHMENTS: usize = 256;
const SECTION_HIGH: usize = WORKERS + ATTACHMENTS;
const VIEW_HIGH: usize = SECTION_HIGH + 1;
const PAGE_COUNT: usize = VIEW_HIGH + 1;
const REVISION: usize = PAGE_COUNT + 1;
const DEFERRED: usize = REVISION + 1;
const HEADER: usize = DEFERRED + 1;
const ROOT: usize = 1;
const SESSION: usize = 30;
const VOLUME: usize = 31;

// Each directory indexes its children by folded name. UP is the index link,
// PARENT the containing directory. The id buckets are separate from slot lifetime.
const PARENT: usize = 0;
const CHILD: usize = 1;
const UP: usize = 2;
const LEFT: usize = 3;
const RIGHT: usize = 4;
const ID: usize = 5;
const CHAIN: usize = 6;
const FLAGS: usize = 7;
const ATTR: usize = 8;
const MS: usize = 9;
const SIZE: usize = 11;
const LENGTH: usize = 13;
const STORED: usize = 14;
const NAME: usize = 16;
const MAX_NAME: usize = 255;
const STRIDE: usize = NAME + 128;
const DIR: usize = 1;
const HIDDEN: usize = 2;
const MARKED: usize = 4;
const PENDING: usize = 8;
const SETTABLE: usize = 0x31a7;
const DOS_EPOCH: u64 = 315532800000;
const FILETIME_EPOCH: u64 = 116444736000000000;

#[no_mangle]
pub extern "C" fn tree_bytes(slots: u32) -> i32 {
    let n = HEADER as u64 + slots as u64 * (STRIDE + 1) as u64
        + handle_capacity(slots) as u64 * (ROW + INDEX_ROWS * INDEX_WORDS) as u64;
    if slots == 0 || n * 4 > i32::MAX as u64 { return BAD_RANGE(); }
    (n * 4) as i32
}

impl Room {
    fn get_pair(self, at: usize) -> u64 {
        address(self.get(at) as u32, self.get(at + 1) as u32)
    }
    fn put_pair(self, at: usize, value: u64) {
        self.put(at, value as usize);
        self.put(at + 1, (value >> 32) as usize);
    }
    fn name(self) -> Text { self.area(NAME).take(self.get(LENGTH)) }
    fn directory_bit(self) -> bool { self.get(FLAGS) & DIR != 0 }
    fn set_name(self, parent: usize, name: Text) {
        self.put(PARENT, parent);
        self.put(LENGTH, name.n);
        name.send(self.area(NAME), 0);
    }
    fn set_attrs(self, bits: usize, present: bool) {
        self.put(ATTR, bits);
        self.put(FLAGS, (self.get(FLAGS) & !MARKED) | (present as usize * MARKED));
    }
    fn attributes(self, sealed: bool) -> usize {
        let flags = self.get(FLAGS);
        let kind = (flags & DIR) * 16 | (flags & HIDDEN) | sealed as usize;
        if flags & MARKED == 0 {
            return if sealed || self.directory_bit() { kind } else { kind | 32 };
        }
        let bits = (kind | self.get(ATTR)) & !128;
        if bits == 0 { 128 } else { bits }
    }
}

#[derive(Clone, Copy)]
struct Tree { head: Room }

impl Tree {
    fn placed(self, slots: u32) -> bool {
        let size = tree_bytes(slots);
        self.head.0 != 0 && size > 0 && fits(self.head.0 as u64, size as u64)
    }
    fn valid(self, slots: u32) -> bool {
        self.placed(slots) && self.head.get(0) == TREE_VERSION() as usize
            && self.head.get(TREE_AT) == self.head.0 / 4 && self.head.get(SLOTS) == slots as usize
    }
    fn outside(self, slots: u32, p: u64, len: u64) -> bool {
        p.saturating_add(len) <= self.head.0 as u64
            || p >= self.head.0 as u64 + tree_bytes(slots) as u64
    }
    // Workspaces are private even from a second caller on the same volume.
    // Only placement words are shared. Never follow a peer's pointer.
    #[inline(always)]
    fn workspaces(self, local: u32, a: u64, an: u64, b: u64, bn: u64,
        dest: u64, len: u64) -> i32 {
        let high = self.atomic(WORK_HIGH).load(SeqCst) as usize;
        if high > ATTACHMENTS { return BAD_LAYOUT(); }
        let mut own = if local == 0 { 0 } else { BAD_LAYOUT() };
        for i in 0..high {
            let word = self.atomic(WORKERS + i).load(SeqCst);
            if word == 0 { continue; }
            if word == local {
                own = i as i32;
                continue;
            }
            let start = word as u64 * 4;
            let end = start + bytes() as u64;
            if (an != 0 && a < end && a + an > start)
                || (bn != 0 && b < end && b + bn > start)
                || (len != 0 && dest < end && dest + len > start) { return BAD_RANGE(); }
        }
        own
    }
    #[inline(always)]
    fn atomic(&self, at: usize) -> &AtomicU32 {
        unsafe { AtomicU32::from_ptr((self.head.0 + at * 4) as *mut u32) }
    }
    #[inline(always)]
    fn enter(self) -> bool {
        let lock = self.atomic(LOCK);
        for _ in 0..256 {
            if lock.load(SeqCst) == 0 && lock.compare_exchange(0, 1, SeqCst, SeqCst).is_ok() {
                return true;
            }
        }
        false
    }
    #[inline(always)]
    fn leave(self) { self.atomic(LOCK).store(0, SeqCst); }
    fn node(self, slot: usize) -> Room {
        Room(self.head.0 + 4 * (HEADER + self.head.get(SLOTS) + (slot - 1) * STRIDE))
    }
    fn parent(self, slot: usize) -> usize { self.node(slot).get(PARENT) }
    fn bucket(self, id: usize) -> usize { HEADER + id % self.head.get(SLOTS) }
    fn numbered(self, id: usize) -> usize {
        let mut slot = self.head.get(self.bucket(id));
        while slot != 0 && self.node(slot).get(ID) != id {
            slot = self.node(slot).get(CHAIN);
        }
        slot
    }
    fn number(self, slot: usize, id: usize) {
        let b = self.bucket(id);
        self.node(slot).put(ID, id);
        self.node(slot).put(CHAIN, self.head.get(b));
        self.head.put(b, slot);
    }
    fn file_id(self, slot: usize) -> i32 {
        let old = self.node(slot).get(ID);
        if old != 0 { return old as i32; }
        let id = self.head.get(NEXT_ID);
        if id > i32::MAX as usize { return NO_ROOM(); }
        self.number(slot, id);
        self.head.put(NEXT_ID, id + 1);
        id as i32
    }
    fn release(self, slot: usize) {
        self.cut_pages(slot, 0);
        let node = self.node(slot);
        let id = node.get(ID);
        if id != 0 {
            let b = self.bucket(id);
            let mut at = self.head.get(b);
            if at == slot {
                self.head.put(b, node.get(CHAIN));
            } else {
                while self.node(at).get(CHAIN) != slot { at = self.node(at).get(CHAIN); }
                self.node(at).put(CHAIN, node.get(CHAIN));
            }
        }
        node.put(LENGTH, 0);
        node.put(PARENT, self.head.get(FREE));
        self.head.put(FREE, slot);
    }
    fn allocate(self) -> usize {
        let mut slot = self.head.get(FREE);
        if slot != 0 {
            self.head.put(FREE, self.parent(slot));
        } else {
            slot = self.head.get(HIGH) + 1;
            if slot > self.head.get(SLOTS) { return 0; }
            self.head.put(HIGH, slot);
        }
        unsafe { write_bytes(self.node(slot).0 as *mut u8, 0, STRIDE * 4); }
        slot
    }
}

// One owner initializes before publication and retires after the last attachment.
// The caller gives back the placement only after a successful close.
#[no_mangle]
pub extern "C" fn tree_start(word: u32, version: i32, slots: u32, probe: i32) -> i32 {
    let t = Tree { head: room(word) };
    if version != TREE_VERSION() || !t.placed(slots) { return BAD_LAYOUT(); }
    if probe != CASE_PROBE() && probe != PROBE_UPPER_18 { return UNSUPPORTED(); }
    unsafe { write_bytes(t.head.0 as *mut u8, 0, tree_bytes(slots) as usize); }
    t.head.put(TREE_AT, word as usize);
    t.head.put(SLOTS, slots as usize);
    t.head.put(PROFILE, probe as usize);
    t.head.put(HIGH, ROOT);
    t.head.put(NEXT_ID, 64);
    t.node(ROOT).put(FLAGS, DIR);
    t.node(ROOT).put_pair(MS, DOS_EPOCH);
    t.number(ROOT, 5);
    t.head.put(0, version as usize);
    0
}

#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn tree_close(word: u32, slots: u32) -> i32 {
    let t = Tree { head: room(word) };
    if !t.valid(slots) { return BAD_LAYOUT(); }
    if t.atomic(USERS).load(SeqCst) != 0 { return BUSY(); }
    if !t.sane() { return BAD_LAYOUT(); }
    if t.head.get(VIEW_HIGH) != 0 || t.head.get(SECTION_HIGH) != 0 { return BUSY(); }
    let high = t.head.get(OPEN_HIGH);
    let mut i = 1;
    while i <= high {
        if t.row(i).get(TOKEN) != 0 { return BUSY(); }
        i += 1;
    }
    t.head.put(0, 0);
    0
}

#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn tree_join(word: u32, slots: u32, private: u32, probe: i32) -> i32 {
    let t = Tree { head: room(word) };
    let r = room(private);
    if !t.valid(slots) || !r.valid() || !t.outside(slots, r.0 as u64, bytes() as u64)
        || t.head.get(PROFILE) != probe as usize { return BAD_LAYOUT(); }
    if probe != CASE_PROBE() && probe != PROBE_UPPER_18 { return UNSUPPORTED(); }
    let high = t.atomic(WORK_HIGH).load(SeqCst) as usize;
    if high > ATTACHMENTS { return BAD_LAYOUT(); }
    let mut index = 0;
    loop {
        if index == ATTACHMENTS { return NO_ROOM(); }
        let place = t.atomic(WORKERS + index);
        match place.compare_exchange(0, private, SeqCst, SeqCst) {
            Ok(_) => break,
            Err(other) if other == private => return BAD_LAYOUT(),
            _ => index += 1,
        }
    }
    // Two placements may arrive together. Check the claimed slots before
    // publishing the new bound or changing either private area.
    for i in 0..ATTACHMENTS {
        let other = t.atomic(WORKERS + i).load(SeqCst);
        if i != index && other != 0 && private.abs_diff(other) < bytes() / 4 {
            t.atomic(WORKERS + index).store(0, SeqCst);
            return BAD_LAYOUT();
        }
    }
    // Publish under the same lock as retained view ranges. The expensive
    // case-table initialization takes place after publication, outside the lock.
    if !t.enter() {
        t.atomic(WORKERS + index).store(0, SeqCst);
        return BUSY();
    }
    let invalid = !t.sane() || t.view_overlap(r.0 as u64, bytes() as u64);
    if !invalid { t.atomic(WORK_HIGH).fetch_max(index as u32 + 1, SeqCst); }
    t.leave();
    if invalid {
        t.atomic(WORKERS + index).store(0, SeqCst);
        return BAD_LAYOUT();
    }
    start(private, VERSION(), probe);
    let ticket = (t.atomic(TICKET).fetch_add(1, SeqCst) & 0x7fff_ffff) as i32;
    t.atomic(USERS).fetch_add(1, SeqCst);
    r.put(VOLUME, word as usize);
    r.put(SESSION, ticket as usize);
    ticket
}

#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn tree_part(word: u32, slots: u32, private: u32) -> i32 {
    let t = Tree { head: room(word) };
    let r = room(private);
    if !t.valid(slots) || !r.valid() || !t.outside(slots, r.0 as u64, bytes() as u64)
        || r.get(VOLUME) != word as usize
        || r.get(0) != VERSION() as usize { return BAD_LAYOUT(); }
    let index = t.workspaces(private, 0, 0, 0, 0, 0, 0);
    if index < 0 { return BAD_LAYOUT(); }
    r.put(VOLUME, 0);
    r.put(0, 0);
    t.atomic(WORKERS + index as usize).store(0, SeqCst);
    t.atomic(USERS).fetch_sub(1, SeqCst);
    0
}

// The treap orders by upcased UTF-16 and balances by a permutation of the slot.
// Rotations keep records in place even for directories filled in sorted order.
fn priority(slot: usize) -> u32 {
    let n = (slot as u32).wrapping_mul(0x9e3779b9);
    (n ^ (n >> 16)).wrapping_mul(0x85ebca6b)
}

fn compare(r: Room, a: Text, b: Text) -> i32 {
    for i in 0..a.n.min(b.n) {
        let d = r.fold(a.unit(i)) as i32 - r.fold(b.unit(i)) as i32;
        if d != 0 { return d; }
    }
    a.n as i32 - b.n as i32
}

fn valid_path(path: Text) -> bool {
    if path.n == 0 { return true; }
    let mut start = 0;
    for i in 0..=path.n {
        let u = path.at(i);
        if u == BS || i == path.n {
            let name = path.part(start, i - start);
            if name.n == 0 || name.n > MAX_NAME || name.dots() { return false; }
            start = i + 1;
        } else if u < SPACE || wild(u) || matches!(u, 34 | 47 | 58 | 60 | 62 | 124) {
            return false;
        }
    }
    true
}

impl Tree {
    fn child(self, r: Room, parent: usize, name: Text) -> usize {
        let mut at = self.node(parent).get(CHILD);
        while at != 0 {
            let n = self.node(at);
            let d = compare(r, name, n.name());
            if d == 0 { break; }
            at = n.get(if d < 0 { LEFT } else { RIGHT });
        }
        at
    }
    fn find(self, r: Room, path: Text) -> i32 {
        let mut at = ROOT;
        let mut i = 0;
        while i < path.n {
            let start = i;
            while i < path.n && path.unit(i) != BS { i += 1; }
            if !self.node(at).directory_bit() {
                return if i == path.n { NOT_A_DIRECTORY() } else { PATH_NOT_FOUND() };
            }
            at = self.child(r, at, path.part(start, i - start));
            if at == 0 { return if i == path.n { NOT_FOUND() } else { PATH_NOT_FOUND() }; }
            i += 1;
        }
        at as i32
    }
    fn container(self, r: Room, path: Text) -> i32 {
        if path.n == 0 { return INVALID_PATH(); }
        let parent = self.find(r, path.take(path.cut(false).saturating_sub(1)));
        if parent < 0 { return PATH_NOT_FOUND(); }
        if !self.node(parent as usize).directory_bit() { return NOT_A_DIRECTORY(); }
        parent
    }
    fn edge(self, slot: usize) -> usize {
        let up = self.node(slot).get(UP);
        if up == 0 { return self.node(self.parent(slot)).0 + 4 * CHILD; }
        let n = self.node(up);
        n.0 + 4 * if n.get(LEFT) == slot { LEFT } else { RIGHT }
    }
    fn rotate(self, slot: usize) {
        let n = self.node(slot);
        let above = n.get(UP);
        let p = self.node(above);
        let side = if p.get(LEFT) == slot { LEFT } else { RIGHT };
        let other = LEFT + RIGHT - side;
        let middle = n.get(other);
        Room(self.edge(above)).put(0, slot);
        n.put(UP, p.get(UP));
        p.put(side, middle);
        if middle != 0 { self.node(middle).put(UP, above); }
        n.put(other, above);
        p.put(UP, slot);
    }
    fn insert(self, r: Room, slot: usize) {
        let n = self.node(slot);
        let mut edge = self.node(self.parent(slot)).0 + 4 * CHILD;
        let mut up = 0;
        while Room(edge).get(0) != 0 {
            up = Room(edge).get(0);
            let p = self.node(up);
            edge = p.0 + 4 * if compare(r, n.name(), p.name()) < 0 { LEFT } else { RIGHT };
        }
        Room(edge).put(0, slot);
        n.put(UP, up);
        while n.get(UP) != 0 && priority(slot) < priority(n.get(UP)) { self.rotate(slot); }
    }
    fn unlink(self, slot: usize) {
        let n = self.node(slot);
        loop {
            let a = n.get(LEFT);
            let b = n.get(RIGHT);
            if a == 0 && b == 0 { break; }
            self.rotate(if b == 0 || (a != 0 && priority(a) < priority(b)) { a } else { b });
        }
        Room(self.edge(slot)).put(0, 0);
    }
    fn first(self, mut at: usize) -> usize {
        while at != 0 && self.node(at).get(LEFT) != 0 { at = self.node(at).get(LEFT); }
        at
    }
    fn next(self, mut at: usize) -> usize {
        let right = self.node(at).get(RIGHT);
        if right != 0 { return self.first(right); }
        loop {
            let up = self.node(at).get(UP);
            if up == 0 || self.node(up).get(LEFT) == at { return up; }
            at = up;
        }
    }
    fn create(self, r: Room, path: Text, op: i32, arg: usize, ms: u64, size: u64) -> i32 {
        let into = self.container(r, path);
        if into < 0 { return into; }
        let parent = into as usize;
        let name = path.after(path.cut(false));
        let existing = self.child(r, parent, name);
        if existing != 0 {
            if op == CREATE_DIR() && self.node(existing).directory_bit() { return 0; }
            return ALREADY_EXISTS();
        }
        let slot = self.allocate();
        if slot == 0 { return NO_ROOM(); }
        let n = self.node(slot);
        n.set_name(parent, name);
        let dir = op == CREATE_DIR() || op == INDEX_DIR();
        n.put(FLAGS, dir as usize * DIR);
        if op == INDEX_FILE() || op == INDEX_DIR() {
            n.put(FLAGS, n.get(FLAGS) | (arg * HIDDEN));
            n.put_pair(SIZE, size);
            n.put_pair(STORED, size);
        } else if op == CREATE_FILE() {
            let bits = arg & SETTABLE & !128;
            if bits != 0 { n.set_attrs(bits | 32, true); }
        }
        n.put_pair(MS, if op == CREATE_DIR() { DOS_EPOCH } else { ms });
        self.insert(r, slot);
        self.rebind(r, path, slot);
        slot as i32
    }
    fn remove(self, slot: usize, directory: bool) -> i32 {
        let n = self.node(slot);
        if directory && !n.directory_bit() { return NOT_A_DIRECTORY(); }
        if !directory && n.directory_bit() { return IS_A_DIRECTORY(); }
        if slot == ROOT || (!directory && n.get(ATTR) & 1 != 0) { return ACCESS_DENIED(); }
        if n.get(CHILD) != 0 { return DIRECTORY_NOT_EMPTY(); }
        if self.mapped_as(slot) != 0 { return ACCESS_DENIED(); }
        if self.denies_delete(slot) { return SHARING_VIOLATION(); }
        if n.get(FLAGS) & PENDING != 0 { return UNSUPPORTED(); }
        if self.held(slot) {
            if self.path_length(slot) > KEY_UNITS { return UNSUPPORTED(); }
            self.detach_names(slot);
        }
        self.unlink(slot);
        self.release(slot);
        0
    }

    // The filesystem recreates directories on a move and carries their id and
    // attributes. Check every resulting path length before resetting any time.
    fn walk_move(self, slot: usize, mut length: usize, apply: bool) -> bool {
        let mut at = slot;
        loop {
            if length > LIMIT() as usize { return false; }
            let n = self.node(at);
            if apply && n.directory_bit() { n.put_pair(MS, DOS_EPOCH); }
            let child = self.first(n.get(CHILD));
            if child != 0 {
                at = child;
                length += 1 + self.node(at).get(LENGTH);
                continue;
            }
            loop {
                if at == slot { return true; }
                length -= 1 + self.node(at).get(LENGTH);
                let next = self.next(at);
                if next != 0 {
                    at = next;
                    length += 1 + self.node(at).get(LENGTH);
                    break;
                }
                at = self.parent(at);
            }
        }
    }
    fn rename(self, r: Room, slot: usize, to: Text, replace: bool, held: bool) -> i32 {
        if slot == ROOT { return ACCESS_DENIED(); }
        let into = self.container(r, to);
        if into < 0 { return into; }
        let parent = into as usize;
        let name = to.after(to.cut(false));
        let found = self.child(r, parent, name);
        let n = self.node(slot);
        if found == slot {
            let old = n.name();
            let mut i = 0;
            while i < name.n && name.unit(i) == old.unit(i) { i += 1; }
            if i == name.n { return 0; }
        } else if found != 0 && !replace {
            return ALREADY_EXISTS();
        }
        if !held && self.denies_delete(slot) {
            return if found == slot { ACCESS_DENIED() } else { SHARING_VIOLATION() };
        }
        if n.get(FLAGS) & PENDING != 0 { return UNSUPPORTED(); }
        if found != 0 && found != slot {
            let old = self.node(found);
            if n.directory_bit() || old.directory_bit() || old.get(ATTR) & 1 != 0
                || self.held(found) {
                return ACCESS_DENIED();
            }
        }
        if n.directory_bit() {
            let mut up = parent;
            while up != 0 {
                if up == slot { return SHARING_VIOLATION(); }
                up = self.parent(up);
            }
            let refusal = self.move_refusal(slot);
            if refusal != 0 { return refusal; }
            if !self.walk_move(slot, to.n, false) { return INVALID_PATH(); }
            self.walk_move(slot, to.n, true);
        }
        if found != 0 && found != slot {
            self.unlink(found);
            self.release(found);
        }
        self.unlink(slot);
        n.set_name(parent, name);
        self.insert(r, slot);
        self.rebind(r, to, slot);
        0
    }
}

// The first nine words are WIN32_FILE_ATTRIBUTE_DATA. A counted, NUL-terminated
// volume path follows the overlay fields, padded to the next word.
impl Tree {
    fn path_length(self, mut slot: usize) -> usize {
        let mut length = 0;
        while slot != ROOT {
            length += self.node(slot).get(LENGTH) + (length != 0) as usize;
            slot = self.parent(slot);
        }
        length
    }
    fn emit(self, mut slot: usize, out: Room, length: usize) {
        let n = self.node(slot);
        let ms = n.get_pair(MS);
        let ticks = ms.wrapping_mul(10000).wrapping_add(FILETIME_EPOCH);
        out.put(ENTRY_ATTRIBUTES() as usize, n.attributes(self.head.get(SEALED) != 0));
        out.put_pair(1, ticks);
        out.put_pair(3, ticks);
        out.put_pair(5, ticks);
        out.put(7, n.get(SIZE + 1));
        out.put(8, n.get(SIZE));
        out.put(ENTRY_ID() as usize, n.get(ID));
        out.put(ENTRY_RAW() as usize, n.get(ATTR));
        out.put(ENTRY_SET() as usize, (n.get(FLAGS) & MARKED != 0) as usize);
        out.put_pair(ENTRY_MS() as usize, ms);
        out.put(ENTRY_LENGTH() as usize, length);
        let path = out.area(ENTRY_PATH() as usize);
        path.set(length, 0);
        if length & 1 == 0 { path.set(length + 1, 0); }
        let mut end = length;
        while slot != ROOT {
            let name = self.node(slot).name();
            end -= name.n;
            name.send(path, end);
            slot = self.parent(slot);
            if slot != ROOT { end -= 1; path.set(end, BS); }
        }
    }
    fn records(self, r: Room, slot: usize, list: bool, mask: Text, out: Room, cap: usize) -> i32 {
        if list && !self.node(slot).directory_bit() { return NOT_A_DIRECTORY(); }
        let exact = mask.n != 0 && !mask.pattern() && mask.last() != DOT;
        let first = if !list { slot } else if exact { self.child(r, slot, mask) }
            else { self.first(self.node(slot).get(CHILD)) };
        let row = r.area(WORK);
        let mut writing = false;
        loop {
            let mut at = first;
            let mut words = 0;
            while at != 0 {
                let name = self.node(at).name();
                if exact || mask.n == 0 || search(r, mask, name, row, false) != 0 {
                    let len = if list { self.path_length(slot) + (slot != ROOT) as usize + name.n }
                        else { self.path_length(at) };
                    let end = words + ENTRY_PATH() as usize + len / 2 + 1;
                    if end > i32::MAX as usize { return NO_ROOM(); }
                    if writing {
                        if end > cap { return BAD_RANGE(); }
                        self.emit(at, Room(out.0 + words * 4), len);
                    }
                    words = end;
                }
                if !list || exact { break; }
                at = self.next(at);
            }
            if writing || words > cap || words == 0 { return words as i32; }
            writing = true;
        }
    }
    #[inline(always)]
    fn run(self, r: Room, op: i32, arg: usize, ms: u64, size: u64,
        a: Text, b: Text, out: Room, cap: usize) -> i32 {
        if op == SEAL() {
            self.head.put(SEALED, 1);
            return 0;
        }
        if op >= CREATE_FILE() && self.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
        if op == CREATE_FILE() || op == CREATE_DIR() || op == INDEX_FILE() || op == INDEX_DIR() {
            return self.create(r, a, op, arg, ms, size).min(1);
        }
        let found = if op == PATH_OF_ID() { self.numbered(arg) as i32 } else { self.find(r, a) };
        if found == 0 { return NOT_FOUND(); }
        if found < 0 { return found; }
        let slot = found as usize;
        if op == FILE_ID() { return self.file_id(slot); }
        if op <= PATH_OF_ID() { return self.records(r, slot, op == LIST(), b, out, cap); }
        if op == RENAME() || op == REPLACE_FILE() {
            return self.rename(r, slot, b, op == REPLACE_FILE(), false);
        }
        if op == REMOVE_FILE() || op == REMOVE_DIR() {
            return self.remove(slot, op == REMOVE_DIR());
        }
        if op == SET_MODIFIED() {
            self.node(slot).put_pair(MS, ms);
        } else {
            self.node(slot).set_attrs(arg & SETTABLE, op == SET_ATTR());
        }
        0
    }
}

#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn tree(
    word: u32, slots: u32, private: u32, ticket: u32,
    op: i32, arg: u32, ms_lo: u32, ms_hi: u32, size_lo: u32, size_hi: u32,
    alo: u32, ahi: u32, an: u32, ar: u32, blo: u32, bhi: u32, bn: u32, br: u32,
    lo: u32, hi: u32, cap: u32, ready: u32,
) -> i32 {
    let t = Tree { head: room(word) };
    let r = room(private);
    if !r.valid() || r.get(0) != VERSION() as usize || r.get(VOLUME) != word as usize
        || r.get(SESSION) != ticket as usize || !t.valid(slots)
        || !t.outside(slots, r.0 as u64, bytes() as u64) { return BAD_LAYOUT(); }
    let handle = op >= OPEN_FILE() && op <= LEGACY_SEEK();
    let io = op == READ_FILE() || op == WRITE_FILE();
    if (!handle && (op < STAT() || op > SEAL()))
        || (!io && (an > LIMIT() as u32 || bn > LIMIT() as u32))
        || (op == LIST() && bn > MASK_LIMIT() as u32) { return UNSUPPORTED(); }
    let ms = address(ms_lo, ms_hi);
    let size = address(size_lo, size_hi);
    let reads = op == STAT() || op == LIST() || op == PATH_OF_ID();
    let moves = op == RENAME() || op == REPLACE_FILE();
    let index = op == INDEX_FILE() || op == INDEX_DIR();
    if io {
        if cap < 1 { return BAD_RANGE(); }
        if size_hi != 0 || (op == READ_FILE() && ms != 0) { return INVALID_PARAMETER(); }
    } else if handle {
        let opening = op == OPEN_FILE() || op == OPEN_ASYNC();
        let seeking = op == SEEK() || op == SEEK_LONG() || op == LEGACY_SEEK();
        let pair = opening || op == POSITION() || op == FILE_SIZE() || seeking;
        let range = op == LOCK_RANGE() || op == LOCK_SHARED() || op == UNLOCK_RANGE();
        if (pair && cap < 2) || (!pair && cap != 0) { return BAD_RANGE(); }
        if (an != 0 && !opening && op != IS_OPEN() && op != MOVE_HELD())
            || (bn != 0 && (!opening || bn != 2)) || (op == IS_OPEN() && arg != 0)
            || (ms != 0 && !range && !opening && !seeking && op != SET_END())
            || (seeking && op != SEEK() && ms_hi != 0)
            || (size != 0 && !range && !opening && op != DUPLICATE() && !seeking
                && op != DELETE_PENDING() && op != MOVE_HELD())
            || (op == DUPLICATE() && size_hi > 3)
            || ((op == DELETE_PENDING() || op == MOVE_HELD()) && size > 1) {
            return INVALID_PARAMETER();
        }
    } else if (arg != 0 && !(index && arg == 1) && op != PATH_OF_ID()
        && op != SET_ATTR() && op != CREATE_FILE())
        || (ms != 0 && !index && op != CREATE_FILE() && op != SET_MODIFIED())
        || (size != 0 && op != INDEX_FILE()) || (!reads && cap != 0)
        || ((op == PATH_OF_ID() || op == SEAL()) && an != 0)
        || (!moves && op != LIST() && bn != 0) { return INVALID_PARAMETER(); }
    let aa = address(alo, ahi);
    let ba = address(blo, bhi);
    let dest = address(lo, hi);
    let unit = if io { 1 } else { 2 };
    let len_a = an as u64 * unit;
    let len_b = bn as u64 * unit;
    let len = cap as u64 * 4;
    if io {
        if !r.byte_span(aa, an, ar) || !r.byte_span(ba, bn, br)
            || (an != 0 && bn != 0 && aa < ba + len_b && ba < aa + len_a) {
            return BAD_RANGE();
        }
    } else if !r.span(aa, an, ar) || !r.span(ba, bn, br) { return BAD_RANGE(); }
    if cap > i32::MAX as u32
        || ready > cap || dest & 3 != 0 || !r.span(dest, cap * 2, ready * 2)
        || !t.outside(slots, aa, len_a) || !t.outside(slots, ba, len_b)
        || !t.outside(slots, dest, len)
        || (len != 0 && ((an != 0 && dest < aa + len_a && dest + len > aa)
            || (bn != 0 && dest < ba + len_b && dest + len > ba))) { return BAD_RANGE(); }
    let workspace = t.workspaces(private, aa, len_a, ba, len_b, dest, len);
    if workspace < 0 { return workspace; }
    if ar < an { return NEED_A(); }
    if br < bn { return NEED_B(); }
    if ready < cap { return NEED_OUT(); }
    let a = Text { p: aa as usize, n: an as usize };
    let b = Text { p: ba as usize, n: bn as usize };
    if !io && (!valid_path(a) || (moves && !valid_path(b))) { return INVALID_PATH(); }
    if !t.enter() { return BUSY(); }
    let out = Room(dest as usize);
    let result = if !t.sane() || !t.valid_mappings() { BAD_LAYOUT() }
    else if t.view_overlap(aa, len_a) || t.view_overlap(ba, len_b)
        || t.view_overlap(dest, len) { BAD_RANGE() }
    else if io {
        let code = t.transfer(op, arg as usize, size_lo as usize, ms, a, b, out);
        // The guest count is zero on a Win32 failure. An interrupted or
        // misdescribed transfer leaves even that word alone.
        if code == INVALID_HANDLE() || code == ACCESS_DENIED() || code == WRITE_PROTECTED() {
            out.put(0, 0);
        }
        code
    } else if handle {
        t.handle(r, op, arg as usize, ms, size, a, b, out)
    } else {
        t.run(r, op, arg as usize, ms, size, a, b, out, cap as usize)
    };
    t.leave();
    if op == LIST() { unsafe { write_bytes(r.area(WORK).p as *mut u16, 0, MAX_NAME + 1); } }
    result
}

// An alias, an open description and a range have independent lifetimes. They
// draw from three fixed columns of the same volume, indexed from one.
const TOKEN: usize = 0;
const GENERATION: usize = 1;
const GRANT: usize = 2;
const DESCRIPTION: usize = 3;
const REFS: usize = 4;
const FILE: usize = 5;
const INTENT: usize = 6;
const SHARE: usize = 7;
const POSITION_AT: usize = 8;
const ON_CLOSE: usize = 10;
const OWNER: usize = 11;
const EXCLUSIVE: usize = 12;
const OFFSET: usize = 13;
const EXTENT: usize = 15;
const MODE: usize = 17 + 2 * KEY_WORDS;
const SECTION: usize = MODE + 1;
const VIEW: usize = SECTION + 7;
const ROW: usize = VIEW + V_BITS + BIT_WORDS;
const KEY_UNITS: usize = 260;
const KEY_WORDS: usize = 1 + KEY_UNITS / 2;
const UNLINKED: usize = 17;
const LOCK_NAME: usize = UNLINKED + KEY_WORDS;

const ALL_RIGHTS: usize = 0x1f01ff;
const MAXIMUM: usize = 0x02000000;
const GENERIC_ALL: usize = 0x10000000;
const EXECUTE: usize = 0x20000000;
const GENERIC_WRITE: usize = 0x40000000;
const GENERIC_READ: usize = 0x80000000;
const DELETE: usize = 0x10000;
const DELETE_ON_CLOSE: usize = 0x04000000;
const BACKUP: usize = 0x02000000;
const CREATE_NEW: usize = 1;
const CREATE_ALWAYS: usize = 2;
const OPEN_EXISTING: usize = 3;
const OPEN_ALWAYS: usize = 4;
const TRUNCATE: usize = 5;

#[no_mangle]
pub extern "C" fn handle_capacity(slots: u32) -> u32 {
    slots.clamp(16, 4096)
}

fn mapped(rights: usize) -> usize {
    if rights & (MAXIMUM | GENERIC_ALL) != 0 { return ALL_RIGHTS; }
    let mut result = rights & ALL_RIGHTS;
    if rights & GENERIC_READ != 0 { result |= 0x120089; }
    if rights & GENERIC_WRITE != 0 { result |= 0x120116; }
    if rights & EXECUTE != 0 { result |= 0x1200a0; }
    result
}

impl Tree {
    fn capacity(self) -> usize { handle_capacity(self.head.get(SLOTS) as u32) as usize }
    fn row(self, i: usize) -> Room {
        Room(self.head.0 + 4 * (HEADER + self.head.get(SLOTS) * (STRIDE + 1) + (i - 1) * ROW))
    }
    fn sane(self) -> bool {
        let high = self.head.get(HIGH);
        let free = self.head.get(FREE);
        let profile = self.head.get(PROFILE) as i32;
        high >= ROOT && high <= self.head.get(SLOTS) && free != ROOT && free <= high
            && (free == 0 || (self.node(free).get(LENGTH) == 0
                && self.parent(free) != ROOT && self.parent(free) <= high
                && self.parent(free) != free))
            && self.head.get(NEXT_ID) >= 64 && self.head.get(NEXT_ID) <= 0x80000000
            && self.head.get(OPEN_HIGH) <= self.capacity()
            && self.head.get(SECTION_HIGH) <= self.capacity()
            && self.head.get(VIEW_HIGH) <= self.capacity()
            && self.head.get(DEFERRED) <= 1
            && self.head.get(PAGE_COUNT) <= self.capacity() * INDEX_ROWS
            && self.head.get(LOCK_HIGH) <= self.capacity() && self.head.get(SEALED) <= 1
            && (profile == CASE_PROBE() || profile == PROBE_UPPER_18)
            && self.node(ROOT).directory_bit() && self.parent(ROOT) == 0
            && self.node(ROOT).get(CHILD) <= high && self.valid_pages()
    }
    fn valid_file(self, slot: usize) -> bool {
        if slot == 0 || slot > self.head.get(HIGH) { return false; }
        let n = self.node(slot);
        (slot == ROOT || ((1..=MAX_NAME).contains(&n.get(LENGTH))
            && n.get(PARENT) > 0 && n.get(PARENT) <= self.head.get(HIGH)))
            && n.get_pair(STORED) <= n.get_pair(SIZE)
            && n.get(FLAGS) & !(DIR | HIDDEN | MARKED | PENDING) == 0
            && n.get(ID) < self.head.get(NEXT_ID)
    }

    // Only the alias's low bits address a row. Its entire token must still match.
    fn resolve(self, id: usize) -> i32 {
        if id == 0 || id > i32::MAX as usize { return INVALID_HANDLE(); }
        let i = 1 + ((id - 1) & 4095);
        let high = self.head.get(OPEN_HIGH);
        if i > high { return INVALID_HANDLE(); }
        let alias = self.row(i);
        if alias.get(TOKEN) != id { return INVALID_HANDLE(); }
        let d = alias.get(DESCRIPTION);
        if d == 0 || d > high || alias.get(GRANT) & !ALL_RIGHTS != 0
            || alias.get(GENERATION) != 1 + ((id - 1) >> 12) { return BAD_LAYOUT(); }
        let open = self.row(d);
        let slot = open.get(FILE);
        if open.get(REFS) == 0 || open.get(REFS) > high || open.get(INTENT) > 7
            || open.get(SHARE) > 7 || open.get(ON_CLOSE) > 1 || open.get(MODE) > 2
            || (slot != 0 && !self.valid_file(slot))
            || (slot == 0 && !(1..=KEY_UNITS).contains(&open.get(UNLINKED))) {
            return BAD_LAYOUT();
        }
        i as i32
    }
    fn vacant(self, field: usize) -> usize {
        let high = self.head.get(OPEN_HIGH);
        for i in 1..=high {
            let item = self.row(i);
            if item.get(field) == 0 && (field != TOKEN || item.get(GENERATION) < 0x7ffff) {
                return i;
            }
        }
        if high == self.capacity() { 0 } else { high + 1 }
    }
    fn alias(self, i: usize, d: usize, grant: usize) -> i32 {
        let item = self.row(i);
        let generation = item.get(GENERATION);
        let token = (generation << 12) + i;
        self.head.put(OPEN_HIGH, self.head.get(OPEN_HIGH).max(i).max(d));
        let open = self.row(d);
        open.put(REFS, open.get(REFS) + 1);
        item.put(DESCRIPTION, d);
        item.put(GRANT, grant);
        item.put(GENERATION, generation + 1);
        item.put(TOKEN, token);
        token as i32
    }
    fn duplicate(self, source: Room, desired: usize, options: usize) -> i32 {
        let mut grant = source.get(GRANT);
        if options & 2 == 0 {
            if desired & 0x01000000 != 0 { return PRIVILEGE_NOT_HELD(); }
            let known = ALL_RIGHTS | MAXIMUM | 0xf0000000;
            let asked = mapped(desired);
            if desired & !known != 0 || asked & !grant != 0 { return ACCESS_DENIED(); }
            grant = asked;
        }
        // DuplicateHandle with CLOSE_SOURCE replaces the local handle in place.
        if options & 1 != 0 {
            source.put(GRANT, grant);
            return source.get(TOKEN) as i32;
        }
        let i = self.vacant(TOKEN);
        if i == 0 { return NO_ROOM(); }
        self.alias(i, source.get(DESCRIPTION), grant)
    }

    // A name can disappear while a handle still holds sharing on it. Keep the
    // exact key until a new file takes it or the last reference goes away.
    fn save_key(self, mut slot: usize, row: Room, field: usize, length: usize) {
        row.put(field, length);
        let text = row.area(field + 1);
        let mut end = length;
        while slot != ROOT {
            let name = self.node(slot).name();
            end -= name.n;
            name.send(text, end);
            slot = self.parent(slot);
            if slot != ROOT { end -= 1; text.set(end, BS); }
        }
    }
    fn detached(self, r: Room, item: Room, path: Text) -> bool {
        let len = item.get(UNLINKED);
        len <= KEY_UNITS && len == path.n && item.get(FILE) == 0 && item.get(REFS) != 0
            && compare(r, item.area(UNLINKED + 1).take(len), path) == 0
    }
    fn detach_names(self, slot: usize) {
        let length = self.path_length(slot);
        for i in 1..=self.head.get(OPEN_HIGH) {
            let item = self.row(i);
            if item.get(REFS) != 0 && item.get(FILE) == slot {
                self.save_key(slot, item, UNLINKED, length);
                item.put(FILE, 0);
            }
        }
    }
    fn rebind(self, r: Room, path: Text, slot: usize) {
        for i in 1..=self.head.get(OPEN_HIGH) {
            let item = self.row(i);
            if self.detached(r, item, path) { item.put(FILE, slot); }
        }
    }
    fn held(self, slot: usize) -> bool {
        if self.mapped_as(slot) != 0 { return true; }
        for i in 1..=self.head.get(OPEN_HIGH) {
            let item = self.row(i);
            if item.get(REFS) != 0 && item.get(FILE) == slot { return true; }
        }
        false
    }
    fn denies_delete(self, slot: usize) -> bool {
        for i in 1..=self.head.get(OPEN_HIGH) {
            let item = self.row(i);
            if item.get(REFS) != 0 && item.get(FILE) == slot && item.get(INTENT) != 0
                && item.get(SHARE) & 4 == 0 { return true; }
        }
        false
    }
    fn move_refusal(self, parent: usize) -> i32 {
        for i in 1..=self.head.get(OPEN_HIGH) {
            let item = self.row(i);
            if item.get(REFS) == 0 { continue; }
            let mut slot = item.get(FILE);
            if slot == 0 || slot == parent { continue; }
            if !self.valid_file(slot) { return BAD_LAYOUT(); }
            let pending = self.node(slot).get(FLAGS) & PENDING != 0;
            if !pending && (item.get(INTENT) == 0 || item.get(SHARE) & 4 != 0) { continue; }
            let mut steps = 0;
            while slot != ROOT {
                if slot == parent {
                    return if pending { UNSUPPORTED() } else { SHARING_VIOLATION() };
                }
                if slot == 0 || slot > self.head.get(HIGH) || steps > LIMIT() as usize {
                    return BAD_LAYOUT();
                }
                slot = self.parent(slot);
                steps += 1;
            }
        }
        0
    }
    fn conflicts(self, r: Room, path: Text, slot: usize, intent: usize, share: usize) -> bool {
        if intent == 0 { return false; }
        if slot != 0 && share & 2 == 0 && self.mapped_as(slot) == 2 { return true; }
        for i in 1..=self.head.get(OPEN_HIGH) {
            let other = self.row(i);
            if other.get(REFS) == 0 || other.get(INTENT) == 0 || other.get(FILE) != slot
                || (slot == 0 && !self.detached(r, other, path)) { continue; }
            if intent & !other.get(SHARE) != 0 || other.get(INTENT) & !share != 0 { return true; }
        }
        false
    }
}

impl Tree {
    fn open_file(self, r: Room, path: Text, desired: usize, disposition: usize, share: usize,
        flags: usize, ms: u64, out: Room, asynchronous: bool) -> i32 {
        if !(CREATE_NEW..=TRUNCATE).contains(&disposition) { return INVALID_PARAMETER(); }
        let extra = if asynchronous { 0x60000000 } else { 0 };
        if flags & !(SETTABLE | DELETE_ON_CLOSE | BACKUP | 0x10 | extra) != 0 {
            return UNSUPPORTED();
        }
        let sealed = self.head.get(SEALED) != 0;
        let found = self.find(r, path);
        let exists = found > 0;
        let slot = found.max(0) as usize;
        if exists && !self.valid_file(slot) { return BAD_LAYOUT(); }
        let dir = exists && self.node(slot).directory_bit();
        let readonly = exists && !dir && self.node(slot).get(ATTR) & 1 != 0;
        let mut rights = desired;
        if rights & MAXIMUM != 0 {
            rights = (rights & !MAXIMUM) | if sealed || readonly { ALL_RIGHTS & !6 }
                else { GENERIC_ALL };
        }
        let deleting = flags & DELETE_ON_CLOSE != 0;
        let access = rights | if deleting { DELETE } else { 0 };
        let grant = mapped(access | 0x100080);
        let write_data = grant & 6 != 0;
        let empty = disposition == CREATE_ALWAYS || disposition == TRUNCATE;
        if disposition == TRUNCATE && rights & GENERIC_WRITE == 0 { return INVALID_PARAMETER(); }
        if sealed && (write_data || deleting) { return WRITE_PROTECTED(); }
        if exists && self.node(slot).get(FLAGS) & PENDING != 0 { return ACCESS_DENIED(); }
        if dir && (flags & BACKUP == 0 || empty) { return ACCESS_DENIED(); }
        if exists && disposition == CREATE_NEW { return FILE_EXISTS(); }
        if !exists && (disposition == OPEN_EXISTING || disposition == TRUNCATE) {
            return if found == NOT_FOUND() { NOT_FOUND() } else { PATH_NOT_FOUND() };
        }
        if exists && empty && self.mapped_as(slot) != 0 { return USER_MAPPED_FILE(); }
        if readonly && (write_data || empty || deleting) { return ACCESS_DENIED(); }
        // holdFolder uses mappedAccess ?? 0 for the unrestricted directory case.
        let terms = if dir && mapped(access) == ALL_RIGHTS { 0 } else { grant };
        let intent = (terms & 0x21 != 0) as usize | ((terms & 6 != 0) as usize * 2)
            | ((terms & DELETE != 0) as usize * 4);
        if self.conflicts(r, path, slot, intent, share) { return SHARING_VIOLATION(); }
        if sealed && (!exists || empty) { return WRITE_PROTECTED(); }
        if !exists && found != NOT_FOUND() { return PATH_NOT_FOUND(); }
        let i = self.vacant(TOKEN);
        let d = self.vacant(REFS);
        if i == 0 || d == 0 { return NO_ROOM(); }

        // All refusals precede publication, including the tree's last available slot.
        let target = if !exists {
            let made = self.create(r, path, CREATE_FILE(), flags, ms, 0);
            if made < 0 { return made; }
            made as usize
        } else {
            if empty {
                self.cut_pages(slot, 0);
                let node = self.node(slot);
                node.put_pair(SIZE, 0);
                node.put_pair(STORED, 0);
                node.put_pair(MS, ms);
                if disposition == CREATE_ALWAYS {
                    let bits = flags & SETTABLE & !128;
                    node.set_attrs(if bits == 0 { 0 } else { bits | 32 }, bits != 0);
                }
            }
            slot
        };
        let open = self.row(d);
        open.put(FILE, target);
        open.put(INTENT, intent);
        open.put(SHARE, share & 7);
        open.put_pair(POSITION_AT, 0);
        open.put(ON_CLOSE, deleting as usize);
        open.put(MODE, if asynchronous { 1 + ((flags >> 29) & 1) } else { 0 });
        let either = disposition == OPEN_ALWAYS || disposition == CREATE_ALWAYS;
        out.put(0, if exists && either { 183 } else { 0 });
        out.put(1, grant);
        self.alias(i, d, grant)
    }

    fn close_file(self, r: Room, alias: Room, open: Room) -> i32 {
        let slot = open.get(FILE);
        let id = alias.get(TOKEN);
        for i in 1..=self.head.get(LOCK_HIGH) {
            let lock = self.row(i);
            if lock.get(OWNER) == id && self.same_key(r, open, lock) { lock.put(OWNER, 0); }
        }
        alias.put(TOKEN, 0);
        let refs = open.get(REFS) - 1;
        open.put(REFS, refs);
        if refs != 0 { return 0; }
        if slot != 0 {
            let node = self.node(slot);
            if open.get(ON_CLOSE) != 0 { node.put(FLAGS, node.get(FLAGS) | PENDING); }
            self.finish_close(slot);
        }
        self.finish_deferred();
        0
    }

    fn finish_close(self, slot: usize) {
        let node = self.node(slot);
        if node.get(FLAGS) & PENDING != 0 && !self.held(slot) {
            node.put(FLAGS, node.get(FLAGS) & !PENDING);
            // CloseHandle succeeds even when the final removal cannot take place.
            if slot != ROOT && node.get(CHILD) == 0 && self.head.get(SEALED) == 0 {
                self.unlink(slot);
                self.release(slot);
            }
        }
    }

    // The pending-name walk belongs to CloseHandle. An unmap releases a
    // volume node directly, so the next final handle close does the walk.
    fn finish_deferred(self) {
        if self.head.get(DEFERRED) == 0 { return; }
        self.head.put(DEFERRED, 0);
        for slot in 2..=self.head.get(HIGH) {
            let node = self.node(slot);
            if node.get(LENGTH) != 0 && node.get(FLAGS) & PENDING != 0 {
                self.finish_close(slot);
            }
        }
    }

    // Locks in kernel32 are keyed by the name at the time of LockFile. A
    // rename changes the name used by later calls, without rekeying old locks.
    fn same_key(self, r: Room, open: Room, lock: Room) -> bool {
        let mut end = lock.get(LOCK_NAME);
        if end > KEY_UNITS { return false; }
        let key = lock.area(LOCK_NAME + 1).take(end);
        let mut slot = open.get(FILE);
        if slot == 0 { return self.detached(r, open, key); }
        while slot != ROOT {
            let name = self.node(slot).name();
            if name.n > end { return false; }
            end -= name.n;
            if compare(r, name, key.part(end, name.n)) != 0 { return false; }
            slot = self.parent(slot);
            if slot != ROOT {
                if end == 0 || key.unit(end - 1) != BS { return false; }
                end -= 1;
            }
        }
        end == 0
    }

    fn range(self, r: Room, open: Room, id: usize, op: i32, start: u64, length: u64) -> i32 {
        let release = op == UNLOCK_RANGE();
        let exclusive = op == LOCK_RANGE();
        if !release && length != 0 && start > u64::MAX - (length - 1) {
            return INVALID_PARAMETER();
        }
        let high = self.head.get(LOCK_HIGH);
        let mut at = 0;
        for i in 1..=high {
            let lock = self.row(i);
            let owner = lock.get(OWNER);
            if owner == 0 {
                if !release && at == 0 { at = i; }
                continue;
            }
            let other = lock.get_pair(OFFSET);
            let extent = lock.get_pair(EXTENT);
            if release {
                if owner == id && start == other && length == extent
                    && self.same_key(r, open, lock) {
                    if lock.get(EXCLUSIVE) != 0 { at = i; break; }
                    if at == 0 { at = i; }
                }
            } else if length != 0 && (exclusive || (lock.get(EXCLUSIVE) != 0 && owner != id)) {
                // A zero length already held is a point. Comparing differences
                // also covers a range whose exclusive end is exactly 2^64.
                let overlaps = if start <= other { other - start < length }
                    else { start - other < extent };
                if overlaps && self.same_key(r, open, lock) { return LOCK_VIOLATION(); }
            }
        }
        if release {
            if at == 0 { return NOT_LOCKED(); }
            self.row(at).put(OWNER, 0);
            return 0;
        }
        if at == 0 { at = high + 1; }
        if at > self.capacity() { return NO_ROOM(); }
        let slot = open.get(FILE);
        let lock = self.row(at);
        if slot == 0 {
            let n = open.get(UNLINKED);
            lock.put(LOCK_NAME, n);
            open.area(UNLINKED + 1).take(n).send(lock.area(LOCK_NAME + 1), 0);
        } else {
            let n = self.path_length(slot);
            if n > KEY_UNITS { return UNSUPPORTED(); }
            self.save_key(slot, lock, LOCK_NAME, n);
        }
        lock.put_pair(OFFSET, start);
        lock.put_pair(EXTENT, length);
        lock.put(EXCLUSIVE, exclusive as usize);
        lock.put(OWNER, id);
        self.head.put(LOCK_HIGH, high.max(at));
        0
    }
}

impl Tree {
    #[inline(always)]
    fn handle(self, r: Room, op: i32, id: usize, first: u64, second: u64,
        path: Text, flags: Text, out: Room) -> i32 {
        if op == OPEN_FILE() || op == OPEN_ASYNC() {
            let attributes = flags.at(0) as usize | ((flags.at(1) as usize) << 16);
            return self.open_file(r, path, id, second as u32 as usize, (second >> 32) as usize,
                attributes, first, out, op == OPEN_ASYNC());
        }
        if op == IS_OPEN() {
            let found = self.find(r, path);
            if found > 0 { return self.held(found as usize) as i32; }
            let high = self.head.get(OPEN_HIGH);
            let mut i = 1;
            while i <= high {
                if self.detached(r, self.row(i), path) { return 1; }
                i += 1;
            }
            return 0;
        }
        let index = self.resolve(id);
        if index < 0 { return index; }
        let alias = self.row(index as usize);
        let grant = alias.get(GRANT);
        let open = self.row(alias.get(DESCRIPTION));
        let slot = open.get(FILE);
        if op == GRANTED() { return grant as i32; }
        if op == FLUSH_FILE() { return 0; }
        if op == DUPLICATE() {
            return self.duplicate(alias, second as u32 as usize, (second >> 32) as usize);
        }
        if op == CLOSE_FILE() { return self.close_file(r, alias, open); }
        if op == LOCK_RANGE() || op == LOCK_SHARED() || op == UNLOCK_RANGE() {
            return self.range(r, open, id, op, first, second);
        }
        let position = open.get_pair(POSITION_AT);
        if op == POSITION() {
            out.put_pair(0, position);
            return 0;
        }
        let size = if slot == 0 { 0 } else { self.node(slot).get_pair(SIZE) };
        if op == FILE_SIZE() {
            out.put_pair(0, size);
            return 0;
        }
        if op == SEEK() || op == SEEK_LONG() || op == LEGACY_SEEK() {
            if second > 2 {
                return if op == LEGACY_SEEK() { NEGATIVE_SEEK() } else { INVALID_PARAMETER() };
            }
            let base = if second == 0 { 0 } else if second == 1 { position } else { size };
            let distance = if op == SEEK() { first as i64 } else { first as i32 as i64 };
            let Some(next) = base.checked_add_signed(distance) else {
                return if distance < 0 { NEGATIVE_SEEK() } else { UNSUPPORTED() };
            };
            open.put_pair(POSITION_AT, next);
            out.put_pair(0, next);
            return 0;
        }
        if slot == 0 { return NOT_FOUND(); }
        if op == HANDLE_ID() { return self.file_id(slot); }
        let node = self.node(slot);
        if op == SET_END() {
            if grant & 6 == 0 || node.directory_bit() { return ACCESS_DENIED(); }
            if self.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
            if position < size {
                if self.mapped_as(slot) != 0 { return USER_MAPPED_FILE(); }
                if within(position) != 0 && self.head.get(REVISION) == u32::MAX as usize {
                    return NO_ROOM();
                }
                self.cut_pages(slot, position);
            }
            node.put_pair(SIZE, position);
            node.put_pair(STORED, position.min(node.get_pair(STORED)));
            node.put_pair(MS, first);
            return 0;
        }
        if grant & DELETE == 0 { return ACCESS_DENIED(); }
        if op == MOVE_HELD() {
            if self.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
            return self.rename(r, slot, path, second != 0, true);
        }
        if op != DELETE_PENDING() { return UNSUPPORTED(); }
        if second != 0 {
            if self.mapped_as(slot) != 0 { return ACCESS_DENIED(); }
            if self.head.get(SEALED) != 0 || (!node.directory_bit() && node.get(ATTR) & 1 != 0) {
                return ACCESS_DENIED();
            }
            if node.get(CHILD) != 0 { return DIRECTORY_NOT_EMPTY(); }
        }
        node.put(FLAGS, (node.get(FLAGS) & !PENDING) | (second as usize * PENDING));
        0
    }
}

impl Room {
    fn byte_span(self, at: u64, len: u32, ready: u32) -> bool {
        ready <= len && len <= i32::MAX as u32 && (len == 0 || at != 0) && fits(at, len as u64)
            && (at + len as u64 <= self.0 as u64 || at >= self.0 as u64 + bytes() as u64)
    }
}

impl Tree {
    // The keeper lends a contiguous prefix of the named file for this call.
    // Bytes between STORED and SIZE are zeros, even after a cut and re-extension.
    fn transfer(self, op: i32, id: usize, number: usize, ms: u64,
        guest: Text, body: Text, out: Room) -> i32 {
        let index = self.resolve(id);
        if index < 0 { return index; }
        let alias = self.row(index as usize);
        let grant = alias.get(GRANT);
        let writing = op == WRITE_FILE();
        if (writing && grant & 6 == 0) || (!writing && grant & 1 == 0) {
            return ACCESS_DENIED();
        }
        let open = self.row(alias.get(DESCRIPTION));
        let slot = open.get(FILE);
        if slot == 0 { return NOT_FOUND(); }
        let node = self.node(slot);
        if node.directory_bit() { return ACCESS_DENIED(); }
        if number == 0 || node.get(ID) != number { return BAD_LAYOUT(); }
        let size = node.get_pair(SIZE);
        let stored = node.get_pair(STORED);
        let at = if writing && grant & 6 == 4 { size } else { open.get_pair(POSITION_AT) };
        let count = if writing { guest.n } else {
            (guest.n as u64).min(size.saturating_sub(at)) as usize
        };
        // A flat body can also carry page edits made through another alias.
        // Keep the original contiguous fast path while there are none.
        if self.mapped_as(slot) != 0
            || self.locate_page(slot, 0) != self.locate_page(slot + 1, 0) {
            if writing && (count > body.n || at > (body.n - count) as u64) {
                return NO_ROOM();
            }
            return self.paged_transfer(if writing { PAGE_WRITE() } else { PAGE_READ() },
                id, number, 0, ms, guest.p, guest.n, Room(body.p), FLAT | body.n, out);
        }
        if writing {
            if self.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
            if at > body.n.saturating_sub(count) as u64 || count > body.n { return NO_ROOM(); }
            let end = at + count as u64;
            if stored < at {
                unsafe { write_bytes((body.p + stored as usize) as *mut u8, 0,
                    (at - stored) as usize); }
            }
            if count != 0 {
                unsafe { copy(guest.p as *const u8, (body.p + at as usize) as *mut u8, count); }
            }
            node.put_pair(STORED, end.max(stored));
            node.put_pair(SIZE, end.max(size));
            node.put_pair(MS, ms);
        } else {
            let from_body = (count as u64).min(stored.saturating_sub(at)) as usize;
            if from_body != 0 {
                if at + from_body as u64 > body.n as u64 { return NO_ROOM(); }
                unsafe { copy((body.p + at as usize) as *const u8, guest.p as *mut u8, from_body); }
            }
            if from_body < count {
                unsafe { write_bytes((guest.p + from_body) as *mut u8, 0, count - from_body); }
            }
        }
        open.put_pair(POSITION_AT, at + count as u64);
        out.put(0, count);
        0
    }
}

// Only a view holds an address between calls. The index tracks the meaningful
// prefix of changed pages, including pages beyond a hole, and the revision owed
// to the store. A cut drops suffixes without asking the keeper for their bytes.
const PAGE: u64 = 4096;
const INDEX_ROWS: usize = 16;
const INDEX_WORDS: usize = 5;
const P_FILE: usize = 0;
const P_AT: usize = 1;
const P_USED: usize = 3;
const P_DIRTY: usize = 4;
const FLAT: usize = 1 << 31;

fn page_base(at: u64) -> u64 { at & !(PAGE - 1) }
fn within(at: u64) -> usize { (at & (PAGE - 1)) as usize }
fn prefix(end: u64, base: u64) -> usize { end.saturating_sub(base).min(PAGE) as usize }

fn overlaps(a: u64, len: u64, b: u64, n: u64) -> bool {
    len != 0 && n != 0 && a < b + n && b < a + len
}

impl Tree {
    fn index(self, i: usize) -> Room {
        Room(self.row(1).0 + 4 * (self.capacity() * ROW + i * INDEX_WORDS))
    }
    fn valid_pages(self) -> bool {
        let mut previous = 0;
        let mut offset = 0;
        for i in 0..self.head.get(PAGE_COUNT) {
            let p = self.index(i);
            let slot = p.get(P_FILE);
            let base = p.get_pair(P_AT);
            let used = p.get(P_USED);
            if slot < previous || (slot == previous && base <= offset) || within(base) != 0
                || !self.valid_file(slot) || self.node(slot).directory_bit()
                || self.node(slot).get(ID) < 64 || used == 0
                || used > prefix(self.node(slot).get_pair(SIZE), base)
                || used < prefix(self.node(slot).get_pair(STORED), base)
                || p.get(P_DIRTY) > self.head.get(REVISION) { return false; }
            previous = slot;
            offset = base;
        }
        true
    }
    fn locate_page(self, slot: usize, base: u64) -> usize {
        let mut low = 0;
        let mut high = self.head.get(PAGE_COUNT);
        while low < high {
            let mid = (low + high) / 2;
            let p = self.index(mid);
            let owner = p.get(P_FILE);
            if owner < slot || (owner == slot && p.get_pair(P_AT) < base) {
                low = mid + 1;
            } else {
                high = mid;
            }
        }
        low
    }
    fn indexed(self, i: usize, slot: usize, base: u64) -> bool {
        i < self.head.get(PAGE_COUNT) && self.index(i).get(P_FILE) == slot
            && self.index(i).get_pair(P_AT) == base
    }
    fn used(self, slot: usize, base: u64, i: usize) -> usize {
        if self.indexed(i, slot, base) { self.index(i).get(P_USED) }
        else { prefix(self.node(slot).get_pair(STORED), base) }
    }
    fn drop_pages(self, from: usize, to: usize) {
        if from == to { return; }
        let count = self.head.get(PAGE_COUNT);
        let left = count - (to - from);
        unsafe {
            if to < count {
                copy(self.index(to).0 as *const u32, self.index(from).0 as *mut u32,
                    (count - to) * INDEX_WORDS);
            }
            write_bytes(self.index(left).0 as *mut u32, 0, (to - from) * INDEX_WORDS);
        }
        self.head.put(PAGE_COUNT, left);
    }
    fn cut_pages(self, slot: usize, size: u64) {
        let base = page_base(size);
        let mut i = self.locate_page(slot, base);
        if within(size) != 0 && self.indexed(i, slot, base) {
            let p = self.index(i);
            if p.get(P_USED) > within(size) {
                p.put(P_USED, within(size));
                // A save already in flight described a different tail.
                let revision = self.head.get(REVISION) + 1;
                self.head.put(REVISION, revision);
                p.put(P_DIRTY, revision);
            }
            i += 1;
        }
        self.drop_pages(i, self.locate_page(slot + 1, 0));
    }
    fn changed(self, slot: usize, base: u64, end: usize, ms: u64) {
        let i = self.locate_page(slot, base);
        let used = self.used(slot, base, i).max(end);
        let p = self.index(i);
        if !self.indexed(i, slot, base) {
            let count = self.head.get(PAGE_COUNT);
            if i < count {
                unsafe { copy(p.0 as *const u32, self.index(i + 1).0 as *mut u32,
                    (count - i) * INDEX_WORDS); }
            }
            self.head.put(PAGE_COUNT, count + 1);
            p.put(P_FILE, slot);
            p.put_pair(P_AT, base);
        }
        let revision = self.head.get(REVISION) + 1;
        self.head.put(REVISION, revision);
        p.put(P_USED, used);
        p.put(P_DIRTY, revision);
        let node = self.node(slot);
        if node.get_pair(STORED) >= base {
            node.put_pair(STORED, node.get_pair(STORED).max(base + used as u64));
        }
        node.put_pair(SIZE, node.get_pair(SIZE).max(base + used as u64));
        node.put_pair(MS, ms);
    }
    fn page_info(self, slot: usize, base: u64, saved: usize, out: Room) -> i32 {
        if within(base) != 0 { return INVALID_PARAMETER(); }
        let i = self.locate_page(slot, base);
        let found = self.indexed(i, slot, base);
        let dirty = if found { self.index(i).get(P_DIRTY) } else { 0 };
        let used = self.used(slot, base, i);
        if saved == 0 {
            out.put(0, used);
            out.put(1, dirty);
        } else {
            if dirty != saved { return BUSY(); }
            if used == prefix(self.node(slot).get_pair(STORED), base) {
                self.drop_pages(i, i + 1);
            } else {
                self.index(i).put(P_DIRTY, 0);
            }
        }
        0
    }
}

// One descriptor per file page, ordered by offset. A missing descriptor is a
// cache miss. An exhausted store is an explicit answer from the page provider.
const L_AT: usize = 0;
const L_ADDRESS: usize = 2;
const L_ROOM: usize = 4;
const L_READY: usize = 5;
const L_ACCESS: usize = 6;
const MUTABLE: usize = 1;
const FULL_DISK: usize = 2;
const UNREADABLE: usize = 3;

impl Room {
    fn loan(self, i: usize) -> Room { Room(self.0 + 4 * i * LOAN_WORDS() as usize) }
    fn find_loan(self, n: usize, base: u64) -> Room {
        if n & FLAT != 0 { return self; }
        let mut low = 0;
        let mut high = n;
        while low < high {
            let mid = (low + high) / 2;
            let at = self.loan(mid).get_pair(L_AT);
            if at == base { return self.loan(mid); }
            if at < base { low = mid + 1; } else { high = mid; }
        }
        Room(0)
    }
    fn data(self, n: usize, base: u64) -> usize {
        if n & FLAT != 0 { self.0.wrapping_add(base as usize) }
        else if self.0 == 0 { 0 } else { self.get_pair(L_ADDRESS) as usize }
    }
    fn require(self, n: usize, number: usize, base: u64, ready: usize, room: usize,
        out: Room) -> i32 {
        if ready == 0 && room == 0 { return 0; }
        if n & FLAT != 0 {
            return if prefix((n & !FLAT) as u64, base) < ready.max(room) { NO_ROOM() }
                else { 0 };
        }
        if self.0 != 0 {
            let access = self.get(L_ACCESS);
            if access == UNREADABLE { return IO_DEVICE(); }
            if room != 0 && access == FULL_DISK { return DISK_FULL(); }
            if self.get(L_READY) >= ready && (room == 0 ||
                (access == MUTABLE && self.get(L_ROOM) >= room)) { return 0; }
        }
        out.put(1, number);
        out.put_pair(2, base);
        out.put(4, ready);
        out.put(5, room);
        NEED_PAGE()
    }
}

impl Tree {
    fn pin(self, place: u64, len: u64) -> bool {
        place != 0 && fits(place, len)
            && self.outside(self.head.get(SLOTS) as u32, place, len)
            && self.workspaces(0, place, len, 0, 0, 0, 0) == 0
    }
    fn valid_loans(self, loans: Room, n: usize, guest: u64, len: u64, out: u64) -> bool {
        let size = n as u64 * LOAN_WORDS() as u64 * 4;
        for i in 0..n {
            let p = loans.loan(i);
            let base = p.get_pair(L_AT);
            let at = p.get_pair(L_ADDRESS);
            let cap = p.get(L_ROOM) as u64;
            if within(base) != 0 || (i != 0 && loans.loan(i - 1).get_pair(L_AT) >= base)
                || cap > PAGE || p.get(L_READY) as u64 > cap || p.get(L_ACCESS) > UNREADABLE
                || (cap == 0 && at != 0) { return false; }
            if cap == 0 { continue; }
            if !self.pin(at, cap) || self.view_overlap(at, cap)
                || overlaps(at, cap, loans.0 as u64, size)
                || overlaps(at, cap, guest, len)
                || overlaps(at, cap, out, IO_WORDS() as u64 * 4) { return false; }
            for j in 0..i {
                let other = loans.loan(j);
                if overlaps(at, cap, other.get_pair(L_ADDRESS), other.get(L_ROOM) as u64) {
                    return false;
                }
            }
        }
        true
    }
}

// Section handles and addresses have independent lifetimes. A view keeps its
// own hold with the section's terms even after the last handle has closed.
const S_TOKEN: usize = 0;
const S_GENERATION: usize = 1;
const S_SLOT: usize = 2;
const S_NUMBER: usize = 3;
const S_SIZE: usize = 4;
const S_PAGE: usize = 6;
const V_SLOT: usize = 0;
const V_NUMBER: usize = 1;
const V_ADDRESS: usize = 2;
const V_OFFSET: usize = 4;
const V_LENGTH: usize = 6;
const V_PROTECT: usize = 7;
const V_WRITER: usize = 8;
const V_ORDER: usize = 9;
const V_BITS: usize = 10;
const BIT_WORDS: usize = 128;
const MAX_VIEW: usize = BIT_WORDS * 32 * PAGE as usize;
const GRANULE: u64 = 65536;
const MAX_FILE: u64 = (1 << 44) - GRANULE;

fn section_page(page: usize) -> bool {
    page.is_power_of_two() && (2..=128).contains(&page) && page != 16
}
fn through(page: usize) -> bool { page == 4 || page == 64 }
fn private_page(page: usize) -> bool { page == 8 || page == 128 }
fn protection(access: usize) -> usize {
    let execute = access & 32 != 0;
    let base = if access & 2 != 0 { 4 } else if access & 4 != 0 { 2 }
        else if access & !32 == 1 { 8 } else { return 1 };
    if execute { base << 4 } else { base }
}

impl Room {
    fn view_end(self) -> u64 { self.get_pair(V_OFFSET) + self.get(V_LENGTH) as u64 }
    fn shows(self, slot: usize, base: u64) -> bool {
        self.get(V_SLOT) == slot && self.get_pair(V_OFFSET) <= base && base < self.view_end()
    }
    fn viewed(self, base: u64) -> usize {
        (self.get_pair(V_ADDRESS) + (base - self.get_pair(V_OFFSET))) as usize
    }
    fn marked(self, base: u64) -> bool {
        let i = ((base - self.get_pair(V_OFFSET)) / PAGE) as usize;
        self.get(V_BITS + i / 32) & (1 << (i % 32)) != 0
    }
    fn mark(self, base: u64, set: bool) {
        let i = ((base - self.get_pair(V_OFFSET)) / PAGE) as usize;
        let word = V_BITS + i / 32;
        let mask = 1 << (i % 32);
        let bits = self.get(word);
        self.put(word, if set { bits | mask } else { bits & !mask });
    }
}

impl Tree {
    fn section(self, i: usize) -> Room { Room(self.row(i).0 + 4 * SECTION) }
    fn view(self, i: usize) -> Room { Room(self.row(i).0 + 4 * VIEW) }
    fn named_file(self, slot: usize, number: usize) -> bool {
        self.valid_file(slot) && !self.node(slot).directory_bit() && number >= 64
            && self.node(slot).get(ID) == number
    }
    fn view_overlap(self, at: u64, len: u64) -> bool {
        if len == 0 { return false; }
        for i in 1..=self.head.get(VIEW_HIGH) {
            let v = self.view(i);
            if v.get(V_SLOT) != 0 && overlaps(at, len, v.get_pair(V_ADDRESS),
                v.get(V_LENGTH) as u64) { return true; }
        }
        false
    }
    fn valid_mappings(self) -> bool {
        for i in 1..=self.head.get(SECTION_HIGH) {
            let s = self.section(i);
            let token = s.get(S_TOKEN);
            if token == 0 { continue; }
            if token > i32::MAX as usize || (token - 1) % 4096 + 1 != i
                || s.get(S_GENERATION) != ((token - 1) >> 12) + 1
                || !self.named_file(s.get(S_SLOT), s.get(S_NUMBER))
                || !section_page(s.get(S_PAGE)) || s.get_pair(S_SIZE) == 0
                || s.get_pair(S_SIZE) > MAX_FILE { return false; }
        }
        for i in 1..=self.head.get(VIEW_HIGH) {
            let v = self.view(i);
            let slot = v.get(V_SLOT);
            if slot == 0 { continue; }
            let at = v.get_pair(V_ADDRESS);
            let n = v.get(V_LENGTH);
            let offset = v.get_pair(V_OFFSET);
            let protect = v.get(V_PROTECT);
            if !self.named_file(slot, v.get(V_NUMBER)) || at % GRANULE != 0
                || n == 0 || n > MAX_VIEW || offset % GRANULE != 0
                || offset > MAX_FILE - n as u64 || !self.pin(at, n as u64)
                || (protect != 1 && !section_page(protect))
                || v.get(V_WRITER) > 1 || (through(protect) && v.get(V_WRITER) == 0)
                || (through(protect) && v.view_end() > self.node(slot).get_pair(SIZE))
                || v.get(V_ORDER) == 0 { return false; }
            for j in 1..i {
                let other = self.view(j);
                if other.get(V_SLOT) != 0 && (other.get(V_ORDER) == v.get(V_ORDER)
                    || overlaps(at, n as u64, other.get_pair(V_ADDRESS),
                        other.get(V_LENGTH) as u64)) { return false; }
            }
        }
        true
    }
    fn mapped_as(self, slot: usize) -> usize {
        let mut kind = 0;
        for i in 1..=self.head.get(SECTION_HIGH) {
            let s = self.section(i);
            if s.get(S_TOKEN) != 0 && s.get(S_SLOT) == slot {
                if through(s.get(S_PAGE)) { return 2; }
                kind = 1;
            }
        }
        for i in 1..=self.head.get(VIEW_HIGH) {
            let v = self.view(i);
            if v.get(V_SLOT) == slot {
                if v.get(V_WRITER) != 0 { return 2; }
                kind = 1;
            }
        }
        kind
    }
    fn create_mapping(self, id: usize, number: usize, flags: usize, asked: u64,
        ms: u64, out: Room) -> i32 {
        if id == 0 || id == u32::MAX as usize { return UNSUPPORTED(); }
        let index = self.resolve(id);
        if index < 0 { return index; }
        let alias = self.row(index as usize);
        let grant = alias.get(GRANT);
        let slot = self.row(alias.get(DESCRIPTION)).get(FILE);
        if slot == 0 { return NOT_FOUND(); }
        let node = self.node(slot);
        let page = flags & 255;
        let write_file = through(page);
        if section_page(page) && (node.directory_bit() || grant & 1 == 0
            || (write_file && grant & 2 == 0) || (page >= 32 && grant & 32 == 0)) {
            return ACCESS_DENIED();
        }
        let committing = flags & 0x0c000000;
        if flags & 0x80800000 != 0 || committing == 0x0c000000 || !section_page(page) {
            return INVALID_PARAMETER();
        }
        if flags & 0x01000000 != 0 { return UNSUPPORTED(); }
        if flags & 0x50000000 != 0 && committing == 0 { return INVALID_PARAMETER(); }
        if !self.named_file(slot, number) { return BAD_LAYOUT(); }
        let length = node.get_pair(SIZE);
        let size = if asked != 0 { asked } else { length };
        if size == 0 { return -1006; } // ERROR_FILE_INVALID. io uses NEED_REPLY for a short reply.
        if size > MAX_FILE || (size > length && !write_file && !private_page(page)) {
            return NOT_ENOUGH_MEMORY();
        }
        if write_file && self.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
        let mut i = 1;
        loop {
            if i > self.capacity() { return NO_ROOM(); }
            let s = self.section(i);
            if s.get(S_TOKEN) == 0 && s.get(S_GENERATION) < 0x7ffff { break; }
            i += 1;
        }
        let s = self.section(i);
        let generation = s.get(S_GENERATION);
        let token = (generation << 12) + i;
        if size > length && write_file {
            node.put_pair(SIZE, size);
            node.put_pair(MS, ms);
        }
        s.put(S_TOKEN, token);
        s.put(S_GENERATION, generation + 1);
        s.put(S_SLOT, slot);
        s.put(S_NUMBER, number);
        s.put_pair(S_SIZE, size);
        s.put(S_PAGE, page);
        self.head.put(SECTION_HIGH, self.head.get(SECTION_HIGH).max(i));
        out.put_pair(0, size);
        out.put(2, 0xf0005 | (write_file as usize * 2) | ((page >= 32) as usize * 8));
        out.put(3, 0x800000 | (flags & 0x50000000));
        token as i32
    }
    fn close_mapping(self, section: Room) -> i32 {
        let slot = section.get(S_SLOT);
        section.put(S_TOKEN, 0);
        let mut high = self.head.get(SECTION_HIGH);
        while high != 0 && self.section(high).get(S_TOKEN) == 0 { high -= 1; }
        self.head.put(SECTION_HIGH, high);
        self.finish_close(slot);
        self.finish_deferred();
        0
    }
}

// A range is either read into a guest buffer, written from one, settled over
// every view, or flushed from one view. Zero is never a view index.
const FETCH: usize = 0;
const STORE: usize = 1;
const SETTLE_ALL: usize = 2;

fn differs(source: usize, data: usize, used: usize, i: usize) -> bool {
    let byte = unsafe { read((source + i) as *const u8) };
    let old = if i < used { unsafe { read((data + i) as *const u8) } } else { 0 };
    byte != old
}

impl Tree {
    fn show(self, slot: usize, base: u64, from: usize, to: usize, data: usize, skip: usize) {
        for i in 1..=self.head.get(VIEW_HIGH) {
            let v = self.view(i);
            if i == skip || !v.shows(slot, base)
                || (private_page(v.get(V_PROTECT)) && v.marked(base)) { continue; }
            let end = to.min(prefix(v.view_end(), base));
            if end > from {
                unsafe { copy((data + from) as *const u8, (v.viewed(base) + from) as *mut u8,
                    end - from); }
            }
        }
    }
    // A changed run goes to the other views, leaving their own changes in
    // between intact. The first writer in attachment order wins a collision.
    fn write_back(self, slot: usize, base: u64, from: usize, to: usize, data: usize,
        used: usize, index: usize) -> usize {
        let v = self.view(index);
        let source = v.viewed(base);
        let mut valid = used;
        let mut last = 0;
        let mut i = from;
        let end = to.min(prefix(v.view_end(), base));
        while i < end {
            if !differs(source, data, valid, i) { i += 1; continue; }
            if valid < i {
                unsafe { write_bytes((data + valid) as *mut u8, 0, i - valid); }
            }
            let start = i;
            loop {
                unsafe { write((data + i) as *mut u8, read((source + i) as *const u8)); }
                i += 1;
                if i == end || !differs(source, data, valid, i) { break; }
            }
            valid = valid.max(i);
            last = i;
            self.show(slot, base, start, i, data, index);
        }
        last
    }
    fn writer_end(self, slot: usize, base: u64, kind: usize, i: usize) -> usize {
        if kind > SETTLE_ALL && i != kind - SETTLE_ALL { return 0; }
        let v = self.view(i);
        if v.shows(slot, base) && through(v.get(V_PROTECT)) && v.marked(base) {
            prefix(v.view_end(), base)
        } else { 0 }
    }
    fn next_writer(self, slot: usize, base: u64, from: usize, kind: usize, after: usize) -> usize {
        let mut first = 0;
        let mut order = 0;
        for i in 1..=self.head.get(VIEW_HIGH) {
            let rank = self.view(i).get(V_ORDER);
            if rank > after && (first == 0 || rank < order)
                && from < self.writer_end(slot, base, kind, i) {
                first = i;
                order = rank;
            }
        }
        first
    }

    // At each byte the first differing writer propagates its value to all
    // later writers. Their union of differences determines the space needed.
    fn changed_end(self, slot: usize, base: u64, from: usize, to: usize, kind: usize,
        data: usize, used: usize) -> usize {
        let mut last = 0;
        for i in 1..=self.head.get(VIEW_HIGH) {
            let mut end = to.min(self.writer_end(slot, base, kind, i));
            if end <= from.max(last) { continue; }
            let source = self.view(i).viewed(base);
            while end > from.max(last) {
                if differs(source, data, used, end - 1) {
                    last = end;
                    break;
                }
                end -= 1;
            }
            if last == to { break; }
        }
        last
    }

    // Settling a whole sparse file costs only the windows that can write it.
    fn next_window(self, slot: usize, at: u64, end: u64) -> u64 {
        let mut next = end;
        for i in 1..=self.head.get(VIEW_HIGH) {
            let v = self.view(i);
            if v.get(V_SLOT) == slot && through(v.get(V_PROTECT)) && v.view_end() > at {
                next = next.min(at.max(v.get_pair(V_OFFSET)));
            }
        }
        next
    }

    // Check all page loans and all index space before changing even the first
    // page. This also covers a read that has to settle writes from several views.
    fn pages(self, slot: usize, start: u64, end: u64, kind: usize, buffer: usize,
        loans: Room, n: usize, out: Room, ms: u64) -> i32 {
        if start >= end { return 0; }
        let node = self.node(slot);
        let mut available = self.capacity() * INDEX_ROWS - self.head.get(PAGE_COUNT);
        let mut revisions = u32::MAX as usize - self.head.get(REVISION);
        let mut commit = false;
        loop {
            let mut at = start;
            while at < end {
                if kind == SETTLE_ALL {
                    at = self.next_window(slot, at, end);
                    if at == end { break; }
                }
                let base = page_base(at);
                let from = within(at);
                let to = prefix(end, base);
                let count = to - from;
                let i = self.locate_page(slot, base);
                let mut used = self.used(slot, base, i);
                let loan = loans.find_loan(n, base);
                if !commit {
                    let mut change = to;
                    if kind != STORE {
                        // Compare only the intersection, including zero-filled holes.
                        // A read also needs the bytes beyond any shorter dirty view.
                        let mut compare = 0;
                        for j in 1..=self.head.get(VIEW_HIGH) {
                            compare = compare.max(to.min(self.writer_end(slot, base, kind, j)));
                            if compare == to { break; }
                        }
                        let read_to = if kind == FETCH { to } else { compare };
                        let ready = if from < used && from < read_to { read_to.min(used) }
                            else { 0 };
                        let code = loan.require(n, node.get(ID), base, ready, 0, out);
                        if code != 0 { return code; }
                        change = if compare <= from { 0 } else {
                            self.changed_end(slot, base, from, compare, kind,
                                loan.data(n, base), used)
                        };
                    }
                    if change != 0 {
                        if self.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
                        if !self.indexed(i, slot, base) {
                            if available == 0 { return NO_ROOM(); }
                            available -= 1;
                        }
                        if revisions == 0 { return NO_ROOM(); }
                        revisions -= 1;
                        // Flat loans are updated in place. A replacement page
                        // must retain the old bytes outside the written range.
                        let ready = if n & FLAT != 0 { 0 }
                            else if kind != STORE || to < used { used }
                            else { from.min(used) };
                        let room = if n & FLAT != 0 { change } else { change.max(used) };
                        let code = loan.require(n, node.get(ID), base, ready, room, out);
                        if code != 0 { return code; }
                    }
                } else {
                    let data = loan.data(n, base);
                    let guest = buffer.wrapping_add((at - start) as usize);
                    let mut changed = 0;
                    let mut writer = if kind == STORE { 0 }
                        else { self.next_writer(slot, base, from, kind, 0) };
                    while writer != 0 {
                        let v = self.view(writer);
                        let last = self.write_back(slot, base, from, to, data, used, writer);
                        changed = changed.max(last);
                        used = used.max(last);
                        if from == 0 && (to.min(prefix(v.view_end(), base)) == PAGE as usize
                            || (start <= v.get_pair(V_OFFSET) && end >= v.view_end())) {
                            v.mark(base, false);
                        }
                        writer = self.next_writer(slot, base, from, kind, v.get(V_ORDER));
                    }
                    if kind == STORE {
                        if used < from {
                            unsafe { write_bytes((data + used) as *mut u8, 0, from - used); }
                        }
                        unsafe { copy(guest as *const u8, (data + from) as *mut u8, count); }
                        self.show(slot, base, from, to, data, 0);
                        changed = to;
                    } else if kind == FETCH {
                        let resident = count.min(used.saturating_sub(from));
                        if resident != 0 {
                            unsafe { copy((data + from) as *const u8, guest as *mut u8, resident); }
                        }
                        if resident < count {
                            unsafe { write_bytes((guest + resident) as *mut u8, 0,
                                count - resident); }
                        }
                    }
                    if changed != 0 { self.changed(slot, base, changed, ms); }
                }
                at += count as u64;
            }
            if commit { return 0; }
            commit = true;
        }
    }
    fn paged_transfer(self, op: i32, id: usize, number: usize, offset: u64, ms: u64,
        guest: usize, count: usize, loans: Room, n: usize, out: Room) -> i32 {
        let i = self.resolve(id);
        if i < 0 { return i; }
        let alias = self.row(i as usize);
        let open = self.row(alias.get(DESCRIPTION));
        let grant = alias.get(GRANT);
        let writing = op == PAGE_WRITE() || op == WRITE_AT() || op == LEGACY_WRITE();
        let explicit = op == READ_AT() || op == WRITE_AT();
        if writing && grant & 6 == 0 {
            return if op == LEGACY_WRITE() { INVALID_HANDLE() } else { ACCESS_DENIED() };
        }
        if !writing && grant & 1 == 0 { return ACCESS_DENIED(); }
        let slot = open.get(FILE);
        if slot == 0 { return NOT_FOUND(); }
        let node = self.node(slot);
        if node.directory_bit() { return ACCESS_DENIED(); }
        if !self.named_file(slot, number) { return BAD_LAYOUT(); }
        if guest == 0 && count != 0 {
            return if writing { INVALID_USER_BUFFER() } else { NO_ACCESS() };
        }
        let size = node.get_pair(SIZE);
        let at = if writing && grant & 6 == 4 && op != LEGACY_WRITE() { size }
            else if explicit { offset } else { open.get_pair(POSITION_AT) };
        let moved = if writing { count }
            else { size.saturating_sub(at).min(count as u64) as usize };
        let Some(end) = at.checked_add(moved as u64) else { return UNSUPPORTED(); };
        if writing && self.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
        let kind = if writing { STORE } else { FETCH };
        let code = self.pages(slot, at, end, kind, guest, loans, n, out, ms);
        if code != 0 { return code; }
        if writing {
            node.put_pair(SIZE, size.max(end));
            node.put_pair(MS, ms);
        }
        if !explicit || open.get(MODE) == 0 { open.put_pair(POSITION_AT, end); }
        out.put(0, moved);
        if explicit {
            let pending = open.get(MODE) == 2;
            let eof = pending && !writing && count != 0 && moved == 0;
            out.put(1, if eof { 0xc0000011 } else { 0 });
            if pending { return IO_PENDING(); }
        }
        0
    }
}

impl Tree {
    fn map(self, op: i32, id: usize, number: usize, access: usize, offset: u64,
        ms: u64, wanted: usize, at: u64, capacity: usize, ready: usize,
        loans: Room, n: usize, out: Room) -> i32 {
        if at % GRANULE != 0 { return MAPPED_ALIGNMENT(); }
        if id == 0 { return INVALID_HANDLE(); }
        let index = (id - 1) % 4096 + 1;
        if index > self.head.get(SECTION_HIGH) { return INVALID_HANDLE(); }
        let s = self.section(index);
        if s.get(S_TOKEN) != id { return INVALID_HANDLE(); }
        if number != s.get(S_NUMBER) { return BAD_LAYOUT(); }
        if op == CLOSE_MAPPING() { return self.close_mapping(s); }
        let slot = s.get(S_SLOT);
        let protect = protection(access);
        let page = s.get(S_PAGE);
        if (through(protect) && !through(page)) || (protect >= 32 && page < 32) {
            return ACCESS_DENIED();
        }
        if offset % GRANULE != 0 { return MAPPED_ALIGNMENT(); }
        let size = s.get_pair(S_SIZE);
        if offset >= size || wanted as u64 > size - offset { return ACCESS_DENIED(); }
        let length = if wanted == 0 { size - offset } else { wanted as u64 };
        if length > MAX_VIEW as u64 { return UNSUPPORTED(); }
        if at == 0 { return NOT_ENOUGH_MEMORY(); }
        if length > capacity as u64 { return BAD_RANGE(); }
        if length > ready as u64 { return NEED_A(); }
        if self.view_overlap(at, capacity as u64) { return INVALID_ADDRESS(); }
        let mut order = 0;
        let mut vacant = 0;
        let high = self.head.get(VIEW_HIGH);
        for i in 1..=high {
            let v = self.view(i);
            if v.get(V_SLOT) == 0 { vacant = i; }
            else { order = order.max(v.get(V_ORDER)); }
        }
        if vacant == 0 { vacant = high + 1; }
        if vacant > self.capacity() || order == u32::MAX as usize { return NO_ROOM(); }
        let code = self.pages(slot, offset, offset + length, FETCH, at as usize, loans, n, out, ms);
        if code != 0 { return code; }
        let v = self.view(vacant);
        v.put(V_SLOT, slot);
        v.put(V_NUMBER, number);
        v.put_pair(V_ADDRESS, at);
        v.put_pair(V_OFFSET, offset);
        v.put(V_LENGTH, length as usize);
        v.put(V_PROTECT, protect);
        v.put(V_WRITER, through(page) as usize);
        v.put(V_ORDER, order + 1);
        self.head.put(VIEW_HIGH, high.max(vacant));
        out.put_pair(0, at);
        out.put(2, length as usize);
        out.put(3, protect);
        0
    }

    fn view_call(self, op: i32, number: usize, at: u64, count: usize, ms: u64,
        loans: Room, n: usize, out: Room) -> i32 {
        for i in 1..=self.head.get(VIEW_HIGH) {
            let v = self.view(i);
            let slot = v.get(V_SLOT);
            let address = v.get_pair(V_ADDRESS);
            let length = v.get(V_LENGTH);
            if slot == 0 || at < address || at - address >= length as u64 { continue; }
            if op == UNMAP_VIEW() && at != address { return INVALID_ADDRESS(); }
            let start = v.get_pair(V_OFFSET) + (at - address);
            let base = page_base(start);
            let protect = v.get(V_PROTECT);
            if op == VIEW_INFO() {
                out.put(0, v.get(V_NUMBER));
                out.put(1, length);
                out.put_pair(2, v.get_pair(V_OFFSET));
                out.put(4, protect);
                out.put(5, v.marked(base) as usize);
                return 0;
            }
            if v.get(V_NUMBER) != number { return BAD_LAYOUT(); }
            let left = v.view_end() - start;
            if op == DIRTY_VIEW() {
                if !through(protect) && !private_page(protect) { return ACCESS_DENIED(); }
                if count as u64 > left { return BAD_RANGE(); }
                if count != 0 {
                    let mut page = base;
                    while page < start + count as u64 {
                        v.mark(page, true);
                        page += PAGE;
                    }
                }
                return 0;
            }
            if through(protect) {
                let end = start + if count == 0 { left } else { left.min(count as u64) };
                let code = self.pages(slot, start, end, SETTLE_ALL + i, 0, loans, n, out, ms);
                if code != 0 { return code; }
            }
            if op == UNMAP_VIEW() {
                unsafe { write_bytes(v.0 as *mut u32, 0, V_BITS + BIT_WORDS); }
                let mut high = self.head.get(VIEW_HIGH);
                while high != 0 && self.view(high).get(V_SLOT) == 0 { high -= 1; }
                self.head.put(VIEW_HIGH, high);
                if self.node(slot).get(FLAGS) & PENDING != 0 && !self.held(slot) {
                    self.head.put(DEFERRED, 1);
                }
            }
            return 0;
        }
        if op == UNMAP_VIEW() { INVALID_ADDRESS() } else { INVALID_PARAMETER() }
    }

    fn io_locked(self, op: i32, id: usize, number: usize, flags: usize, offset: u64,
        ms: u64, length: usize, a: u64, an: usize, ar: usize, loans: Room, n: usize,
        out: Room) -> i32 {
        if !self.sane() || !self.valid_mappings() { return BAD_LAYOUT(); }
        if (op != MAP_VIEW() && self.view_overlap(a, an as u64))
            || self.view_overlap(loans.0 as u64, n as u64 * LOAN_WORDS() as u64 * 4)
            || self.view_overlap(out.0 as u64, IO_WORDS() as u64 * 4)
            || !self.valid_loans(loans, n, a, an as u64, out.0 as u64) { return BAD_RANGE(); }
        if op <= LEGACY_WRITE() {
            if ar < an { return NEED_A(); }
            let code = self.paged_transfer(op, id, number, offset, ms, a as usize, an,
                loans, n, out);
            if op <= WRITE_AT() && (code == ACCESS_DENIED() || code == INVALID_HANDLE()
                || code == WRITE_PROTECTED() || code == NO_ACCESS() || code == INVALID_USER_BUFFER()
                || code == DISK_FULL() || code == IO_DEVICE()) { out.put(0, 0); }
            return code;
        }
        if op == CREATE_MAPPING() {
            return self.create_mapping(id, number, flags, offset, ms, out);
        }
        if op == MAP_VIEW() || op == CLOSE_MAPPING() {
            return self.map(op, id, number, flags, offset, ms, length, a, an, ar, loans, n, out);
        }
        if op >= DIRTY_VIEW() && op <= VIEW_INFO() {
            return self.view_call(op, number, offset, length, ms, loans, n, out);
        }
        // A dirty page can outlive every handle. Address it by the stable
        // volume number, including when a writer saved it after the last close.
        if number < 64 || number >= self.head.get(NEXT_ID) { return NOT_FOUND(); }
        let mut slot = self.head.get(self.bucket(number));
        let mut left = self.head.get(HIGH);
        while slot != 0 {
            if left == 0 || !self.valid_file(slot) { return BAD_LAYOUT(); }
            if self.node(slot).get(ID) == number { break; }
            left -= 1;
            slot = self.node(slot).get(CHAIN);
        }
        if slot == 0 { return NOT_FOUND(); }
        if !self.named_file(slot, number) { return BAD_LAYOUT(); }
        if op == SETTLE_VIEWS() {
            let size = self.node(slot).get_pair(SIZE);
            let end = if length == 0 { size }
                else { size.min(offset.saturating_add(length as u64)) };
            return self.pages(slot, offset, end, SETTLE_ALL, 0, loans, n, out, ms);
        }
        self.page_info(slot, offset, flags, out)
    }
}

#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn io(
    word: u32, slots: u32, private: u32, ticket: u32, op: i32, id: u32, number: u32,
    flags: u32, off: u32, upper: u32, ms: u32, high: u32, length: u32,
    alo: u32, ahi: u32, an: u32, ar: u32, blo: u32, bhi: u32, bn: u32, br: u32,
    lo: u32, hi: u32, cap: u32, ready: u32,
) -> i32 {
    let t = Tree { head: room(word) };
    let r = room(private);
    if !r.valid() || r.get(0) != VERSION() as usize || r.get(VOLUME) != word as usize
        || r.get(SESSION) != ticket as usize || !t.valid(slots)
        || !t.outside(slots, r.0 as u64, bytes() as u64) { return BAD_LAYOUT(); }
    if op < PAGE_READ() || op > SETTLE_VIEWS() { return UNSUPPORTED(); }
    let a = address(alo, ahi);
    let b = address(blo, bhi);
    let dest = address(lo, hi);
    let offset = address(off, upper);
    let stamp = address(ms, high);
    let transfer = op <= LEGACY_WRITE();
    let mapping = op == MAP_VIEW();
    let flush = op == FLUSH_VIEW() || op == UNMAP_VIEW() || op == SETTLE_VIEWS();
    let page = op == PAGE_INFO() || op == PAGE_SAVED();
    if (!transfer && !mapping && (a != 0 || an != 0))
        || (!transfer && !mapping && !flush && (b != 0 || bn != 0))
        || ((page || op >= DIRTY_VIEW()) && id != 0)
        || (op == VIEW_INFO() && number != 0)
        || (flags != 0 && !mapping && op != CREATE_MAPPING() && op != PAGE_SAVED())
        || (op == PAGE_SAVED() && flags == 0)
        || (length != 0 && !mapping && op != DIRTY_VIEW() && op != FLUSH_VIEW()
            && op != SETTLE_VIEWS())
        || (offset != 0 && ((transfer && op != READ_AT() && op != WRITE_AT())
            || op == CLOSE_MAPPING()))
        || (stamp != 0 && (page || op == CLOSE_MAPPING() || op == VIEW_INFO()
            || op == DIRTY_VIEW())) { return INVALID_PARAMETER(); }
    let bytes_b = bn as u64 * LOAN_WORDS() as u64 * 4;
    let bytes_out = cap as u64 * 4;
    if an > i32::MAX as u32 || ar > an || bn > 4096 || br > bn
        || cap != IO_WORDS() as u32 || ready > cap || b & 3 != 0 || dest & 3 != 0
        || (a != 0 && !t.pin(a, an as u64)) || (bn != 0 && !t.pin(b, bytes_b))
        || !t.pin(dest, bytes_out) || overlaps(a, an as u64, b, bytes_b)
        || overlaps(a, an as u64, dest, bytes_out) || overlaps(b, bytes_b, dest, bytes_out) {
        return BAD_RANGE();
    }
    let workspace = t.workspaces(private, a, an as u64, b, bytes_b, dest, bytes_out);
    if workspace < 0 { return workspace; }
    if br < bn { return NEED_B(); }
    if ready < cap { return NEED_REPLY(); }
    if !t.enter() { return BUSY(); }
    let result = t.io_locked(op, id as usize, number as usize, flags as usize, offset,
        stamp, length as usize, a, an as usize, ar as usize, Room(b as usize),
        bn as usize, Room(dest as usize));
    t.leave();
    result
}
