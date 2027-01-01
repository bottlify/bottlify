/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Counted paths over the run's memory. One engine thread owns the directory state.
//! Only a finished answer leaves the work area, even when it replaces either input.

#![no_std]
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
