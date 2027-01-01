/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Counted paths and shared volumes. Process directories live in the tree, scratch is private.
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
    VERSION = 0x465306, BAD_LAYOUT = -1001, BAD_RANGE = -1002, UNSUPPORTED = -1003,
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
// Separate from the decoder and from the matcher's row. A profile can have
// three UTF-8 bytes per decoded unit and a mark.
const STAGE: usize = WORK + UNITS + 8;
const PROFILE_BYTES: usize = 6 * UNITS + 4;
const ROUTED: usize = STAGE + PROFILE_BYTES / 4;
const REQUEST: usize = ROUTED + UNITS + 8;
const ANSWER: usize = REQUEST + 24;
const PATH_ONE: usize = ANSWER + 24;
const PATH_TWO: usize = PATH_ONE + UNITS / 2;
const DECODE: usize = PATH_TWO + UNITS / 2;
const NEW_PAGES: usize = DECODE + UNITS * 2;
const GUEST_WIDTH: usize = NEW_PAGES + 49 * 7;
const PROCESS: usize = GUEST_WIDTH + 1;
const THREAD_ID: usize = PROCESS + 1;
const PID: usize = THREAD_ID + 1;
const JOIN_TICKET: usize = PID + 1;
const LAST_SESSION: usize = JOIN_TICKET + 1;
const WORDS: usize = LAST_SESSION + 1;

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
    #[inline(always)]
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
    if used > 2 * (GUEST_WIDTH - WORK) { return NO_ROOM(); }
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
    TREE_VERSION = 0x465409, BUSY = -1010, ALREADY_EXISTS = -183, ACCESS_DENIED = -5,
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
const DRIVE: usize = DEFERRED + 1;
const CURRENT_DIR: usize = DRIVE + 1;
const POOL_USED: usize = CURRENT_DIR + 1;
const ALIASES: usize = POOL_USED + 1;
const DISC: usize = ALIASES + 1;
const PIN_COUNT: usize = DISC + 3;
const SEARCH_HIGH: usize = PIN_COUNT + 1;
const PROCESS_COUNT: usize = SEARCH_HIGH + 1;
const PROCESSES: usize = PROCESS_COUNT + 1;
const PROC_KEY: usize = 0;
const PROC_WIDTH: usize = 1;
const PROC_DIR: usize = 2;
const PROC_OEM: usize = 3;
const PROC_TEMP: usize = 4;
const PROC_WORDS: usize = 5;
const DRIVE_TABLE: usize = PROCESSES + (ATTACHMENTS + 1) * PROC_WORDS;
const VOLUME_OWNERS: usize = DRIVE_TABLE + CATALOG;
// ProcessDirectory keeps 1024 pages of 16 IDs for the run. Allow a separate initial machine.
const BIRTHS: usize = VOLUME_OWNERS + 32;
const PID_LIMIT: usize = 1024 * 16 + 1;
const VIEW_SERIAL: usize = BIRTHS + 1 + PID_LIMIT;
const PIN_SERIAL: usize = VIEW_SERIAL + 1;
const MOUNT_SERIAL: usize = PIN_SERIAL + 1;
const CATALOG_REV: usize = MOUNT_SERIAL + 1;
const COPY_SERIAL: usize = CATALOG_REV + 1;
const STREAM: usize = COPY_SERIAL + 1;
const HEADER: usize = STREAM + STREAM_WORDS;
const SLOT_BITS: usize = 9;
const SLOT_MASK: usize = (1 << SLOT_BITS) - 1;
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
const BODY: usize = NAME + 128;
const SIBLING: usize = BODY + 1;
const TAG: usize = SIBLING + 1;
const POINT: usize = TAG + 1;
const SOURCE: usize = POINT + 1;
const STORE_NAME: usize = SOURCE + 1;
const SHORT_LEN: usize = STORE_NAME + 1;
const SHORT_NAME: usize = SHORT_LEN + 1;
const DISC_ENTRY: usize = SHORT_NAME + 6;
const WRITTEN: usize = DISC_ENTRY + 1;
const STRIDE: usize = WRITTEN + 1;
const BASE_POOL: usize = 4096;
const PER_SLOT: usize = 64;
const DIR: usize = 1;
const HIDDEN: usize = 2;
const MARKED: usize = 4;
const PENDING: usize = 8;
const SETTABLE: usize = 0x31a7;
const DOS_EPOCH: u64 = 315532800000;
const FILETIME_EPOCH: u64 = 116444736000000000;

#[no_mangle]
pub extern "C" fn tree_bytes(slots: u32) -> i32 {
    let n = (HEADER + BASE_POOL) as u64 + slots as u64 * (STRIDE + 2 + PER_SLOT) as u64
        + handle_capacity(slots) as u64 * ROW as u64
        + page_budget(slots) * (INDEX_WORDS + 10) as u64;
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
    fn attributes(self, sealed: bool, name: Room) -> usize {
        let flags = self.get(FLAGS);
        let kind = (flags & DIR) * 16 | (name.get(FLAGS) & HIDDEN) | sealed as usize
            | ((self.get(TAG) != 0) as usize * 1024);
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
    fn bucket(self, id: usize) -> usize {
        // Admission already rejects a zero slot count. Keep the divisor nonzero
        // locally too, so a separate load cannot introduce a wasm panic path.
        HEADER + id % self.head.get(SLOTS).max(1)
    }
    fn numbered(self, id: usize) -> usize {
        let mut slot = self.head.get(self.bucket(id));
        let mut budget = self.head.get(HIGH);
        while slot != 0 {
            if budget == 0 || !self.valid_file(slot) { return BAD_LAYOUT() as usize; }
            budget -= 1;
            if self.node(slot).get(ID) == id { break; }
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
        let slot = self.owner(slot);
        let old = self.node(slot).get(ID);
        if old != 0 { return old as i32; }
        let id = self.head.get(NEXT_ID);
        if id > i32::MAX as usize { return NO_ROOM(); }
        self.number(slot, id);
        self.head.put(NEXT_ID, id + 1);
        id as i32
    }
    fn release(self, r: Room, slot: usize) {
        if self.head.get(CURRENT_DIR) == (slot | FLAT) { self.head.put(CURRENT_DIR, 0); }
        let n = self.node(slot);
        if n.get(SHORT_LEN) != 0 { self.head.put(ALIASES, self.head.get(ALIASES) - 1); }
        if self.drop_name(r, slot) { return; }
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
        self.recycle(slot);
    }
    fn recycle(self, slot: usize) {
        for i in 1..=self.head.get(PROCESS_COUNT) {
            let p = self.process(i);
            if p.get(PROC_DIR) == (slot | FLAT) { p.put(PROC_DIR, FLAT); }
        }
        let node = self.node(slot);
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
    t.head.put(POOL_USED, 1);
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
    if t.head.get(STREAM) != 0 || t.head.get(VIEW_HIGH) != 0 || t.head.get(SECTION_HIGH) != 0
        || t.head.get(PIN_COUNT) != 0 || t.head.get(SEARCH_HIGH) != 0 { return BUSY(); }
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
    r.put(JOIN_TICKET, ticket as usize);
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
        let mut up = 0;
        while at != 0 {
            if !self.valid_file(at) { return usize::MAX; }
            let n = self.node(at);
            if n.get(PARENT) != parent || n.get(UP) != up { return usize::MAX; }
            up = at;
            for edge in LEFT..=RIGHT {
                let item = n.get(edge);
                if item != 0 && (!self.valid_file(item) || self.parent(item) != parent
                    || self.node(item).get(UP) != at || priority(item) <= priority(at)) {
                    return usize::MAX;
                }
            }
            let d = compare(r, name, n.name());
            if d == 0 { break; }
            at = n.get(if d < 0 { LEFT } else { RIGHT });
        }
        if at == 0 && self.head.get(ALIASES) != 0 && name.n <= 12 {
            if !self.valid_children(parent) { return usize::MAX; }
            let mut item = self.first(self.node(parent).get(CHILD));
            while item != 0 {
                let short = self.node(item).short_name();
                if short.n != 0 && compare(r, name, short) == 0 { return item; }
                item = self.next(item);
            }
        }
        at
    }
    fn find(self, r: Room, path: Text) -> i32 {
        self.walk_path(r, path, false)
    }
    fn container(self, r: Room, path: Text) -> i32 {
        if path.n == 0 { return INVALID_PATH(); }
        let parent = self.walk_path(r, path.take(path.cut(false).saturating_sub(1)), true);
        if parent == BAD_LAYOUT() { return parent; }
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
        if !self.fits_name(parent, name.n) { return INVALID_PATH(); }
        let existing = self.child(r, parent, name);
        if existing == usize::MAX { return BAD_LAYOUT(); }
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
    fn remove(self, r: Room, slot: usize, directory: bool) -> i32 {
        let n = self.node(slot);
        if directory && !n.directory_bit() { return NOT_A_DIRECTORY(); }
        if !directory && n.directory_bit() { return IS_A_DIRECTORY(); }
        if slot == ROOT || (!directory && self.data_node(slot).get(ATTR) & 1 != 0) {
            return ACCESS_DENIED();
        }
        if self.current_hold(slot) { return SHARING_VIOLATION(); }
        if n.get(CHILD) != 0 { return DIRECTORY_NOT_EMPTY(); }
        if !self.can_release(slot) { return BAD_LAYOUT(); }
        if self.mapped_as(slot) != 0 { return ACCESS_DENIED(); }
        if self.denies_delete(slot) { return SHARING_VIOLATION(); }
        if n.get(FLAGS) & PENDING != 0 { return UNSUPPORTED(); }
        if self.held(slot) {
            if self.path_length(slot) > KEY_UNITS { return UNSUPPORTED(); }
            self.detach_names(slot);
        }
        self.unlink(slot);
        self.release(r, slot);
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
    fn rename(self, r: Room, slot: usize, to: Text, replace: bool, held: bool,
        ignore_readonly: bool) -> i32 {
        if self.copy_hold(slot) { return SHARING_VIOLATION(); }
        if slot == ROOT { return ACCESS_DENIED(); }
        let into = self.container(r, to);
        if into < 0 { return into; }
        let parent = into as usize;
        let name = to.after(to.cut(false));
        if !self.fits_name(parent, name.n) { return INVALID_PATH(); }
        let found = self.child(r, parent, name);
        if found == usize::MAX { return BAD_LAYOUT(); }
        let n = self.node(slot);
        if found == slot {
            let old = n.name();
            let mut i = 0;
            if compare(r, old, name) != 0 { return ALREADY_EXISTS(); }
            while i < name.n && name.unit(i) == old.unit(i) { i += 1; }
            if i == name.n { return 0; }
        } else if found != 0 && !replace {
            return ALREADY_EXISTS();
        }
        if !held && self.denies_delete(slot) {
            return if found == slot { ACCESS_DENIED() } else { SHARING_VIOLATION() };
        }
        if n.get(FLAGS) & PENDING != 0 { return UNSUPPORTED(); }
        if self.current_hold(slot) { return SHARING_VIOLATION(); }
        if found != 0 && found != slot {
            let old = self.node(found);
            if !self.can_release(found) { return BAD_LAYOUT(); }
            if n.directory_bit() || old.directory_bit()
                || (!ignore_readonly && self.data_node(found).get(ATTR) & 1 != 0)
                || self.owner(slot) == self.owner(found)
                || self.held(found) {
                return ACCESS_DENIED();
            }
        }
        let alias = n.get(BODY) != 0 && found != slot;
        if alias && self.links(slot) == 0 { return BAD_LAYOUT(); }
        if n.directory_bit() {
            let mut up = parent;
            while up != 0 {
                if up == slot { return SHARING_VIOLATION(); }
                up = self.parent(up);
            }
            let refusal = self.move_refusal(slot);
            if refusal != 0 { return refusal; }
            let length = self.path_length(parent) + (parent != ROOT) as usize + name.n;
            if !self.walk_move(slot, length, false) { return INVALID_PATH(); }
            self.walk_move(slot, length, true);
        }
        if found != 0 && found != slot {
            self.unlink(found);
            self.release(r, found);
        }
        self.unlink(slot);
        if n.get(SHORT_LEN) != 0 {
            self.head.put(ALIASES, self.head.get(ALIASES) - 1);
            n.put(SHORT_LEN, 0);
        }
        // A renamed link becomes the newest name. The oldest survivor inherits the body.
        if alias && n.get(SIBLING) != 0 {
            let mut prev = self.owner(slot);
            while self.node(prev).get(SIBLING) != slot {
                prev = self.node(prev).get(SIBLING);
            }
            let mut end = n.get(SIBLING);
            self.node(prev).put(SIBLING, end);
            while self.node(end).get(SIBLING) != 0 {
                end = self.node(end).get(SIBLING);
            }
            self.node(end).put(SIBLING, slot);
            n.put(SIBLING, 0);
        }
        if found != slot && !n.directory_bit() { n.put(FLAGS, n.get(FLAGS) & !HIDDEN); }
        n.put(STORE_NAME, 0);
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
        let n = self.data_node(slot);
        let ms = n.get_pair(MS);
        let ticks = ms.wrapping_mul(10000).wrapping_add(FILETIME_EPOCH);
        out.put(ENTRY_ATTRIBUTES() as usize,
            n.attributes(self.head.get(SEALED) != 0, self.node(slot)));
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
            let name = self.store_name(slot);
            end -= name.n;
            name.send(path, end);
            slot = self.parent(slot);
            if slot != ROOT { end -= 1; path.set(end, BS); }
        }
    }
    fn records(self, r: Room, slot: usize, list: bool, mask: Text, out: Room, cap: usize) -> i32 {
        if list && !self.node(slot).directory_bit() { return NOT_A_DIRECTORY(); }
        if list && !self.valid_children(slot) { return BAD_LAYOUT(); }
        let exact = mask.n != 0 && !mask.pattern() && mask.last() != DOT;
        let first = if !list { slot } else if exact { self.child(r, slot, mask) }
            else { self.first(self.node(slot).get(CHILD)) };
        if first == usize::MAX { return BAD_LAYOUT(); }
        let row = r.area(WORK);
        let mut writing = false;
        loop {
            let mut at = first;
            let mut words = 0;
            while at != 0 {
                let name = self.node(at).name();
                let short = self.node(at).short_name();
                if exact || mask.n == 0 || search(r, mask, name, row, false) != 0
                    || (short.n != 0 && search(r, mask, short, row, false) != 0) {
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
            if self.head.get(STREAM) != 0 { return BUSY(); }
            self.head.put(SEALED, 1);
            return 0;
        }
        if op >= CREATE_FILE() && self.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
        if op == CREATE_FILE() || op == CREATE_DIR() || op == INDEX_FILE() || op == INDEX_DIR() {
            return self.create(r, a, op, arg, ms, size).min(1);
        }
        let found = if op == PATH_OF_ID() { self.numbered(arg) as i32 }
            else { self.walk_path(r, a, op == LIST()) };
        if found == 0 { return NOT_FOUND(); }
        if found < 0 { return found; }
        let slot = found as usize;
        if op == FILE_ID() { return self.file_id(slot); }
        if op <= PATH_OF_ID() { return self.records(r, slot, op == LIST(), b, out, cap); }
        if op == RENAME() || op == REPLACE_FILE() {
            return self.rename(r, slot, b, op == REPLACE_FILE(), false, false);
        }
        if op == REMOVE_FILE() || op == REMOVE_DIR() {
            return self.remove(r, slot, op == REMOVE_DIR());
        }
        if op == SET_MODIFIED() {
            self.data_node(slot).put_pair(MS, ms);
        } else {
            self.data_node(slot).set_attrs(arg & SETTABLE, op == SET_ATTR());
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
        || ticket > i32::MAX as u32 || r.get(SESSION) != ticket as usize || !t.valid(slots)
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
const NATIVE_FILE: usize = MODE + 1;
const SEARCH_ID: usize = NATIVE_FILE + 1;
const SEARCH_AT: usize = SEARCH_ID + 1;
const SEARCH_SIZE: usize = SEARCH_AT + 2;
const SEARCH_NEXT: usize = SEARCH_SIZE + 1;
const SEARCH_TOKEN: usize = SEARCH_NEXT + 1;
const LISTING: usize = SEARCH_TOKEN + 1;
const LIST_WORDS: usize = LISTING + 1;
const NT_LIST: usize = LIST_WORDS + 1;
const NT_WORDS: usize = NT_LIST + 1;
const FILE_PROCESS: usize = NT_WORDS + 1;
const SEARCH_PROCESS: usize = FILE_PROCESS + 1;
const NATIVE_MODE: usize = SEARCH_PROCESS + 1;
const POSIX: usize = NATIVE_MODE + 1;
const PORT_ID: usize = POSIX + 1;
const PORT_KEY: usize = PORT_ID + 1;
const NOTIFY_MODE: usize = PORT_KEY + 2;
const IO_SERIAL: usize = NOTIFY_MODE + 1;
const IO_THREAD: usize = IO_SERIAL + 1;
const IO_KIND: usize = IO_THREAD + 1;
const IO_BLOCK: usize = IO_KIND + 1;
const REQUEST_WORDS: usize = IO_BLOCK + 2 - IO_SERIAL;
const REQUEST_SLOTS: usize = 8;
const IO_LAST: usize = IO_SERIAL + REQUEST_SLOTS * REQUEST_WORDS;
const SECTION: usize = IO_LAST + 1;
const VIEW: usize = SECTION + 11;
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
        let current = self.head.get(CURRENT_DIR) & !FLAT;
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
            && current <= high && self.head.get(ALIASES) <= high
            && (self.head.get(DRIVE) == 0 || (65..=90).contains(&self.head.get(DRIVE)))
            && self.head.get(POOL_USED) > 0 && self.head.get(POOL_USED) <= self.pool_limit()
            && self.head.get(PAGE_COUNT) <= self.page_capacity()
            && self.head.get(PIN_COUNT) <= self.page_capacity()
            && self.head.get(SEARCH_HIGH) <= self.capacity()
            && self.head.get(LOCK_HIGH) <= self.capacity() && self.head.get(SEALED) <= 1
            && (profile == CASE_PROBE() || profile == PROBE_UPPER_18)
            && self.valid_file(ROOT) && self.node(ROOT).directory_bit() && self.parent(ROOT) == 0
            && (current == 0 || (self.valid_file(current) && self.node(current).directory_bit()))
            && self.node(ROOT).get(CHILD) <= high && self.valid_processes()
            && self.valid_pages() && self.valid_pins() && self.valid_stream()
    }
    fn valid_file(self, slot: usize) -> bool {
        if !self.valid_node(slot) { return false; }
        let body = self.node(slot).get(BODY);
        body == 0 || (self.valid_node(body) && !self.node(body).directory_bit())
    }
    fn valid_node(self, slot: usize) -> bool {
        if slot == 0 || slot > self.head.get(HIGH) { return false; }
        let n = self.node(slot);
        ((slot == ROOT && n.get(LENGTH) == 0 && n.get(ID) == 5 && n.get(POINT) == 0)
            || (slot != ROOT && (1..=MAX_NAME).contains(&n.get(LENGTH))
            && n.get(PARENT) > 0 && n.get(PARENT) <= self.head.get(HIGH)))
            && n.get_pair(STORED) <= n.get_pair(SIZE) && n.get(SHORT_LEN) <= 12
            && (n.get(SHORT_LEN) == 0 || self.head.get(ALIASES) > 0)
            && n.get(CHILD) <= self.head.get(HIGH) && (n.get(CHILD) == 0 || n.directory_bit())
            && n.get(CHAIN) <= self.head.get(HIGH) && n.get(CHAIN) != slot
            && n.get(BODY) <= self.head.get(HIGH) && n.get(SIBLING) <= self.head.get(HIGH)
            && (n.get(BODY) == 0 || (n.get(BODY) != slot && !n.directory_bit() && n.get(ID) == 0
                && self.node(n.get(BODY)).get(BODY) == 0
                && self.node(n.get(BODY)).get(LENGTH) != 0))
            && n.get(WRITTEN) <= 1 && self.valid_detail(n)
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
            || open.get(POSIX) > 1 || open.get(NATIVE_MODE) & !62 != 0
            || !self.valid_io(alias)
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
        item.put(NATIVE_FILE, 0);
        item.clear_io();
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
        if self.copy_hold(slot) { return true; }
        if self.mapped_as(slot) != 0 { return true; }
        for i in 1..=self.head.get(OPEN_HIGH) {
            let item = self.row(i);
            if item.get(REFS) != 0 && item.get(FILE) == slot { return true; }
        }
        false
    }
    fn denies_delete(self, slot: usize) -> bool {
        if self.copy_hold(slot) { return true; }
        for i in 1..=self.head.get(OPEN_HIGH) {
            let item = self.row(i);
            if item.get(REFS) != 0 && item.get(FILE) == slot && item.get(INTENT) != 0
                && item.get(SHARE) & 4 == 0 { return true; }
        }
        false
    }
    fn move_refusal(self, parent: usize) -> i32 {
        if self.head.get(STREAM) != 0 {
            for i in SRC_SLOT..=DST_SLOT {
                let mut at = self.stream().get(i);
                let mut left = self.head.get(HIGH);
                while at != 0 {
                    if left == 0 || !self.valid_file(at) { return BAD_LAYOUT(); }
                    if at == parent { return SHARING_VIOLATION(); }
                    left -= 1;
                    at = self.parent(at);
                }
            }
        }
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
        if slot != 0 && self.copy_hold(slot) {
            let s = self.stream();
            if self.owner(slot) == s.get(SRC_SLOT) && share & 1 == 0 { return true; }
            if self.owner(slot) == s.get(DST_SLOT)
                && (intent & 4 != 0 || (2 | s.get(CAN_DELETE) * 4) & !share != 0) {
                return true;
            }
        }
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
        flags: usize, ms: u64, out: Room, asynchronous: bool, native: usize) -> i32 {
        if !(CREATE_NEW..=TRUNCATE).contains(&disposition) { return INVALID_PARAMETER(); }
        let extra = if asynchronous { 0x60000000 } else { 0 };
        if flags & !(SETTABLE | DELETE_ON_CLOSE | BACKUP | 0x10 | extra | OPEN_POINT) != 0 {
            return UNSUPPORTED();
        }
        let sealed = self.head.get(SEALED) != 0;
        let mut path = path;
        let mut found = self.find(r, path);
        if flags & OPEN_POINT == 0 {
            for hop in 0..=31 {
                if found <= 0 { break; }
                let item = self.data_node(found as usize);
                let tag = item.get(TAG);
                if tag == 0 { break; }
                if tag != LINK_TAG && tag != MOUNT_TAG { return -1920; }
                let point = self.detail(item.get(POINT));
                if point.get(2) == 0 || point.get(0) == 0 { return NOT_FOUND(); }
                if hop == 31 { return -1921; }
                path = point.target_text();
                found = self.find(r, path);
                if tag == LINK_TAG && found > 0 && !self.node(found as usize).directory_bit()
                    && point.directory_target() { return INVALID_NAME(); }
            }
        }
        if found == BAD_LAYOUT() { return found; }
        let exists = found > 0;
        let slot = found.max(0) as usize;
        if exists && !self.valid_file(slot) { return BAD_LAYOUT(); }
        let dir = exists && self.node(slot).directory_bit();
        let readonly = exists && !dir && self.data_node(slot).get(ATTR) & 1 != 0;
        let mut rights = desired;
        if rights & MAXIMUM != 0 {
            rights = (rights & !MAXIMUM) | if sealed || readonly { ALL_RIGHTS & !6 }
                else { GENERIC_ALL };
        }
        let deleting = flags & DELETE_ON_CLOSE != 0;
        let access = rights | if deleting { DELETE } else { 0 };
        let grant = mapped(access | if native == 0 { 0x100080 } else { 0 });
        let write_data = grant & 6 != 0;
        let empty = disposition == CREATE_ALWAYS || disposition == TRUNCATE;
        if disposition == TRUNCATE && native == 0 && rights & GENERIC_WRITE == 0 {
            return INVALID_PARAMETER();
        }
        if sealed && (write_data || deleting) { return WRITE_PROTECTED(); }
        if exists && self.node(slot).get(FLAGS) & PENDING != 0 { return ACCESS_DENIED(); }
        if dir && (flags & BACKUP == 0 || empty) { return ACCESS_DENIED(); }
        if exists && disposition == CREATE_NEW { return FILE_EXISTS(); }
        if !exists && (disposition == OPEN_EXISTING || disposition == TRUNCATE) {
            return if found == NOT_FOUND() { NOT_FOUND() } else { PATH_NOT_FOUND() };
        }
        if exists && empty && self.mapped_as(slot) != 0 { return USER_MAPPED_FILE(); }
        if readonly && (write_data || (empty && native != SUPERSEDE) || deleting) {
            return ACCESS_DENIED();
        }
        // holdFolder uses mappedAccess ?? 0 for the unrestricted directory case.
        let terms = if dir && mapped(access) == ALL_RIGHTS { 0 } else { grant };
        let intent = (terms & 0x21 != 0) as usize | ((terms & 6 != 0) as usize * 2)
            | ((terms & DELETE != 0) as usize * 4);
        if self.conflicts(r, path, slot, intent, share) { return SHARING_VIOLATION(); }
        if deleting && self.copy_hold(slot) { return BUSY(); }
        if sealed && (!exists || empty) { return WRITE_PROTECTED(); }
        if !exists && found != NOT_FOUND() { return PATH_NOT_FOUND(); }
        let i = self.vacant(TOKEN);
        let d = self.vacant(REFS);
        if i == 0 || d == 0 { return NO_ROOM(); }

        // All refusals precede publication, including the tree's last available slot.
        let target = if !exists {
            let kind = if native == MAKE_DIRECTORY { CREATE_DIR() } else { CREATE_FILE() };
            let made = self.create(r, path, kind, flags, ms, 0);
            if made < 0 { return made; }
            made as usize
        } else {
            if empty {
                if self.copy_hold(slot) { return BUSY(); }
                self.cut_pages(self.owner(slot), 0);
                let node = self.data_node(slot);
                node.put_pair(SIZE, 0);
                node.put_pair(STORED, 0);
                node.put_pair(MS, ms);
                if disposition == CREATE_ALWAYS || native != 0 {
                    let bits = flags & SETTABLE & !128;
                    node.set_attrs(if bits == 0 { 0 } else { bits | 32 }, bits != 0);
                }
            }
            slot
        };
        let open = self.row(d);
        open.put(FILE, target);
        open.put(POSIX, 0);
        open.put(NATIVE_MODE, if asynchronous { 0 } else { 32 });
        open.put(LISTING, 0);
        open.put(LIST_WORDS, 0);
        open.put(NT_LIST, 0);
        open.put(NT_WORDS, 0);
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
        let unlink = slot != 0 && open.get(POSIX) != 0 && open.get(REFS) == 1;
        if unlink {
            if !self.can_release(slot) { return BAD_LAYOUT(); }
            if slot == ROOT || self.current_hold(slot) || self.node(slot).get(CHILD) != 0
                || self.mapped_as(slot) != 0 || self.path_length(slot) > KEY_UNITS
                || open.get(ON_CLOSE) != 0 || self.node(slot).get(FLAGS) & PENDING != 0 {
                return UNSUPPORTED();
            }
        }
        if slot != 0 && (open.get(ON_CLOSE) != 0 || self.node(slot).get(FLAGS) & PENDING != 0)
            && !self.can_release(slot) { return BAD_LAYOUT(); }
        let id = alias.get(TOKEN);
        for i in 1..=self.head.get(LOCK_HIGH) {
            let lock = self.row(i);
            if lock.get(OWNER) == id && self.same_key(r, open, lock) { lock.put(OWNER, 0); }
        }
        alias.put(TOKEN, 0);
        alias.put(NATIVE_FILE, 0);
        alias.clear_io();
        let refs = open.get(REFS) - 1;
        open.put(REFS, refs);
        if refs != 0 { return 0; }
        if unlink {
            self.detach_names(slot);
            self.unlink(slot);
            self.release(r, slot);
        } else if slot != 0 {
            let node = self.node(slot);
            if open.get(ON_CLOSE) != 0 { node.put(FLAGS, node.get(FLAGS) | PENDING); }
            self.finish_close(r, slot);
        }
        self.finish_deferred(r);
        0
    }

    fn finish_close(self, r: Room, slot: usize) {
        let node = self.node(slot);
        if node.get(FLAGS) & PENDING != 0 && !self.held(slot) {
            node.put(FLAGS, node.get(FLAGS) & !PENDING);
            // CloseHandle succeeds even when the final removal cannot take place.
            if slot != ROOT && node.get(CHILD) == 0 && self.head.get(SEALED) == 0
                && !self.current_hold(slot) {
                self.unlink(slot);
                self.release(r, slot);
            }
        }
    }

    // The pending-name walk belongs to CloseHandle. An unmap releases a
    // volume node directly, so the next final handle close does the walk.
    fn finish_deferred(self, r: Room) {
        if self.head.get(DEFERRED) == 0 { return; }
        self.head.put(DEFERRED, 0);
        for slot in 2..=self.head.get(HIGH) {
            let node = self.node(slot);
            if node.get(LENGTH) != 0 && node.get(FLAGS) & PENDING != 0 {
                self.finish_close(r, slot);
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
    fn resize_file(self, slot: usize, grant: usize, position: u64, ms: u64) -> i32 {
        let slot = self.owner(slot);
        if self.copy_hold(slot) { return BUSY(); }
        let node = self.node(slot);
        if grant & 6 == 0 || node.directory_bit() { return ACCESS_DENIED(); }
        if self.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
        if position < node.get_pair(SIZE) {
            if self.mapped_as(slot) != 0 { return USER_MAPPED_FILE(); }
            if within(position) != 0 && self.head.get(REVISION) == u32::MAX as usize {
                return NO_ROOM();
            }
            self.cut_pages(slot, position);
        }
        node.put(WRITTEN, 1);
        node.put_pair(SIZE, position);
        node.put_pair(STORED, position.min(node.get_pair(STORED)));
        node.put_pair(MS, ms);
        0
    }
    fn handle(self, r: Room, op: i32, id: usize, first: u64, second: u64,
        path: Text, flags: Text, out: Room) -> i32 {
        if op == OPEN_FILE() || op == OPEN_ASYNC() {
            let attributes = flags.at(0) as usize | ((flags.at(1) as usize) << 16);
            return self.open_file(r, path, id, second as u32 as usize, (second >> 32) as usize,
                attributes, first, out, op == OPEN_ASYNC(), 0);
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
        let size = if slot == 0 { 0 } else { self.data_node(slot).get_pair(SIZE) };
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
        if op == SET_END() { return self.resize_file(slot, grant, position, first); }
        if grant & DELETE == 0 { return ACCESS_DENIED(); }
        if op == MOVE_HELD() {
            if self.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
            return self.rename(r, slot, path, second != 0, true, false);
        }
        if op != DELETE_PENDING() { return UNSUPPORTED(); }
        if self.copy_hold(slot) { return BUSY(); }
        if second != 0 {
            if self.mapped_as(slot) != 0 { return ACCESS_DENIED(); }
            if self.head.get(SEALED) != 0 || self.current_hold(slot)
                || (!node.directory_bit() && self.data_node(slot).get(ATTR) & 1 != 0) {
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
        let slot = self.owner(slot);
        let node = self.node(slot);
        if node.directory_bit() { return ACCESS_DENIED(); }
        if number == 0 || node.get(ID) != number { return BAD_LAYOUT(); }
        if self.has_pins(number) || writing && self.copy_hold(slot) { return BUSY(); }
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
            node.put(WRITTEN, 1);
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
fn page_budget(slots: u32) -> u64 {
    (handle_capacity(slots) as u64 * INDEX_ROWS as u64).max(slots as u64 * 2)
}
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
    fn page_capacity(self) -> usize { page_budget(self.head.get(SLOTS) as u32) as usize }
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
        self.node(slot).put(WRITTEN, 1);
        if self.head.get(PIN_COUNT) != 0 {
            let id = self.node(slot).get(ID);
            for j in self.pin_start(id)..self.pin_start(id + 1) {
                let loan = self.pinned(j);
                loan.put(L_READY, loan.get(L_READY).min(prefix(size, loan.get_pair(L_AT))));
            }
        }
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
        self.node(slot).put(WRITTEN, 1);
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
        let id = node.get(ID);
        if self.head.get(PIN_COUNT) != 0 {
            let first = self.pin_start(id);
            let target = self.pinned(first).find_loan(self.pin_length(id, first), base);
            if target.0 != 0 { target.put(L_READY, used); }
        }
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
const S_RIGHTS: usize = 7;
const S_NATIVE: usize = 8;
const S_NAME: usize = 9;
const S_PROCESS: usize = 10;
const V_SLOT: usize = 0;
const V_NUMBER: usize = 1;
const V_ADDRESS: usize = 2;
const V_OFFSET: usize = 4;
const V_LENGTH: usize = 6;
const V_PROTECT: usize = 7;
const V_WRITER: usize = 8;
const V_ORDER: usize = 9;
const V_GUEST: usize = 10;
const V_PROCESS: usize = 12;
const V_BITS: usize = 13;
const BIT_WORDS: usize = 128;
const MAX_VIEW: usize = BIT_WORDS * 32 * PAGE as usize;
fn view_grant(n: u64) -> u64 {
    n + n.saturating_sub(MAX_VIEW as u64).div_ceil(PAGE * 32) * 4
}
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
    fn same_backing(self, slot: usize, at: u64, length: u64, offset: u64, protect: usize) -> bool {
        self.get(V_PROCESS) != 0 && self.get(V_SLOT) == slot && self.get_pair(V_ADDRESS) == at
            && self.get_pair(V_OFFSET) == offset && self.get(V_LENGTH) as u64 == length
            && length <= MAX_VIEW as u64 && self.get(V_PROTECT) == protect
            && (through(protect) || matches!(protect, 2 | 32))
    }
    fn shows(self, slot: usize, base: u64) -> bool {
        self.get(V_SLOT) == slot && self.get_pair(V_OFFSET) <= base && base < self.view_end()
    }
    fn viewed(self, base: u64) -> usize {
        (self.get_pair(V_ADDRESS) + (base - self.get_pair(V_OFFSET))) as usize
    }
    fn marked(self, base: u64) -> bool {
        let i = ((base - self.get_pair(V_OFFSET)) / PAGE) as usize;
        long_at(self.watch(i / 32)) & (1 << (i % 32)) != 0
    }
    fn watch(self, word: usize) -> usize {
        if word < BIT_WORDS { self.0 + 4 * (V_BITS + word) }
        else { self.ptr(V_ADDRESS) + self.get(V_LENGTH) + 4 * (word - BIT_WORDS) }
    }
    fn mark(self, base: u64, set: bool) {
        let i = ((base - self.get_pair(V_OFFSET)) / PAGE) as usize;
        let word = self.watch(i / 32);
        let mask = 1 << (i % 32);
        let bits = long_at(word);
        put_long(word, if set { bits | mask } else { bits & !mask });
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
        if self.reserved(at, len) { return true; }
        for i in 1..=self.head.get(VIEW_HIGH) {
            let v = self.view(i);
            if v.get(V_SLOT) != 0 && overlaps(at, len, v.get_pair(V_ADDRESS),
                view_grant(v.get(V_LENGTH) as u64)) { return true; }
        }
        false
    }
    fn valid_mappings(self) -> bool {
        for i in 1..=self.head.get(SECTION_HIGH) {
            let s = self.section(i);
            let token = s.get(S_TOKEN);
            if token == 0 { continue; }
            if !self.active_process(s.get(S_PROCESS))
                || token > i32::MAX as usize || (token - 1) % 4096 + 1 != i
                || s.get(S_GENERATION) != ((token - 1) >> 12) + 1
                || !self.named_file(s.get(S_SLOT), s.get(S_NUMBER))
                || s.get(S_RIGHTS) & !0x1f003f != 0 || !self.valid_section_name(s)
                || !section_page(s.get(S_PAGE)) || s.get_pair(S_SIZE) == 0
                || s.get_pair(S_SIZE) > MAX_FILE { return false; }
        }
        for i in 1..=self.head.get(VIEW_HIGH) {
            let v = self.view(i);
            let slot = v.get(V_SLOT);
            if slot == 0 { continue; }
            let at = v.get_pair(V_ADDRESS);
            let guest = v.get_pair(V_GUEST);
            let n = v.get(V_LENGTH);
            let offset = v.get_pair(V_OFFSET);
            let protect = v.get(V_PROTECT);
            let owner = v.get(V_PROCESS);
            if !self.active_process(owner)
                || (owner != 0
                    && !guest_range(self.process(owner).get(PROC_WIDTH), guest, n as u64))
                || !self.named_file(slot, v.get(V_NUMBER)) || guest == 0 || guest % GRANULE != 0
                || guest.checked_add(n as u64).is_none()
                || n == 0 || view_grant(n as u64) > i32::MAX as u64 || offset % GRANULE != 0
                || offset > MAX_FILE - n as u64 || !self.pin(at, view_grant(n as u64))
                || self.reserved(at, view_grant(n as u64))
                || (protect != 1 && !section_page(protect))
                || v.get(V_WRITER) > 1 || (through(protect) && v.get(V_WRITER) == 0)
                || (through(protect) && v.view_end() > self.node(slot).get_pair(SIZE))
                || v.get(V_ORDER) == 0 || v.get(V_ORDER) > self.head.get(VIEW_SERIAL) {
                return false;
            }
            for j in 1..i {
                let other = self.view(j);
                if other.get(V_SLOT) != 0 && (other.get(V_ORDER) == v.get(V_ORDER)
                    || (other.get(V_PROCESS) == v.get(V_PROCESS)
                        && overlaps(guest, n as u64, other.get_pair(V_GUEST),
                        other.get(V_LENGTH) as u64))
                    || (overlaps(at, view_grant(n as u64), other.get_pair(V_ADDRESS),
                        view_grant(other.get(V_LENGTH) as u64))
                        && (v.get(V_PROCESS) == 0
                            || !other.same_backing(slot, at, n as u64, offset, protect)))) {
                    return false;
                }
            }
        }
        true
    }
    fn mapped_as(self, slot: usize) -> usize {
        let slot = self.owner(slot);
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
        let slot = self.owner(slot);
        let node = self.node(slot);
        let page = flags & 255;
        let write_file = through(page);
        if self.copy_hold(slot) { return BUSY(); }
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
            node.put(WRITTEN, 1);
            node.put_pair(SIZE, size);
            node.put_pair(MS, ms);
        }
        s.put(S_TOKEN, token);
        s.put(S_GENERATION, generation + 1);
        s.put(S_SLOT, slot);
        s.put(S_NUMBER, number);
        s.put_pair(S_SIZE, size);
        s.put(S_PAGE, page);
        s.put(S_NATIVE, 0);
        s.put(S_PROCESS, 0);
        s.put(S_NAME, 0);
        s.put(S_RIGHTS, 0xf0005 | (write_file as usize * 2) | ((page >= 32) as usize * 8));
        self.head.put(SECTION_HIGH, self.head.get(SECTION_HIGH).max(i));
        out.put_pair(0, size);
        out.put(2, s.get(S_RIGHTS));
        out.put(3, 0x800000 | (flags & 0x50000000));
        token as i32
    }
    fn close_mapping(self, r: Room, section: Room) -> i32 {
        let slot = section.get(S_SLOT);
        section.put(S_TOKEN, 0);
        section.put(S_NATIVE, 0);
        section.put(S_PROCESS, 0);
        let mut high = self.head.get(SECTION_HIGH);
        while high != 0 && self.section(high).get(S_TOKEN) == 0 { high -= 1; }
        self.head.put(SECTION_HIGH, high);
        self.finish_close(r, slot);
        self.finish_deferred(r);
        0
    }
}

// A range is either read into a guest buffer, written from one, settled over
// every view, or flushed from one view. Zero is never a view index.
const FETCH: usize = 0;
const STORE: usize = 1;
const SETTLE_ALL: usize = 2;
const SEGMENTED: usize = 1 << 30;

// The file and the guest list can cross page boundaries at different bytes.
fn segment_copy(table: Room, offset: usize, data: usize, n: usize, used: usize, writing: bool) {
    let mut done = 0;
    while done < n {
        let at = offset + done;
        let inside = within(at as u64);
        let guest = table.ptr(6 * (at / PAGE as usize) + 2) + inside;
        let count = (n - done).min(PAGE as usize - inside);
        if writing {
            unsafe { copy(guest as *const u8, (data + done) as *mut u8, count); }
        } else {
            let ready = count.min(used.saturating_sub(done));
            if ready != 0 {
                unsafe { copy((data + done) as *const u8, guest as *mut u8, ready); }
            }
            if ready < count {
                unsafe { write_bytes((guest + ready) as *mut u8, 0, count - ready); }
            }
        }
        done += count;
    }
}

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
        let segments = kind & SEGMENTED != 0;
        let kind = kind & !SEGMENTED;
        let node = self.node(slot);
        let id = node.get(ID);
        if self.has_pins(id) && loans.0 != self.pinned(self.pin_start(id)).0 { return BUSY(); }
        let mut available = self.page_capacity() - self.head.get(PAGE_COUNT);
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
                        if segments {
                            segment_copy(Room(buffer), (at - start) as usize, data + from,
                                count, 0, true);
                        } else {
                            unsafe { copy(guest as *const u8, (data + from) as *mut u8, count); }
                        }
                        self.show(slot, base, from, to, data, 0);
                        changed = to;
                    } else if segments {
                        segment_copy(Room(buffer), (at - start) as usize, data.wrapping_add(from),
                            count, used.saturating_sub(from), false);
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
        let native = op == NT_READ() || op == NT_WRITE();
        let vector = op == K_SCATTER() || op == K_GATHER();
        let routine = op == K_READ_EX() || op == K_WRITE_EX() || vector;
        let writing = op == PAGE_WRITE() || op == WRITE_AT() || op == LEGACY_WRITE()
            || op == NT_WRITE() || op == K_WRITE_EX() || op == K_GATHER();
        let explicit = native || routine || op == READ_AT() || op == WRITE_AT();
        if writing && grant & 6 == 0 {
            return if op == LEGACY_WRITE() { INVALID_HANDLE() } else { ACCESS_DENIED() };
        }
        if !writing && grant & 1 == 0 { return ACCESS_DENIED(); }
        let slot = open.get(FILE);
        if slot == 0 { return NOT_FOUND(); }
        let slot = self.owner(slot);
        let node = self.node(slot);
        if node.directory_bit() { return ACCESS_DENIED(); }
        if !self.named_file(slot, number) { return BAD_LAYOUT(); }
        if writing && self.copy_hold(slot) { return BUSY(); }
        if guest == 0 && count != 0 {
            return if writing { INVALID_USER_BUFFER() } else { NO_ACCESS() };
        }
        let size = node.get_pair(SIZE);
        let at = if writing && grant & 6 == 4 && op != LEGACY_WRITE() && !routine { size }
            else if explicit { offset } else { open.get_pair(POSITION_AT) };
        let moved = if writing { count }
            else { size.saturating_sub(at).min(count as u64) as usize };
        let Some(end) = at.checked_add(moved as u64) else { return UNSUPPORTED(); };
        if writing && self.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
        let kind = (if writing { STORE } else { FETCH }) | if vector { SEGMENTED } else { 0 };
        let code = self.pages(slot, at, end, kind, guest, loans, n, out, ms);
        if code != 0 { return code; }
        if writing {
            node.put_pair(SIZE, size.max(end));
            node.put_pair(MS, ms);
        }
        if !explicit || (!routine && !native && open.get(MODE) == 0)
            || (native && open.get(NATIVE_MODE) & 48 != 0) { open.put_pair(POSITION_AT, end); }
        out.put(0, moved);
        if native || routine {
            out.put(1, if native && !writing && count != 0 && moved == 0 {
                NT_EOF as usize
            } else { 0 });
        } else if explicit {
            let pending = open.get(MODE) == 2;
            let eof = pending && !writing && count != 0 && moved == 0;
            out.put(1, if eof { 0xc0000011 } else { 0 });
            if pending { return IO_PENDING(); }
        }
        0
    }
}

impl Tree {
    fn map(self, r: Room, op: i32, id: usize, number: usize, access: usize, offset: u64,
        ms: u64, wanted: usize, at: u64, guest: u64, capacity: usize, ready: usize,
        loans: Room, n: usize, out: Room) -> i32 {
        if guest % GRANULE != 0 { return MAPPED_ALIGNMENT(); }
        if id == 0 { return INVALID_HANDLE(); }
        let index = (id - 1) % 4096 + 1;
        if index > self.head.get(SECTION_HIGH) { return INVALID_HANDLE(); }
        let s = self.section(index);
        if s.get(S_TOKEN) != id { return INVALID_HANDLE(); }
        if number != s.get(S_NUMBER) { return BAD_LAYOUT(); }
        if op == CLOSE_MAPPING() { return self.close_mapping(r, s); }
        let slot = s.get(S_SLOT);
        let protect = protection(access);
        let page = s.get(S_PAGE);
        let need = (if through(protect) { 2 } else { 4 }) | if protect >= 16 { 8 } else { 0 };
        let grant = s.get(S_RIGHTS);
        if need & !(grant | ((grant & 32) >> 2)) != 0 { return ACCESS_DENIED(); }
        if (through(protect) && !through(page)) || (protect >= 32 && page < 32) {
            return ACCESS_DENIED();
        }
        if offset % GRANULE != 0 { return MAPPED_ALIGNMENT(); }
        let size = s.get_pair(S_SIZE);
        if offset >= size || wanted as u64 > size - offset { return ACCESS_DENIED(); }
        let length = if wanted == 0 { size - offset } else { wanted as u64 };
        if length > MAX_VIEW as u64 && op != K_MAP() { return UNSUPPORTED(); }
        if view_grant(length) > i32::MAX as u64 { return UNSUPPORTED(); }
        let alias = op == K_ALIAS_MAP();
        if (op == K_MAP() || alias) && !guest_range(r.width(), guest, length) {
            return BAD_RANGE();
        }
        if op == K_MAP() && (at == 0 || view_grant(length) > capacity as u64) {
            out.put_pair(0, view_grant(length));
            out.put_pair(2, offset);
            return NEED_VIEW();
        }
        if at == 0 { return NOT_ENOUGH_MEMORY(); }
        if length > capacity as u64 { return BAD_RANGE(); }
        if length > ready as u64 { return NEED_A(); }
        if !alias && self.view_overlap(at, capacity as u64) { return INVALID_ADDRESS(); }
        let order = self.head.get(VIEW_SERIAL);
        let mut shared = 0;
        let mut vacant = 0;
        let high = self.head.get(VIEW_HIGH);
        for i in 1..=high {
            let v = self.view(i);
            if v.get(V_SLOT) == 0 { vacant = i; }
            else if v.get(V_PROCESS) == r.get(PROCESS)
                && overlaps(guest, length, v.get_pair(V_GUEST), v.get(V_LENGTH) as u64) {
                return INVALID_ADDRESS();
            }
            else {
                if alias && v.same_backing(slot, at, length, offset, protect) { shared = i; }
            }
        }
        if vacant == 0 { vacant = high + 1; }
        if vacant > self.capacity() || order == u32::MAX as usize { return NO_ROOM(); }
        let v = self.view(vacant);
        if alias {
            if shared == 0 || r.get(PROCESS) == 0 { return BAD_RANGE(); }
            unsafe {
                copy((self.view(shared).0 + V_BITS * 4) as *const u32,
                    (v.0 + V_BITS * 4) as *mut u32, BIT_WORDS);
            }
        } else {
            let code = self.pages(slot, offset, offset + length, FETCH, at as usize,
                loans, n, out, ms);
            if code != 0 { return code; }
        }
        if length > MAX_VIEW as u64 {
            unsafe { write_bytes((at + length) as *mut u8, 0,
                (view_grant(length) - length) as usize); }
        }
        v.put(V_SLOT, slot);
        v.put(V_NUMBER, number);
        v.put_pair(V_ADDRESS, at);
        v.put_pair(V_GUEST, guest);
        v.put(V_PROCESS, r.get(PROCESS));
        v.put_pair(V_OFFSET, offset);
        v.put(V_LENGTH, length as usize);
        v.put(V_PROTECT, protect);
        v.put(V_WRITER, through(page) as usize);
        v.put(V_ORDER, order + 1);
        self.head.put(VIEW_SERIAL, order + 1);
        self.head.put(VIEW_HIGH, high.max(vacant));
        out.put_pair(0, guest);
        out.put(2, length as usize);
        out.put(3, protect);
        0
    }

    fn view_call(self, op: i32, number: usize, at: u64, count: usize, ms: u64,
        loans: Room, n: usize, out: Room, selected: usize) -> i32 {
        for i in 1..=self.head.get(VIEW_HIGH) {
            let v = self.view(i);
            if selected != 0 && i != selected { continue; }
            if selected == 0 && v.get(V_PROCESS) != 0 { continue; }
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
                        if v.get(V_PROCESS) != 0 {
                            for j in 1..=self.head.get(VIEW_HIGH) {
                                let other = self.view(j);
                                if j != i && other.get(V_SLOT) != 0
                                    && other.get_pair(V_ADDRESS) == address {
                                    other.mark(page, true);
                                }
                            }
                        }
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
                if v.get(V_PROCESS) != 0 {
                    let mut remaining = 0;
                    for j in 1..=self.head.get(VIEW_HIGH) {
                        let other = self.view(j);
                        if i != j && other.get(V_SLOT) != 0
                            && other.get_pair(V_ADDRESS) == address {
                            remaining += 1;
                        }
                    }
                    out.put(0, remaining);
                }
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

    fn io_locked(self, r: Room, op: i32, id: usize, number: usize, flags: usize, offset: u64,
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
            return self.map(r, op, id, number, flags, offset, ms, length, a, a, an, ar,
                loans, n, out);
        }
        if op >= DIRTY_VIEW() && op <= VIEW_INFO() {
            return self.view_call(op, number, offset, length, ms, loans, n, out, 0);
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
        if flags != 0 && self.has_pins(number) { return BUSY(); }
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
        || ticket > i32::MAX as u32 || r.get(SESSION) != ticket as usize || !t.valid(slots)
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
    let result = t.io_locked(r, op, id as usize, number as usize, flags as usize, offset,
        stamp, length as usize, a, an as usize, ar as usize, Room(b as usize),
        bn as usize, Room(dest as usize));
    t.leave();
    result
}

// The native media entry takes six borrowed byte spans in one record. This keeps
// the same call shape for a tree owner, a worker and a wasm caller.
numbers! {
    MEDIA_BYTES = 96, NEED_C = -1014, NEED_D = -1015, NEED_E = -1016,
    NEED_SECTOR = -1017, INVALID_DATA = -13, BAD_LENGTH = -24, MORE_DATA = -234,
    ISO_PROBE = 501, ISO_OPEN = 502, ISO_FIND = 503, ISO_READ = 504, ISO_FETCH = 505,
    ISO_MOUNT = 506, NEED_ISO_WORK = -1018,
    ISO_OPEN_GRANT = ISO_LOCAL_KEYS as i32 * 16, ISO_MOUNT_GRANT = UNITS as i32 * 8,
    ISO_VERSION = 0x495301, ISO_HEADER = 25, ISO_ENTRY_BYTES = ISO_ENTRY as i32 * 4,
    SECTOR_MASK = SECTOR as i32 - 1,
    INI_PATH = 521, INI_STRING = 522, INI_NAMES = 523, INI_SECTION = 524, INI_INT = 525,
    INI_STRUCT = 526, INI_WRITE = 527, INI_REPLACE = 528, INI_PACK = 529,
    FROM_DOS = 541, TO_DOS = 542, FROM_SYSTEM = 543, TO_SYSTEM = 544, LOCAL_FILE = 545,
    ZONE_LOCAL = 546, ZONE_UTC = 547, UTC_ZONE = 548, UTC_DYNAMIC = 549, COMPARE_TIME = 550,
    GET_TIME = 551, SET_TIME = 552, HANDLE_INFO = 553, BASIC_INFO = 554,
    STANDARD_INFO = 555, TAG_INFO = 556, NAME_INFO = 557, SET_CLOCK = 558,
    DRIVE_INIT = 561, DRIVE_ADD = 562, DRIVE_MASK = 563, DRIVE_LIST = 564, DRIVE_TYPE = 565,
    DRIVE_SPACE = 566, DRIVE_BYTES = 567, VOLUME_INFO = 568, VOLUME_LABEL = 569,
    VOLUME_NAME = 570, VOLUME_PATH = 571, VOLUME_PATHS = 572, VOLUME_QUERY = 573,
    VOLUME_FIRST = 574, VOLUME_NEXT = 575, VOLUME_CLOSE = 576, DOS_QUERY = 577,
    DOS_DEFINE = 578, MOUNT_POINTS = 579, HOST_NAME = 580, HOST_NAME_EX = 581,
    MOUNT_SET = 582, MOUNT_DELETE = 583, HANDLE_VOLUME = 584,
    DYNAMIC_LOCAL = 591, DYNAMIC_UTC = 592, ZONE_YEAR = 593, ZONE_ENUM = 594,
    ZONE_ROW = 436, DIR_INFO = 595, DIR_RESTART = 596, DIR_VERSION = 0x444901,
    DRIVE_VERSION = 0x445601, CATALOG_BYTES = CATALOG as i32 * 4,
}

const A: usize = 0;
const B: usize = 4;
const C: usize = 8;
const D: usize = 12;
const E: usize = 16;
const OUT: usize = 20;

impl Room {
    fn ptr(self, field: usize) -> usize { self.get_pair(field) as usize }
    fn len(self, field: usize) -> usize { self.get(field + 2) }
    fn text(self, field: usize) -> Text {
        Text { p: self.ptr(field), n: self.len(field) / 2 }
    }
    fn intersects(self, p: u64, n: u64) -> bool {
        if overlaps(p, n, self.0 as u64, MEDIA_BYTES() as u64) { return true; }
        let mut i = 0;
        while i <= OUT {
            if overlaps(p, n, self.get_pair(i), self.len(i) as u64) { return true; }
            i += 4;
        }
        false
    }
    fn validate_media(self, t: Tree) -> i32 {
        let mut miss = 0;
        let mut i = 0;
        while i <= OUT {
            let at = self.get_pair(i);
            let len = self.len(i) as u64;
            let ready = self.get(i + 3) as u64;
            if ready > len || len > i32::MAX as u64 || (at == 0 && len != 0)
                || (at != 0 && (!t.pin(at, len) || t.view_overlap(at, len)))
                || overlaps(at, len, self.0 as u64, MEDIA_BYTES() as u64) {
                return BAD_RANGE();
            }
            let mut j = 0;
            while j < i {
                if overlaps(at, len, self.get_pair(j), self.len(j) as u64) { return BAD_RANGE(); }
                j += 4;
            }
            if ready < len && miss == 0 {
                miss = if i == A { NEED_A() } else if i == B { NEED_B() }
                    else if i == C { NEED_C() } else if i == D { NEED_D() }
                    else if i == E { NEED_E() } else { NEED_OUT() };
            }
            i += 4;
        }
        miss
    }
    fn wide(self, i: usize, max: usize) -> bool {
        (self.ptr(i) | self.len(i)) & 1 == 0 && self.len(i) / 2 <= max
    }
    fn clear(self, words: usize) {
        unsafe { write_bytes(self.0 as *mut u8, 0, words * 4); }
    }
}

#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn media(
    word: u32, slots: u32, private: u32, ticket: u32, op: i32, arg: u32, aux: u32,
    lo: u32, hi: u32, at: u32, high: u32, length: u32, ready: u32,
) -> i32 {
    let t = Tree { head: room(word) };
    let r = room(private);
    if !r.valid() || r.get(0) != VERSION() as usize || r.get(VOLUME) != word as usize
        || ticket > i32::MAX as u32 || r.get(SESSION) != ticket as usize || !t.valid(slots)
        || !t.outside(slots, r.0 as u64, bytes() as u64)
        || t.workspaces(private, 0, 0, 0, 0, 0, 0) < 0 { return BAD_LAYOUT(); }
    let base = address(at, high);
    if length != MEDIA_BYTES() as u32 || ready > length || base & 3 != 0
        || !t.pin(base, length as u64) { return BAD_RANGE(); }
    if ready < length { return NEED_REPLY(); }
    if !t.enter() { return BUSY(); }
    let q = Room(base as usize);
    let status = if !t.sane() || !t.valid_mappings() { BAD_LAYOUT() }
        else if t.view_overlap(base, length as u64) { BAD_RANGE() }
        else { q.validate_media(t) };
    let x = address(lo, hi);
    let result = if status != 0 { status }
        else if (ISO_PROBE()..=ISO_MOUNT()).contains(&op) {
            q.iso(t, r, op, arg as usize, aux as usize, x)
        } else if (INI_PATH()..=INI_PACK()).contains(&op) {
            q.ini(t, r, op, arg as usize, aux as usize, x, Room(q.ptr(B)), FLAT | q.len(B))
        } else if (FROM_DOS()..=SET_CLOCK()).contains(&op) {
            q.clock(t, r, op, arg as usize)
        } else if (DYNAMIC_LOCAL()..=ZONE_ENUM()).contains(&op) {
            q.dynamic_zone(op, arg as usize, aux as usize)
        } else if op == DIR_INFO() || op == DIR_RESTART() {
            q.directory_info(t, r, arg as usize, op == DIR_RESTART())
        } else if (DRIVE_INIT()..=HANDLE_VOLUME()).contains(&op) {
            q.drive(t, r, op, arg as usize, aux as usize, x)
        } else if (SOURCE_FILE()..=HIDE_SOURCE()).contains(&op) || op == LOAD_IDS()
            || (LATE_FILE()..=LATE_REPLACE()).contains(&op) {
            q.namespace(t, r, op, arg as usize, aux as usize, x)
        } else if op == ISO_LOAD() {
            q.iso_load(t, r, arg as usize)
        } else if op == ISO_HANDLE() {
            q.iso_handle(t, r, arg as usize, aux as usize)
        } else if op == INI_PAGED() {
            q.paged_ini(t, r, arg as usize, aux as i32, x)
        } else if op == NATIVE_DIR() {
            q.native_dir(t, r, arg as usize, aux as usize, x, arg as usize)
        } else { UNSUPPORTED() };
    t.leave();
    result
}

fn byte(p: usize) -> u8 { unsafe { read(p as *const u8) } }
fn store(p: usize, v: u8) { unsafe { write(p as *mut u8, v); } }
fn short_at(p: usize) -> u16 { unsafe { core::ptr::read_unaligned(p as *const u16) } }
fn long_at(p: usize) -> u32 { unsafe { core::ptr::read_unaligned(p as *const u32) } }
fn quad_at(p: usize) -> u64 { unsafe { core::ptr::read_unaligned(p as *const u64) } }
fn put_short(p: usize, v: u16) { unsafe { core::ptr::write_unaligned(p as *mut u16, v); } }
fn put_long(p: usize, v: u32) { unsafe { core::ptr::write_unaligned(p as *mut u32, v); } }
fn put_quad(p: usize, v: u64) { unsafe { core::ptr::write_unaligned(p as *mut u64, v); } }

// A Gregorian year starts after one leap day per fourth year, except for
// centuries other than every fourth. ISO times allow carries in every field.
const DAY_MS: i64 = 86_400_000;
fn year_start(year: i64) -> i64 {
    let n = year - 1;
    365 * n + n.div_euclid(4) - n.div_euclid(100) + n.div_euclid(400) - 719162
}
fn month_start(year: i64, month: i64) -> i64 {
    let y = year + (month - 1).div_euclid(12);
    let m = (month - 1).rem_euclid(12);
    if m < 2 { year_start(y) + m * 31 }
    else { year_start(y + 1) - 306 + ((m - 2) * 153 + 2) / 5 }
}
fn year_of(ms: i64) -> i64 {
    let day = ms.div_euclid(DAY_MS);
    let guess = (day * 400).div_euclid(146097) + 1970;
    if day < year_start(guess) { guess - 1 }
    else if day >= year_start(guess + 1) { guess + 1 } else { guess }
}
fn calendar(ms: i64) -> u32 {
    let year = year_of(ms);
    let day = ms.div_euclid(DAY_MS);
    let mut m = 1;
    while m < 12 && day >= month_start(year, m + 1) { m += 1; }
    year as u16 as u32 | (m as u32) << 16 | ((day - month_start(year, m) + 1) as u32) << 24
}
fn ticks(ms: u64) -> u64 { ms.wrapping_mul(10000).wrapping_add(FILETIME_EPOCH) }
fn weekday(day: i64) -> i64 { (day + 4).rem_euclid(7) }
fn system_time(out: usize, ms: i64) {
    let date = calendar(ms);
    let time = ms.rem_euclid(DAY_MS) as u32;
    put_long(out, date & 0x00ffffff);
    put_long(out + 4, weekday(ms.div_euclid(DAY_MS)) as u32 | (date >> 24) << 16);
    put_long(out + 8, time / 3600000 | (time / 60000 % 60) << 16);
    put_long(out + 12, time / 1000 % 60 | (time % 1000) << 16);
}

fn recording(p: usize) -> i64 {
    let month = byte(p + 1) as i64;
    let day = byte(p + 2) as i64;
    if month == 0 || day == 0 { return i64::MIN; }
    let date = month_start(1900 + byte(p) as i64, month) + day - 1;
    date * DAY_MS + ((byte(p + 3) as i64 * 60 + byte(p + 4) as i64
        - byte(p + 6) as i8 as i64 * 15) * 60 + byte(p + 5) as i64) * 1000
}

// Sparse runs of physical sectors. The final sector may be only partly present.
// A miss describes the first byte to fetch, even late in a multi-extent file.
const SECTOR: u64 = 2048;
const ISO_ENTRY: usize = 10;
const RUN_BYTES: usize = 24;
const ISO_DEPTH: usize = 64;
const ISO_LOCAL_KEYS: usize = 8192;
const ISO_FRAMES: usize = WORK + ISO_LOCAL_KEYS * 2;
const ISO_PATH: usize = ISO_FRAMES + 6 * (ISO_DEPTH + 1);
const ISO_LAST: usize = ISO_PATH + 7500;
const ISO_TEMP: usize = ISO_LAST + 112;
const ISO_END: usize = ISO_TEMP + 64;

impl Room {
    // OPEN borrows B and MOUNT borrows A when the private table fills. Caller
    // grants start zero and are restored even on a late miss or a damaged image.
    fn iso_grant(self, field: usize, first: usize) -> i32 {
        let n = self.len(field);
        if self.ptr(field) == 0 { return 0; }
        if self.ptr(field) & 3 != 0 || !n.is_power_of_two() || n < first || n > 16 << 20 {
            return BAD_RANGE();
        }
        let table = Room(self.ptr(field));
        for i in 0..n / 4 {
            if table.get(i) != 0 { return BAD_LAYOUT(); }
        }
        0
    }
    fn iso_table(self, field: usize, r: Room) -> Room {
        if self.ptr(field) == 0 { Room(r.area(WORK).p) } else { Room(self.ptr(field)) }
    }
    fn image_end(self) -> u64 {
        if self.ptr(E) == 0 { u64::MAX } else { quad_at(self.ptr(E)) }
    }
    fn run_at(self, i: usize) -> Room { Room(self.ptr(A) + i * RUN_BYTES) }
    fn disc_runs(self, t: Tree) -> bool {
        if self.ptr(A) & 3 != 0 || self.len(A) % RUN_BYTES != 0 || self.len(C) != 12
            || self.ptr(C) & 3 != 0 || (self.ptr(E) != 0 && self.len(E) != 8) { return false; }
        let eof = self.image_end();
        let mut end = 0;
        for i in 0..self.len(A) / RUN_BYTES {
            let item = self.run_at(i);
            let start = item.get_pair(0);
            let p = item.get_pair(2);
            let n = item.get(4) as u64;
            if start < end || start > MAX_FILE || start % SECTOR != 0
                || n == 0 || (n % SECTOR != 0 && start + n != eof) || item.get(5) as u64 > n
                || !t.pin(p, n) || t.view_overlap(p, n) || self.intersects(p, n) {
                return false;
            }
            end = start + n;
        }
        true
    }
    fn sector_part(self, at: u64, n: usize) -> usize {
        let mut left = 0;
        let mut right = self.len(A) / RUN_BYTES;
        while left < right {
            let mid = (left + right) / 2;
            if self.run_at(mid).get_pair(0) <= at { left = mid + 1; }
            else { right = mid; }
        }
        let mut ready = 0;
        if left != 0 {
            let run = self.run_at(left - 1);
            let off = at - run.get_pair(0);
            ready = (run.get(5) as u64).saturating_sub(off);
            if ready >= n as u64 { return (run.get_pair(2) + off) as usize; }
        }
        let reply = Room(self.ptr(C));
        reply.put_pair(0, at + ready);
        reply.put(2, n - ready as usize);
        0
    }
    fn directory_record(self, r: Room, at: u64, n: usize) -> usize {
        let first = n.min((SECTOR - at % SECTOR) as usize);
        let p = self.sector_part(at, first);
        if p == 0 || first == n { return p; }
        let next = self.sector_part(at + first as u64, n - first);
        if next == 0 { return 0; }
        let tmp = r.area(ISO_TEMP).p;
        unsafe {
            copy(p as *const u8, tmp as *mut u8, first);
            copy(next as *const u8, (tmp + first) as *mut u8, n - first);
        }
        tmp
    }
}

fn cd001(p: usize) -> bool { long_at(p + 1) == 0x30304443 && byte(p + 5) == 49 }
fn joliet(p: usize) -> bool {
    short_at(p + 88) == 0x2f25 && matches!(byte(p + 90), 0x40 | 0x43 | 0x45)
}
fn disc_serial(p: usize) -> usize {
    let mut serial = 0u32;
    for lane in 0..4 {
        let mut sum = 0u32;
        for i in 0..512 { sum += byte(p + i * 4 + lane) as u32; }
        serial = (serial << 8) | (sum & 255);
    }
    serial as usize
}
fn block_size(p: usize) -> u64 {
    let n = short_at(p + 128);
    if matches!(n, 512 | 1024 | 2048) { n as u64 } else { SECTOR }
}
fn extent_at(p: usize, block: u64) -> u64 {
    (long_at(p + 2) as u64 + byte(p + 1) as u64) * block
}
fn disc_name(p: usize, bytes: usize, wide: bool, label: bool, dir: bool, out: Text) -> usize {
    let mut n = bytes >> wide as usize;
    for i in 0..n {
        out.set(i, if wide { short_at(p + i * 2).swap_bytes() } else { byte(p + i) as u16 });
    }
    while n > 0 && (out.unit(n - 1) == 0 || (label && out.unit(n - 1) == SPACE)) { n -= 1; }
    if label {
        for i in n..32 { out.set(i, 0); }
        return n;
    }
    if !dir {
        let mut before = n;
        while before > 0 && (48..=57).contains(&out.unit(before - 1)) { before -= 1; }
        if before > 0 && out.unit(before - 1) == 59 { n = before - 1; }
        if n > 0 && out.unit(n - 1) == DOT { n -= 1; }
    }
    if out.take(n).dots() { return 0; }
    for i in 0..n {
        let u = out.unit(i);
        if u < SPACE || sep(u) { return 0; }
    }
    n
}

impl Room {
    fn frame(self, depth: usize) -> Room { Room(self.area(ISO_FRAMES + depth * 6).p) }
    fn visit(self, r: Room, depth: usize, record: usize, block: u64, prefix: usize) -> i32 {
        if depth > ISO_DEPTH { return INVALID_DATA(); }
        let at = extent_at(record, block);
        let key = at / 512 + 1;
        let table = self.iso_table(B, r);
        let slots = (self.len(B) / 8).max(ISO_LOCAL_KEYS);
        let hash = key.wrapping_mul(0x9e3779b97f4a7c15);
        let mut index = (hash >> 32) as usize & (slots - 1);
        for _ in 0..slots {
            let known = table.get_pair(index * 2);
            if known == key { return INVALID_DATA(); }
            if known == 0 {
                table.put_pair(index * 2, key);
                let frame = r.frame(depth);
                frame.put_pair(0, at);
                let available = self.image_end().saturating_sub(at);
                frame.put(2, available.min(long_at(record + 10) as u64) as usize);
                frame.put(3, prefix);
                frame.put(4, 0);
                frame.put(5, 0);
                return 0;
            }
            index = (index + 1) & (slots - 1);
        }
        NEED_ISO_WORK()
    }
    fn extent(self, word: usize, p: usize, block: u64) {
        self.put_pair(word, extent_at(p, block));
        self.put(word + 2, long_at(p + 10) as usize);
        self.put(word + 3, if byte(p + 26) == 0 { 0 } else { short_at(p + 26) as usize });
    }
}

// Enumerate a directory before descending into any of its children. The second
// scan visits only directories and resumes just after each child on ascent.
impl Room {
    fn walk_iso(self, r: Room, chosen: usize, wide: bool, writing: bool) -> i32 {
        let out = Room(self.ptr(OUT));
        let block = block_size(chosen);
        let mut depth = 0;
        let path = r.area(ISO_PATH);
        let last = r.area(ISO_LAST);
        let mut pending = 0;
        let mut start = 0;
        let mut words = ISO_HEADER() as usize;
        let mut entries = 0;
        let status = self.visit(r, 0, chosen + 156, block, 0);
        if status != 0 { return status; }
        loop {
            let frame = r.frame(depth);
            let base = frame.get_pair(0);
            let length = frame.get(2) as u64;
            let prefix = frame.get(3);
            let mut cursor = frame.get(4) as u64;
            let descending = frame.get(5) != 0;
            if cursor >= length {
                pending = 0;
                if !descending {
                    frame.put(5, 1);
                    frame.put(4, 0);
                } else if depth > 0 { depth -= 1; }
                else { break; }
                continue;
            }
            let end = (cursor - cursor % SECTOR + SECTOR).min(length);
            let head = self.sector_part(base + cursor, 1);
            if head == 0 { return NEED_SECTOR(); }
            let n = byte(head) as usize;
            let mut p = 0;
            let mut count = 0;
            if n >= 34 && cursor + n as u64 <= end {
                p = self.directory_record(r, base + cursor, n);
                if p == 0 { return NEED_SECTOR(); }
                count = byte(p + 32) as usize;
            }
            if p == 0 || count + 33 > n {
                // Even sector padding belongs to the directory loan.
                while cursor < end {
                    let at = base + cursor;
                    let need = (end - cursor).min(SECTOR - at % SECTOR);
                    if self.sector_part(at, need as usize) == 0 { return NEED_SECTOR(); }
                    cursor += need;
                }
                frame.put(4, end as usize);
                continue;
            }
            frame.put(4, cursor as usize + n);
            let flags = byte(p + 25);
            let dir = flags & 2 != 0;
            if (descending && !dir) || flags & 4 != 0 || (count == 1 && byte(p + 33) <= 1) {
                continue;
            }
            let name = path.part(prefix, 0);
            let units = disc_name(p + 33, count, wide, false, dir, name);
            if units == 0 { continue; }
            let full = prefix + units;
            if descending {
                path.set(full, BS);
                depth += 1;
                let code = self.visit(r, depth, p, block, full + 1);
                if code != 0 { return code; }
                continue;
            }
            let mut same = !dir && pending == units;
            if same {
                for j in 0..units {
                    if last.unit(j) != name.unit(j) { same = false; break; }
                }
            }
            if !same {
                entries += 1;
                if entries > 1 << 20 { return INVALID_DATA(); }
                start = words;
                words += ISO_ENTRY + (full + 1) / 2;
                if writing {
                    out.put(start + 1, (flags & 3) as usize);
                    out.put_pair(start + 2, recording(p + 18) as u64);
                    out.put_pair(start + 4, 0);
                    out.put(start + 6, full);
                    out.put(start + 7, units);
                    out.put(start + 8, 0);
                    out.put(start + 9, 0);
                    let dest = out.area(start + ISO_ENTRY);
                    path.take(full).send(dest, 0);
                    if full & 1 != 0 { dest.set(full, 0); }
                }
            }
            if writing {
                out.extent(words, p, block);
                out.put(start, words + 4 - start);
                out.put(start + 8, out.get(start + 8) + 1);
                if !dir {
                    out.put_pair(start + 4, out.get_pair(start + 4) + long_at(p + 10) as u64);
                }
            }
            words += 4;
            if words > i32::MAX as usize / 4 { return NO_ROOM(); }
            pending = if !dir && flags & 128 != 0 { name.take(units).send(last, 0) } else { 0 };
        }
        if writing {
            out.clear(ISO_HEADER() as usize);
            out.put(0, ISO_VERSION() as usize);
            out.put(1, words * 4);
            out.put(2, entries);
            out.put(3, disc_serial(chosen));
            out.put(4, block as usize);
            out.put(5, long_at(chosen + 80) as usize);
            out.put(6, wide as usize);
            out.put(7, disc_name(chosen + 40, 32, wide, true, false, out.area(8)));
        }
        (words * 4) as i32
    }
    fn iso_open(self, r: Room, probe: bool) -> i32 {
        if !probe {
            let valid = self.iso_grant(B, ISO_OPEN_GRANT() as usize);
            if valid != 0 { return valid; }
        }
        let eof = self.image_end();
        let mut primary = 0;
        let mut extra = 0;
        for sector in 16..80 {
            let n = if probe { 6 } else { SECTOR };
            if sector * SECTOR + n > eof {
                if probe { return 0; }
                break;
            }
            let p = self.sector_part(sector * SECTOR, n as usize);
            if p == 0 { return NEED_SECTOR(); }
            if probe { return (cd001(p) && byte(p) <= 2) as i32; }
            if !cd001(p) || byte(p) == 255 { break; }
            if byte(p) == 1 && primary == 0 { primary = p; }
            if byte(p) == 2 && extra == 0 && joliet(p) { extra = p; }
        }
        if primary == 0 { return INVALID_DATA(); }
        let chosen = if extra != 0 { extra } else { primary };
        let work = Room(r.area(WORK).p);
        let size = self.walk_iso(r, chosen, extra != 0, false);
        work.clear(ISO_END - WORK);
        if self.ptr(B) != 0 { Room(self.ptr(B)).clear(self.len(B) / 4); }
        if size <= 0 || size as usize > self.len(OUT) { return size; }
        let written = self.walk_iso(r, chosen, extra != 0, true);
        work.clear(ISO_END - WORK);
        if self.ptr(B) != 0 { Room(self.ptr(B)).clear(self.len(B) / 4); }
        written
    }
}

impl Room {
    fn iso_path(self) -> Text { self.area(ISO_ENTRY).take(self.get(6)) }
    fn first_extent(self) -> usize { ISO_ENTRY + (self.get(6) + 1) / 2 }
    fn disc_entry(self, r: Room, bytes: usize, path: Text) -> i32 {
        self.scan_index(r, bytes, path, 0)
    }
    fn scan_index(self, r: Room, bytes: usize, path: Text, single: usize) -> i32 {
        if bytes < ISO_HEADER() as usize * 4 || self.get(0) != ISO_VERSION() as usize
            || self.get(1) != bytes || self.get(2) > 1 << 20 || self.get(6) > 1
            || self.get(7) > 32 >> self.get(6) || !matches!(self.get(4), 512 | 1024 | 2048) {
            return BAD_LAYOUT();
        }
        let mut i = ISO_HEADER() as usize * 4;
        if single != 0 {
            if single & 3 != 0 || single < i || single > bytes { return BAD_LAYOUT(); }
            i = single;
        }
        let mut found = NOT_FOUND();
        let count = if single != 0 { 1 } else { self.get(2) };
        for _ in 0..count {
            if bytes - i < ISO_ENTRY * 4 { return BAD_LAYOUT(); }
            let entry = Room(self.0 + i);
            let count = entry.get(8);
            let dir = entry.get(1) & 2 != 0;
            if entry.get(1) > 3 || entry.get(6) > 15000 || entry.get(7) == 0
                || entry.get(7) > entry.get(6) || entry.get(7) > 222 || count == 0
                || count > (bytes - i) / 16 || (dir && count != 1)
                || entry.get(0) > (bytes - i) / 4
                || entry.get(0) != entry.first_extent() + count * 4 { return BAD_LAYOUT(); }
            let mut size = 0;
            for j in 0..count {
                let w = entry.first_extent() + j * 4;
                let layout = entry.get(w + 3);
                if entry.get_pair(w) > MAX_FILE || layout > 65535
                    || (layout != 0 && layout & 255 == 0) { return BAD_LAYOUT(); }
                if !dir { size += entry.get(w + 2) as u64; }
            }
            if entry.get_pair(4) != size { return BAD_LAYOUT(); }
            if single != 0 { return i as i32; }
            if compare(r, path, entry.iso_path()) == 0 { found = i as i32; }
            i += entry.get(0) * 4;
        }
        if i != bytes { BAD_LAYOUT() } else { found }
    }
    fn disc_read(self, entry: Room, mut skip: u64, writing: bool) -> i32 {
        let block = Room(self.ptr(B)).get(4) as u64;
        let eof = self.image_end();
        let mut want = (self.len(OUT) as u64).min(entry.get_pair(4).saturating_sub(skip));
        let mut used = 0;
        for i in 0..entry.get(8) {
            if want == 0 { break; }
            let w = entry.first_extent() + i * 4;
            let size = entry.get(w + 2) as u64;
            if skip >= size { skip -= size; continue; }
            let layout = entry.get(w + 3);
            let unit = (layout & 255) as u64 * block;
            let gap = (layout >> 8) as u64 * block;
            let mut left = want.min(size - skip);
            want -= left;
            while left != 0 {
                let mut at = entry.get_pair(w) + skip;
                let mut take = left;
                if unit != 0 {
                    at += skip / unit * gap;
                    take = take.min(unit - skip % unit);
                }
                // Later extents can refer to earlier image offsets. The JS
                // reader concatenates the available bytes from each range.
                if at >= eof { break; }
                take = take.min(SECTOR - at % SECTOR).min(eof - at);
                let from = self.sector_part(at, take as usize);
                if from == 0 { return NEED_SECTOR(); }
                if writing {
                    unsafe {
                        copy(from as *const u8, (self.ptr(OUT) + used) as *mut u8, take as usize);
                    }
                }
                used += take as usize;
                skip += take;
                left -= take;
            }
            skip = 0;
        }
        used as i32
    }
    fn iso(self, t: Tree, r: Room, op: i32, id: usize, number: usize, offset: u64) -> i32 {
        if op == ISO_MOUNT() {
            let index = Room(self.ptr(B));
            if index.0 & 3 != 0 { return BAD_RANGE(); }
            let valid = self.iso_grant(A, ISO_MOUNT_GRANT() as usize);
            if valid != 0 { return valid; }
            if index.disc_entry(r, self.len(B), r.area(WORK)) != NOT_FOUND() {
                return BAD_LAYOUT();
            }
            let table = self.iso_table(A, r);
            let slots = (self.len(A) / 4).max(UNITS);
            if self.ptr(A) == 0 { table.clear(slots); }
            let result = index.mount_iso(t, r, table, slots);
            table.clear(slots);
            return result;
        }
        if op != ISO_FIND() && !self.disc_runs(t) { return BAD_RANGE(); }
        if op <= ISO_OPEN() {
            if self.ptr(OUT) & 3 != 0 { return BAD_RANGE(); }
            return self.iso_open(r, op == ISO_PROBE());
        }
        if self.ptr(B) & 3 != 0 || !self.wide(D, LIMIT() as usize) { return BAD_RANGE(); }
        let raw = self.text(D);
        let work = r.area(WORK);
        let mut n = 0;
        for i in 0..raw.n {
            let u = raw.unit(i);
            if !sep(u) { work.set(n, u); n += 1; }
            else if n != 0 && work.unit(n - 1) != BS { work.set(n, BS); n += 1; }
        }
        let size = n - (n > 0 && work.unit(n - 1) == BS) as usize;
        let index = Room(self.ptr(B));
        let found = index.disc_entry(r, self.len(B), work.take(size));
        Room(work.p).clear((n + 1) / 2);
        if found < 0 || op == ISO_FIND() { return found; }
        let entry = Room(index.0 + found as usize);
        if entry.get(1) & 2 != 0 { return IS_A_DIRECTORY(); }
        let mut position = offset;
        let mut open = Room(0);
        if op == ISO_FETCH() {
            let row = t.resolve(id);
            if row < 0 { return row; }
            let alias = t.row(row as usize);
            if alias.get(GRANT) & 1 == 0 { return ACCESS_DENIED(); }
            open = t.row(alias.get(DESCRIPTION));
            let slot = open.get(FILE);
            if !t.named_file(slot, number) || t.head.get(SEALED) == 0
                || t.node(slot).get_pair(SIZE) != entry.get_pair(4)
                || !t.owns_path(r, slot, entry.iso_path()) { return BAD_LAYOUT(); }
            position = open.get_pair(POSITION_AT);
        }
        let count = self.disc_read(entry, position, false);
        if count <= 0 { return count; }
        let copied = self.disc_read(entry, position, true);
        if open.0 != 0 { open.put_pair(POSITION_AT, position + copied as u64); }
        copied
    }
}

impl Tree {
    fn owns_path(self, r: Room, mut slot: usize, path: Text) -> bool {
        let mut end = path.n;
        while slot != ROOT {
            if !self.valid_file(slot) { return false; }
            let name = self.node(slot).name();
            if end < name.n { return false; }
            end -= name.n;
            if compare(r, path.part(end, name.n), name) != 0 { return false; }
            slot = self.parent(slot);
            if slot != ROOT {
                if end == 0 || path.unit(end - 1) != BS { return false; }
                end -= 1;
            } else { return end == 0; }
        }
        path.n == 0
    }
}

// Windows-1252's eight groups of four units live in immediates. The five
// undefined positions round trip as their own controls, as in locale.js.
fn ansi_unit(b: u8) -> u16 {
    if !(128..160).contains(&b) { return b as u16; }
    let shift = (b & 3) * 16;
    let group = if b < 144 {
        if b < 136 {
            if b < 132 { 0x0192_201a_0081_20acu64 } else { 0x2021_2020_2026_201e }
        } else if b < 140 { 0x2039_0160_2030_02c6 } else { 0x008f_017d_008d_0152 }
    } else if b < 152 {
        if b < 148 { 0x201c_2019_2018_0090 } else { 0x2014_2013_2022_201d }
    } else if b < 156 { 0x203a_0161_2122_02dc } else { 0x0178_017e_009d_0153 };
    (group >> shift) as u16
}
fn ansi_byte(unit: u16) -> u8 {
    if unit < 128 || (160..=255).contains(&unit) { return unit as u8; }
    for i in 128..160 {
        if ansi_unit(i) == unit { return i; }
    }
    63
}
fn write_char(p: usize, i: usize, u: u16, wide: bool) {
    if wide { put_short(p + i * 2, u); } else { store(p + i, ansi_byte(u)); }
}
fn print_text(p: usize, start: usize, text: Text, wide: bool) -> usize {
    for i in 0..text.n { write_char(p, start + i, text.unit(i), wide); }
    start + text.n
}
fn ascii_word(out: Text, at: usize, mut packed: u64) -> usize {
    let mut i = at;
    while packed != 0 {
        out.set(i, packed as u8 as u16);
        packed >>= 8;
        i += 1;
    }
    i
}
fn digit(v: usize) -> u16 { if v < 10 { 48 + v as u16 } else { 55 + v as u16 } }
fn blank(u: u16) -> bool {
    matches!(u, 9..=13 | 32 | 160 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 |
        0x202f | 0x205f | 0x3000 | 0xfeff)
}
impl Text {
    #[inline(always)]
    fn strip(self, both: bool) -> Text {
        let mut i = 0;
        let mut n = self.n;
        while n > 0 && blank(self.unit(n - 1)) { n -= 1; }
        while both && i < n && blank(self.unit(i)) { i += 1; }
        self.part(i, n - i)
    }
    #[inline(always)]
    fn unquote(self) -> Text {
        let s = self.strip(true);
        if s.n >= 2 && matches!(s.unit(0), 34 | 39) && s.last() == s.unit(0) {
            s.part(1, s.n - 2)
        } else { s }
    }
    fn line_end(self, mut i: usize) -> usize {
        while i < self.n && !matches!(self.unit(i), 10 | 13) { i += 1; }
        i
    }
    fn next_line(self, end: usize) -> usize {
        if end == self.n { end }
        else { end + 1 + (self.unit(end) == 13 && self.at(end + 1) == 10) as usize }
    }
    fn header(self) -> bool { self.at(0) == 91 && self.last() == 93 }
    fn key_end(self) -> usize {
        if self.at(0) != 59 {
            for i in 0..self.n { if self.unit(i) == 61 { return i; } }
        }
        self.n
    }
    fn scalar(self, i: usize) -> u32 {
        let a = self.unit(i) as u32;
        let b = self.at(i + 1) as u32;
        if (0xd800..=0xdbff).contains(&a) && (0xdc00..=0xdfff).contains(&b) {
            0x10000 + ((a - 0xd800) << 10) + b - 0xdc00
        } else { a }
    }
    fn integer(self, fallback: usize) -> usize {
        if self.n == 0 { return fallback; }
        let s = self.strip(true);
        let mut i = matches!(s.at(0), 43 | 45) as usize;
        // Keep enough digits to round to binary64 before reducing modulo 2^32.
        // At 2^84 and above every representable integer has zero low word.
        let mut low = 0u32;
        let mut high = 0u64;
        while i < s.n && (48..=57).contains(&s.unit(i)) {
            let digit = (s.unit(i) - 48) as u64;
            let next = low as u64 * 10 + digit;
            low = next as u32;
            high = high * 10 + (next >> 32);
            if high >= 1u64 << 52 { return 0; }
            i += 1;
        }
        let bits = 64 - high.leading_zeros();
        if bits > 21 {
            let step = 1u32 << (bits - 21);
            let lost = low & (step - 1);
            low -= lost;
            if lost > step / 2 || (lost == step / 2 && low & step != 0) {
                low = low.wrapping_add(step);
            }
        }
        (if s.at(0) == 45 { low.wrapping_neg() } else { low }) as usize
    }
}

#[inline(always)]
fn same_ini(r: Room, a: Text, b: Text) -> bool {
    let mut i = 0;
    let mut j = 0;
    while i < a.n && j < b.n {
        let u = a.scalar(i);
        let v = b.scalar(j);
        i += 1;
        j += 1;
        if u == 0x130 && v == 105 && b.at(j) == 0x307 { j += 1; continue; }
        if v == 0x130 && u == 105 && a.at(i) == 0x307 { i += 1; continue; }
        if u > 65535 || v > 65535 {
            if u <= 65535 || v <= 65535 || native_case(r, u) != native_case(r, v) { return false; }
            i += 1;
            j += 1;
        } else if r.lower(u as u16) != r.lower(v as u16) { return false; }
    }
    i == a.n && j == b.n
}

const ANSI: usize = 0;
const LE: usize = 1;
const BE: usize = 2;
const UTF8: usize = 3;
fn encoding(p: usize, n: usize) -> usize {
    if n >= 2 {
        if short_at(p) == 0xfeff { return LE; }
        if short_at(p) == 0xfffe { return BE; }
        if n >= 3 && short_at(p) == 0xbbef && byte(p + 2) == 191 { return UTF8; }
    }
    ANSI
}
fn mark_size(enc: usize) -> usize { if enc == ANSI { 0 } else if enc == UTF8 { 3 } else { 2 } }

// A damaged sequence consumes its valid prefix only. The first non-continuation
// starts another character, including a terminating NUL.
fn decode_ini(p: usize, n: usize, enc: usize, out: Text) -> i32 {
    let mut i = mark_size(enc);
    let mut used = 0;
    while i < n {
        let first = i == mark_size(enc);
        let b = byte(p + i);
        i += 1;
        let mut u = 0xfffdu32;
        if enc == ANSI {
            u = ansi_unit(b) as u32;
        } else if enc != UTF8 {
            if i < n {
                let v = short_at(p + i - 1);
                i += 1;
                u = (if enc == LE { v } else { v.swap_bytes() }) as u32;
                if (0xd800..=0xdbff).contains(&u) {
                    let mut next = 0;
                    if i + 1 < n {
                        next = short_at(p + i);
                        if enc == BE { next = next.swap_bytes(); }
                    }
                    if !(0xdc00..=0xdfff).contains(&next) { u = 0xfffd; }
                } else if (0xdc00..=0xdfff).contains(&u)
                    && (used == 0 || !(0xd800..=0xdbff).contains(&out.unit(used - 1))) {
                    u = 0xfffd;
                }
            }
        } else if b < 128 { u = b as u32; }
        else if (194..=244).contains(&b) {
            let count = if b < 224 { 1 } else if b < 240 { 2 } else { 3 };
            u = (b & (63 >> count)) as u32;
            for k in 0..count {
                let c = if i < n { byte(p + i) } else { 0 };
                if !(128..192).contains(&c) || (k == 0 && ((b == 224 && c < 160)
                    || (b == 237 && c >= 160) || (b == 240 && c < 144)
                    || (b == 244 && c >= 144))) {
                    u = 0xfffd;
                    break;
                }
                u = (u << 6) | (c & 63) as u32;
                i += 1;
            }
        }
        if u == 0 { break; }
        if first && u == 0xfeff { continue; }
        if used + 1 + (u > 65535) as usize > UNITS * 2 { return NO_ROOM(); }
        if u > 65535 {
            let halves = pair(u);
            out.set(used, halves as u16);
            used += 1;
            u = (halves >> 16) as u32;
        }
        out.set(used, u as u16);
        used += 1;
    }
    used as i32
}

// With address zero the same encoder measures the replacement before a store.
// The mark stays in place. Edits write only the body after it.
#[derive(Clone, Copy)]
struct Encoder { p: usize, enc: usize }

impl Encoder {
    fn unit(self, at: usize, mut u: u32) -> usize {
        if self.enc == ANSI {
            if self.p != 0 { store(self.p + at, ansi_byte(u as u16)); }
            return at + 1;
        }
        if self.enc != UTF8 {
            let word = u as u16;
            if self.p != 0 {
                put_short(self.p + at, if self.enc == LE { word } else { word.swap_bytes() });
            }
            return at + 2;
        }
        if (0xd800..=0xdfff).contains(&u) { u = 0xfffd; }
        let n = if u < 128 { 1 } else if u < 2048 { 2 } else if u < 65536 { 3 } else { 4 };
        if self.p != 0 {
            for j in (1..n).rev() {
                store(self.p + at + j, 128 | (u as u8 & 63));
                u >>= 6;
            }
            let lead = if n == 1 { 0 } else { 256usize - (256 >> n) };
            store(self.p + at, lead as u8 | u as u8);
        }
        at + n
    }
    fn text(self, mut at: usize, s: Text) -> usize {
        let mut i = 0;
        while i < s.n {
            let u = if self.enc == UTF8 { s.scalar(i) } else { s.unit(i) as u32 };
            at = self.unit(at, u);
            i += 1 + (u > 65535) as usize;
        }
        at
    }
    fn newline(self, at: usize) -> usize { self.unit(self.unit(at, 13), 10) }
    fn lines(self, mut at: usize, s: Text) -> usize {
        let mut i = 0;
        while i < s.n {
            let end = s.line_end(i);
            at = self.newline(self.text(at, s.part(i, end - i)));
            i = s.next_line(end);
        }
        at
    }
    fn octet(self, at: usize, b: u8) -> usize {
        let next = self.unit(at, digit((b >> 4) as usize) as u32);
        self.unit(next, digit((b & 15) as usize) as u32)
    }
}

impl Text {
    // The pair is a half-open range of whole lines. A miss is an insertion
    // point at the end of the section or file.
    #[inline(always)]
    fn ini_range(self, r: Room, name: Text, key: bool) -> u64 {
        let mut start = self.n;
        let mut i = 0;
        while i < self.n {
            let end = self.line_end(i);
            let line = self.part(i, end - i).strip(true);
            let next = self.next_line(end);
            if key {
                let eq = line.key_end();
                if eq < line.n && same_ini(r, line.take(eq).strip(true), name) {
                    return address(i as u32, next as u32);
                }
            } else if line.header() {
                if start != self.n { return address(start as u32, i as u32); }
                if same_ini(r, line.part(1, line.n - 2).strip(true), name) { start = i; }
            }
            i = next;
        }
        address(start as u32, self.n as u32)
    }
    #[inline(always)]
    fn section_body(self, range: u64) -> Text {
        let i = self.next_line(self.line_end(range as u32 as usize));
        self.part(i, (range >> 32) as usize - i)
    }
    #[inline(always)]
    fn ini_value(self, r: Room, key: Text, fallback: Text) -> Text {
        let i = self.ini_range(r, key, true) as u32 as usize;
        if i == self.n { return fallback.strip(false); }
        let line = self.part(i, self.line_end(i) - i);
        line.after(line.key_end() + 1).unquote()
    }
    fn ini_list(self, out: usize, room: usize, wide: bool, names: bool,
        section: bool, spare: bool) -> i32 {
        if room == 0 { return 0; }
        let mut i = 0;
        let mut used = 0;
        while i < self.n {
            let end = self.line_end(i);
            let mut line = self.part(i, end - i).strip(true);
            i = self.next_line(end);
            if names {
                if !line.header() { continue; }
                line = line.part(1, line.n - 2).strip(true);
            } else if section {
                if line.n == 0 || line.at(0) == 59 { continue; }
            } else {
                let eq = line.key_end();
                if eq == line.n { continue; }
                line = line.take(eq).strip(true);
            }
            let keep = line.n.min(room.saturating_sub(used));
            print_text(out, used, line.take(keep), wide);
            used += line.n;
            if used < room { write_char(out, used, 0, wide); }
            used += 1;
            if used >= room { break; }
        }
        if used + 1 + spare as usize > room {
            used = room.saturating_sub(2);
            write_char(out, room - 1, 0, wide);
        }
        write_char(out, used, 0, wide);
        used as i32
    }
    fn unpack(self, out: usize, n: usize) -> i32 {
        if self.n < 2 || self.n & 1 != 0 || self.n / 2 - 1 != n { return BAD_LENGTH(); }
        let mut sum = 0u8;
        for i in 0..=n {
            let v = hex(self, i * 2, 2);
            if v > 255 || (i == n && v as u8 != sum) { return INVALID_DATA(); }
            sum = sum.wrapping_add(v as u8);
        }
        for i in 0..n { store(out + i, hex(self, i * 2, 2) as u8); }
        1
    }
}

impl Room {
    fn ini_path(self) -> i32 {
        let name = self.text(A);
        let cwd = self.text(B);
        if !self.wide(A, LIMIT() as usize) || !self.wide(B, LIMIT() as usize)
            || !self.wide(OUT, i32::MAX as usize) { return BAD_RANGE(); }
        let absolute = (name.drive() != 0 && sep(name.at(2)))
            || (sep(name.at(0)) && sep(name.at(1)));
        let bare = name.cut(true) == 0;
        let prefix = if absolute { 0 } else if bare { 11 }
            else if sep(name.at(0)) { 2 } else { cwd.n + (cwd.last() != BS) as usize };
        if !absolute && !bare && cwd.drive() == 0 { return INVALID_PATH(); }
        let out = self.text(OUT);
        let n = name.n + prefix;
        if n >= out.n { return n as i32 + 1; }
        if bare {
            ascii_word(out, 0, 0x4f444e49575c3a43);
            ascii_word(out, 8, 0x5c5357);
        } else if prefix != 0 {
            cwd.take(prefix.min(cwd.n)).send(out, 0);
            if prefix > cwd.n { out.set(cwd.n, BS); }
        }
        slashes(name, out, prefix);
        out.set(n, 0);
        n as i32
    }
    fn ini_get(self, r: Room, op: i32, wide: bool, fallback: usize, text: Text) -> i32 {
        let out = self.ptr(OUT);
        let bytes = self.len(OUT);
        let room = bytes >> wide as usize;
        let section = self.text(C);
        let key = self.text(D);
        let names = op == INI_NAMES() || section.p == 0;
        let list = op == INI_SECTION();
        if list && (section.p == 0 || room == 0) { return INVALID_PARAMETER(); }
        let lines = if names { text } else { text.section_body(text.ini_range(r, section, false)) };
        let empty = text.take(0);
        if op == INI_INT() || op == INI_STRUCT() {
            let value = if names || key.p == 0 { empty } else { lines.ini_value(r, key, empty) };
            if op == INI_STRUCT() { return value.unpack(out, bytes); }
            if bytes != 4 { return BAD_RANGE(); }
            put_long(out, value.integer(fallback) as u32);
            return 1;
        }
        if wide && bytes & 1 != 0 { return BAD_RANGE(); }
        if names || key.p == 0 || list {
            return lines.ini_list(out, room, wide, names, list, op == INI_NAMES());
        }
        if room == 0 { return 0; }
        let value = lines.ini_value(r, key, self.text(E));
        let n = print_text(out, 0, value.take(value.n.min(room - 1)), wide);
        write_char(out, n, 0, wide);
        n as i32
    }
    fn rewrite(self, dst: Encoder, text: Text, begin: usize, end: usize,
        header: bool, op: i32) -> usize {
        let mut at = dst.lines(mark_size(dst.enc), text.take(begin));
        let value = self.text(E);
        if header && value.p != 0 {
            at = dst.text(dst.unit(at, 91), self.text(C));
            at = dst.newline(dst.unit(at, 93));
        }
        if value.p != 0 && op == INI_REPLACE() {
            let mut i = 0;
            while i < value.n && value.unit(i) != 0 {
                let start = i;
                while i < value.n && value.unit(i) != 0 { i += 1; }
                at = dst.newline(dst.text(at, value.part(start, i - start)));
                i += 1;
            }
        } else if value.p != 0 && self.ptr(D) != 0 {
            at = dst.unit(dst.text(at, self.text(D)), 61);
            if op == INI_PACK() {
                let mut sum = 0u8;
                for i in 0..self.len(E) {
                    let b = byte(value.p + i);
                    sum = sum.wrapping_add(b);
                    at = dst.octet(at, b);
                }
                at = dst.octet(at, sum);
            } else { at = dst.text(at, value); }
            at = dst.newline(at);
        }
        dst.lines(at, text.after(end))
    }
    fn ini_edit(self, t: Tree, r: Room, op: i32, slot: usize, stamp: u64, text: Text,
        enc: usize, loans: Room, count: usize) -> i32 {
        let range = text.ini_range(r, self.text(C), false);
        let mut begin = range as u32 as usize;
        let mut end = (range >> 32) as usize;
        let key = self.text(D);
        let whole = op == INI_REPLACE() || key.p == 0;
        let header = op == INI_REPLACE() || (!whole && begin == end);
        if !whole && begin != end {
            let lines = text.section_body(range);
            let part = lines.ini_range(r, key, true);
            begin = end - lines.n + part as u32 as usize;
            end = end - lines.n + (part >> 32) as usize;
        }
        let delete = self.ptr(E) == 0 || (whole && op != INI_REPLACE());
        if delete && begin == end && (slot != 0 || op == INI_REPLACE()) { return 1; }
        let path = self.text(A);
        if t.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
        if slot != 0 && t.data_node(slot).get(ATTR) & 1 != 0 { return ACCESS_DENIED(); }
        if t.conflicts(r, path, slot, 3, 7) { return SHARING_VIOLATION(); }
        let bytes = self.rewrite(Encoder { p: 0, enc }, text, begin, end, header, op);
        if count & FLAT != 0 && bytes > self.len(B) { return DISK_FULL(); }
        if bytes > PROFILE_BYTES { return NO_ROOM(); }
        // A successful rewrite must still fit the next decode, including new CRs.
        let units = if enc == ANSI { bytes } else if enc == UTF8 {
            let wide = self.rewrite(Encoder { p: 0, enc: LE }, text, begin, end, header, op);
            (wide - mark_size(LE)) / 2
        } else { (bytes - mark_size(enc)) / 2 };
        if units > 2 * UNITS { return NO_ROOM(); }
        let p = r.area(STAGE).p;
        self.rewrite(Encoder { p, enc }, text, begin, end, header, op);
        self.save_profile(t, r, slot, stamp, bytes, loans, count)
    }
    fn ini(self, t: Tree, r: Room, op: i32, arg: usize, aux: usize, stamp: u64,
        loans: Room, count: usize) -> i32 {
        if op == INI_PATH() { return self.ini_path(); }
        let wide = arg & 0x80000000 != 0;
        let number = arg & 0x7fffffff;
        let edit = op >= INI_WRITE();
        if !self.wide(A, LIMIT() as usize) || !self.wide(C, 4096) || !self.wide(D, 4096)
            || (op != INI_PACK() && !self.wide(E, 65536)) || self.len(E) > 131072
            || (edit && self.len(OUT) != 0) { return BAD_RANGE(); }
        if edit && self.ptr(C) == 0 {
            if op != INI_REPLACE() && self.ptr(A) != 0 && self.ptr(D) == 0 && self.ptr(E) == 0 {
                return 1;
            }
            return NOT_FOUND();
        }
        let path = self.text(A);
        if path.p == 0 && (edit || op == INI_SECTION()) { return NOT_FOUND(); }
        if !valid_path(path) { return INVALID_PATH(); }
        let found = if path.p == 0 { NOT_FOUND() } else { t.find(r, path) };
        if found == BAD_LAYOUT() { return found; }
        let slot = found.max(0) as usize;
        let mut size = 0;
        if slot == 0 {
            if number != 0 { return BAD_LAYOUT(); }
            if edit && found != NOT_FOUND() { return PATH_NOT_FOUND(); }
        } else {
            if !t.valid_file(slot) { return BAD_LAYOUT(); }
            let node = t.data_node(slot);
            if node.directory_bit() {
                if edit { return ACCESS_DENIED(); }
                return self.ini_get(r, op, wide, aux, path.take(0));
            }
            if !t.named_file(t.owner(slot), number) { return BAD_LAYOUT(); }
            if t.has_pins(number) && loans.0 != t.pinned(t.pin_start(number)).0 { return BUSY(); }
            if t.node(slot).get(FLAGS) & PENDING != 0 { return ACCESS_DENIED(); }
            if t.conflicts(r, path, slot, 1, 7) {
                if self.0 != r.request().0 && !edit && op != INI_SECTION() {
                    let result = self.ini_get(r, op, wide, aux, path.take(0));
                    if result < 0 { return result; }
                }
                return SHARING_VIOLATION();
            }
            if edit && t.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
            if edit && node.get(ATTR) & 1 != 0 { return ACCESS_DENIED(); }
            if node.get_pair(SIZE) > PROFILE_BYTES as u64 { return NO_ROOM(); }
            size = node.get_pair(SIZE) as usize;
        }
        let p = r.area(STAGE).p;
        if size != 0 {
            let code = t.preview(t.owner(slot), 0, size, p, loans, count, Room(self.ptr(B)));
            if code < 0 {
                Room(p).clear((size + 3) / 4);
                return code;
            }
        }
        let enc = encoding(p, size);
        let work = r.area(WORK);
        let n = decode_ini(p, size, enc, work);
        let result = if n < 0 { n }
            else if edit {
                self.ini_edit(t, r, op, slot, stamp, work.take(n as usize), enc, loans, count)
            }
            else { self.ini_get(r, op, wide, aux, work.take(n as usize)) };
        Room(work.p).clear(if n < 0 { UNITS } else { (n as usize + 1) / 2 });
        Room(p).clear(if edit { PROFILE_BYTES / 4 } else { (size + 3) / 4 });
        result
    }
}

fn instant(year: i64, month: i64, day: i64, hour: i64, minute: i64, second: i64, ms: i64) -> i64 {
    if year < 1601 || !(1..=12).contains(&month) || day < 1 || hour > 23
        || minute > 59 || second > 59 || ms > 999 { return i64::MIN; }
    let date = month_start(year, month) + day - 1;
    if date >= month_start(year, month + 1) { return i64::MIN; }
    date * DAY_MS + ((hour * 60 + minute) * 60 + second) * 1000 + ms
}
fn field(p: usize, i: usize) -> i64 { short_at(p + i * 2) as i64 }
fn system_ms(p: usize) -> i64 {
    instant(field(p, 0), field(p, 1), field(p, 3), field(p, 4), field(p, 5),
        field(p, 6), field(p, 7))
}
fn dos_ms(p: usize) -> i64 {
    let date = field(p, 0);
    let time = field(p, 1);
    instant(1980 + (date >> 9), date >> 5 & 15, date & 31, time >> 11,
        time >> 5 & 63, (time & 31) * 2, 0)
}
fn transition(rule: usize, year: i64) -> i64 {
    let month = field(rule, 1);
    let first = month_start(year, month);
    let mut day = field(rule, 3);
    if field(rule, 0) == 0 {
        day = 1 + (field(rule, 2) - weekday(first) + 7) % 7 + (day.min(5) - 1) * 7;
        if day > month_start(year, month + 1) - first { day -= 7; }
    }
    (first + day - 1) * DAY_MS + ((field(rule, 4) * 60 + field(rule, 5)) * 60
        + field(rule, 6)) * 1000 + field(rule, 7)
}
fn shift_zone(p: usize, ms: i64, local: bool, rules: i64) -> i64 {
    if p == 0 { return ms; }
    let sign = if local { -1 } else { 1 };
    let bias = long_at(p) as i32 as i64 * 60000;
    let standard = p + 68;
    let daylight = p + 152;
    if field(standard, 1) == 0 || field(daylight, 1) == 0 { return ms + sign * bias; }
    let winter = bias + long_at(p + 84) as i32 as i64 * 60000;
    let summer = bias + long_at(p + 168) as i32 as i64 * 60000;
    let year = if rules != 0 { rules } else { year_of(if local { ms - winter } else { ms }) };
    let mut start = transition(daylight, year);
    let mut end = transition(standard, year);
    if local {
        start += winter;
        end += summer;
        if field(daylight, 1) == 1 && field(daylight, 3) == 1
            && field(daylight, 4) == 0 && field(daylight, 6) == 0 { start = i64::MIN; }
    }
    let dst = if start < end { ms >= start && ms < end } else { ms < end || ms >= start };
    ms + sign * if dst { summer } else { winter }
}

impl Room {
    fn clock(self, t: Tree, r: Room, op: i32, arg: usize) -> i32 {
        if op == SET_CLOCK() { return PRIVILEGE_NOT_HELD(); }
        if op >= GET_TIME() { return self.file_info(t, r, op, arg); }
        let p = self.ptr(A);
        let out = self.ptr(OUT);
        let room = self.len(OUT);
        if op == UTC_ZONE() || op == UTC_DYNAMIC() {
            let bytes = if op == UTC_ZONE() { 172 } else { 432 };
            if room < bytes { return INVALID_PARAMETER(); }
            unsafe { write_bytes(out as *mut u8, 0, bytes); }
            put_quad(out + 4, 0x0043_0054_0055);
            put_quad(out + 88, 0x0043_0054_0055);
            if bytes == 432 { put_quad(out + 172, 0x0043_0054_0055); }
            return 0;
        }
        let zone = op == ZONE_LOCAL() || op == ZONE_UTC();
        let size = if op == FROM_DOS() { 4 } else if zone || op == FROM_SYSTEM() { 16 } else { 8 };
        if self.len(A) != size { return INVALID_PARAMETER(); }
        if op == COMPARE_TIME() {
            if self.len(B) != 8 || room < 4 { return BAD_RANGE(); }
            let cmp = quad_at(p).cmp(&quad_at(self.ptr(B)));
            put_long(out, cmp as i32 as u32);
            return 1;
        }
        let need = if op == TO_DOS() { 4 } else if op == TO_SYSTEM() || zone { 16 } else { 8 };
        if room < need { return INVALID_PARAMETER(); }
        if op == FROM_DOS() || op == FROM_SYSTEM() || zone {
            let ms = if size == 4 { dos_ms(p) } else { system_ms(p) };
            if ms == i64::MIN { return INVALID_PARAMETER(); }
            if zone {
                if self.ptr(B) != 0 && self.len(B) != 172 { return BAD_RANGE(); }
                system_time(out, shift_zone(self.ptr(B), ms, op == ZONE_LOCAL(), 0));
            } else { put_quad(out, ticks(ms as u64)); }
            return 1;
        }
        let time = quad_at(p);
        if op == LOCAL_FILE() { put_quad(out, time); return 1; }
        if time > i64::MAX as u64 { return INVALID_PARAMETER(); }
        let delta = time as i64 - FILETIME_EPOCH as i64;
        if op == TO_SYSTEM() { system_time(out, delta / 10000); return 1; }
        // The reference rounds the Number conversion first, then rounds up
        // to an even second. A tick beyond the last date may still round down.
        let units = delta as f64 / 10000.0 / 2000.0;
        let even = (units as i64 + (units > units as i64 as f64) as i64) * 2000;
        if even < DOS_EPOCH as i64 || even > year_start(2108) * DAY_MS - 2000 {
            return INVALID_PARAMETER();
        }
        let date = calendar(even);
        let seconds = (even % DAY_MS / 1000) as u32;
        put_short(out, ((date as u16 - 1980) << 9) | ((date >> 16 & 255) as u16) << 5
            | (date >> 24) as u16);
        let packed = (seconds / 3600) << 11 | (seconds / 60 % 60) << 5 | seconds % 60 / 2;
        put_short(out + 2, packed as u16);
        1
    }
    fn file_info(self, t: Tree, r: Room, op: i32, id: usize) -> i32 {
        let row = t.resolve(id);
        if row < 0 { return row; }
        let alias = t.row(row as usize);
        let slot = t.row(alias.get(DESCRIPTION)).get(FILE);
        if slot == 0 { return NOT_FOUND(); }
        let node = t.data_node(slot);
        if op == SET_TIME() {
            if alias.get(GRANT) & 256 == 0 { return ACCESS_DENIED(); }
            if self.ptr(A) == 0 { return 1; }
            if self.len(A) != 8 { return BAD_RANGE(); }
            let value = quad_at(self.ptr(A));
            if value >= FILETIME_EPOCH && t.head.get(SEALED) == 0 {
                node.put_pair(MS, (value - FILETIME_EPOCH) / 10000);
            }
            return 1;
        }
        let out = self.ptr(OUT);
        let room = self.len(OUT);
        if op == NAME_INFO() {
            if room < 4 { return BAD_LENGTH(); }
            let mut end = 0;
            let mut at = slot;
            while at != ROOT {
                if !t.valid_file(at) { return BAD_LAYOUT(); }
                end += t.node(at).get(LENGTH) + 1;
                if end > UNITS { return BAD_LAYOUT(); }
                at = t.parent(at);
            }
            let work = r.area(WORK);
            t.save_key(slot, Room(work.p), 0, end.saturating_sub(1));
            let name = work.part(1, end.max(1));
            name.set(0, BS);
            // The handler records the UTF-16 byte length but writes only the first
            // unit of each code point. Keep the remaining bytes zero.
            let mut used = 0;
            let mut i = 0;
            while i < name.n {
                let step = 1 + (name.scalar(i) > 65535) as usize;
                name.set(used, name.unit(i));
                used += 1;
                i += step;
            }
            for j in used..name.n { name.set(j, 0); }
            put_long(out, (name.n * 2) as u32);
            let take = (room - 4).min(name.n * 2);
            if take != 0 {
                unsafe { copy(name.p as *const u8, (out + 4) as *mut u8, take); }
            }
            Room(work.p).clear(1 + (name.n + 1) / 2);
            return if take < name.n * 2 { MORE_DATA() } else { 1 };
        }
        // Fixed lengths in bytes for handle, basic, standard and tag information.
        let need = if op == GET_TIME() { 24 }
            else { ((0x08182834u32 >> (8 * (op - HANDLE_INFO()))) & 255) as usize };
        if room < need { return BAD_LENGTH(); }
        let links = if op == HANDLE_INFO() || op == STANDARD_INFO() { t.links(slot) } else { 1 };
        if links == 0 { return BAD_LAYOUT(); }
        let number = if op == HANDLE_INFO() { t.file_id(slot) } else { 0 };
        if number < 0 { return number; }
        let attr = node.attributes(t.head.get(SEALED) != 0, t.node(slot)) as u32;
        let time = ticks(node.get_pair(MS));
        let size = node.get_pair(SIZE);
        unsafe { write_bytes(out as *mut u8, 0, need); }
        if op == STANDARD_INFO() {
            put_quad(out, size.wrapping_add(4095) & !4095);
            put_quad(out + 8, size);
            put_long(out + 16, links as u32);
            store(out + 20, (t.node(slot).get(FLAGS) & PENDING != 0
                || t.row(alias.get(DESCRIPTION)).get(ON_CLOSE) != 0) as u8);
            store(out + 21, node.directory_bit() as u8);
        } else if op == TAG_INFO() {
            put_long(out, attr);
            put_long(out + 4, node.get(TAG) as u32);
        } else {
            let start = out + if op == HANDLE_INFO() { 4 } else { 0 };
            put_quad(start, time);
            put_quad(start + 8, time);
            put_quad(start + 16, time);
            if op == HANDLE_INFO() {
                put_long(out, attr);
                put_long(out + 28, SERIAL);
                put_long(out + 32, (size >> 32) as u32);
                put_long(out + 36, size as u32);
                put_long(out + 40, links as u32);
                put_long(out + 48, number as u32);
            } else if op == BASIC_INFO() {
                put_quad(out + 24, time);
                put_long(out + 32, attr);
            }
        }
        1
    }
}

// A process lends its drive catalogue on each call. Order, independently of
// the drive mask, determines device numbering and the first default root.
const SERIAL: u32 = 0xb0771f42;
const FIXED_SIZE: u64 = 67 << 29;
const FIXED_FREE: u64 = 51 << 29;
const LETTERS: usize = 1;
const CURRENT: usize = 2;
const BELOW_ROOT: usize = 3;
const NEXT_FIND: usize = 4;
const DEFINITIONS: usize = 5;
const MOUNTS: usize = 6;
const MOUNT_WORDS: usize = 134;
const FINDS: usize = MOUNTS + 26 * MOUNT_WORDS;
const TARGETS: usize = FINDS + 32 * 3;
const TARGET_WORDS: usize = 164;
const CATALOG: usize = TARGETS + 32 * TARGET_WORDS;
const FIRST_FIND: usize = 0x7f3e0000;

fn write_hex(out: Text, at: usize, n: usize, mut v: u32) {
    for k in (0..n).rev() {
        let d = digit((v & 15) as usize);
        out.set(at + k, if d > 57 { d + 32 } else { d });
        v >>= 4;
    }
}
fn guid(out: Text, letter: u16) -> usize {
    ascii_word(out, 0, 0x756c6f565c3f5c5c);
    ascii_word(out, 8, 0x7b656d);
    write_hex(out, 11, 8, SERIAL ^ letter as u32);
    ascii_word(out, 19, 0x31312d373730622d);
    ascii_word(out, 27, 0x2d303030382d6665);
    write_hex(out, 35, 4, letter as u32);
    write_hex(out, 39, 8, SERIAL);
    out.set(47, 125);
    out.set(48, BS);
    49
}
fn guid_shape(path: Text) -> bool {
    if path.n != 49 || !path.literal() || path.last() != BS || path.unit(47) != 125
        || path.unit(10) != 123 { return false; }
    for i in 0..6 {
        if ascii_upper(path.unit(4 + i)) != (0x454d554c4f56u64 >> (8 * i)) as u8 as u16 {
            return false;
        }
    }
    for i in 11..47 {
        if path.unit(i) != 45 && hex(path, i, 1) == u32::MAX { return false; }
    }
    true
}
fn root_text(out: Text, at: usize, letter: u16) -> usize {
    out.set(at, letter);
    out.set(at + 1, COLON);
    out.set(at + 2, BS);
    at + 3
}
fn terminated(out: usize, text: Text, wide: bool) {
    let n = print_text(out, 0, text, wide);
    write_char(out, n, 0, wide);
}

impl Room {
    fn mount(self, i: usize) -> Room { Room(self.0 + 4 * (MOUNTS + i * MOUNT_WORDS)) }
    fn cursor(self, i: usize) -> Room { Room(self.0 + 4 * (FINDS + i * 3)) }
    fn target(self, i: usize) -> Room { Room(self.0 + 4 * (TARGETS + i * TARGET_WORDS)) }
    fn drive_at(self, letter: u16) -> Room {
        for i in 0..self.get(LETTERS) {
            let item = self.mount(i);
            if item.get(0) == letter as usize { return item; }
        }
        Room(0)
    }
    fn catalog_valid(self) -> bool {
        if self.get(0) != DRIVE_VERSION() as usize || self.get(LETTERS) > 26
            || !(65..=90).contains(&self.get(CURRENT)) || self.get(BELOW_ROOT) > 1
            || !(FIRST_FIND..=0x7ffffffc).contains(&self.get(NEXT_FIND))
            || self.get(NEXT_FIND) & 3 != 0 || self.get(DEFINITIONS) > 32 { return false; }
        let mut mask = 0;
        for i in 0..self.get(LETTERS) {
            let m = self.mount(i);
            let d = m.get(0);
            if !(65..=90).contains(&d) || m.get(1) > 2 || m.get(5) > 255
                || mask & (1 << (d - 65)) != 0 { return false; }
            mask |= 1 << (d - 65);
        }
        for i in 0..32 {
            let c = self.cursor(i);
            if c.get(0) != 0 && (c.get(0) < FIRST_FIND || c.get(0) >= self.get(NEXT_FIND)
                || c.get(0) & 3 != 0 || c.get(1) == 0 || c.get(1) > c.get(2)
                || c.get(2) > self.get(LETTERS)) { return false; }
        }
        for i in 0..self.get(DEFINITIONS) {
            if self.target(i).get(0) > 64 || self.target(i).get(1) > 260 { return false; }
        }
        true
    }
    fn mount_drive(self, r: Room, letter: usize, kind: usize, q: Room, size: u64) -> i32 {
        if !(65..=90).contains(&letter) || kind > 2 { return INVALID_PARAMETER(); }
        if self.drive_at(letter as u16).0 != 0 { return ALREADY_EXISTS(); }
        let i = self.get(LETTERS);
        if i >= 26 { return NO_ROOM(); }
        let m = self.mount(i);
        if kind == 2 {
            let index = Room(q.ptr(B));
            if index.0 & 3 != 0 || index.disc_entry(r, q.len(B), r.area(WORK)) != NOT_FOUND() {
                return BAD_LAYOUT();
            }
            self.add_disc(index, letter);
            return 1;
        } else {
            if !q.wide(B, 255) || (kind == 1 && q.len(C) != 4) { return BAD_RANGE(); }
            m.put(1, kind);
            m.put(2, if kind == 0 { SERIAL as usize } else { long_at(q.ptr(C)) as usize });
            m.put_pair(3, if kind == 0 { FIXED_SIZE } else { size });
            let n = if kind == 0 && q.ptr(B) == 0 { ascii_word(m.area(6), 0, 0x7966696c74746f42) }
                else { q.text(B).send(m.area(6), 0) };
            m.put(5, n);
        }
        m.put(0, letter);
        self.put(LETTERS, i + 1);
        1
    }
    fn label(self) -> Text { self.area(6).take(self.get(5)) }
    fn cd(self) -> bool { self.get(1) != 0 }
    fn component(self) -> u32 {
        if self.get(1) == 2 { 110 } else if self.cd() { 221 } else { 255 }
    }
    fn fs_flags(self) -> u32 {
        if self.get(1) == 2 { 0x80005 } else if self.cd() { 0x80001 } else { 0x100008e }
    }
    #[inline(always)]
    fn system_name(self, out: Text) -> Text {
        ascii_word(out, 0, if self.cd() { 0x53464443 } else { 0x5346544e });
        out.take(4)
    }
    fn free(self) -> u64 { if self.cd() { 0 } else { FIXED_FREE } }
    fn clusters(self) -> u64 {
        let bytes = self.get_pair(3);
        if self.cd() { bytes / 2048 + (bytes % 2048 != 0) as u64 } else { bytes / 4096 }
    }
    fn geometry(self, p: usize) {
        put_long(p, if self.cd() { 1 } else { 8 });
        put_long(p + 4, if self.cd() { 2048 } else { 512 });
    }
    fn device_name(self, out: Text, letter: u16) -> usize {
        let cd = self.drive_at(letter).cd();
        let mut number = (!cd) as u16;
        for i in 0..self.get(LETTERS) {
            let m = self.mount(i);
            if m.get(0) == letter as usize { break; }
            if m.cd() == cd { number += 1; }
        }
        ascii_word(out, 0, 0x5c6563697665445c);
        let mut n = if cd { ascii_word(out, 8, 0x6d6f526443) } else {
            ascii_word(out, 8, 0x6b73696464726148);
            ascii_word(out, 16, 0x656d756c6f56)
        };
        if number >= 10 { out.set(n, 48 + number / 10); n += 1; }
        out.set(n, 48 + number % 10);
        n + 1
    }
    fn point(self, q: Room, work: Text, index: usize) -> i32 {
        if index / 2 >= self.get(LETTERS) { return -18; }
        let letter = self.mount(index / 2).get(0) as u16;
        let n = if index & 1 == 0 {
            ascii_word(work, 0, 0x69766544736f445c);
            ascii_word(work, 8, 0x5c736563);
            work.set(12, letter);
            work.set(13, COLON);
            14
        } else {
            guid(work, letter);
            ascii_word(work, 0, 0x5c3f3f5c);
            48
        };
        let device = work.part(64, 0);
        let len = self.device_name(device, letter);
        if q.len(D) < 12 || q.len(E) < (len + 1) * 2 || q.len(OUT) < (n + 1) * 2 {
            return BAD_RANGE();
        }
        put_long(q.ptr(D), SERIAL);
        put_quad(q.ptr(D) + 4, (index as u64 / 2 + 1) << 20);
        terminated(q.ptr(E), device.take(len), true);
        terminated(q.ptr(OUT), work.take(n), true);
        1
    }
    fn volume_find(self, t: Tree, r: Room, op: i32, id: usize, out: usize, room: usize, wide: bool,
        work: Text) -> i32 {
        let shared = self.0 == t.drive_table().0;
        if !shared && r.get(PROCESS) != 0 { return UNSUPPORTED(); }
        let first = op == VOLUME_FIRST();
        let key = if first { 0 } else { id };
        if !first && id == 0 { return INVALID_PARAMETER(); }
        for i in 0..32 {
            let c = self.cursor(i);
            if c.get(0) != key { continue; }
            if !first && shared && t.head.get(VOLUME_OWNERS + i) != r.get(PROCESS) {
                return INVALID_PARAMETER();
            }
            if op == VOLUME_CLOSE() {
                if shared { t.head.put(VOLUME_OWNERS + i, 0); }
                c.clear(3);
                return 1;
            }
            let at = if first { 0 } else { c.get(1) };
            let count = if first { self.get(LETTERS) } else { c.get(2) };
            if at >= count { return -18; }
            if room < 50 { return -206; }
            let token = self.get(NEXT_FIND);
            if first && token == 0x7ffffffc { return NO_ROOM(); }
            let n = guid(work, self.mount(at).get(0) as u16);
            terminated(out, work.take(n), wide);
            c.put(1, at + 1);
            if !first { return 1; }
            self.put(NEXT_FIND, token + 4);
            if shared { t.head.put(VOLUME_OWNERS + i, r.get(PROCESS)); }
            c.put(0, token);
            c.put(2, count);
            return token as i32;
        }
        if first { NO_ROOM() } else { INVALID_PARAMETER() }
    }
}

impl Room {
    fn link_name(self) -> Text { self.area(2).take(self.get(0)) }
    fn link_path(self) -> Text { self.area(34).take(self.get(1)) }
    fn defined(self, r: Room, name: Text) -> Room {
        for i in (0..self.get(DEFINITIONS)).rev() {
            let item = self.target(i);
            if same_ini(r, item.link_name(), name) { return item; }
        }
        Room(0)
    }
    fn define(self, r: Room, name: Text, target: Text, flags: usize, work: Text) -> i32 {
        if name.p == 0 { return INVALID_PARAMETER(); }
        let count = self.get(DEFINITIONS);
        let given = target.p != 0;
        let path = if flags & 1 == 0 && given {
            ascii_word(work, 0, 0x5c3f3f5c);
            work.take(slashes(target, work, 4))
        } else { target };
        if flags & 2 != 0 {
            for i in (0..count).rev() {
                let item = self.target(i);
                if !same_ini(r, item.link_name(), name) { continue; }
                let old = item.link_path();
                if flags & 4 != 0 && given && (path.n != old.n
                    || (0..path.n).any(|j| old.unit(j) != path.unit(j))) { continue; }
                for j in i..count - 1 {
                    unsafe {
                        copy(self.target(j + 1).0 as *const u32,
                            self.target(j).0 as *mut u32, TARGET_WORDS);
                    }
                }
                self.target(count - 1).clear(TARGET_WORDS);
                self.put(DEFINITIONS, count - 1);
                return 1;
            }
            return NOT_FOUND();
        }
        if !given { return INVALID_PARAMETER(); }
        if count == 32 || name.n > 64 || path.n > 260 { return NO_ROOM(); }
        // Keep targets of one name together. Removing its oldest target must
        // preserve the name's enumeration position while any target remains.
        let mut at = count;
        let mut spelling = name;
        for i in (0..count).rev() {
            let old = self.target(i).link_name();
            if same_ini(r, old, name) {
                spelling = old;
                at = i + 1;
                break;
            }
        }
        if at < count {
            unsafe {
                copy(self.target(at).0 as *const u32, self.target(at + 1).0 as *mut u32,
                    (count - at) * TARGET_WORDS);
            }
            self.target(at).clear(TARGET_WORDS);
        }
        let item = self.target(at);
        item.put(0, spelling.send(item.area(2), 0));
        item.put(1, path.send(item.area(34), 0));
        self.put(DEFINITIONS, count + 1);
        1
    }
    fn names(self, r: Room, name: Text, logical: bool, out: Text) -> i32 {
        let mut n = 0;
        if !logical && name.p != 0 {
            let target = self.defined(r, name);
            if target.0 != 0 { n = target.link_path().send(out, 0); }
            else {
                if name.n != 2 || self.drive_at(name.drive()).0 == 0 { return NOT_FOUND(); }
                n = self.device_name(out, name.drive());
            }
            out.set(n, 0);
            n += 1;
        } else {
            for i in 0..self.get(LETTERS) {
                n = root_text(out, n, self.mount(i).get(0) as u16) - (!logical) as usize;
                out.set(n, 0);
                n += 1;
            }
            if !logical {
                for i in 0..self.get(DEFINITIONS) {
                    let s = self.target(i).link_name();
                    if s.n == 2 && self.drive_at(s.drive()).0 != 0 { continue; }
                    if (0..i).any(|j| same_ini(r, s, self.target(j).link_name())) { continue; }
                    n = s.send(out, n);
                    out.set(n, 0);
                    n += 1;
                }
            }
        }
        n as i32
    }
    fn volume_record(self, q: Room, work: Text, kind: usize, width: usize) -> i32 {
        let status = q.ptr(E);
        if !matches!(width, 4 | 8) || (status != 0 && q.len(E) < width * 2) { return BAD_RANGE(); }
        if self.0 == 0 { return 0xc0000008u32 as i32; }
        // One byte per FS_INFORMATION_CLASS. Zero marks an unsupported class.
        let fixed = if kind < 8 { ((0x20000c0818001200u64 >> (8 * kind)) & 255) as usize }
            else { 0 };
        if fixed == 0 { return 0xc0000003u32 as i32; }
        if q.len(OUT) < fixed { return 0xc0000004u32 as i32; }
        let out = q.ptr(OUT);
        let mut n = fixed;
        let mut code = 0;
        if kind == 1 || kind == 5 {
            let name = if kind == 1 { self.label() } else { self.system_name(work) };
            let size = name.n * 2;
            if kind == 1 {
                put_quad(out, if self.cd() { 0 } else { ticks(DOS_EPOCH) });
                put_long(out + 8, self.get(2) as u32);
                put_long(out + 12, size as u32);
                put_short(out + 16, 0);
            } else {
                put_long(out, self.fs_flags());
                put_long(out + 4, self.component());
                put_long(out + 8, size as u32);
            }
            n = (fixed + size).min(q.len(OUT));
            if n > fixed {
                unsafe { copy(name.p as *const u8, (out + fixed) as *mut u8, n - fixed); }
            }
            if n < fixed + size { code = 0x80000005u32 as i32; }
        } else if kind == 4 {
            put_long(out, if self.cd() { 2 } else { 7 });
            put_long(out + 4, if self.cd() { 35 } else { 32 });
        } else {
            put_quad(out, self.clusters());
            put_quad(out + 8, self.free() / 4096);
            if kind == 7 { put_quad(out + 16, self.free() / 4096); }
            self.geometry(out + fixed - 8);
        }
        if status != 0 {
            if width == 8 {
                put_quad(status, code as u32 as u64);
                put_quad(status + 8, n as u64);
            } else {
                put_long(status, code as u32);
                put_long(status + 4, n as u32);
            }
        }
        code
    }
    fn volume_info(self, q: Room, work: Text, wide: bool, handle: bool) -> i32 {
        if q.ptr(D) != 0 && q.len(D) < 12 { return BAD_RANGE(); }
        let err = if handle { BAD_LENGTH() } else { INVALID_PARAMETER() };
        let label = self.label();
        if q.ptr(OUT) != 0 {
            if (q.len(OUT) >> wide as usize) <= label.n { return err; }
            terminated(q.ptr(OUT), label, wide);
        }
        if q.ptr(E) != 0 {
            if (q.len(E) >> wide as usize) <= 4 { return err; }
            terminated(q.ptr(E), self.system_name(work), wide);
        }
        if q.ptr(D) != 0 {
            put_long(q.ptr(D), self.get(2) as u32);
            put_long(q.ptr(D) + 4, self.component());
            put_long(q.ptr(D) + 8, self.fs_flags());
        }
        1
    }
    fn volume_path(self, path: Text, work: Text, current: u16) -> i32 {
        if path.literal() {
            let drive = path.after(4);
            if drive.drive() != 0 && (drive.n == 2 || drive.at(2) == BS)
                && self.drive_at(drive.drive()).0 != 0 {
                path.take(4).send(work, 0);
                return root_text(work, 4, drive.unit(0)) as i32;
            }
            let letter = volume_letter(path);
            if path.n >= 49 && self.drive_at(letter).0 != 0 { return guid(work, letter) as i32; }
            return INVALID_NAME();
        }
        if path.unc() { return INVALID_NAME(); }
        let mut letter = current;
        if path.at(1) == COLON {
            letter = path.drive();
            if self.drive_at(letter).0 == 0 { return NOT_FOUND(); }
        }
        root_text(work, 0, letter) as i32
    }
    fn drive(self, t: Tree, r: Room, op: i32, arg: usize, aux: usize, x: u64) -> i32 {
        if self.ptr(A) & 3 != 0 || self.len(A) != CATALOG * 4 { return BAD_RANGE(); }
        let cat = Room(self.ptr(A));
        if op == DRIVE_INIT() {
            if !(65..=90).contains(&arg) || aux > 1 { return INVALID_PARAMETER(); }
            cat.clear(CATALOG);
            cat.put(0, DRIVE_VERSION() as usize);
            cat.put(CURRENT, arg);
            cat.put(BELOW_ROOT, aux);
            cat.put(NEXT_FIND, FIRST_FIND);
            return 1;
        }
        if !cat.catalog_valid() { return BAD_LAYOUT(); }
        if op == DRIVE_ADD() { return cat.mount_drive(r, arg, aux, self, x); }
        if op == VOLUME_QUERY() && !matches!(x, 4 | 8) { return BAD_RANGE(); }
        if !self.wide(B, LIMIT() as usize) || !self.wide(C, LIMIT() as usize) {
            return BAD_RANGE();
        }
        let wide = arg & 0x80000000 != 0;
        let raw = self.text(B);
        let path = r.area(WORK).take(raw.n);
        slashes(raw, path, 0);
        let work = r.area(WORK + UNITS / 2);
        let code = cat.drive_call(t, r, self, op, arg & 0x7fffffff, aux, x as usize,
            wide, path, work);
        Room(path.p).clear((raw.n + 1) / 2);
        Room(work.p).clear(if op == DOS_DEFINE() { (self.text(C).n + 5) / 2 }
            else if op == DOS_QUERY() { 1100 } else { 64 });
        code
    }
}

impl Room {
    #[inline(always)]
    fn drive_call(self, t: Tree, r: Room, q: Room, op: i32, arg: usize, aux: usize,
        width: usize, wide: bool, path: Text, work: Text) -> i32 {
        let out = q.ptr(OUT);
        let bytes = q.len(OUT);
        let room = bytes >> wide as usize;
        let raw = q.text(B);
        if op == MOUNT_SET() { return ACCESS_DENIED(); }
        if op == MOUNT_DELETE() { return -4390; }
        if op == MOUNT_POINTS() { return self.point(q, work, arg); }
        if op == HOST_NAME() || op == HOST_NAME_EX() {
            if q.len(D) < 4 || (op == HOST_NAME_EX() && arg > 7) { return INVALID_PARAMETER(); }
            let n = if op == HOST_NAME_EX() && arg & 3 == 2 { 0 }
                else { ascii_word(work, 0, 0x5946494c54544f42) };
            if room <= n {
                put_long(q.ptr(D), n as u32 + 1);
                return if op == HOST_NAME() { -111 } else { MORE_DATA() };
            }
            terminated(out, work.take(n), wide);
            put_long(q.ptr(D), n as u32);
            return 1;
        }
        if op == DRIVE_MASK() {
            let mut mask = 0;
            for i in 0..self.get(LETTERS) { mask |= 1 << (self.mount(i).get(0) - 65); }
            return mask;
        }
        if op == DOS_DEFINE() { return self.define(r, raw, q.text(C), arg, work); }
        if op == DRIVE_LIST() || op == DOS_QUERY() {
            let logical = op == DRIVE_LIST();
            let n = self.names(r, raw, logical, work);
            if n < 0 { return n; }
            if room <= n as usize { return if logical { n + 1 } else { -122 }; }
            terminated(out, work.take(n as usize), wide);
            return n + (!logical) as i32;
        }
        if (VOLUME_FIRST()..=VOLUME_CLOSE()).contains(&op) {
            return self.volume_find(t, r, op, arg, out, room, wide, work);
        }
        if op == VOLUME_PATH() {
            if raw.n == 0 || room == 0 { return INVALID_PARAMETER(); }
            let n = self.volume_path(path, work, t.active_drive(r, self) as u16);
            if n < 0 { return n; }
            if room < n as usize { return -206; }
            terminated(out, work.take((room - 1).min(n as usize)), wide);
            return 1;
        }
        let plain = if path.literal() || (path.unc() && path.at(2) == DOT && path.at(3) == BS) {
            path.after(4)
        } else { path };
        let own = if path.literal() && path.n == 49 && self.drive_at(volume_letter(path)).0 != 0 {
            volume_letter(path)
        } else { 0 };
        let current = t.active_drive(r, self) as u16;
        let first = if self.get(LETTERS) == 0 { 0 } else { self.mount(0).get(0) as u16 };
        if op == VOLUME_PATHS() {
            if q.ptr(D) != 0 && q.len(D) < 4 { return BAD_RANGE(); }
            if !guid_shape(raw) { return INVALID_NAME(); }
            if own == 0 { return NOT_FOUND(); }
            if q.ptr(D) != 0 { put_long(q.ptr(D), 5); }
            if room < 5 { return MORE_DATA(); }
            root_text(work, 0, own);
            work.set(3, 0);
            terminated(out, work.take(4), wide);
            return 1;
        }
        let letter = if own != 0 { own } else { plain.drive() };
        let root = plain.n == 3 && plain.at(2) == BS && plain.drive() != 0;
        if op == VOLUME_NAME() {
            if room < 50 { return -206; }
            if path.last() != BS { return INVALID_NAME(); }
            let drive = root && (!path.unc() || path.literal());
            if !drive && own == 0 { return if aux != 0 { -4390 } else { NOT_FOUND() }; }
            root_text(work, 0, letter);
            if self.defined(r, work.take(2)).0 != 0 { return INVALID_PARAMETER(); }
            if self.drive_at(letter).0 == 0 { return NOT_FOUND(); }
            let n = guid(work, letter);
            terminated(out, work.take(n), wide);
            return 1;
        }
        if op == VOLUME_LABEL() {
            let m = self.drive_at(if raw.n == 0 { first } else { plain.drive() });
            if m.0 == 0 { return INVALID_PARAMETER(); }
            if m.cd() { return WRITE_PROTECTED(); }
            if q.text(C).n > 255 { return NO_ROOM(); }
            m.put(5, q.text(C).send(m.area(6), 0));
            return 1;
        }
        if op == VOLUME_INFO() {
            let bare = plain.n == 2 && letter != 0
                && (letter != current || if r.get(PROCESS) == 0 {
                    self.get(BELOW_ROOT) == 0
                } else { t.cwd(r) <= ROOT });
            if raw.p != 0 && own == 0 && !root && !bare {
                return if path.last() == BS { -144 } else { INVALID_NAME() };
            }
            let m = self.drive_at(if raw.p == 0 { first } else { letter });
            if m.0 == 0 { return INVALID_PARAMETER(); }
            return m.volume_info(q, work, wide, false);
        }
        if op == HANDLE_VOLUME() || op == VOLUME_QUERY() {
            let row = t.resolve(arg);
            if row == BAD_LAYOUT() { return row; }
            let bound = t.head.get(DRIVE) as u16;
            let drive = if bound == 0 { letter } else { bound };
            let m = if row < 0 || (bound != 0 && raw.p != 0 && letter != bound) {
                Room(0)
            } else { self.drive_at(drive) };
            if op == VOLUME_QUERY() { return m.volume_record(q, work, aux, width); }
            if m.0 == 0 { return INVALID_HANDLE(); }
            return m.volume_info(q, work, true, true);
        }
        let implicit = raw.p == 0 || (path.n == 1 && path.at(0) == BS);
        let mut d = if implicit { current }
            else if own != 0 || plain.n == 2 || plain.at(2) == BS { letter } else { 0 };
        if op == DRIVE_BYTES() && d == 0 && path.n > 0 && !path.unc() { d = current; }
        let m = self.drive_at(d);
        if op == DRIVE_TYPE() {
            return if m.0 == 0 { 1 } else if m.cd() { 5 } else { 3 };
        }
        if m.0 == 0 { return PATH_NOT_FOUND(); }
        if op == DRIVE_BYTES() {
            if !implicit && !root && own == 0 && !(plain.n == 2 && plain.drive() != 0) {
                if aux == 1 { return PATH_NOT_FOUND(); }
                if aux == 2 { return NOT_A_DIRECTORY(); }
            }
            if bytes < 24 { return BAD_RANGE(); }
            put_quad(out, m.free());
            put_quad(out + 8, m.get_pair(3));
            put_quad(out + 16, m.free());
        } else {
            if bytes < 16 { return BAD_RANGE(); }
            m.geometry(out);
            put_long(out + 8, (m.free() / 4096) as u32);
            put_long(out + 12, m.clusters() as u32);
        }
        1
    }
}

// Preflight all folded paths before allocating nodes. Keep a directory as
// the representative if a folded name denotes both a directory and a file.
impl Room {
    fn path_bucket(self, r: Room, table: Room, mask: usize, name: Text) -> usize {
        let mut hash = 0u32;
        for i in 0..name.n {
            hash = hash.wrapping_mul(65599).wrapping_add(r.fold(name.unit(i)) as u32);
        }
        let mut bucket = (hash ^ (hash >> 16)) as usize & mask;
        loop {
            let at = table.get(bucket);
            if at == 0 || compare(r, Room(self.0 + at).iso_path(), name) == 0 {
                return bucket;
            }
            bucket = (bucket + 1) & mask;
        }
    }
    fn mount_iso(self, t: Tree, r: Room, table: Room, slots: usize) -> i32 {
        if t.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
        if t.head.get(HIGH) != ROOT || t.head.get(OPEN_HIGH) != 0
            || t.node(ROOT).get(CHILD) != 0 { return ALREADY_EXISTS(); }
        let count = self.get(2);
        let mut distinct = 0;
        let mut at = ISO_HEADER() as usize * 4;
        for _ in 0..count {
            let e = Room(self.0 + at);
            let name = e.iso_path();
            let cut = name.cut(false);
            if !valid_path(name) || name.n - cut != e.get(7) { return INVALID_PATH(); }
            if cut != 0 {
                let word = self.path_bucket(r, table, slots - 1, name.take(cut - 1));
                let parent = table.get(word);
                if parent == 0 || Room(self.0 + parent).get(1) & 2 == 0 { return BAD_LAYOUT(); }
            }
            let word = self.path_bucket(r, table, slots - 1, name);
            let old = table.get(word);
            if old == 0 {
                distinct += 1;
                if distinct >= t.head.get(SLOTS) { return NO_ROOM(); }
                if distinct > slots / 4 * 3 { return NEED_ISO_WORK(); }
            }
            if old == 0 || e.get(1) & 2 != 0 { table.put(word, at); }
            at += e.get(0) * 4;
        }
        // All parents precede their children and every distinct key fits.
        // The last file supplies its size and ISO_FETCH selects that same
        // source by folded path. A missing timestamp leaves the old one.
        at = ISO_HEADER() as usize * 4;
        for _ in 0..count {
            let e = Room(self.0 + at);
            let name = e.iso_path();
            let slot = t.find(r, name);
            let directory = e.get(1) & 2 != 0;
            let hidden = e.get(1) & 1;
            let time = e.get_pair(2);
            if slot > 0 {
                let node = t.node(slot as usize);
                node.put(DISC_ENTRY, at);
                node.put(FLAGS, node.get(FLAGS) | hidden * HIDDEN | directory as usize * DIR);
                let size = if node.directory_bit() { 0 } else { e.get_pair(4) };
                node.put_pair(SIZE, size);
                node.put_pair(STORED, size);
                if time != i64::MIN as u64 { node.put_pair(MS, time); }
            } else {
                let op = if directory { INDEX_DIR() } else { INDEX_FILE() };
                let modified = if time == i64::MIN as u64 { DOS_EPOCH } else { time };
                let created = t.create(r, name, op, hidden, modified, e.get_pair(4));
                t.node(created as usize).put(DISC_ENTRY, at);
            }
            at += e.get(0) * 4;
        }
        t.head.put(DISC, self.get(1));
        t.head.put(DISC + 1, self.get(3));
        t.head.put(DISC + 2, self.get(4));
        t.head.put(SEALED, 1);
        distinct as i32
    }
}

impl Tree {
    // Only the last component of stat is literal. Following an intermediate
    // junction restarts at root with the unused suffix still in the workspace.
    fn walk_path(self, r: Room, path: Text, follow: bool) -> i32 {
        let scratch = r.area(ROUTED);
        let mut used = 0;
        let mut rest = path;
        let mut at = ROOT;
        let mut hops = 0;
        let result = loop {
            if !self.valid_file(at) { break BAD_LAYOUT(); }
            if rest.n == 0 && !follow { break at as i32; }
            let node = self.data_node(at);
            if node.get(POINT) != 0 {
                let point = self.detail(node.get(POINT));
                if point.get(2) != 0 {
                    let target = point.target_text();
                    let sep = (target.n != 0 && rest.n != 0) as usize;
                    let len = target.n + sep + rest.n;
                    if hops >= 63 || len >= UNITS { break PATH_NOT_FOUND(); }
                    rest.send(scratch, target.n + sep);
                    target.send(scratch, 0);
                    if sep != 0 { scratch.set(target.n, BS); }
                    used = used.max(len);
                    rest = scratch.take(len);
                    hops += 1;
                    at = ROOT;
                    continue;
                }
            }
            if rest.n == 0 { break at as i32; }
            let mut end = 0;
            while end < rest.n && rest.unit(end) != BS { end += 1; }
            if !node.directory_bit() {
                break if end == rest.n { NOT_A_DIRECTORY() } else { PATH_NOT_FOUND() };
            }
            at = self.child(r, at, rest.take(end));
            if at == usize::MAX { break BAD_LAYOUT(); }
            if at == 0 { break if end == rest.n { NOT_FOUND() } else { PATH_NOT_FOUND() }; }
            rest = rest.after(end + 1);
        };
        if used != 0 { Room(scratch.p).clear((used + 1) / 2); }
        result
    }
}

// The zone database is a loan of complete years, in Windows enumeration order.
// A disabled dynamic key means the caller supplied its own transition rules.
#[inline(always)]
fn zone_key(p: usize) -> Text {
    let name = Text { p: p + 172, n: 128 };
    let mut len = 0;
    while len < name.n && name.unit(len) != 0 { len += 1; }
    name.take(len)
}
impl Room {
    fn rules(self, year: i64, by_year: bool) -> usize {
        let p = self.ptr(B);
        if p == 0 { return 0; }
        if !by_year && byte(p + 428) != 0 { return p; }
        let name = zone_key(p);
        if name.n == 3 && quad_at(name.p) == 0x0043_0054_0055 { return 0; }
        for i in 0..self.len(C) / ZONE_ROW() as usize {
            let at = self.ptr(C) + i * ZONE_ROW() as usize;
            if long_at(at) as i64 != year { continue; }
            let key = zone_key(at + 4);
            if name.n == key.n && (0..key.n).all(|j| name.unit(j) == key.unit(j)) {
                return at + 4;
            }
        }
        if by_year { usize::MAX } else { p }
    }
    fn dynamic_zone(self, op: i32, arg: usize, year: usize) -> i32 {
        if self.len(C) % ZONE_ROW() as usize != 0 || (self.ptr(B) | self.ptr(C)) & 1 != 0
            || (self.ptr(B) != 0 && self.len(B) != 432) { return BAD_RANGE(); }
        let out = self.ptr(OUT);
        let room = self.len(OUT);
        if op == ZONE_ENUM() {
            if room < 432 { return 87; }
            let mut index = 0;
            for i in 0..self.len(C) / ZONE_ROW() as usize {
                let at = self.ptr(C) + i * ZONE_ROW() as usize;
                if long_at(at) as usize != year { continue; }
                if index == arg {
                    unsafe { copy((at + 4) as *const u8, out as *mut u8, 432); }
                    return 0;
                }
                index += 1;
            }
            return 259;
        }
        if op == ZONE_YEAR() {
            if room < 172 { return INVALID_PARAMETER(); }
            let p = self.rules((arg & 65535) as i64, true);
            if p == usize::MAX { return NOT_FOUND(); }
            if p == 0 {
                unsafe { write_bytes(out as *mut u8, 0, 172); }
                put_quad(out + 4, 0x0043_0054_0055);
                put_quad(out + 88, 0x0043_0054_0055);
            } else {
                unsafe { copy(p as *const u8, out as *mut u8, 172); }
            }
            return 1;
        }
        if self.len(A) != 16 || room < 16 { return INVALID_PARAMETER(); }
        let p = self.ptr(A);
        let ms = system_ms(p);
        if ms == i64::MIN { return INVALID_PARAMETER(); }
        let local = op == DYNAMIC_LOCAL();
        let year = field(p, 0) - (local && field(p, 1) == 1 && field(p, 3) == 1) as i64;
        let mut result = shift_zone(self.rules(year, false), ms, local, year);
        if local && year_of(result) != year {
            result = shift_zone(self.rules(year + 1, false), ms, true, year + 1);
        }
        system_time(out, result);
        1
    }
}

// FILE_ID_BOTH_DIR_INFO records in a listing are packed without alignment
// gaps. Only the guest's output has gaps, and those bytes remain the guest's.
const DIR_FIXED: usize = 104;
const CURSOR_BYTES: usize = 16;

impl Tree {
    fn valid_children(self, folder: usize) -> bool {
        let root = self.node(folder).get(CHILD);
        if root != 0 && (!self.valid_file(root) || self.parent(root) != folder
            || self.node(root).get(UP) != 0) { return false; }
        for i in 2..=self.head.get(HIGH) {
            let item = self.node(i);
            if item.get(LENGTH) == 0 || item.get(PARENT) != folder { continue; }
            if !self.valid_file(i) { return false; }
            let up = item.get(UP);
            if up == 0 {
                if root != i { return false; }
            } else if !self.valid_file(up) || self.parent(up) != folder
                || priority(i) <= priority(up)
                || (self.node(up).get(LEFT) != i && self.node(up).get(RIGHT) != i) {
                return false;
            }
            for edge in LEFT..=RIGHT {
                let child = item.get(edge);
                if child == 0 { continue; }
                if !self.valid_file(child) || self.parent(child) != folder
                    || self.node(child).get(UP) != i || item.get(LEFT) == item.get(RIGHT) {
                    return false;
                }
            }
        }
        true
    }
    fn dir_record(self, at: usize, slot: usize, dots: usize, number: usize) {
        let node = self.data_node(slot);
        let name = self.node(slot).name();
        let units = if dots != 0 { dots } else { name.n };
        unsafe { write_bytes(at as *mut u8, 0, DIR_FIXED + 2 * units); }
        let time = ticks(node.get_pair(MS));
        for i in 1..=4 { put_quad(at + i * 8, time); }
        let size = if node.directory_bit() { 0 } else { node.get_pair(SIZE) };
        put_quad(at + 40, size);
        put_quad(at + 48, size.wrapping_add(4095) & !4095);
        put_long(at + 56, node.attributes(self.head.get(SEALED) != 0, self.node(slot)) as u32);
        put_long(at + 60, (units * 2) as u32);
        put_long(at + 96, number as u32);
        for i in 0..units {
            put_short(at + DIR_FIXED + i * 2, if dots != 0 { DOT } else { name.unit(i) });
        }
    }
    fn snapshot(self, folder: usize, id: usize, list: Room, room: usize, cap: usize) -> i32 {
        if !self.valid_children(folder) { return BAD_LAYOUT(); }
        let first = self.first(self.node(folder).get(CHILD));
        let dots = folder != ROOT;
        if !dots && first == 0 { return -18; }
        if dots && !self.valid_file(self.parent(folder)) { return BAD_LAYOUT(); }
        let initial = if dots { 1 } else { self.node(first).get(LENGTH) };
        if cap < DIR_FIXED + 2 * initial { return MORE_DATA(); }
        let mut writing = false;
        loop {
            let mut used = CURSOR_BYTES;
            let mut required = 0;
            let mut dot = if dots { 1 } else { 0 };
            let mut slot = if dots { folder } else { first };
            while slot != 0 {
                let key = if dot == 2 { self.parent(folder) } else { slot };
                let n = if dot != 0 { dot } else { self.node(slot).get(LENGTH) };
                if writing {
                    self.dir_record(list.0 + used, slot, dot, key);
                } else if self.data_node(key).get(ID) == 0 { required += 1; }
                used += DIR_FIXED + 2 * n;
                if used > room { return NO_ROOM(); }
                if dot == 1 { dot = 2; }
                else if dot == 2 { dot = 0; slot = first; }
                else { slot = self.next(slot); }
            }
            if writing {
                list.put(0, DIR_VERSION() as usize);
                list.put(1, id);
                list.put(2, used);
                list.put(3, CURSOR_BYTES);
                return 0;
            }
            if self.head.get(NEXT_ID) + required > 0x80000000 { return NO_ROOM(); }
            if list.0 == 0 { return used as i32; }
            writing = true;
        }
    }
}

impl Room {
    fn directory_info(self, t: Tree, r: Room, id: usize, restart: bool) -> i32 {
        let row = t.resolve(id);
        if row < 0 { return row; }
        let folder = t.row(t.row(row as usize).get(DESCRIPTION)).get(FILE);
        let cap = self.len(OUT);
        if cap == 0 { return BAD_LENGTH(); }
        if folder == 0 || !t.node(folder).directory_bit() { return INVALID_PARAMETER(); }
        let list = Room(self.ptr(A));
        if list.0 & 3 != 0 || self.len(A) < CURSOR_BYTES { return BAD_RANGE(); }
        if restart || list.get(0) == 0 {
            let code = t.snapshot(folder, id, list, self.len(A), cap);
            if code != 0 { return code; }
        }
        self.emit_directory(t, r, folder, id, list, cap)
    }
    fn emit_directory(self, t: Tree, r: Room, folder: usize, id: usize, list: Room,
        cap: usize) -> i32 {
        let end = list.get(2);
        let start = list.get(3);
        if list.get(0) != DIR_VERSION() as usize || list.get(1) != id
            || end > self.len(A) || start < CURSOR_BYTES || start > end
            || (start | end) & 1 != 0 { return BAD_LAYOUT(); }
        if start == end { return -18; }
        let mut writing = false;
        loop {
            let mut pos = start;
            let mut used = 0;
            let mut previous = 0;
            let mut ids = 0;
            while pos < end {
                if end - pos < DIR_FIXED { return BAD_LAYOUT(); }
                let p = list.0 + pos;
                let n = long_at(p + 60) as usize;
                if !(2..=MAX_NAME * 2).contains(&n) || n & 1 != 0 || n + DIR_FIXED > end - pos
                    || long_at(p) != 0 || long_at(p + 96) == 0 {
                    return BAD_LAYOUT();
                }
                let offset = (used + 7) & !7;
                if offset + DIR_FIXED + n > cap { break; }
                let name = Text { p: p + DIR_FIXED, n: n / 2 };
                let key = if !name.dots() { t.child(r, folder, name) }
                    else if name.n == 1 { folder } else { t.parent(folder) };
                if key == usize::MAX || key != 0 && !t.valid_file(key) { return BAD_LAYOUT(); }
                if !writing && key != 0 && t.data_node(key).get(ID) == 0 {
                    ids += 1;
                    if ids > 0x80000000 - t.head.get(NEXT_ID) { return NO_ROOM(); }
                }
                if writing {
                    let out = self.ptr(OUT);
                    if used != 0 { put_long(out + previous, (offset - previous) as u32); }
                    unsafe { copy(p as *const u8, (out + offset) as *mut u8, DIR_FIXED + n); }
                    put_long(out + offset, 0);
                    put_long(out + offset + 96, if key == 0 { 0 } else { t.file_id(key) as u32 });
                    let dest = out + offset + DIR_FIXED;
                    let mut i = 0;
                    let mut j = 0;
                    while i < name.n {
                        put_short(dest + j * 2, name.unit(i));
                        i += 1 + (name.scalar(i) > 65535) as usize;
                        j += 1;
                    }
                    while j < name.n { put_short(dest + j * 2, 0); j += 1; }
                    previous = offset;
                }
                used = offset + DIR_FIXED + n;
                pos += DIR_FIXED + n;
            }
            if used == 0 { return MORE_DATA(); }
            if writing { list.put(3, pos); return 1; }
            writing = true;
        }
    }
}

// Mount records are offsets into the volume. A source key survives deletion
// of its last visible name, even after the slot has been used for another file.
numbers! {
    SOURCE_FILE = 601, SOURCE_DIR = 602, WRITABLE_FILE = 603, WRITABLE_DIR = 604,
    SOURCE_KEY = 605, STORE_KEY = 606, HARD_LINK = 607, LINK_COUNT = 608,
    MAKE_SHORT = 609, SHORT_PATH = 610, LONG_PATH = 611, SET_POINT = 612,
    GET_POINT = 613, DROP_POINT = 614, POINT_TARGET = 615, RESTORE_ID = 616,
    SAVE_IDS = 617, OPEN_ID = 618, BIND_DRIVE = 619, ROUTE = 620, ENTER_DIR = 621,
    PROFILE_PATH = 622, NAMED_SIZE = 623, HIDE_SOURCE = 624, NATIVE_DIR = 625,
    INI_PAGED = 626, ISO_HANDLE = 627, NOT_SAME_DEVICE = -17, NOT_POINT = -4390,
    LOAD_IDS = 629, ID_VERSION = 0x494401, ISO_LOAD = 628, SWITCH_DIR = 630,
    LATE_FILE = 632, LATE_DIR = 633, LATE_REPLACE = 634,
}
const OPEN_POINT: usize = 0x00200000;
const MOUNT_TAG: usize = 0xa0000003;
const LINK_TAG: usize = 0xa000000c;

impl Room {
    #[inline(always)]
    fn short_name(self) -> Text { self.area(SHORT_NAME).take(self.get(SHORT_LEN)) }
    #[inline(always)]
    fn target_text(self) -> Text { self.area(3).take(self.get(0)) }
    fn point_bytes(self) -> usize { self.area(3 + (self.get(0) + 1) / 2).p }
}

impl Tree {
    fn pool_limit(self) -> usize { BASE_POOL + PER_SLOT * self.head.get(SLOTS) }
    fn source_table(self) -> Room { self.index(self.page_capacity()) }
    fn detail(self, offset: usize) -> Room {
        Room(self.source_table().0 + 4 * (self.head.get(SLOTS) + offset))
    }
    fn space(self, count: usize) -> bool {
        count <= self.pool_limit() - self.head.get(POOL_USED)
    }
    fn reserve(self, count: usize) -> usize {
        let start = self.head.get(POOL_USED);
        self.head.put(POOL_USED, start + count);
        start
    }
    fn valid_detail(self, n: Room) -> bool {
        let end = self.head.get(POOL_USED);
        let point = n.get(POINT);
        if (point == 0) != (n.get(TAG) == 0) { return false; }
        if point != 0 {
            if point >= end || end - point < 3 { return false; }
            let p = self.detail(point);
            if p.get(0) > LIMIT() as usize || p.get(1) > 16384 || p.get(2) > 1
                || 3 + (p.get(0) + 1) / 2 + (p.get(1) + 3) / 4 > end - point {
                return false;
            }
        }
        let src = n.get(SOURCE);
        if src != 0 && !self.valid_source(src) { return false; }
        let key = n.get(STORE_NAME);
        key == 0 || (key < end && self.detail(key).get(0) == n.get(LENGTH)
            && 1 + (n.get(LENGTH) + 1) / 2 <= end - key)
    }
    fn valid_source(self, at: usize) -> bool {
        let end = self.head.get(POOL_USED);
        if at >= end || end - at < 3 { return false; }
        let p = self.detail(at);
        p.get(0) <= LIMIT() as usize && p.get(1) > 0 && p.get(1) <= i32::MAX as usize
            && 3 + (p.get(0) + 1) / 2 <= end - at
    }
    fn owner(self, slot: usize) -> usize {
        let body = self.node(slot).get(BODY);
        if body == 0 { slot } else { body }
    }
    fn data_node(self, slot: usize) -> Room { self.node(self.owner(slot)) }
    fn can_release(self, slot: usize) -> bool {
        let id = self.node(slot).get(ID);
        self.links(slot) != 0 && (id == 0 || self.numbered(id) == slot)
    }
    fn links(self, slot: usize) -> usize {
        let owner = self.owner(slot);
        let mut at = owner;
        let mut found = false;
        let mut count = 0;
        while at != 0 {
            if count >= self.head.get(HIGH) || !self.valid_file(at)
                || self.owner(at) != owner { return 0; }
            found |= at == slot;
            at = self.node(at).get(SIBLING);
            count += 1;
        }
        if found { count } else { 0 }
    }
    // Keep the body slot, including all page, number and mapping references.
    // The next name moves into it with that name's outstanding opens.
    fn drop_name(self, r: Room, slot: usize) -> bool {
        let owner = self.owner(slot);
        let node = self.node(slot);
        let next = node.get(SIBLING);
        if owner == slot {
            if next == 0 { return false; }
            let heir = self.node(next);
            self.unlink(next);
            node.set_name(heir.get(PARENT), heir.name());
            node.put(STORE_NAME, heir.get(STORE_NAME));
            node.put(SHORT_LEN, heir.short_name().send(node.area(SHORT_NAME), 0));
            node.put(SIBLING, heir.get(SIBLING));
            let per_name = PENDING | HIDDEN;
            node.put(FLAGS, (node.get(FLAGS) & !per_name) | (heir.get(FLAGS) & per_name));
            for i in 1..=self.head.get(OPEN_HIGH) {
                let open = self.row(i);
                if open.get(REFS) != 0 && open.get(FILE) == next { open.put(FILE, slot); }
            }
            self.insert(r, slot);
            self.recycle(next);
        } else {
            let mut last = owner;
            while self.node(last).get(SIBLING) != slot { last = self.node(last).get(SIBLING); }
            self.node(last).put(SIBLING, next);
            self.recycle(slot);
        }
        true
    }
    fn link(self, r: Room, slot: usize, path: Text) -> i32 {
        if self.copy_hold(slot) { return BUSY(); }
        if self.node(slot).directory_bit() || self.node(slot).get(FLAGS) & PENDING != 0 {
            return ACCESS_DENIED();
        }
        let owner = self.owner(slot);
        let mut last = owner;
        if self.links(slot) == 0 { return BAD_LAYOUT(); }
        while self.node(last).get(SIBLING) != 0 { last = self.node(last).get(SIBLING); }
        let made = self.create(r, path, CREATE_FILE(), 0, 0, 0);
        if made < 0 { return made; }
        self.node(made as usize).put(BODY, owner);
        self.node(last).put(SIBLING, made as usize);
        1
    }
    fn fits_name(self, parent: usize, n: usize) -> bool {
        parent == ROOT || self.path_length(parent) + 1 + n <= LIMIT() as usize
    }
    #[inline(always)]
    fn store_name(self, slot: usize) -> Text {
        let n = self.node(slot);
        let key = n.get(STORE_NAME);
        if key == 0 { n.name() } else { self.detail(key).area(1).take(n.get(LENGTH)) }
    }
    #[inline(always)]
    fn part_name(self, slot: usize, op: i32) -> Text {
        let n = self.node(slot);
        if op == STORE_KEY() { return self.store_name(slot); }
        if op == SHORT_PATH() && n.get(SHORT_LEN) != 0 { n.short_name() } else { n.name() }
    }
    fn write_path(self, mut slot: usize, op: i32, out: Text) -> i32 {
        let mut size = 0;
        let mut at = slot;
        while at != ROOT {
            if !self.valid_file(at) { return BAD_LAYOUT(); }
            size += self.part_name(at, op).n + (size != 0) as usize;
            if size > LIMIT() as usize { return BAD_LAYOUT(); }
            at = self.parent(at);
        }
        if size >= out.n { return size as i32 + 1; }
        out.set(size, 0);
        let mut end = size;
        while slot != ROOT {
            let part = self.part_name(slot, op);
            end -= part.n;
            part.send(out, end);
            slot = self.parent(slot);
            if slot != ROOT { end -= 1; out.set(end, BS); }
        }
        size as i32
    }
    fn source_bucket(self, r: Room, path: Text) -> usize {
        let mut hash = 0u32;
        for i in 0..path.n {
            hash = hash.wrapping_mul(65599).wrapping_add(r.fold(path.unit(i)) as u32);
        }
        hash as usize % self.head.get(SLOTS).max(1)
    }
    fn source_at(self, r: Room, path: Text) -> i32 {
        let mut at = self.source_table().get(self.source_bucket(r, path));
        let mut left = self.head.get(POOL_USED);
        while at != 0 {
            if left == 0 || !self.valid_source(at) { return BAD_LAYOUT(); }
            let p = self.detail(at);
            if compare(r, path, p.target_text()) == 0 { return at as i32; }
            at = p.get(2);
            left -= 1;
        }
        0
    }
    fn enough_slots(self, mut count: usize) -> bool {
        let mut free = self.head.get(FREE);
        count = count.saturating_sub(self.head.get(SLOTS) - self.head.get(HIGH));
        while count > 0 {
            if free <= ROOT || free > self.head.get(HIGH) || self.node(free).get(LENGTH) != 0 {
                return false;
            }
            free = self.parent(free);
            count -= 1;
        }
        true
    }
    // A replacement names both the last backing and the observed file number.
    // A newer backing cannot be displaced by a delayed delivery.
    fn replace_source(self, r: Room, q: Room, layer: usize, flags: usize, ms: u64) -> i32 {
        if q.len(B) != 8 || q.len(C) != 8 || flags > 1 || layer == 0
            || layer > i32::MAX as usize { return BAD_RANGE(); }
        let prior = long_at(q.ptr(C)) as usize;
        let id = long_at(q.ptr(C) + 4) as usize;
        let size = quad_at(q.ptr(B));
        if prior == 0 || layer <= prior { return INVALID_PARAMETER(); }
        let found = self.find(r, q.text(A));
        if found < 0 { return found; }
        let slot = found as usize;
        if !self.valid_file(slot) { return BAD_LAYOUT(); }
        let n = self.node(slot);
        if n.get(SOURCE) == 0 || n.directory_bit() || n.get(WRITTEN) != 0
            || n.get(TAG) != 0 || n.get(BODY) != 0 || n.get(SIBLING) != 0
            || n.get(FLAGS) & PENDING != 0 { return ACCESS_DENIED(); }
        let key = self.detail(n.get(SOURCE));
        if n.get(ID) != id || compare(r, key.target_text(), q.text(A)) != 0 {
            return STALE_IO();
        }
        if key.get(1) == layer && size == n.get_pair(SIZE) && ms == n.get_pair(MS)
            && n.get(FLAGS) & HIDDEN == flags * HIDDEN { return 0; }
        if key.get(1) != prior { return STALE_IO(); }
        if self.denies_delete(slot) { return SHARING_VIOLATION(); }
        if self.held(slot) || self.has_pins(id)
            || self.locate_page(slot, 0) != self.locate_page(slot + 1, 0) { return BUSY(); }
        key.put(1, layer);
        n.put(FLAGS, (n.get(FLAGS) & !HIDDEN) | flags * HIDDEN);
        n.put_pair(MS, ms);
        n.put_pair(STORED, size);
        n.put_pair(SIZE, size);
        1
    }
    // Stream source entries in priority order, then writable entries. Implicit
    // directories claim their names too. A source file blocks every lower child.
    fn mount_entry(self, r: Room, q: Room, op: i32, layer: usize, flags: usize, ms: u64) -> i32 {
        let path = q.text(A);
        let writable = op == WRITABLE_FILE() || op == WRITABLE_DIR();
        let late = op == LATE_FILE() || op == LATE_DIR();
        let dir = op == SOURCE_DIR() || op == WRITABLE_DIR() || op == LATE_DIR();
        if path.n == 0 || flags > 1 || layer > i32::MAX as usize || (!writable && layer == 0)
            || (q.len(B) != 8 && (!dir || q.len(B) != 0)) { return INVALID_PARAMETER(); }
        let size = if q.len(B) == 8 { quad_at(q.ptr(B)) } else { 0 };
        if dir && size != 0 { return INVALID_PARAMETER(); }
        if !late && (self.head.get(OPEN_HIGH) != 0 || self.head.get(STREAM) != 0) {
            return BUSY();
        }
        let mut commit = false;
        loop {
            let mut parent = ROOT;
            let mut begin = 0;
            let mut slots = 0;
            let mut words = 0;
            while begin < path.n {
                let mut end = begin;
                while end < path.n && path.unit(end) != BS { end += 1; }
                let name = path.part(begin, end - begin);
                let last = end == path.n;
                let mut slot = if parent == 0 { 0 } else { self.child(r, parent, name) };
                if !commit {
                    if slot != 0 {
                        if !self.valid_file(slot) { return BAD_LAYOUT(); }
                        let n = self.node(slot);
                        if compare(r, name, n.name()) != 0 { return ALREADY_EXISTS(); }
                        if !writable && (last || !n.directory_bit()) { return 0; }
                        if n.get(ID) != 0 && last || n.get(TAG) != 0 || n.get(BODY) != 0
                            || n.get(SIBLING) != 0 { return BUSY(); }
                        if writable {
                            let stored = self.store_name(slot);
                            if !(0..name.n).all(|i| name.unit(i) == stored.unit(i)) {
                                words += 1 + (name.n + 1) / 2;
                            }
                        }
                    } else {
                        if late {
                            for i in 1..=self.head.get(OPEN_HIGH) {
                                if self.detached(r, self.row(i), path.take(end)) { return BUSY(); }
                            }
                        }
                        if !writable {
                            let old = self.source_at(r, path.take(end));
                            if old != 0 { return old.min(0); }
                            words += 3 + (end + 1) / 2;
                        }
                        slots += 1;
                    }
                } else {
                    if slot == 0 {
                        slot = self.allocate();
                        let n = self.node(slot);
                        n.set_name(parent, name);
                        n.put_pair(MS, DOS_EPOCH);
                        self.insert(r, slot);
                        if !writable {
                            let key = self.reserve(3 + (end + 1) / 2);
                            let p = self.detail(key);
                            let bucket = self.source_bucket(r, path.take(end));
                            p.put(0, path.take(end).send(p.area(3), 0));
                            p.put(1, layer);
                            p.put(2, self.source_table().get(bucket));
                            self.source_table().put(bucket, key);
                            n.put(SOURCE, key);
                        }
                    } else if writable {
                        let stored = self.store_name(slot);
                        if !(0..name.n).all(|i| name.unit(i) == stored.unit(i)) {
                            let key = self.reserve(1 + (name.n + 1) / 2);
                            self.detail(key).put(0, name.send(self.detail(key).area(1), 0));
                            self.node(slot).put(STORE_NAME, key);
                        }
                    }
                    let n = self.node(slot);
                    if !last || dir {
                        n.put(FLAGS, n.get(FLAGS) | DIR);
                        n.put_pair(SIZE, 0);
                        n.put_pair(STORED, 0);
                    }
                    if last {
                        if !writable {
                            n.put(FLAGS, n.get(FLAGS) | flags * HIDDEN);
                            n.put_pair(MS, ms);
                        } else { n.put(SOURCE, 0); }
                        if !n.directory_bit() {
                            n.put_pair(SIZE, size);
                            n.put_pair(STORED, size);
                        }
                    }
                }
                parent = slot;
                begin = end + 1;
            }
            if commit { return 1; }
            if !self.enough_slots(slots) || !self.space(words) { return NO_ROOM(); }
            commit = true;
        }
    }
}

impl Room {
    fn directory_target(self) -> bool {
        if self.get(1) < 20 { return false; }
        let p = self.point_bytes();
        let n = short_at(p + 10) as usize;
        let end = 20 + short_at(p + 8) as usize + n;
        n >= 2 && end <= self.get(1) && short_at(p + end - 2) == BS
    }
    fn text_reply(self, value: Text) -> i32 {
        if !self.wide(OUT, i32::MAX as usize) { return BAD_RANGE(); }
        let out = self.text(OUT);
        if out.n <= value.n { return value.n as i32 + 1; }
        value.send(out, 0);
        out.set(value.n, 0);
        value.n as i32
    }
    // Older session junctions retain just the target. Rebuild the substitute
    // and print names with their separate UTF-16 terminators on demand.
    fn legacy_point(self, target: Text, drive: usize) -> i32 {
        let length = target.n + 3;
        let bytes = 28 + 4 * length;
        if bytes > 16384 { return NO_ROOM(); }
        if bytes > self.len(OUT) { return bytes as i32; }
        let out = self.ptr(OUT);
        put_long(out, MOUNT_TAG as u32);
        put_long(out + 4, (bytes - 8) as u32);
        put_short(out + 8, 0);
        put_short(out + 10, (length * 2 + 8) as u16);
        put_short(out + 12, (length * 2 + 10) as u16);
        put_short(out + 14, (length * 2) as u16);
        put_quad(out + 16, 0x005c003f003f005c);
        for i in 0..2 {
            let start = out + 24 + i * (length * 2 + 2);
            put_short(start, if drive == 0 { 67 } else { drive as u16 });
            put_short(start + 2, COLON);
            put_short(start + 4, BS);
            for i in 0..target.n { put_short(start + 6 + 2 * i, target.unit(i)); }
            put_short(start + length * 2, 0);
        }
        if self.ptr(D) != 0 { put_long(self.ptr(D), MOUNT_TAG as u32); }
        bytes as i32
    }
    fn point_call(self, t: Tree, r: Room, name: usize, op: i32, arg: usize) -> i32 {
        if (op == SET_POINT() || op == DROP_POINT()) && t.copy_hold(name) { return BUSY(); }
        let n = t.data_node(name);
        let tag = n.get(TAG);
        let block = t.detail(n.get(POINT));
        if op != SET_POINT() {
            if tag == 0 { return NOT_POINT(); }
            if op == DROP_POINT() {
                if arg != 0 && arg != tag { return -4394; }
                n.put(TAG, 0);
                n.put(POINT, 0);
                return 1;
            }
            if op == POINT_TARGET() {
                return if block.get(2) == 0 { NOT_FOUND() }
                    else { self.text_reply(block.target_text()) };
            }
            let bytes = block.get(1);
            if self.ptr(D) != 0 && self.len(D) != 4 { return BAD_RANGE(); }
            if bytes == 0 && tag == MOUNT_TAG && block.get(2) != 0 {
                return self.legacy_point(block.target_text(), t.head.get(DRIVE));
            }
            if bytes > self.len(OUT) { return bytes as i32; }
            if bytes != 0 {
                unsafe { copy(block.point_bytes() as *const u8, self.ptr(OUT) as *mut u8, bytes); }
            }
            if self.ptr(D) != 0 { put_long(self.ptr(D), tag as u32); }
            return bytes as i32;
        }
        if name == ROOT { return ACCESS_DENIED(); }
        if n.get(CHILD) != 0 { return DIRECTORY_NOT_EMPTY(); }
        let bytes = self.len(B);
        if bytes > 16384 || !self.wide(C, LIMIT() as usize) { return BAD_RANGE(); }
        let p = self.ptr(B);
        let mut target = self.text(C);
        let work = r.area(WORK);
        let mut away = false;
        if arg < 2 { return -4393; }
        if bytes != 0 {
            let header = if arg >> 31 == 0 { 24 } else { 8 };
            if bytes < header || long_at(p) as usize != arg
                || short_at(p + 4) as usize + header != bytes { return -4392; }
            if arg == MOUNT_TAG || arg == LINK_TAG {
                let base = if arg == LINK_TAG { 20 } else { 16 };
                if bytes < base || p & 1 != 0 || target.p != 0 { return -4392; }
                let offset = short_at(p + 8) as usize;
                let len = short_at(p + 10) as usize;
                if (offset | len) & 1 != 0 || base + offset + len > bytes { return -4392; }
                let raw = Text { p: p + base + offset, n: len / 2 };
                if arg == LINK_TAG && long_at(p + 16) & 1 != 0 {
                    let path = self.text(A);
                    let prefix = if sep(raw.at(0)) { 0 } else { path.cut(false) };
                    let end = path.take(prefix).send(work, 0);
                    let size = slashes(raw, work, end);
                    target = work.take(reduce(work.take(size), 0, LOCAL));
                } else if raw.at(0) == BS && raw.at(1) == QM && raw.at(2) == QM
                    && raw.at(3) == BS && raw.after(4).drive() != 0
                    && (raw.n == 6 || raw.at(6) == BS) {
                    let letter = t.head.get(DRIVE);
                    away = raw.after(4).drive() as usize != if letter == 0 { 67 } else { letter };
                    if !away {
                        target = raw.after(7);
                        while target.last() == BS { target.n -= 1; }
                    }
                }
            }
        }
        if arg == MOUNT_TAG && !n.directory_bit() { return NOT_A_DIRECTORY(); }
        if arg == LINK_TAG && n.get_pair(SIZE) != 0 { return -4392; }
        if target.n >= UNITS || !valid_path(target) { return INVALID_PATH(); }
        let need = 3 + (target.n + 1) / 2 + (bytes + 3) / 4;
        let key = if tag != 0 && need <= 3 + (block.get(0) + 1) / 2 + (block.get(1) + 3) / 4 {
            n.get(POINT)
        } else {
            if !t.space(need) { return NO_ROOM(); }
            t.reserve(need)
        };
        let saved = t.detail(key);
        saved.put(0, target.send(saved.area(3), 0));
        saved.put(1, bytes);
        saved.put(2, (target.p != 0) as usize);
        if bytes != 0 {
            unsafe { copy(p as *const u8, saved.point_bytes() as *mut u8, bytes); }
        }
        n.put(POINT, key);
        n.put(TAG, arg);
        (!away) as i32
    }
}

fn dos_part(r: Room, name: Text, out: Text, max: usize) -> usize {
    let mut n = 0;
    for i in 0..name.n {
        let u = r.fold(name.unit(i));
        if u == DOT || u == SPACE { continue; }
        out.set(n, if u > 126 || matches!(u, 43 | 44 | 59 | 61 | 91 | 93) { 95 } else { u });
        n += 1;
        if n == max { break; }
    }
    n
}

impl Tree {
    // Opt in per name. The JS filesystem does not create alternate names.
    fn make_short(self, r: Room, slot: usize, given: Text) -> i32 {
        if slot == ROOT { return INVALID_PATH(); }
        let n = self.node(slot);
        let parent = self.parent(slot);
        let name = n.name();
        let tmp = r.area(WORK);
        let mut units = given.n;
        if given.p != 0 {
            if units > 12 || units != 0 && (given.dots() || legal(given, false) != 1) {
                return INVALID_NAME();
            }
            if units != 0 {
                let old = self.child(r, parent, given);
                if old == usize::MAX { return BAD_LAYOUT(); }
                if old != 0 && old != slot { return ALREADY_EXISTS(); }
                for i in 0..units { tmp.set(i, r.fold(given.unit(i))); }
            }
        } else {
            if n.get(SHORT_LEN) != 0 || legal(name, false) == 1 {
                return n.get(SHORT_LEN) as i32;
            }
            let mut dot = name.n;
            for i in 1..name.n {
                if name.unit(i) == DOT { dot = i; }
            }
            for serial in 1..=999999usize {
                let mut divisor = 1;
                let mut digits = 1;
                while serial / divisor >= 10 { divisor *= 10; digits += 1; }
                let mut i = dos_part(r, name.take(dot), tmp, 7 - digits);
                if i == 0 { tmp.set(0, 95); i = 1; }
                tmp.set(i, 126);
                i += 1;
                while divisor != 0 {
                    tmp.set(i, digit(serial / divisor % 10));
                    i += 1;
                    divisor /= 10;
                }
                let ext = dos_part(r, name.after(dot + 1), tmp.part(i + 1, 0), 3);
                if ext != 0 { tmp.set(i, DOT); i += 1 + ext; }
                let old = self.child(r, parent, tmp.take(i));
                if old == usize::MAX { return BAD_LAYOUT(); }
                if old == 0 { units = i; break; }
            }
            if units == 0 { return NO_ROOM(); }
        }
        let count = self.head.get(ALIASES) - (n.get(SHORT_LEN) != 0) as usize;
        self.head.put(ALIASES, count + (units != 0) as usize);
        n.put(SHORT_LEN, tmp.take(units).send(n.area(SHORT_NAME), 0));
        units as i32
    }

    fn save_ids(self, q: Room) -> i32 {
        if q.ptr(OUT) & 3 != 0 { return BAD_RANGE(); }
        let out = Room(q.ptr(OUT));
        let mut emit = false;
        loop {
            let mut at = 3;
            for i in 2..=self.head.get(HIGH) {
                let n = self.node(i);
                if n.get(LENGTH) == 0 || n.get(BODY) != 0
                    || n.get(ID) == 0 && n.get(FLAGS) & MARKED == 0 { continue; }
                if !self.valid_file(i) { return BAD_LAYOUT(); }
                let path = if emit { out.area(at + 4).take(UNITS) } else { Text { p: 0, n: 0 } };
                let size = self.write_path(i, STORE_KEY(), path);
                if size < 0 { return size; }
                let len = size as usize - (!emit) as usize;
                if emit {
                    out.put(at, n.get(ID));
                    out.put(at + 1, n.get(ATTR));
                    out.put(at + 2, (n.get(FLAGS) & MARKED != 0) as usize);
                    out.put(at + 3, len);
                    if len & 1 == 0 { path.set(len + 1, 0); }
                }
                at += 5 + len / 2;
                if at > i32::MAX as usize / 4 { return NO_ROOM(); }
            }
            if emit {
                out.put(0, ID_VERSION() as usize);
                out.put(1, at * 4);
                out.put(2, self.head.get(NEXT_ID));
            }
            if emit || at * 4 > q.len(OUT) { return (at * 4) as i32; }
            emit = true;
        }
    }
    fn restore_id(self, slot: usize, id: usize, flags: usize, attr: u64) -> i32 {
        let owner = self.owner(slot);
        let n = self.node(owner);
        if owner == ROOT || flags > 1 || attr > u32::MAX as u64
            || id > i32::MAX as usize || (id != 0 && id < 64) { return INVALID_PARAMETER(); }
        if flags == 1 && self.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
        if id != 0 && n.get(ID) == 0 {
            if self.numbered(id) != 0 { return ALREADY_EXISTS(); }
            self.number(owner, id);
            self.head.put(NEXT_ID, self.head.get(NEXT_ID).max(id + 1));
        } else if id != 0 && id != n.get(ID) { return ALREADY_EXISTS(); }
        if flags == 1 { n.set_attrs(attr as usize, true); }
        1
    }
    fn by_number(self, r: Room, q: Room, id: usize, rights: usize, access: u64) -> i32 {
        if q.ptr(OUT) & 3 != 0 || q.len(OUT) != 8 { return BAD_RANGE(); }
        let slot = self.numbered(id);
        if slot == 0 { return NOT_FOUND(); }
        if !self.valid_file(slot) { return BAD_LAYOUT(); }
        let path = r.area(WORK);
        let n = self.write_path(slot, LONG_PATH(), path.take(UNITS));
        if n < 0 { return n; }
        self.open_file(r, path.take(n as usize), rights, OPEN_EXISTING, access as u32 as usize,
            (access >> 32) as usize, 0, Room(q.ptr(OUT)), false, 0)
    }
}

impl Room {
    fn drive_route(self, t: Tree, r: Room, op: i32, arg: usize, aux: usize, x: u64) -> i32 {
        if self.ptr(A) & 3 != 0 || self.len(A) != CATALOG * 4 { return BAD_RANGE(); }
        let cat = Room(self.ptr(A));
        if !cat.catalog_valid() { return BAD_LAYOUT(); }
        let letter = t.head.get(DRIVE);
        if op == BIND_DRIVE() {
            if letter != 0 || t.head.get(OPEN_HIGH) != 0 { return BUSY(); }
            if aux == 2 && (self.ptr(B) & 3 != 0 || self.len(B) < ISO_HEADER() as usize * 4
                || !t.disc_matches(Room(self.ptr(B)), self.len(B))) { return BAD_LAYOUT(); }
            let code = cat.mount_drive(r, arg, aux, self, x);
            if code < 0 { return code; }
            t.head.put(DRIVE, arg);
            if aux != 0 { t.head.put(SEALED, 1); }
            return 1;
        }
        if !self.wide(B, LIMIT() as usize) || !self.wide(OUT, i32::MAX as usize) {
            return BAD_RANGE();
        }
        let raw = self.text(B);
        if op == ENTER_DIR() && raw.p == 0 {
            t.head.put(CURRENT_DIR, 0);
            return 1;
        }
        let profile = op == PROFILE_PATH();
        let bare = profile && raw.cut(true) == 0;
        let guid = volume_letter(raw);
        let explicit = route_letter(raw, profile);
        let drive = if explicit == 0 { t.active_drive(r, cat) } else { explicit as usize };
        if cat.drive_at(drive as u16).0 == 0 { return -15; }
        if drive != letter { return NOT_SAME_DEVICE(); }
        let name = r.area(STAGE);
        let mut path = raw;
        if bare {
            ascii_word(name, 0, 0x4f444e49575c3a43);
            ascii_word(name, 8, 0x5c5357);
            let end = if raw.p == 0 { ascii_word(name, 11, 0x696e692e6e6977) }
                else { raw.send(name, 11) };
            path = name.take(end);
        } else if guid != 0 {
            root_text(name, 0, guid);
            path = name.take(raw.after(49).send(name, 3));
        } else if !raw.literal() {
            let tail = raw.after(if explicit == 0 { 0 } else { 2 });
            if raw.n == 0 || (explicit == 0 && sep(tail.at(0)) && sep(tail.at(1))) {
                return INVALID_PATH();
            }
            root_text(name, 0, drive as u16);
            let mut end = 3;
            let cwd = t.cwd(r);
            if !sep(tail.at(0)) && cwd > ROOT {
                let size = t.write_path(cwd, LONG_PATH(), name.part(3, UNITS));
                if size < 0 { return size; }
                end += size as usize;
                name.set(end, BS);
                end += 1;
            }
            path = name.take(tail.send(name, end));
        }
        let work = r.area(WORK);
        let n = parse(r, path, RESOLVE(), work);
        if n < 0 { return n; }
        if op == ROUTE() && r.get(PROCESS) != 0 && r.get(TEMP + 1) != 0 {
            return UNSUPPORTED();
        }
        if r.get(TEMP + 1) != 0 || r.get(TEMP) & PATTERN() as usize != 0 {
            return INVALID_NAME();
        }
        let result = work.part(3, n as usize - 3);
        if result.n >= UNITS || !valid_path(result) { return INVALID_PATH(); }
        if op != ENTER_DIR() && op != K_CHDIR() { return self.text_reply(result); }
        let at = t.find(r, result);
        // The volume entry reports a missing directory as a path failure. Win32
        // distinguishes a missing last name from an inaccessible parent.
        if (op == ENTER_DIR() && at == NOT_FOUND())
            || (op == K_CHDIR() && at == NOT_A_DIRECTORY()) { return PATH_NOT_FOUND(); }
        if at < 0 { return at; }
        if !t.node(at as usize).directory_bit() { return NOT_A_DIRECTORY(); }
        if op == K_CHDIR() && r.get(PROCESS) != 0 {
            t.process(r.get(PROCESS)).put(PROC_DIR, at as usize);
            return 1;
        }
        t.head.put(CURRENT_DIR, at as usize);
        cat.put(CURRENT, drive);
        cat.put(BELOW_ROOT, (at as usize != ROOT) as usize);
        1
    }
    fn namespace(self, t: Tree, r: Room, op: i32, arg: usize, aux: usize, x: u64) -> i32 {
        if (BIND_DRIVE()..=PROFILE_PATH()).contains(&op) {
            let code = self.drive_route(t, r, op, arg, aux, x);
            Room(r.area(TEMP).p).clear(ROUTED - TEMP);
            return code;
        }
        if op == SAVE_IDS() { return t.save_ids(self); }
        if op == LOAD_IDS() { return self.load_ids(t, r); }
        if op == OPEN_ID() {
            let code = t.by_number(r, self, arg, aux, x);
            Room(r.area(WORK).p).clear(UNITS / 2);
            return code;
        }
        if !self.wide(A, LIMIT() as usize) { return BAD_RANGE(); }
        let path = self.text(A);
        if !valid_path(path) { return INVALID_PATH(); }
        let late = (LATE_FILE()..=LATE_REPLACE()).contains(&op);
        let change = late || op <= WRITABLE_DIR() || op == HARD_LINK() || op == SET_POINT()
            || op == DROP_POINT() || op == MAKE_SHORT() || op == HIDE_SOURCE();
        if change && t.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
        if op == LATE_REPLACE() { return t.replace_source(r, self, arg, aux, x); }
        if late || op <= WRITABLE_DIR() { return t.mount_entry(r, self, op, arg, aux, x); }
        let at = t.find(r, path);
        if at < 0 { return at; }
        let slot = at as usize;
        let n = t.data_node(slot);
        if op == HIDE_SOURCE() { return t.remove(r, slot, n.directory_bit()); }
        if op == RESTORE_ID() { return t.restore_id(slot, arg, aux, x); }
        if op == LINK_COUNT() {
            let count = t.links(slot);
            return if count == 0 { BAD_LAYOUT() } else { count as i32 };
        }
        if op == NAMED_SIZE() {
            if self.len(OUT) != 8 { return BAD_RANGE(); }
            put_quad(self.ptr(OUT), n.get_pair(SIZE));
            return 1;
        }
        if op == HARD_LINK() {
            if !self.wide(B, LIMIT() as usize) { return BAD_RANGE(); }
            if !valid_path(self.text(B)) { return INVALID_PATH(); }
            if aux != 0 && aux != t.head.get(DRIVE) { return NOT_SAME_DEVICE(); }
            return t.link(r, slot, self.text(B));
        }
        if op == MAKE_SHORT() {
            if !self.wide(B, 12) { return BAD_RANGE(); }
            let code = t.make_short(r, slot, self.text(B));
            Room(r.area(WORK).p).clear(6);
            return code;
        }
        if (SET_POINT()..=POINT_TARGET()).contains(&op) {
            let code = self.point_call(t, r, slot, op, arg);
            if op == SET_POINT() { Room(r.area(WORK).p).clear(UNITS); }
            return code;
        }
        if op == SOURCE_KEY() {
            if n.get(SOURCE) == 0 { return NOT_FOUND(); }
            let source = t.detail(n.get(SOURCE));
            if self.len(D) != 4 { return BAD_RANGE(); }
            let result = self.text_reply(source.target_text());
            if result >= 0 && (result as usize) < self.text(OUT).n {
                put_long(self.ptr(D), source.get(1) as u32);
            }
            return result;
        }
        if !self.wide(OUT, i32::MAX as usize) { return BAD_RANGE(); }
        let key = if op == STORE_KEY() { t.owner(slot) } else { slot };
        t.write_path(key, op, self.text(OUT))
    }
}

impl Tree {
    fn disc_matches(self, index: Room, bytes: usize) -> bool {
        self.head.get(DISC) == bytes && self.head.get(DISC + 1) == index.get(3)
            && self.head.get(DISC + 2) == index.get(4) && self.head.get(SEALED) != 0
    }
}

impl Room {
    // ISO_LOAD hands an index directly to the volume and drive catalogue.
    // The granted destination is unpublished until all three fit.
    fn iso_load(self, t: Tree, r: Room, letter: usize) -> i32 {
        if !self.disc_runs(t) || self.ptr(E) == 0 || self.ptr(OUT) & 3 != 0
            || self.ptr(D) & 3 != 0 || self.len(D) != CATALOG * 4 { return BAD_RANGE(); }
        let cat = Room(self.ptr(D));
        if !cat.catalog_valid() { return BAD_LAYOUT(); }
        if !(65..=90).contains(&letter) { return INVALID_PARAMETER(); }
        if t.head.get(DRIVE) != 0 || cat.drive_at(letter as u16).0 != 0 {
            return ALREADY_EXISTS();
        }
        let index = Room(self.ptr(OUT));
        for i in 0..self.len(OUT) {
            if byte(index.0 + i) != 0 { return BAD_LAYOUT(); }
        }
        let bytes = self.iso_open(r, false);
        if bytes <= 0 || bytes as usize > self.len(OUT) { return bytes; }
        let table = self.iso_table(B, r);
        let slots = if self.ptr(B) == 0 { UNITS } else { self.len(B) / 4 };
        let status = index.mount_iso(t, r, table, slots);
        table.clear(slots);
        if status < 0 {
            index.clear(bytes as usize / 4);
            return status;
        }
        cat.add_disc(index, letter);
        t.head.put(DRIVE, letter);
        bytes
    }
    fn add_disc(self, index: Room, letter: usize) {
        let i = self.get(LETTERS);
        let m = self.mount(i);
        m.put(0, letter);
        m.put(1, 1 + index.get(6));
        m.put(2, index.get(3));
        m.put_pair(3, index.get(4) as u64 * index.get(5) as u64);
        m.put(5, index.get(7));
        index.area(8).take(index.get(7)).send(m.area(6), 0);
        self.put(LETTERS, i + 1);
    }
    fn iso_handle(self, t: Tree, r: Room, id: usize, number: usize) -> i32 {
        if !self.disc_runs(t) || self.ptr(E) == 0 || self.ptr(B) & 3 != 0
            || self.len(B) < ISO_HEADER() as usize * 4 { return BAD_RANGE(); }
        let row = t.resolve(id);
        if row < 0 { return row; }
        let alias = t.row(row as usize);
        if alias.get(GRANT) & 1 == 0 { return ACCESS_DENIED(); }
        let open = t.row(alias.get(DESCRIPTION));
        let slot = open.get(FILE);
        let pos = open.get_pair(POSITION_AT);
        let count = self.disc_slice(t, r, slot, number, pos, false);
        if count > 0 { open.put_pair(POSITION_AT, pos + count as u64); }
        count
    }
    fn disc_slice(self, t: Tree, r: Room, slot: usize, number: usize, pos: u64,
        entire: bool) -> i32 {
        let index = Room(self.ptr(B));
        if !t.named_file(slot, number) || !t.disc_matches(index, self.len(B)) {
            return BAD_LAYOUT();
        }
        let item = t.node(slot);
        let offset = item.get(DISC_ENTRY);
        if offset == 0 || index.scan_index(r, self.len(B), r.area(WORK), offset) < 0 {
            return BAD_LAYOUT();
        }
        let entry = Room(index.0 + offset);
        if entry.get(1) & 2 != 0 || item.get_pair(SIZE) != entry.get_pair(4)
            || !t.owns_path(r, slot, entry.iso_path()) { return BAD_LAYOUT(); }
        let count = self.disc_read(entry, pos, false);
        if count < 0 { return count; }
        if entire && count as usize != self.len(OUT) { return IO_DEVICE(); }
        if count == 0 { return 0; }
        self.disc_read(entry, pos, true)
    }
}

// Read through dirty shared views without settling them. A later shortage
// while encoding or reserving the replacement must leave every view intact.
impl Tree {
    fn preview(self, slot: usize, start: u64, size: usize, p: usize, loans: Room, count: usize,
        reply: Room) -> i32 {
        let mut at = 0;
        while at < size {
            let base = start + at as u64;
            let take = (size - at).min(PAGE as usize);
            let used = self.used(slot, base, self.locate_page(slot, base)).min(take);
            let loan = loans.find_loan(count, base);
            let code = loan.require(count, self.node(slot).get(ID), base, used, 0, reply);
            if code != 0 { return code; }
            let data = loan.data(count, base);
            let dst = p + at;
            unsafe {
                if used != 0 { copy(data as *const u8, dst as *mut u8, used); }
                if used < take { write_bytes((dst + used) as *mut u8, 0, take - used); }
            }
            let mut writer = self.next_writer(slot, base, 0, FETCH, 0);
            while writer != 0 {
                let v = self.view(writer);
                let from = v.viewed(base);
                for i in 0..take.min(prefix(v.view_end(), base)) {
                    if !differs(dst, data, used, i) { store(dst + i, byte(from + i)); }
                }
                writer = self.next_writer(slot, base, 0, FETCH, v.get(V_ORDER));
            }
            at += take;
        }
        0
    }
}

impl Room {
    fn profile_loans(self, paged: bool) -> Room {
        Room(self.ptr(B).wrapping_add(if paged { 28 } else { 0 }))
    }
    fn profile_count(self, paged: bool) -> usize {
        if paged { self.len(B) / 28 - 1 } else { FLAT | self.len(B) }
    }
    fn paged_ini(self, t: Tree, r: Room, arg: usize, op: i32, stamp: u64) -> i32 {
        if !(INI_STRING()..=INI_PACK()).contains(&op) { return INVALID_PARAMETER(); }
        if self.ptr(B) & 3 != 0 || self.len(B) < 28 || self.len(B) % 28 != 0
            || self.len(B) > 50 * 28 { return BAD_RANGE(); }
        let loans = self.profile_loans(true);
        let count = self.profile_count(true);
        if !t.valid_loans(loans, count, 0, 0, self.ptr(B) as u64) { return BAD_RANGE(); }
        for i in 0..count {
            let grant = loans.loan(i);
            if self.intersects(grant.get_pair(L_ADDRESS), grant.get(L_ROOM) as u64) {
                return BAD_RANGE();
            }
        }
        self.ini(t, r, op, arg, Room(self.ptr(B)).get(6), stamp, loans, count)
    }
    fn save_profile(self, t: Tree, r: Room, slot: usize, stamp: u64, bytes: usize,
        loans: Room, count: usize) -> i32 {
        if slot != 0 && t.copy_hold(slot) { return BUSY(); }
        let owner = if slot != 0 { t.owner(slot) } else { 0 };
        let number = if owner != 0 { t.node(owner).get(ID) } else { 0 };
        let indexed = count & FLAT == 0 || owner != 0 && (t.mapped_as(owner) != 0
            || t.locate_page(owner, 0) != t.locate_page(owner + 1, 0));
        if owner != 0 && t.mapped_as(owner) != 0 && (bytes as u64) < t.node(owner).get_pair(SIZE) {
            return USER_MAPPED_FILE();
        }
        if indexed {
            if owner == 0 && t.head.get(NEXT_ID) > i32::MAX as usize { return NO_ROOM(); }
            let pages = (bytes + 4095) / 4096;
            let existing = if owner != 0 {
                t.locate_page(owner + 1, 0) - t.locate_page(owner, 0)
            } else { 0 };
            if t.head.get(PAGE_COUNT) - existing + pages > t.page_capacity()
                || pages > u32::MAX as usize - t.head.get(REVISION) { return NO_ROOM(); }
            for i in 0..pages {
                let base = i as u64 * PAGE;
                let need = prefix(bytes as u64, base);
                let code = loans.find_loan(count, base).require(count, number, base, 0, need,
                    Room(self.ptr(B)));
                if code != 0 { return code; }
            }
        }
        let target = if owner == 0 {
            let made = t.create(r, self.text(A), CREATE_FILE(), 0, stamp, 0);
            if made < 0 { return made; }
            made as usize
        } else { owner };
        let p = r.area(STAGE).p;
        let node = t.node(target);
        if indexed {
            if owner == 0 { t.file_id(target); }
            t.cut_pages(target, 0);
            node.put_pair(STORED, 0);
            let mut at = 0;
            while at < bytes {
                let base = at as u64;
                let length = prefix(bytes as u64, base);
                let dst = loans.find_loan(count, base).data(count, base);
                unsafe { copy((p + at) as *const u8, dst as *mut u8, length); }
                t.show(target, base, 0, length, dst, 0);
                t.changed(target, base, length, stamp);
                at += length;
            }
        } else if bytes != 0 {
            unsafe { copy(p as *const u8, self.ptr(B) as *mut u8, bytes); }
        }
        node.put(WRITTEN, 1);
        node.put_pair(SIZE, bytes as u64);
        node.put_pair(STORED, bytes as u64);
        node.put_pair(MS, stamp);
        1
    }
}

const NT_CURSOR: usize = 0x4e4401;
const NT_FIRST: u32 = 0xc000000f;
const NT_END: u32 = 0x80000006;
const NT_OVERFLOW: u32 = 0x80000005;

impl Tree {
    fn native_snapshot(self, r: Room, folder: usize, token: usize, list: Room, room: usize,
        mask: Text, numbered: bool) -> i32 {
        if !self.valid_children(folder) { return BAD_LAYOUT(); }
        if folder != ROOT && !self.valid_file(self.parent(folder)) { return BAD_LAYOUT(); }
        let base = 20 + mask.n * 2;
        if base > room { return NO_ROOM(); }
        let first = self.first(self.node(folder).get(CHILD));
        let dots = folder != ROOT;
        let mut writing = false;
        loop {
            let mut used = base;
            let mut ids = 0;
            let mut dot = if dots { 1 } else { 0 };
            let mut slot = if dots { folder } else { first };
            while slot != 0 {
                let name = if dot != 0 {
                    let tmp = r.area(WORK + 8192);
                    tmp.set(0, DOT);
                    tmp.set(1, DOT);
                    tmp.take(dot)
                } else { self.node(slot).name() };
                let short = self.node(slot).short_name();
                if mask.n == 0 || search(r, mask, name, r.area(WORK), true) != 0
                    || (dot == 0 && short.n != 0
                        && search(r, mask, short, r.area(WORK), true) != 0) {
                    let end = used + DIR_FIXED + 2 * name.n;
                    if end > room { return NO_ROOM(); }
                    if numbered && !writing {
                        let key = if dot == 2 { self.parent(folder) } else { slot };
                        if self.data_node(key).get(ID) == 0 { ids += 1; }
                        if ids > 0x80000000 - self.head.get(NEXT_ID) { return NO_ROOM(); }
                    }
                    if writing {
                        let p = list.0 + used;
                        self.dir_record(p, slot, dot, 0);
                        // A short name is counted in bytes even on a wide query.
                        if dot == 0 && short.n != 0 {
                            store(p + 68, (short.n * 2) as u8);
                            short.send(Text { p: p + 70, n: short.n }, 0);
                        }
                    }
                    used = end;
                }
                if dot == 1 { dot = 2; }
                else if dot == 2 { dot = 0; slot = first; }
                else { slot = self.next(slot); }
            }
            if list.0 == 0 { return used as i32; }
            if writing {
                list.put(0, NT_CURSOR);
                list.put(1, token);
                list.put(2, used);
                list.put(3, base);
                list.put(4, mask.send(list.area(5), 0));
                return 0;
            }
            writing = true;
        }
    }
}

impl Room {
    fn native_dir(self, t: Tree, r: Room, token: usize, kind: usize, flags: u64,
        key: usize) -> i32 {
        let row = t.resolve(token);
        if row < 0 { return if row == BAD_LAYOUT() { row } else { 0xc0000008u32 as i32 }; }
        let folder = t.row(t.row(row as usize).get(DESCRIPTION)).get(FILE);
        if folder == 0 || !t.node(folder).directory_bit() { return 0xc000000du32 as i32; }
        let fixed = if kind == 1 { 64 } else if kind == 2 { 68 } else if kind == 3 { 94 }
            else if kind == 12 { 12 } else if kind == 37 { 104 } else if kind == 38 { 80 }
            else { return 0xc0000003u32 as i32; };
        let cap = self.len(OUT);
        if cap < fixed { return 0xc0000004u32 as i32; }
        let list = Room(self.ptr(A));
        let room = self.len(A);
        let width = self.len(E);
        if flags > 3 || list.0 & 3 != 0 || room < 20 || !self.wide(B, MASK_LIMIT() as usize)
            || (self.ptr(E) != 0 && !matches!(width, 8 | 16)) { return BAD_RANGE(); }
        if list.get(0) != 0 && (list.get(0) != NT_CURSOR || list.get(1) != key
            || list.get(4) > MASK_LIMIT() as usize || list.get(2) > room
            || 20 + list.get(4) * 2 > list.get(3) || list.get(3) > list.get(2)
            || (list.get(2) | list.get(3)) & 1 != 0) { return BAD_LAYOUT(); }
        let fresh = list.get(0) == 0 || flags & 1 != 0;
        if fresh {
            let mask = if list.get(0) != 0 && self.ptr(B) == 0 {
                list.area(5).take(list.get(4))
            } else { self.text(B) };
            let code = t.native_snapshot(r, folder, key, list, room, mask, kind >= 37);
            Room(r.area(WORK).p).clear(8193);
            if code < 0 { return code; }
        }
        let start = list.get(3);
        let end = list.get(2);
        if start == end && fresh { return NT_FIRST as i32; }
        let mut writing = false;
        loop {
            let mut status = if start == end { NT_END } else { 0 };
            let mut pos = start;
            let mut used = 0;
            let mut prev = 0;
            let mut ids = 0;
            while pos < end {
                if end - pos < DIR_FIXED { return BAD_LAYOUT(); }
                let p = list.0 + pos;
                let len = long_at(p + 60) as usize;
                if !(2..=MAX_NAME * 2).contains(&len) || len & 1 != 0 || DIR_FIXED + len > end - pos
                    || long_at(p) != 0 || byte(p + 68) > 24 { return BAD_LAYOUT(); }
                let at = (used + 7) & !7;
                if at + fixed + len > cap {
                    if used != 0 { break; }
                    status = NT_OVERFLOW;
                }
                let name = Text { p: p + DIR_FIXED, n: len / 2 };
                let mut id = 0;
                if kind >= 37 {
                    let slot = if !name.dots() { t.child(r, folder, name) }
                        else if name.n == 1 { folder } else { t.parent(folder) };
                    if slot == usize::MAX { return BAD_LAYOUT(); }
                    if slot != 0 {
                        if !t.valid_file(slot) { return BAD_LAYOUT(); }
                        if writing { id = t.file_id(slot) as u32; }
                        else if t.data_node(slot).get(ID) == 0 { ids += 1; }
                    }
                }
                let next = (at + fixed + len).min(cap);
                if writing {
                    let out = self.ptr(OUT);
                    let dst = out + at;
                    unsafe { write_bytes((out + used) as *mut u8, 0, next - used); }
                    if used != 0 { put_long(out + prev, (at - prev) as u32); }
                    if kind == 12 {
                        put_long(dst + 8, len as u32);
                    } else {
                        let header = if kind == 38 { 68 } else { fixed };
                        unsafe { copy(p as *const u8, dst as *mut u8, header); }
                        if kind >= 37 { put_quad(dst + fixed - 8, id as u64); }
                    }
                    let n = (next - at - fixed) & !1;
                    if n > 0 {
                        unsafe { copy(name.p as *const u8, (dst + fixed) as *mut u8, n); }
                    }
                    prev = at;
                }
                used = next;
                pos += DIR_FIXED + len;
                if flags & 2 != 0 || status != 0 { break; }
            }
            if writing {
                list.put(3, pos);
                let block = self.ptr(E);
                if block == 0 { return status as i32; }
                put_long(block, status);
                if width == 8 { put_long(block + 4, used as u32); }
                else { put_quad(block, status as u64); put_quad(block + 8, used as u64); }
                return status as i32;
            }
            if ids > 0x80000000 - t.head.get(NEXT_ID) { return NO_ROOM(); }
            writing = true;
        }
    }
}

// The two attachments are owned as a pair. Neither volume can be returned
// while an invocation could still address it. Never wait for the other lock.
impl Tree {
    fn attached(self, slots: u32, local: u32, ticket: u32) -> bool {
        let r = room(local);
        self.valid(slots) && r.valid() && self.outside(slots, r.0 as u64, bytes() as u64)
            && self.workspaces(local, 0, 0, 0, 0, 0, 0) >= 0
            && r.get(0) == VERSION() as usize && r.get(VOLUME) == self.head.0 / 4
            && r.get(SESSION) == ticket as usize
    }
    fn cross_check(self, other: Tree, q: Room, read_only: bool) -> i32 {
        if !self.sane() || !self.valid_mappings() { return BAD_LAYOUT(); }
        if self.view_overlap(q.0 as u64, MEDIA_BYTES() as u64)
            || self.view_overlap(other.head.0 as u64,
                tree_bytes(other.head.get(SLOTS) as u32) as u64)
            || self.workspaces(0, other.head.0 as u64,
                tree_bytes(other.head.get(SLOTS) as u32) as u64, 0, 0, 0, 0) != 0 {
            return BAD_RANGE();
        }
        let status = q.validate_media(self);
        if status != 0 { return status; }
        if !read_only && self.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
        0
    }
    fn move_allowed(self, slot: usize) -> i32 {
        let item = self.node(slot);
        if !self.can_release(slot) { return BAD_LAYOUT(); }
        if self.has_pins(self.data_node(slot).get(ID)) { return BUSY(); }
        if self.current_hold(slot) || self.denies_delete(slot) {
            return SHARING_VIOLATION();
        }
        if item.get(FLAGS) & PENDING != 0 || self.mapped_as(slot) != 0 { return ACCESS_DENIED(); }
        if self.held(slot) && self.path_length(slot) > KEY_UNITS { return UNSUPPORTED(); }
        if item.directory_bit() {
            if !self.valid_children(slot) { return BAD_LAYOUT(); }
        } else {
            for i in 1..=self.head.get(OPEN_HIGH) {
                let open = self.row(i);
                if open.get(REFS) != 0 && open.get(FILE) == slot && open.get(INTENT) != 0
                    && (open.get(SHARE) & 1 == 0 || open.get(INTENT) & !1 != 0) {
                    return SHARING_VIOLATION();
                }
            }
        }
        0
    }
    fn drop_branch(self, r: Room, root: usize) {
        let mut slot = root;
        loop {
            let first = self.node(slot).get(CHILD);
            if first != 0 { slot = first; continue; }
            let parent = self.parent(slot);
            if self.held(slot) { self.detach_names(slot); }
            self.unlink(slot);
            self.release(r, slot);
            if slot == root { break; }
            slot = parent;
        }
    }
}

impl Room {
    fn switch_process(self, from: Tree, to: Tree, source: Room, target: Room) -> i32 {
        let prior = from.process(source.get(PROCESS));
        if prior.get(PROC_DIR) & FLAT != 0 || from.head.get(DRIVE) == 0
            || from.head.get(DRIVE) == to.head.get(DRIVE) || to.drive_table().get(0) == 0 {
            return BAD_LAYOUT();
        }
        if self.ptr(A) != 0 || self.ptr(B) == 0 || self.len(B) == 0
            || self.ptr(C) != 0 || self.ptr(D) != 0 || self.ptr(E) != 0 || self.ptr(OUT) != 0 {
            return BAD_RANGE();
        }
        let q = target.request();
        q.field(A, to.drive_table().0, CATALOG * 4);
        q.field(B, self.ptr(B), self.len(B));
        let code = q.drive_route(to, target, K_CHDIR(), 0, 0, 0);
        Room(target.area(TEMP).p).clear(ROUTED - TEMP);
        q.clear(PATH_ONE - REQUEST);
        if code == 1 {
            prior.put(PROC_DIR, prior.get(PROC_DIR) | FLAT);
            to.process(target.get(PROCESS)).put(PROC_OEM, prior.get(PROC_OEM));
        }
        code
    }
    fn switch_dir(self, from: Tree, to: Tree, r: Room) -> i32 {
        if self.ptr(A) & 3 != 0 || self.len(A) != CATALOG * 4 || self.ptr(B) == 0 {
            return BAD_RANGE();
        }
        let cat = Room(self.ptr(A));
        if !cat.catalog_valid() || cat.get(CURRENT) != from.head.get(DRIVE)
            || from.head.get(DRIVE) == to.head.get(DRIVE) { return BAD_LAYOUT(); }
        let code = self.namespace(to, r, ENTER_DIR(), 0, 0, 0);
        if code == 1 && from.head.get(CURRENT_DIR) != 0 {
            from.head.put(CURRENT_DIR, from.head.get(CURRENT_DIR) | FLAT);
        }
        code
    }
    fn move_loans(self, from: Tree, to: Tree, limit: usize) -> bool {
        if self.len(E) != 32 || self.ptr(E) & 3 != 0 { return false; }
        let mut field = C;
        while field <= D {
            let rows = Room(self.ptr(field));
            let count = self.len(field) / 28;
            if rows.0 & 3 != 0 || count > limit || self.len(field) != count * 28
                || !from.valid_loans(rows, count, 0, 0, self.ptr(E) as u64) { return false; }
            for i in 0..count {
                let p = rows.loan(i);
                let at = p.get_pair(L_ADDRESS);
                let len = p.get(L_ROOM) as u64;
                if len == 0 { continue; }
                if !to.pin(at, len) || to.view_overlap(at, len) || self.intersects(at, len) {
                    return false;
                }
                if field == D {
                    for j in 0..self.len(C) / 28 {
                        let other = Room(self.ptr(C)).loan(j);
                        if overlaps(at, len, other.get_pair(L_ADDRESS), other.get(L_ROOM) as u64) {
                            return false;
                        }
                    }
                }
            }
            field += 4;
        }
        true
    }
    // Page offsets are in the concatenation of the files in index order,
    // each rounded up to a page. Skip holes by jumping to the next dirty key.
    fn copy_body(self, from: Tree, owner: usize, to: Tree, target: usize, start: u64,
        stamp: u64) -> i32 {
        let node = from.node(owner);
        let size = node.get_pair(SIZE);
        let stored = node.get_pair(STORED);
        let id = node.get(ID);
        let first = from.pin_start(id);
        let pinned = self.len(C) == 0 && from.has_pins(id);
        let source = if pinned { from.pinned(first) } else { Room(self.ptr(C)) };
        let dest = Room(self.ptr(D));
        let a = if pinned { from.pin_length(id, first) } else { self.len(C) / 28 };
        let b = self.len(D) / 28;
        let mut base = 0;
        let mut pages = 0;
        while base < size {
            let i = from.locate_page(owner, base);
            if base >= stored {
                if i == from.head.get(PAGE_COUNT) || from.index(i).get(P_FILE) != owner { break; }
                base = from.index(i).get_pair(P_AT);
            }
            let used = from.used(owner, base, i);
            if used == 0 { base += PAGE; continue; }
            let key = start + base;
            let origin = if pinned { base } else { key };
            let src = source.find_loan(a, origin);
            let dst = dest.find_loan(b, key);
            if target == 0 {
                let reply = Room(self.ptr(E));
                let mut code = src.require(a, node.get(ID), key, used, 0, reply);
                if code == 0 { code = dst.require(b, node.get(ID), key, 0, used, reply); }
                if code != 0 {
                    if code == NEED_PAGE() { reply.put_pair(6, base); }
                    return code;
                }
            } else {
                unsafe {
                    copy(src.data(a, origin) as *const u8, dst.data(b, key) as *mut u8, used);
                }
                to.changed(target, base, used, stamp);
            }
            pages += 1;
            base += PAGE;
        }
        pages
    }
    fn copy_access(self, from: Tree, to: Tree, r: Room, root: usize, old: usize,
        new_only: bool) -> i32 {
        let src = from.owner(root);
        let n = from.node(src);
        let target = self.text(B);
        if n.directory_bit() || from.node(root).get(FLAGS) & PENDING != 0 {
            return ACCESS_DENIED();
        }
        if n.get(TAG) != 0 || n.get_pair(SIZE) > MAX_FILE { return UNSUPPORTED(); }
        if self.len(C) != 0 && from.has_pins(n.get(ID)) { return BUSY(); }
        if from.mapped_as(src) == 2 { return BUSY(); }
        if from.conflicts(r, self.text(A), root, 1, 7) { return SHARING_VIOLATION(); }
        if old != 0 {
            if from.head.0 == to.head.0 && root == old { return SHARING_VIOLATION(); }
            if new_only { return FILE_EXISTS(); }
            if !to.valid_file(old) { return BAD_LAYOUT(); }
            let prev = to.data_node(old);
            if from.head.0 == to.head.0 && src == to.owner(old) { return SHARING_VIOLATION(); }
            if prev.directory_bit() || prev.get(ATTR) & 1 != 0
                || to.node(old).get(FLAGS) & PENDING != 0 { return ACCESS_DENIED(); }
            if prev.get(TAG) != 0 { return UNSUPPORTED(); }
            if to.copy_hold(old) { return BUSY(); }
            if to.mapped_as(old) != 0 { return USER_MAPPED_FILE(); }
            if to.has_pins(prev.get(ID)) { return BUSY(); }
        }
        if to.conflicts(r, target, old, 2, 3) { return SHARING_VIOLATION(); }
        if (old == 0 || to.data_node(old).get(ID) == 0)
            && to.head.get(NEXT_ID) > i32::MAX as usize { return NO_ROOM(); }
        0
    }
    fn copy_file(self, from: Tree, to: Tree, r: Room, root: usize, old: usize,
        new_only: bool, stamp: u64) -> i32 {
        let code = self.copy_access(from, to, r, root, old, new_only);
        if code != 0 { return code; }
        let src = from.owner(root);
        let n = from.node(src);
        let target = self.text(B);
        let time = if n.get_pair(MS) == 0 { stamp } else { n.get_pair(MS) };
        let pages = self.copy_body(from, src, to, 0, 0, time);
        if pages < 0 { return pages; }
        let mut available = to.page_capacity() - to.head.get(PAGE_COUNT);
        if old != 0 {
            let body = to.owner(old);
            available += to.locate_page(body + 1, 0) - to.locate_page(body, 0);
        }
        if pages as usize > available
            || pages as usize > u32::MAX as usize - to.head.get(REVISION) { return NO_ROOM(); }
        let slot = if old != 0 {
            let body = to.owner(old);
            to.cut_pages(body, 0);
            to.node(body).put_pair(STORED, 0);
            body
        } else {
            let made = to.create(r, target, CREATE_FILE(), 0, time, 0);
            if made < 0 { return made; }
            made as usize
        };
        let number = to.file_id(slot);
        let item = to.node(slot);
        item.put_pair(SIZE, n.get_pair(SIZE));
        item.put_pair(MS, time);
        item.set_attrs(n.get(ATTR), n.get(FLAGS) & MARKED != 0);
        self.copy_body(from, src, to, slot, 0, time);
        number
    }
    fn cross_move(self, from: Tree, to: Tree, r: Room, number: usize, replace: u32,
        stamp: u64) -> i32 {
        let copying = replace == COPY_ACROSS() as u32 || replace == COPY_NEW() as u32;
        if (!copying && replace > 1) || !self.wide(A, LIMIT() as usize)
            || !self.wide(B, LIMIT() as usize)
            || self.len(OUT) != 0 || !self.move_loans(from, to, 4096) { return BAD_RANGE(); }
        let a = self.text(A);
        let b = self.text(B);
        if !valid_path(a) || !valid_path(b) || b.n == 0 { return INVALID_PATH(); }
        let found = from.find(r, a);
        if found < 0 { return found; }
        let root = found as usize;
        if root == ROOT { return ACCESS_DENIED(); }
        if number == 0 || from.data_node(root).get(ID) != number { return BAD_LAYOUT(); }
        let parent = to.container(r, b);
        if parent < 0 { return parent; }
        let name = b.after(b.cut(false));
        let old = to.child(r, parent as usize, name);
        if old == usize::MAX { return BAD_LAYOUT(); }
        if copying {
            return self.copy_file(from, to, r, root, old, replace == COPY_NEW() as u32, stamp);
        }
        if old != 0 {
            if replace == 0 { return ALREADY_EXISTS(); }
            if !to.can_release(old) { return BAD_LAYOUT(); }
            if to.held(old) || to.data_node(old).get(ATTR) & 1 != 0
                || to.node(old).directory_bit() || from.node(root).directory_bit() {
                return ACCESS_DENIED();
            }
        } else if to.conflicts(r, b, 0, 2, 1) { return SHARING_VIOLATION(); }
        let depth = to.path_length(parent as usize) + (parent as usize != ROOT) as usize + name.n;
        let before = from.path_length(root);
        let mut commit = false;
        loop {
            let mut slot = root;
            let mut into = parent as usize;
            let mut new_root = 0;
            let mut start = 0u64;
            let mut count = 0;
            let mut words = 0;
            let mut pages = 0;
            loop {
                let n = from.data_node(slot);
                let dir = n.directory_bit();
                let mut target = 0;
                let key = if slot == root { name } else { from.node(slot).name() };
                if !commit {
                    let refused = from.move_allowed(slot);
                    if refused != 0 { return refused; }
                    if from.path_length(slot) - before + depth > LIMIT() as usize {
                        return INVALID_PATH();
                    }
                    count += 1;
                } else {
                    target = to.allocate();
                    let item = to.node(target);
                    item.set_name(into, key);
                    item.put(FLAGS, dir as usize);
                    item.put_pair(MS, if dir { DOS_EPOCH } else { stamp });
                    item.put_pair(SIZE, n.get_pair(SIZE));
                    to.insert(r, target);
                    to.file_id(target);
                    if slot == root {
                        new_root = target;
                        to.rebind(r, b, target);
                    }
                }
                if dir && n.get(POINT) != 0 {
                    let point = from.detail(n.get(POINT));
                    let size = 3 + (point.get(1) + 3) / 4;
                    if commit {
                        let at = to.reserve(size);
                        let saved = to.detail(at);
                        saved.put(0, 0);
                        saved.put(1, point.get(1));
                        saved.put(2, 0);
                        unsafe { copy(point.point_bytes() as *const u8,
                            saved.point_bytes() as *mut u8, point.get(1)); }
                        to.node(target).put(TAG, n.get(TAG));
                        to.node(target).put(POINT, at);
                    } else {
                        if !to.space(words + size) { return NO_ROOM(); }
                        words += size;
                    }
                } else if !dir {
                    let size = n.get_pair(SIZE);
                    if size > MAX_FILE || start > u64::MAX - size - PAGE { return NO_ROOM(); }
                    let moved = self.copy_body(from, from.owner(slot), to, target, start, stamp);
                    if moved < 0 { return moved; }
                    pages += moved as usize;
                    start += page_base(size + PAGE - 1);
                }
                let child = from.first(n.get(CHILD));
                if child != 0 {
                    slot = child;
                    into = target;
                    continue;
                }
                while slot != root && from.next(slot) == 0 {
                    slot = from.parent(slot);
                    if commit { into = to.parent(into); }
                }
                if slot == root { break; }
                slot = from.next(slot);
            }
            if commit {
                from.drop_branch(r, root);
                return to.node(new_root).get(ID) as i32;
            }
            if pages > to.page_capacity() - to.head.get(PAGE_COUNT)
                || pages > u32::MAX as usize - to.head.get(REVISION)
                || count > 0x80000000 - to.head.get(NEXT_ID)
                || !to.enough_slots(count - (old != 0) as usize) { return NO_ROOM(); }
            if old != 0 {
                to.unlink(old);
                to.release(r, old);
            }
            commit = true;
        }
    }
}

#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn cross(
    src: u32, slots: u32, local: u32, ticket: u32,
    dst: u32, capacity: u32, other: u32, key: u32,
    number: u32, flags: u32, ms: u32, upper: u32,
    at: u32, high: u32, length: u32, ready: u32,
) -> i32 {
    transfer_inner(src, slots, local, ticket, dst, capacity, other, key, number, flags,
        ms, upper, at, high, length, ready, false)
}

#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn transfer(
    src: u32, slots: u32, local: u32, lifetime: u32,
    dst: u32, capacity: u32, other: u32, next: u32,
    number: u32, flags: u32, ms: u32, upper: u32,
    at: u32, high: u32, length: u32, ready: u32,
) -> i32 {
    transfer_inner(src, slots, local, lifetime, dst, capacity, other, next, number, flags,
        ms, upper, at, high, length, ready, true)
}

fn transfer_inner(
    src: u32, slots: u32, local: u32, ticket: u32,
    dst: u32, capacity: u32, other: u32, key: u32,
    number: u32, flags: u32, ms: u32, upper: u32,
    at: u32, high: u32, length: u32, ready: u32, scoped: bool,
) -> i32 {
    let a = Tree { head: room(src) };
    let b = Tree { head: room(dst) };
    if scoped {
        if !a.linked(slots, local, ticket) || !b.linked(capacity, other, key) {
            return BAD_LAYOUT();
        }
    } else if (ticket | key) > i32::MAX as u32
        || !a.attached(slots, local, ticket) || !b.attached(capacity, other, key) {
        return BAD_LAYOUT();
    }
    if a.head.get(PROFILE) != b.head.get(PROFILE) { return BAD_LAYOUT(); }
    let streaming = scoped && ((COPY_BEGIN()..=COPY_STATUS()).contains(&(flags as i32))
        || flags == COPY_POLL() as u32);
    let sync = scoped && flags == SYNC_DRIVES() as u32 && number == 0;
    let copying = flags == COPY_ACROSS() as u32 || flags == COPY_NEW() as u32 || streaming;
    let same = src == dst && copying;
    let p = address(at, high);
    if (!same && !a.outside(slots, b.head.0 as u64, tree_bytes(capacity) as u64))
        || length != MEDIA_BYTES() as u32 || ready > length || p & 3 != 0
        || !a.pin(p, length as u64) || !b.pin(p, length as u64) { return BAD_RANGE(); }
    if ready < length { return NEED_REPLY(); }
    if !a.enter() { return BUSY(); }
    if !same && !b.enter() { a.leave(); return BUSY(); }
    let q = Room(p as usize);
    let source = room(local);
    let target = room(other);
    let switching = flags == SWITCH_DIR() as u32 && number == 0;
    let mut result = a.cross_check(b, q, switching || sync || (copying && !same));
    if result == 0 && !same { result = b.cross_check(a, q, switching || sync); }
    if result == 0 && scoped && (!source.kernel_ready() || !target.kernel_ready()
        || source.get(PID) == 0 || source.get(PID) != target.get(PID)
        || source.get(THREAD_ID) != target.get(THREAD_ID) || source.width() != target.width()
        || !a.valid_process(source) || !b.valid_process(target)) { result = BAD_LAYOUT(); }
    if result == 0 && !same && (!a.pin(target.0 as u64, bytes() as u64)
        || !b.pin(source.0 as u64, bytes() as u64)
        || a.view_overlap(target.0 as u64, bytes() as u64)
        || b.view_overlap(source.0 as u64, bytes() as u64)) { result = BAD_RANGE(); }
    if result == 0 && !same && copying && (q.len(C) == 0 || streaming) {
        for i in 0..a.head.get(PIN_COUNT) {
            let pin = a.pinned(i);
            let data = pin.get_pair(L_ADDRESS);
            let n = pin.get(L_ROOM) as u64;
            if n != 0 && (!b.pin(data, n) || b.view_overlap(data, n)) {
                result = BAD_RANGE();
                break;
            }
        }
    }
    if result == 0 && streaming {
        result = q.stream_call(a, b, source, target, number as usize, flags as i32,
            address(ms, upper));
    } else if result == 0 && sync {
        result = q.sync_drives(a, b, source, target);
    } else if result == 0 && switching {
        result = if scoped { q.switch_process(a, b, source, target) }
            else { q.switch_dir(a, b, source) };
    } else if result == 0 {
        result = q.cross_move(a, b, room(local), number as usize, flags, address(ms, upper));
    }
    if !same { b.leave(); }
    a.leave();
    result
}

impl Room {
    fn unique_key(self, slots: usize, key: usize) -> bool {
        let mut i = priority(key) as usize & (slots - 1);
        while self.get(i) != 0 {
            if self.get(i) == key { return false; }
            i = (i + 1) & (slots - 1);
        }
        self.put(i, key);
        true
    }
    fn load_ids(self, t: Tree, r: Room) -> i32 {
        if t.head.get(OPEN_HIGH) != 0 || t.head.get(STREAM) != 0 { return BUSY(); }
        if self.len(A) < 12 || (self.ptr(A) | self.len(A)) & 3 != 0 { return BAD_RANGE(); }
        let data = Room(self.ptr(A));
        if data.get(0) != ID_VERSION() as usize || data.get(1) != self.len(A)
            || !(64..=0x80000000).contains(&data.get(2)) { return BAD_LAYOUT(); }
        let valid = self.iso_grant(B, ISO_MOUNT_GRANT() as usize);
        if valid != 0 { return valid; }
        let table = self.iso_table(B, r);
        let slots = (self.len(B) / 4).max(UNITS);
        let result = data.apply_ids(t, r, table, slots);
        table.clear(slots);
        result
    }
    fn apply_ids(self, t: Tree, r: Room, table: Room, slots: usize) -> i32 {
        let end = self.get(1) / 4;
        let mut commit = false;
        loop {
            let mut at = 3;
            let mut count = 0;
            while at < end {
                if end - at < 5 { return BAD_LAYOUT(); }
                let id = self.get(at);
                let marked = self.get(at + 2);
                let units = self.get(at + 3);
                if units == 0 || units >= UNITS || end - at < 5 + units / 2 || marked > 1
                    || id >= self.get(2) || (id != 0 && id < 64) { return BAD_LAYOUT(); }
                let path = self.area(at + 4).take(units);
                if path.unit(units) != 0 || !valid_path(path) { return BAD_LAYOUT(); }
                let at_name = t.find(r, path);
                if at_name < 0 { return at_name; }
                let slot = t.owner(at_name as usize);
                let node = t.node(slot);
                count += 1;
                if !commit {
                    if marked != 0 && t.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
                    if count > slots / 4 { return NEED_ISO_WORK(); }
                    if !table.unique_key(slots, slot)
                        || id != 0 && !table.unique_key(slots, id | FLAT) { return BAD_LAYOUT(); }
                    if id != 0 && node.get(ID) != id && (node.get(ID) != 0 || t.numbered(id) != 0) {
                        return ALREADY_EXISTS();
                    }
                } else {
                    if id != 0 && node.get(ID) == 0 { t.number(slot, id); }
                    if marked != 0 { node.set_attrs(self.get(at + 1), true); }
                }
                at += 5 + units / 2;
            }
            if commit { return count as i32; }
            t.head.put(NEXT_ID, self.get(2).max(t.head.get(NEXT_ID)));
            commit = true;
        }
    }
}

// Every retained owner is a birth number and a slot. Only the slot is recycled.
impl Tree {
    fn process(self, key: usize) -> Room {
        Room(self.head.0 + 4 * (PROCESSES + (key & SLOT_MASK) * PROC_WORDS))
    }
    fn valid_processes(self) -> bool {
        let n = self.head.get(PROCESS_COUNT);
        let catalog = self.drive_table();
        if catalog.get(0) != 0 && (!catalog.catalog_valid()
            || catalog.drive_at(self.head.get(DRIVE) as u16).0 == 0) { return false; }
        let births = self.head.get(BIRTHS);
        if n > ATTACHMENTS || births > PID_LIMIT || n > births
            || self.process(0).get(PROC_OEM) > 1 { return false; }
        for i in 0..32 {
            let owner = self.head.get(VOLUME_OWNERS + i);
            if owner != 0 && (!self.active_process(owner) || catalog.get(0) == 0
                || catalog.cursor(i).get(0) == 0) { return false; }
        }
        for i in 1..=n {
            let p = self.process(i);
            let dir = p.get(PROC_DIR) & !FLAT;
            let key = p.get(PROC_KEY);
            if p.get(PROC_TEMP) > 65536 || key == 0 && p.get(PROC_TEMP) != 0 { return false; }
            if key == 0 {
                if p.get(PROC_DIR) != 0 || p.get(PROC_OEM) != 0 || p.get(PROC_WIDTH) != 0 {
                    return false;
                }
                continue;
            }
            if key & SLOT_MASK != i || !self.active_process(key)
                || !matches!(p.get(PROC_WIDTH), 4 | 8)
                || p.get(PROC_OEM) > 1 || (dir != 0 && (!self.valid_file(dir)
                    || !self.node(dir).directory_bit())) { return false; }
        }
        if births != 0 {
            for i in 1..=self.head.get(OPEN_HIGH) {
                let alias = self.row(i);
                if alias.get(FILE_PROCESS) != 0 && (alias.get(NATIVE_FILE) == 0
                    || self.resolve(alias.get(TOKEN)) != i as i32) { return false; }
            }
        }
        true
    }
    fn active_process(self, key: usize) -> bool {
        let i = key & SLOT_MASK;
        let birth = key >> SLOT_BITS;
        key == 0 || (i != 0 && i <= ATTACHMENTS && i <= self.head.get(PROCESS_COUNT)
            && birth != 0 && birth <= PID_LIMIT && birth <= self.head.get(BIRTHS)
            && self.head.get(BIRTHS + birth) != 0 && self.process(i).get(PROC_KEY) == key)
    }
    fn valid_process(self, r: Room) -> bool {
        let i = r.get(PROCESS);
        if i == 0 { return r.get(PID) == 0 && r.get(THREAD_ID) == 0; }
        self.active_process(i) && r.get(THREAD_ID) != 0
            && r.get(SESSION) == (r.get(LAST_SESSION) | FLAT)
            && self.head.get(BIRTHS + (i >> SLOT_BITS)) == r.get(PID)
            && self.process(i).get(PROC_WIDTH) == r.width()
    }
    fn valid_io(self, alias: Room) -> bool {
        let index = alias.get(FILE_PROCESS);
        if !self.active_process(index) || alias.get(NOTIFY_MODE) > 7
            || (alias.get(PORT_ID) == 0 && alias.get_pair(PORT_KEY) != 0) { return false; }
        let width = self.process(index).get(PROC_WIDTH);
        if index != 0 && !guest_range(width, alias.get_pair(PORT_KEY), 0) {
            return false;
        }
        for i in 0..REQUEST_SLOTS {
            let ask = alias.pending(i);
            let block = ask.get_pair(IO_BLOCK);
            let serial = ask.get(IO_SERIAL);
            if serial == 0 {
                if ask.get(IO_THREAD) != 0 || ask.get(IO_KIND) != 0 || block != 0 {
                    return false;
                }
                continue;
            }
            let size = request_size(ask.get(IO_KIND) as i32, width);
            if serial > alias.get(IO_LAST) || index == 0 || alias.get(NATIVE_FILE) == 0
                || ask.get(IO_THREAD) == 0 || size == 0 || block == 0
                || !guest_range(width, block, size as u64) { return false; }
            for j in 0..i {
                let prev = alias.pending(j);
                let len = request_size(prev.get(IO_KIND) as i32, width);
                if prev.get(IO_SERIAL) == serial
                    || overlaps(block, size as u64, prev.get_pair(IO_BLOCK), len as u64) {
                    return false;
                }
            }
        }
        true
    }
    // The scheduler ends a thread separately from detaching an executor.
    fn end_scope(self, r: Room, process: bool) -> i32 {
        let index = r.get(PROCESS);
        if index == 0 { return UNSUPPORTED(); }
        if self.stream().get(COPY_OWNER) == index && (process
            || self.stream().get(COPY_TID) == r.get(THREAD_ID)) { return BUSY(); }
        for i in 1..=self.head.get(OPEN_HIGH) {
            let a = self.row(i);
            if a.get(FILE_PROCESS) != index { continue; }
            if self.resolve(a.get(TOKEN)) != i as i32 { return BAD_LAYOUT(); }
            if process { return BUSY(); }
        }
        if process {
            if (0..32).any(|i| self.head.get(VOLUME_OWNERS + i) == index) { return BUSY(); }
            let mut i = 1;
            let sections = self.head.get(SECTION_HIGH);
            while i <= sections {
                let s = self.section(i);
                if s.get(S_TOKEN) != 0 && s.get(S_PROCESS) == index { return BUSY(); }
                i += 1;
            }
            i = 1;
            let views = self.head.get(VIEW_HIGH);
            while i <= views {
                let v = self.view(i);
                if v.get(V_SLOT) != 0 && v.get(V_PROCESS) == index { return BUSY(); }
                i += 1;
            }
            i = 1;
            let searches = self.head.get(SEARCH_HIGH);
            while i <= searches {
                let s = self.row(i);
                if s.get(SEARCH_ID) != 0 && s.get(SEARCH_PROCESS) == index { return BUSY(); }
                i += 1;
            }
            self.process(index).clear(PROC_WORDS);
            let mut high = self.head.get(PROCESS_COUNT);
            while high != 0 && self.process(high).get(PROC_KEY) == 0 { high -= 1; }
            self.head.put(PROCESS_COUNT, high);
        } else {
            for i in 1..=self.head.get(OPEN_HIGH) {
                let a = self.row(i);
                if a.get(FILE_PROCESS) == index { a.cancel_requests(r.get(THREAD_ID), 0); }
            }
        }
        0
    }
    fn current_hold(self, slot: usize) -> bool {
        self.head.get(CURRENT_DIR) == slot
            || (1..=self.head.get(PROCESS_COUNT)).any(|i| self.process(i).get(PROC_DIR) == slot)
    }
    fn cwd(self, r: Room) -> usize {
        let index = r.get(PROCESS);
        if index == 0 { self.head.get(CURRENT_DIR) & !FLAT }
        else { self.process(index).get(PROC_DIR) & !FLAT }
    }
    fn active_drive(self, r: Room, catalog: Room) -> usize {
        if r.get(PROCESS) != 0 && self.head.get(DRIVE) != 0 { self.head.get(DRIVE) }
        else { catalog.get(CURRENT) }
    }
    fn drive_table(self) -> Room { Room(self.head.0 + 4 * DRIVE_TABLE) }
    fn catalog(self, f: Room) -> usize {
        let table = self.drive_table();
        if table.get(0) == 0 { f.ptr(K_CATALOG() as usize) } else { table.0 }
    }
    fn attach_process(self, pid: usize, width: usize) -> i32 {
        let high = self.head.get(PROCESS_COUNT);
        let mut free = high + 1;
        for i in 1..=high {
            let p = self.process(i);
            let key = p.get(PROC_KEY);
            if key == 0 {
                free = free.min(i);
            } else if self.head.get(BIRTHS + (key >> SLOT_BITS)) == pid {
                return if p.get(PROC_WIDTH) == width { key as i32 } else { BAD_LAYOUT() };
            }
        }
        // A delayed worker must not be able to create a retired process again.
        let births = self.head.get(BIRTHS);
        for birth in 1..=births {
            if self.head.get(BIRTHS + birth) == pid { return BAD_LAYOUT(); }
        }
        if free > ATTACHMENTS || births == PID_LIMIT { return NO_ROOM(); }
        let birth = births + 1;
        let key = (birth << SLOT_BITS) | free;
        let p = self.process(free);
        p.clear(PROC_WORDS);
        p.put(PROC_KEY, key);
        p.put(PROC_WIDTH, width);
        self.head.put(PROCESS_COUNT, high.max(free));
        self.head.put(BIRTHS + birth, pid);
        self.head.put(BIRTHS, birth);
        key as i32
    }
}

impl Room {
    fn clear_io(self) {
        self.put(FILE_PROCESS, 0);
        Room(self.0 + 4 * PORT_ID).clear(SECTION - PORT_ID);
    }
}

#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn bind_process(word: u32, slots: u32, private: u32, ticket: u32,
    lifetime: u32, width: u32, pid: u32, thread: u32) -> i32 {
    bind_owner(word, slots, private, ticket, lifetime, width, pid, thread, false)
}

// Reusable registrations require a generation on every handle input.
#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn bind_executor(word: u32, slots: u32, private: u32, ticket: u32,
    lifetime: u32, width: u32, pid: u32, thread: u32) -> i32 {
    bind_owner(word, slots, private, ticket, lifetime, width, pid, thread, true)
}

fn bind_owner(word: u32, slots: u32, private: u32, ticket: u32, lifetime: u32, width: u32,
    pid: u32, thread: u32, strict: bool) -> i32 {
    let t = Tree { head: room(word) };
    if !matches!(width, 4 | 8) || pid == 0 || thread == 0 { return BAD_RANGE(); }
    if lifetime == 0 || lifetime > i32::MAX as u32 || ticket > i32::MAX as u32
        || !t.attached(slots, private, ticket) { return BAD_LAYOUT(); }
    if !t.enter() { return BUSY(); }
    let r = room(private);
    let key = if !t.sane() || !t.valid_mappings() || r.get(JOIN_TICKET) != ticket as usize
        || r.get(PROCESS) != 0 || (r.get(LAST_SESSION) & !FLAT) >= lifetime as usize {
        BAD_LAYOUT()
    } else {
        t.attach_process(pid as usize, width as usize)
    };
    if key > 0 {
        r.put(PROCESS, key as usize);
        r.put(PID, pid as usize);
        r.put(THREAD_ID, thread as usize);
        r.put(GUEST_WIDTH, width as usize);
        r.put(LAST_SESSION, lifetime as usize | if strict { FLAT } else { 0 });
        r.put(SESSION, lifetime as usize | FLAT);
    }
    t.leave();
    key.min(0)
}

// Only the executor touches its private registration. Detach also works after retirement.
#[no_mangle]
pub extern "C" fn unbind_process(word: u32, slots: u32, private: u32, lifetime: u32) -> i32 {
    let t = Tree { head: room(word) };
    let r = room(private);
    if !t.linked(slots, private, lifetime) || r.get(PROCESS) == 0
        || (r.get(LAST_SESSION) & !FLAT) != lifetime as usize || r.get(JOIN_TICKET) >= FLAT {
        return BAD_LAYOUT();
    }
    r.put(SESSION, r.get(JOIN_TICKET));
    r.put(GUEST_WIDTH, 0);
    r.put(PROCESS, 0);
    r.put(PID, 0);
    r.put(THREAD_ID, 0);
    0
}

// locale.js CP437_HIGH, packed immediates to keep the module free of data segments.
fn oem_unit(b: u8) -> u16 {
    if b < 128 { return b as u16; }
    let group = if b < 192 {
        if b < 160 {
            if b < 144 {
                if b < 136 {
                    if b < 132 {
                        0x00e2_00e9_00fc_00c7u64
                    } else {
                        0x00e7_00e5_00e0_00e4u64
                    }
                } else {
                    if b < 140 {
                        0x00ef_00e8_00eb_00eau64
                    } else {
                        0x00c5_00c4_00ec_00eeu64
                    }
                }
            } else {
                if b < 152 {
                    if b < 148 {
                        0x00f4_00c6_00e6_00c9u64
                    } else {
                        0x00f9_00fb_00f2_00f6u64
                    }
                } else {
                    if b < 156 {
                        0x00a2_00dc_00d6_00ffu64
                    } else {
                        0x0192_20a7_00a5_00a3u64
                    }
                }
            }
        } else {
            if b < 176 {
                if b < 168 {
                    if b < 164 {
                        0x00fa_00f3_00ed_00e1u64
                    } else {
                        0x00ba_00aa_00d1_00f1u64
                    }
                } else {
                    if b < 172 {
                        0x00bd_00ac_2310_00bfu64
                    } else {
                        0x00bb_00ab_00a1_00bcu64
                    }
                }
            } else {
                if b < 184 {
                    if b < 180 {
                        0x2502_2593_2592_2591u64
                    } else {
                        0x2556_2562_2561_2524u64
                    }
                } else {
                    if b < 188 {
                        0x2557_2551_2563_2555u64
                    } else {
                        0x2510_255b_255c_255du64
                    }
                }
            }
        }
    } else {
        if b < 224 {
            if b < 208 {
                if b < 200 {
                    if b < 196 {
                        0x251c_252c_2534_2514u64
                    } else {
                        0x255f_255e_253c_2500u64
                    }
                } else {
                    if b < 204 {
                        0x2566_2569_2554_255au64
                    } else {
                        0x2567_256c_2550_2560u64
                    }
                }
            } else {
                if b < 216 {
                    if b < 212 {
                        0x2559_2565_2564_2568u64
                    } else {
                        0x256b_2553_2552_2558u64
                    }
                } else {
                    if b < 220 {
                        0x2588_250c_2518_256au64
                    } else {
                        0x2580_2590_258c_2584u64
                    }
                }
            }
        } else {
            if b < 240 {
                if b < 232 {
                    if b < 228 {
                        0x03c0_0393_00df_03b1u64
                    } else {
                        0x03c4_00b5_03c3_03a3u64
                    }
                } else {
                    if b < 236 {
                        0x03b4_03a9_0398_03a6u64
                    } else {
                        0x2229_03b5_03c6_221eu64
                    }
                }
            } else {
                if b < 248 {
                    if b < 244 {
                        0x2264_2265_00b1_2261u64
                    } else {
                        0x2248_00f7_2321_2320u64
                    }
                } else {
                    if b < 252 {
                        0x221a_00b7_2219_00b0u64
                    } else {
                        0x00a0_25a0_00b2_207fu64
                    }
                }
            }
        }
    };
    (group >> ((b & 3) * 16)) as u16
}

fn oem_byte(unit: u16) -> u8 {
    if unit < 128 { return unit as u8; }
    for i in 128..=255 {
        if oem_unit(i) == unit { return i; }
    }
    63
}

impl Room {
    fn file_name(self, dst: usize, text: Text, wide: bool) {
        if wide || self.get(ANSWER + 23) == 0 { terminated(dst, text, wide); }
        else {
            for i in 0..text.n { store(dst + i, oem_byte(text.unit(i))); }
            store(dst + text.n, 0);
        }
    }
}

const SUPERSEDE: usize = 2;
const MAKE_DIRECTORY: usize = 3;
const NT_BAD_HANDLE: u32 = 0xc0000008;
const NT_PARAMETER: u32 = 0xc000000d;
const NT_DENIED: u32 = 0xc0000022;
const NT_BAD_NAME: u32 = 0xc0000033;
const NT_LENGTH: u32 = 0xc0000004;
const NT_EOF: u32 = 0xc0000011;
const NT_CANNOT_DELETE: u32 = 0xc0000121;
const NT_MISSING: u32 = 0xc0000225;

fn nt_error(code: i32) -> u32 {
    if code >= 0 { return 0; }
    if code == NOT_FOUND() { return 0xc0000034; }
    if code == PATH_NOT_FOUND() { return 0xc000003a; }
    if code == FILE_EXISTS() || code == ALREADY_EXISTS() { return 0xc0000035; }
    if code == INVALID_HANDLE() { return NT_BAD_HANDLE; }
    if code == INVALID_NAME() || code == INVALID_PATH() { return NT_BAD_NAME; }
    if code == INVALID_PARAMETER() { return NT_PARAMETER; }
    if code == SHARING_VIOLATION() { return 0xc0000043; }
    if code == WRITE_PROTECTED() { return 0xc00000a2; }
    if code == ACCESS_DENIED() { return NT_DENIED; }
    if code == DIRECTORY_NOT_EMPTY() { return 0xc0000101; }
    if code == BAD_LENGTH() { return NT_LENGTH; }
    if code == DISK_FULL() { return 0xc000007f; }
    if code == IO_DEVICE() { return 0xc0000185; }
    if code == NO_ACCESS() { return 0xc0000005; }
    if code == INVALID_USER_BUFFER() { return 0xc00000e8; }
    0xc0000001
}

fn native_prefix(text: Text, start: usize, mut letters: u64) -> bool {
    let mut i = start;
    while letters != 0 {
        if ascii_upper(text.at(i)) != (letters & 255) as u16 { return false; }
        letters >>= 8;
        i += 1;
    }
    true
}

impl Room {
    fn read_pointer(self, p: usize) -> u64 {
        if self.width() == 8 { quad_at(p) } else { long_at(p) as u64 }
    }
    fn nt(self, status: u32) -> i32 { self.result(status as u64) }
    fn report_io(self, r: Room, i: usize, status: u32, moved: usize) -> i32 {
        if self.value(i) != 0 {
            let at = self.pointer(i);
            r.put_pointer(at, status as u64);
            r.put_pointer(at + r.width(), moved as u64);
        }
        self.nt(status)
    }
    fn native_failure(self, code: i32) -> i32 {
        if service(code) { code } else { self.nt(nt_error(code)) }
    }
    // OBJECT_ATTRIBUTES, UNICODE_STRING and text share a single pinned range.
    // The guest base of that range may differ from its address in the run.
    fn nt_named(self, t: Tree, r: Room, op: i32) -> i32 {
        let w = r.width();
        let create = op == NT_CREATE();
        let opening = create || op == NT_OPEN();
        let input = if opening { 2 } else { 0 };
        let access = self.arg(1);
        let share = self.arg(if create { 6 } else { 4 });
        let options = if opening { self.arg(if create { 8 } else { 5 }) } else { 0 };
        let disposition = if create { self.arg(7) } else { 1 };
        let attributes = if create { self.arg(5) } else { 0 };
        let dir = options & 1 != 0;
        let deleting = options & 0x1000 != 0;
        if self.len(K_GRANT() as usize) != 0 { return BAD_RANGE(); }
        if opening {
            if !self.has(0, w) || !self.optional(3, 2 * w) { return BAD_RANGE(); }
        } else {
            if self.value(0) == 0 || (op != NT_DELETE() && self.value(1) == 0) {
                return self.nt(0xc0000005);
            }
            if op != NT_DELETE() && !self.has(1, if op == NT_BASIC() { 40 } else { 56 }) {
                return BAD_RANGE();
            }
        }
        if options & !0x20307f != 0 || attributes & !(SETTABLE | 16) != 0
            || (create && self.value(4) != 0) { return UNSUPPORTED(); }
        if (options & 48 != 0 && access & 0x100000 == 0)
            || (dir && (!(1..=3).contains(&disposition) || options & 64 != 0))
            || disposition > 5 || (deleting && access & DELETE == 0)
            || self.value(input) == 0 { return self.nt(NT_PARAMETER); }
        let oa = self.pointer(input);
        let given = self.get_pair(K_GRANT() as usize);
        let guest = if given == 0 { self.value(input) } else { given };
        let extent = self.len(4 * input);
        if !self.has(input, 6 * w) || !guest_range(w, guest, extent as u64) { return BAD_RANGE(); }
        if long_at(oa) as usize != 6 * w { return self.nt(NT_PARAMETER); }
        if r.read_pointer(oa + 4 * w) != 0 || r.read_pointer(oa + 5 * w) != 0 {
            return UNSUPPORTED();
        }
        let root = long_at(oa + w) as usize;
        let descriptor = r.read_pointer(oa + 2 * w);
        if descriptor == 0 { return self.nt(NT_BAD_NAME); }
        if descriptor < guest + (6 * w) as u64 || extent < 8 * w
            || descriptor - guest > (extent - 2 * w) as u64 { return BAD_RANGE(); }
        let string = oa + (descriptor - guest) as usize;
        let n = short_at(string) as usize;
        if n & 1 != 0 || n > 65532 { return self.nt(NT_BAD_NAME); }
        let text = r.read_pointer(string + w);
        if n != 0 && text & 1 != 0 { return self.nt(0x80000002); }
        if n != 0 && (text < guest + (6 * w) as u64 || n > extent
            || text - guest > (extent - n) as u64
            || overlaps(text, n as u64, descriptor, (2 * w) as u64)) { return BAD_RANGE(); }
        let path = r.area(PATH_ONE).take(UNITS);
        let raw = r.area(PATH_TWO).take(n / 2);
        for i in 0..raw.n { raw.set(i, short_at(oa + (text - guest) as usize + 2 * i)); }
        let mut start = 0;
        let mut below = raw;
        if root != 0 {
            let i = t.native(r, root, NATIVE_FILE);
            if i == 0 { return self.nt(NT_BAD_HANDLE); }
            let alias = t.row(i);
            if !self.expects(alias.get(TOKEN)) { return self.nt(NT_BAD_HANDLE); }
            if t.resolve(alias.get(TOKEN)) != i as i32 { return BAD_LAYOUT(); }
            let mut slot = t.row(alias.get(DESCRIPTION)).get(FILE);
            if options & 0x2000 != 0 {
                if n != 8 || long_at(raw.p + 4) != 0 { return self.nt(NT_PARAMETER); }
                slot = t.numbered(long_at(raw.p) as usize);
                if slot == 0 { return self.nt(NT_PARAMETER); }
                if !t.valid_file(slot) { return BAD_LAYOUT(); }
                below = raw.take(0);
            } else {
                if raw.at(0) == BS { return self.nt(NT_PARAMETER); }
                if slot == 0 || !t.node(slot).directory_bit() { return self.nt(NT_BAD_HANDLE); }
            }
            let length = t.write_path(slot, LONG_PATH(), path);
            if length < 0 { return length; }
            start = length as usize;
            if start != 0 && below.n != 0 { path.set(start, BS); start += 1; }
        } else {
            if options & 0x2000 != 0 { return self.nt(NT_BAD_HANDLE); }
            if raw.at(0) != BS { return self.nt(0xc000003b); }
            // The DOS devices directory has three native spellings.
            let end = if raw.at(1) == QM && raw.at(2) == QM { 3 }
                else if native_prefix(raw, 1, 0x3f3f4c41424f4c47) { 9 }
                else if native_prefix(raw, 1, 0x4349564544534f44)
                    && native_prefix(raw, 9, 0x5345) { 11 }
                else { return UNSUPPORTED(); };
            if raw.at(end) != BS { return UNSUPPORTED(); }
            let rest = raw.after(end + 1 + (raw.at(end + 1) == BS) as usize);
            if rest.drive() == 0 || rest.drive() as usize != t.head.get(DRIVE) {
                return UNSUPPORTED();
            }
            if rest.n > 2 && rest.at(2) != BS { return self.nt(NT_BAD_NAME); }
            below = rest.after(if rest.at(3) == BS { 4 } else { rest.n.min(3) });
        }
        let trailing = below.last() == BS;
        if trailing { below = below.take(below.n - 1); }
        if !valid_path(below) { return self.nt(NT_BAD_NAME); }
        for i in 0..below.n {
            if trim(below.unit(i)) && (i + 1 == below.n || below.unit(i + 1) == BS) {
                if disposition != 1 { return UNSUPPORTED(); }
                return self.nt(if i + 1 == below.n { 0xc0000034 } else { 0xc000003a });
            }
        }
        if start + below.n >= UNITS { return UNSUPPORTED(); }
        let path = path.take(below.send(path, start));
        let found = t.find(r, path);
        if found == BAD_LAYOUT() { return found; }
        let exists = found > 0;
        let slot = found.max(0) as usize;
        if exists && !t.valid_file(slot) { return BAD_LAYOUT(); }
        let folder = exists && t.node(slot).directory_bit();
        if !opening {
            if !exists { return self.native_failure(found); }
            let node = t.data_node(slot);
            let sealed = t.head.get(SEALED) != 0;
            if op == NT_DELETE() {
                if sealed { return self.nt(0xc00000a2); }
                if !folder && (node.get(ATTR) & 1 != 0 || t.mapped_as(slot) != 0) {
                    return self.nt(NT_CANNOT_DELETE);
                }
                let code = t.remove(r, slot, folder);
                if folder && code < 0 && !service(code) { return self.nt(0xc0000101); }
                return self.native_failure(code);
            }
            if t.node(slot).get(FLAGS) & PENDING != 0 { return self.nt(0xc0000056); }
            let out = self.pointer(1);
            let attrs = node.attributes(sealed, t.node(slot));
            let ms = ticks(node.get_pair(MS));
            for i in 0..4 { put_quad(out + 8 * i, ms); }
            if op == NT_BASIC() { put_quad(out + 32, attrs as u64); }
            else {
                let size = if folder { 0 } else { node.get_pair(SIZE) };
                put_quad(out + 32, size.wrapping_add(4095) & !4095);
                put_quad(out + 40, size);
                put_quad(out + 48, attrs as u64);
            }
            return self.nt(0);
        }
        if exists && t.data_node(slot).get(TAG) != 0 && options & OPEN_POINT == 0 {
            return UNSUPPORTED();
        }
        if folder && options & 64 != 0 { return self.nt(0xc00000ba); }
        if dir && exists && !folder { return self.nt(0xc0000103); }
        if dir && !exists && disposition == 1 { return self.nt(0xc0000034); }
        if !folder && !dir && trailing {
            return self.nt(if disposition == 1 && !exists { 0xc0000034 } else { NT_BAD_NAME });
        }
        if exists && t.node(slot).get(FLAGS) & PENDING != 0 { return self.nt(0xc0000056); }
        if exists && deleting && !folder && t.data_node(slot).get(ATTR) & 1 != 0
            && mapped(access) & 6 == 0 && matches!(disposition, 0 | 1 | 3) {
            return self.nt(NT_CANNOT_DELETE);
        }
        let status = t.issue(r, self.issued());
        if status != 0 { return status; }
        if t.head.get(NEXT_ID) > i32::MAX as usize { return NO_ROOM(); }
        // Win32 dispositions in ascending NT order, one nibble each.
        let how = (0x254132usize >> (disposition * 4)) & 15;
        let flags = attributes | OPEN_POINT | BACKUP
            | if deleting && (exists || !dir) { DELETE_ON_CLOSE } else { 0 };
        let kind = if disposition == 0 { SUPERSEDE }
            else if dir && !exists { MAKE_DIRECTORY } else { 1 };
        let token = t.open_file(r, path, access, how, share, flags, self.stamp(), r.answer(),
            false, kind);
        if token < 0 { return self.native_failure(token); }
        let alias = t.row((token as usize - 1) % 4096 + 1);
        let open = t.row(alias.get(DESCRIPTION));
        open.put(NATIVE_MODE, if dir || folder { 32 } else { options & 62 });
        if dir || folder { alias.put(GRANT, ALL_RIGHTS); }
        t.publish_file(r, self, token as usize, false);
        r.put_pointer(self.pointer(0), self.issued() as u64);
        let info = if !exists { 2 } else if disposition == 0 { 0 }
            else if disposition >= 4 { 3 } else { 1 };
        self.report_io(r, 3, 0, info)
    }
}

impl Room {
    // Stage records with a variable tail so a short buffer can take even an odd byte.
    fn nt_query(self, t: Tree, r: Room, alias: Room, open: Room, slot: usize) -> i32 {
        let class = self.arg(4);
        let cap = self.arg(3);
        if !self.has(2, cap) { return BAD_RANGE(); }
        if slot == 0 { return UNSUPPORTED(); }
        let all = class == 18;
        let name = class == 9 || all;
        let minimum = if (4..=9).contains(&class) {
            ((0x080404081828u64 >> ((class - 4) * 8)) & 255) as usize
        } else if all { 100 } else if class == 34 { 56 }
            else if matches!(class, 14 | 35) { 8 }
            else if matches!(class, 16 | 17 | 41) { 4 } else { return UNSUPPORTED(); };
        if cap < minimum { return self.report_io(r, 1, NT_LENGTH, 0); }
        let base = r.area(STAGE).p;
        let q = r.request();
        let token = alias.get(TOKEN);
        let mut size = minimum;
        r.put(ANSWER + 21, size);
        if name {
            let at = base + if all { 96 } else { 0 };
            q.field(OUT, at, UNITS * 2 + 4);
            let code = q.file_info(t, r, NAME_INFO(), token);
            if code < 0 { return self.native_failure(code); }
            size = at - base + 4 + long_at(at) as usize;
            r.put(ANSWER + 21, size.max(minimum));
        }
        if all || class == 4 || class == 34 {
            q.field(OUT, base, 40);
            let code = q.file_info(t, r, BASIC_INFO(), token);
            if code < 0 { return self.native_failure(code); }
            if class == 34 {
                let length = t.data_node(slot).get_pair(SIZE);
                put_quad(base + 48, long_at(base + 32) as u64);
                put_quad(base + 32, length.wrapping_add(4095) & !4095);
                put_quad(base + 40, length);
            }
        }
        if all || class == 5 || class == 35 {
            q.field(OUT, base + if all { 40 } else { 0 }, 24);
            let kind = if class == 35 { TAG_INFO() } else { STANDARD_INFO() };
            let code = q.file_info(t, r, kind, token);
            if code < 0 { return self.native_failure(code); }
        }
        if all || class == 6 { put_quad(base + if all { 64 } else { 0 },
            t.data_node(slot).get(ID) as u64); }
        if all || class == 7 { put_long(base + if all { 72 } else { 0 }, 0); }
        if all || class == 8 {
            put_long(base + if all { 76 } else { 0 }, alias.get(GRANT) as u32);
        }
        if all || class == 14 {
            put_quad(base + if all { 80 } else { 0 }, open.get_pair(POSITION_AT));
        }
        if all || class == 16 {
            put_long(base + if all { 88 } else { 0 }, open.get(NATIVE_MODE) as u32);
        }
        if all || class == 17 { put_long(base + if all { 92 } else { 0 }, 0); }
        if class == 41 { put_long(base, alias.get(NOTIFY_MODE) as u32); }
        let moved = cap.min(size);
        unsafe { copy(base as *const u8, self.pointer(2) as *mut u8, moved); }
        self.report_io(r, 1, if moved < size { 0x80000005 } else { 0 }, moved)
    }
    fn nt_set(self, t: Tree, r: Room, alias: Room, open: Room, slot: usize) -> i32 {
        let class = self.arg(4);
        let n = self.arg(3);
        let w = r.width();
        let at = self.pointer(2);
        if self.value(2) != 0 && !self.has(2, n) { return BAD_RANGE(); }
        if slot == 0 { return UNSUPPORTED(); }
        let need = if class == 4 { 40 } else if matches!(class, 10 | 65) { 2 * w + 8 }
            else if class == 13 { 1 } else if matches!(class, 14 | 19 | 20 | 39) { 8 }
            else if matches!(class, 16 | 41 | 43 | 64) { 4 }
            else if class == 30 { 2 * w } else { return UNSUPPORTED(); };
        if n < need { return self.nt(NT_LENGTH); }
        if self.value(2) == 0 { return self.nt(0xc0000005); }
        if class == 14 {
            let pos = quad_at(at);
            if pos > i64::MAX as u64 { return self.nt(NT_PARAMETER); }
            open.put_pair(POSITION_AT, pos);
        } else if class == 16 {
            let mode = long_at(at) as usize;
            if mode & !54 != 0 || mode & 48 == 48
                || (mode & 48 == 0) != (open.get(NATIVE_MODE) & 48 == 0) {
                return self.nt(NT_PARAMETER);
            }
            open.put(NATIVE_MODE, mode);
            if open.get(MODE) == 2 { open.put(MODE, 1); }
        } else if class == 39 {
            if alias.get(GRANT) & 6 == 0 || t.node(slot).directory_bit() {
                return self.nt(NT_DENIED);
            }
        } else if class == 30 {
            if open.get(NATIVE_MODE) & 48 != 0 { return self.nt(NT_PARAMETER); }
            let port = long_at(at) as usize;
            if port == 0 { return self.nt(NT_BAD_HANDLE); }
            if self.len(20) != 0 || self.value(5) != port as u64 { return BAD_RANGE(); }
            alias.put(PORT_ID, port);
            alias.put_pair(PORT_KEY, r.read_pointer(at + w));
        } else if class == 41 {
            let flags = long_at(at) as usize & 7;
            if flags & 1 != 0 && open.get(NATIVE_MODE) & 48 != 0 {
                return self.nt(NT_PARAMETER);
            }
            alias.put(NOTIFY_MODE, alias.get(NOTIFY_MODE) | flags);
        } else {
            let kind = if class == 4 { 0 } else if class == 10 { 3 }
                else if class == 13 { 4 } else if class == 19 { 5 } else if class == 20 { 6 }
                else if class == 43 { 12 } else if class == 64 { 21 } else { 22 };
            if matches!(class, 10 | 65) {
                if r.read_pointer(at + w) != 0 { return UNSUPPORTED(); }
                let bytes = long_at(at + 2 * w) as usize;
                if bytes & 1 != 0 || bytes > n - (2 * w + 4) { return self.nt(NT_PARAMETER); }
                for i in 0..bytes / 2 {
                    let unit = short_at(at + 2 * w + 4 + 2 * i);
                    if sep(unit) || unit == COLON { return UNSUPPORTED(); }
                }
            }
            let code = self.set_info(t, r, alias, open, slot, kind);
            if code == ACCESS_DENIED() && matches!(class, 13 | 64)
                && alias.get(GRANT) & DELETE != 0 {
                return self.nt(NT_CANNOT_DELETE);
            }
            if code < 0 { return self.native_failure(code); }
        }
        self.report_io(r, 1, 0, 0)
    }
}

fn request_size(kind: i32, width: usize) -> usize {
    if kind == NT_READ() || kind == NT_WRITE() { return 2 * width; }
    if kind == K_READ() || kind == K_WRITE() || kind == K_READ_EX() || kind == K_WRITE_EX()
        || kind == K_SCATTER() || kind == K_GATHER() { return 3 * width + 8; }
    0
}

impl Room {
    fn pending(self, i: usize) -> Room { Room(self.0 + i * REQUEST_WORDS * 4) }
    fn disarm(self) { Room(self.0 + IO_SERIAL * 4).clear(REQUEST_WORDS); }
    fn pending_serial(self, serial: usize) -> Room {
        for i in 0..REQUEST_SLOTS {
            let p = self.pending(i);
            if p.get(IO_SERIAL) == serial { return p; }
        }
        Room(0)
    }
    fn cancel_requests(self, thread: usize, block: u64) -> bool {
        let mut matched = false;
        for i in 0..REQUEST_SLOTS {
            let p = self.pending(i);
            if p.get(IO_SERIAL) != 0 && (thread == 0 || p.get(IO_THREAD) == thread)
                && (block == 0 || p.get_pair(IO_BLOCK) == block) {
                p.disarm();
                matched = true;
            }
        }
        matched
    }
    fn extended(self, t: Tree, r: Room, op: i32, wide: bool) -> i32 {
        if op == NT_CREATE() || op == NT_OPEN() || (NT_BASIC()..=NT_DELETE()).contains(&op) {
            if !wide { return UNSUPPORTED(); }
            return self.nt_named(t, r, op);
        }
        if op == K_RESULT() {
            if self.get(K_EXPECT() as usize) != 0 {
                let i = t.native(r, self.arg(0), NATIVE_FILE);
                if i == 0 || !self.expects(t.row(i).get(TOKEN)) { return INVALID_HANDLE(); }
            }
            if !self.has(1, 3 * r.width() + 8) || !self.has(2, 4) { return BAD_RANGE(); }
            let at = self.pointer(1);
            let status = long_at(at);
            if status == 0x103 {
                if self.arg(3) == 0 { return -996; }
                if self.issued() == 0 { return UNSUPPORTED(); }
                let i = t.native(r, self.arg(0), NATIVE_FILE);
                if i == 0 || self.get(K_EXPECT() as usize) != t.row(i).get(TOKEN) {
                    return STALE_IO();
                }
                let ask = t.row(i).pending_serial(self.issued());
                if ask.0 == 0 || self.len(28) != 0 || ask.get_pair(IO_BLOCK) != self.value(7)
                    || (NT_READ()..=NT_WRITE()).contains(&(ask.get(IO_KIND) as i32)) {
                    return STALE_IO();
                }
                let reply = self.reply();
                reply.put(0, r.get(PID));
                reply.put(1, ask.get(IO_THREAD));
                reply.put(2, self.issued());
                reply.put(3, ask.get(IO_KIND));
                reply.put_pair(4, ask.get_pair(IO_BLOCK));
                return NEED_WAIT();
            }
            let code = if status == 0 { 0 } else if status == NT_EOF { -38 }
                else if status == 0xc0000120 { -995 } else if status == NT_DENIED { -5 }
                else if status == 0xc000007f { DISK_FULL() } else { return UNSUPPORTED(); };
            put_long(self.pointer(2), long_at(at + r.width()));
            return code;
        }
        let native = op <= NT_CANCEL_EX() || op == NT_DIRECTORY();
        let cancel = op == K_CANCEL() || op == NT_CANCEL();
        let cancel_ex = op == K_CANCEL_EX() || op == NT_CANCEL_EX();
        let transfer = op == NT_READ() || op == NT_WRITE() || op == K_READ_EX()
            || op == K_WRITE_EX() || op == K_SCATTER() || op == K_GATHER();
        let iosb = if cancel_ex { 2 } else { 1 };
        if native && !transfer && op != NT_CLOSE() && op != NT_DIRECTORY()
            && !self.optional(iosb, 2 * r.width()) {
            return BAD_RANGE();
        }
        let i = t.native(r, self.arg(0), NATIVE_FILE);
        if i == 0 || !self.expects(t.row(i).get(TOKEN)) {
            if (transfer || op == K_ABORT() || op == K_CANCEL_PACKET())
                && self.issued() != 0 && r.get(PROCESS) != 0 {
                return STALE_IO();
            }
            if op == NT_QUERY() { return self.report_io(r, 1, NT_BAD_HANDLE, 0); }
            if op == NT_CLOSE() && i == 0 {
                let code = t.section_handle(r, self, K_CLOSE(), self.arg(0));
                return self.native_failure(code);
            }
            return if native { self.nt(NT_BAD_HANDLE) } else { INVALID_HANDLE() };
        }
        let alias = t.row(i);
        let token = alias.get(TOKEN);
        if t.resolve(token) != i as i32 { return BAD_LAYOUT(); }
        let open = t.row(alias.get(DESCRIPTION));
        let slot = open.get(FILE);
        let folder = slot != 0 && t.node(slot).directory_bit();
        if op == NT_CLOSE() { return self.native_failure(t.close_file(r, alias, open)); }
        if op == NT_QUERY() { return self.nt_query(t, r, alias, open, slot); }
        if op == NT_DIRECTORY() {
            if !folder { return self.nt(NT_PARAMETER); }
            return self.nt_listing(t, r, alias, open, slot);
        }
        if op == NT_SET() { return self.nt_set(t, r, alias, open, slot); }
        if op == K_CANCEL_PACKET() { return self.cancel_packet(r, alias); }
        if op == NT_FLUSH() {
            if folder { return self.nt(NT_BAD_HANDLE); }
            return self.report_io(r, 1, if alias.get(GRANT) & 6 == 0 { NT_DENIED } else { 0 }, 0);
        }
        if cancel || cancel_ex {
            let matched = if cancel { alias.cancel_requests(r.get(THREAD_ID), 0) }
                else { alias.cancel_requests(0, self.value(1)) };
            let missing = cancel_ex && !matched;
            if native { return self.report_io(r, iosb, if missing { NT_MISSING } else { 0 }, 0); }
            return if missing { -1168 } else { 0 };
        }
        if op == K_PORT() {
            if self.arg(1) != 0 && open.get(NATIVE_MODE) & 48 != 0 { return INVALID_PARAMETER(); }
            if !guest_range(r.width(), self.value(2), 0) { return BAD_RANGE(); }
            alias.put(PORT_ID, self.arg(1));
            alias.put_pair(PORT_KEY, if self.arg(1) == 0 { 0 } else { self.value(2) });
            return 0;
        }
        if op == K_MODES() {
            if self.arg(1) > 3 { return INVALID_PARAMETER(); }
            alias.put(NOTIFY_MODE, alias.get(NOTIFY_MODE) | self.arg(1));
            return 0;
        }
        if slot == 0 { return UNSUPPORTED(); }
        if folder { return if native { self.nt(0xc0000010) } else { INVALID_HANDLE() }; }
        if op == K_SETTLE() {
            let slot = t.owner(slot);
            let number = t.node(slot).get(ID);
            let first = t.pin_start(number);
            let start = self.value(1);
            let size = t.node(slot).get_pair(SIZE);
            let end = if self.value(2) == 0 { size } else {
                let Some(end) = start.checked_add(self.value(2)) else { return BAD_RANGE(); };
                end.min(size)
            };
            return t.pages(slot, start, end, SETTLE_ALL, 0, t.pinned(first),
                t.pin_length(number, first), self.reply(), self.stamp());
        }
        if op == K_ARM() || op == K_ABORT() {
            if r.get(PROCESS) == 0 || self.issued() == 0 || self.get(K_EXPECT() as usize) != token {
                return BAD_RANGE();
            }
            if op == K_ABORT() {
                let ask = alias.pending_serial(self.issued());
                if ask.0 == 0 || ask.get(IO_THREAD) != r.get(THREAD_ID) {
                    return STALE_IO();
                }
                ask.disarm();
                return 0;
            }
            let kind = self.arg(1) as i32;
            let bytes = request_size(kind, r.width());
            if bytes == 0 { return UNSUPPORTED(); }
            if self.value(2) == 0 || !guest_range(r.width(), self.value(2), bytes as u64) {
                return BAD_RANGE();
            }
            if alias.pending_serial(self.issued()).0 != 0 { return BUSY(); }
            if self.issued() <= alias.get(IO_LAST) { return STALE_IO(); }
            for i in 0..REQUEST_SLOTS {
                let p = alias.pending(i);
                let len = request_size(p.get(IO_KIND) as i32, r.width());
                if overlaps(p.get_pair(IO_BLOCK), len as u64, self.value(2), bytes as u64) {
                    return BUSY();
                }
            }
            let ask = alias.pending_serial(0);
            if ask.0 == 0 { return BUSY(); }
            alias.put(IO_LAST, self.issued());
            ask.put(IO_SERIAL, self.issued());
            ask.put(IO_THREAD, r.get(THREAD_ID));
            ask.put(IO_KIND, kind as usize);
            ask.put_pair(IO_BLOCK, self.value(2));
            return 0;
        }
        if transfer { return t.transfer_call(r, self, op, token, slot); }
        UNSUPPORTED()
    }
}

impl Room {
    fn segments(self, t: Tree, width: usize, n: usize) -> i32 {
        if self.value(3) != 0 { return UNSUPPORTED(); }
        let count = n.div_ceil(PAGE as usize);
        if count > 4096 { return UNSUPPORTED(); }
        if !self.has(1, count * 8) || self.len(20) != 24 * count || self.pointer(5) & 3 != 0 {
            return BAD_RANGE();
        }
        let table = Room(self.pointer(5));
        let mut missing = 0;
        for i in 0..count {
            let at = table.get_pair(6 * i + 2);
            let len = (n - i * PAGE as usize).min(PAGE as usize);
            let guest = table.get_pair(6 * i);
            let ready = table.get(6 * i + 5);
            if guest == 0 || !guest_range(width, guest, len as u64)
                || quad_at(self.pointer(1) + 8 * i) != guest || ready > len
                || table.get(6 * i + 4) != len || !t.pin(at, len as u64)
                || t.view_overlap(at, len as u64)
                || overlaps(at, len as u64, self.0 as u64, K_BYTES() as u64) {
                return BAD_RANGE();
            }
            for j in 0..12 {
                let field = call_span(j);
                if overlaps(at, len as u64, self.get_pair(field), self.len(field) as u64) {
                    return BAD_RANGE();
                }
            }
            for j in 0..i {
                if overlaps(at, len as u64, table.get_pair(6 * j + 2), PAGE)
                    || overlaps(guest, len as u64, table.get_pair(6 * j), PAGE) {
                    return BAD_RANGE();
                }
            }
            if ready != len && missing == 0 { missing = i + 1; }
        }
        if missing == 0 { return 0; }
        self.reply().put(0, missing);
        NEED_SEGMENT()
    }
}

impl Room {
    fn packet_ready(self) -> i32 {
        let n = self.len(K_GRANT() as usize);
        let at = self.ptr(K_GRANT() as usize);
        if n == 0 { return NEED_COMPLETION(); }
        if n != COMPLETION_BYTES() as usize || at & 3 != 0 { return BAD_RANGE(); }
        if unsafe { AtomicU32::from_ptr(at as *mut u32).load(SeqCst) } != 0 { return BUSY(); }
        0
    }
    fn cancel_packet(self, r: Room, alias: Room) -> i32 {
        let serial = self.issued();
        if serial == 0 || self.get(K_EXPECT() as usize) != alias.get(TOKEN) { return STALE_IO(); }
        let ask = alias.pending_serial(serial);
        if ask.0 == 0 || self.value(2) != ask.get_pair(IO_BLOCK) { return STALE_IO(); }
        let op = ask.get(IO_KIND) as i32;
        if op == NT_READ() || op == NT_WRITE() { return UNSUPPORTED(); }
        let width = r.width();
        let block = self.pointer(1);
        let routine = self.value(3);
        let ex = op == K_READ_EX() || op == K_WRITE_EX();
        if !self.has(1, 3 * width + 8) || self.len(8) != 0 || self.len(12) != 0
            || !guest_range(width, routine, 0) || (!ex && routine != 0) { return BAD_RANGE(); }
        let code = self.packet_ready();
        if code != 0 { return code; }
        let tid = ask.get(IO_THREAD);
        let event = if ex { 0 } else { long_at(block + 2 * width + 8) as usize };
        let port = if ex { 0 } else { alias.get(PORT_ID) };
        let status = 0xc0000120;
        r.put_pointer(block, status as u64);
        r.put_pointer(block + width, 0);
        ask.disarm();
        self.publish_io(r, tid, op, alias, event, port, serial, routine, self.value(2), 0,
            status, 0);
        0
    }
    fn publish_io(self, r: Room, tid: usize, op: i32, alias: Room, event: usize, port: usize,
        serial: usize, routine: u64, guest: u64, context: u64, status: usize, moved: usize) {
        let packet = Room(self.ptr(K_GRANT() as usize));
        packet.put(1, r.get(PID));
        packet.put(2, tid);
        packet.put(3, self.arg(0));
        packet.put(4, alias.get(TOKEN));
        packet.put(5, event);
        packet.put(6, port);
        packet.put(7, serial);
        packet.put_pair(8, if port == 0 { 0 } else { alias.get_pair(PORT_KEY) });
        packet.put_pair(10, routine);
        packet.put_pair(12, guest);
        packet.put_pair(14, context);
        packet.put(16, status);
        packet.put(17, moved);
        // The consumer acquires this word before reading any payload or guest byte.
        unsafe { AtomicU32::from_ptr(packet.0 as *mut u32).store(op as u32, SeqCst); }
    }

    // Slots 2 and 3 supply the translated mask and the virtual IOSB address.
    // The high half of slot 8 carries RestartScan. The low half is ReturnSingleEntry.
    fn nt_listing(self, t: Tree, r: Room, alias: Room, open: Room, folder: usize) -> i32 {
        let class = self.arg(7);
        let cap = self.arg(6);
        let event = self.arg(1);
        let guest = if self.value(3) != 0 { self.value(3) } else { self.value(4) };
        let report = event != 0 || self.len(K_GRANT() as usize) != 0;
        if !matches!(class, 1 | 2 | 3 | 12 | 37 | 38) { return UNSUPPORTED(); }
        if !self.has(4, 2 * r.width()) || !self.has(5, cap)
            || !self.wide(8, MASK_LIMIT() as usize) || self.len(12) != 0 { return BAD_RANGE(); }
        if report {
            let code = self.packet_ready();
            if code != 0 { return code; }
            if !guest_range(r.width(), guest, (2 * r.width()) as u64) { return BAD_RANGE(); }
        }
        let restart = self.get(33) & 255 != 0;
        let flags = restart as u64 | (((self.arg(8) & 255 != 0) as u64) << 1);
        let id = alias.get(DESCRIPTION);
        let mut off = open.get(NT_LIST);
        let mut words = open.get(NT_WORDS);
        let end = t.head.get(POOL_USED);
        if off != 0 {
            if off >= end || words < 5 || words > end - off { return BAD_LAYOUT(); }
            let old = t.detail(off);
            if old.get(0) != NT_CURSOR || old.get(1) != id || old.get(2) > 4 * words
                || old.get(4) > MASK_LIMIT() as usize || 20 + old.get(4) * 2 > old.get(3)
                || old.get(3) > old.get(2) || (old.get(2) | old.get(3)) & 1 != 0 {
                return BAD_LAYOUT();
            }
        } else if words != 0 { return BAD_LAYOUT(); }
        let mut mask = self.text(8);
        let allocate = if off == 0 || restart {
            if off != 0 && self.value(2) == 0 {
                mask = t.detail(off).area(5).take(t.detail(off).get(4));
            }
            let n = t.native_snapshot(r, folder, id, Room(0), i32::MAX as usize,
                mask, class >= 37);
            Room(r.area(WORK).p).clear(8193);
            if n < 0 { return n; }
            let need = (n as usize).div_ceil(4);
            if need > words {
                if !t.space(need) { return NO_ROOM(); }
                off = end;
                words = need;
                true
            } else { false }
        } else { false };
        let q = r.request();
        q.field(A, t.detail(off).0, 4 * words);
        q.field(B, mask.p, 2 * mask.n);
        q.field(E, self.pointer(4), 2 * r.width());
        q.field(OUT, self.pointer(5), cap);
        let code = q.native_dir(t, r, alias.get(TOKEN), class, flags, id);
        if service(code) { return code; }
        let status = code as u32;
        let completed = matches!(status, 0 | NT_OVERFLOW | NT_END);
        if allocate && (completed || status == NT_FIRST) {
            t.reserve(words);
            open.put(NT_LIST, off);
            open.put(NT_WORDS, words);
        }
        self.nt(status);
        if report && completed {
            let n = long_at(self.pointer(4) + r.width()) as usize;
            self.publish_io(r, r.get(THREAD_ID), NT_DIRECTORY(), alias, event, 0, 0, 0,
                guest, 0, status as usize, n);
        }
        2
    }
}

// Kernel entry. A scalar and a pointer grant occupy the same four words.
// Every address crossing wasm is still split, including the return register.
numbers! {
    K_GUEST = 24, K_NEW = 36, K_EXPECT = 37,
    K_CATALOG = 38, K_ERROR = 42, K_GRANT = 46, K_STAMP = 50,
    K_RETURN = 52, K_NUMBER = 54, K_TOKEN = 55, K_REPLY = 56, K_BYTES = 248,
    NEED_ARGUMENT = -1020, NEED_HANDLE = -1021, NEED_VIEW = -1022, NEED_CURSOR = -1023,
    NEED_NUMBER = -1024,
    PIN_PAGE = 701, RELEASE_PAGE = 702, PIN_INFO = 703, K_FILE_ID = 704,
    K_CREATE = 711, K_REOPEN = 712, K_DUP = 713, K_CLOSE = 714,
    K_SIZE = 715, K_SIZE_EX = 716, K_SEEK = 717, K_SEEK_EX = 718, K_END = 719,
    K_FLUSH = 720, K_LOCK = 721, K_UNLOCK = 722, K_READ = 723, K_WRITE = 724,
    K_LOCK_EX = 725, K_UNLOCK_EX = 726, K_TYPE = 727,
    K_SECTION = 731, K_OPEN_SECTION = 732, K_MAP = 733, K_UNMAP = 734,
    K_FLUSH_VIEW = 735, K_MARK = 736,
    K_FULL = 741, K_CURRENT = 742, K_CHDIR = 743, K_MKDIR = 744, K_RMDIR = 745,
    K_DELETE = 746, K_MOVE = 747, K_ATTRIBUTES = 748, K_ATTRIBUTES_EX = 749,
    K_SET_ATTRIBUTES = 750, K_LINK = 751, K_LONG = 752, K_SHORT = 753,
    K_FIRST = 754, K_NEXT = 755, K_FIND_CLOSE = 756, K_COMPRESSED = 757,
    K_CREATE2 = 758, K_FIRST_EX = 759,
    K_GET_TIME = 761, K_SET_TIME = 762, K_INFO = 763, K_INFO_EX = 764,
    K_SET_INFO = 765, K_FINAL = 766,
    K_DRIVES = 771, K_DRIVE_STRINGS = 772, K_DRIVE_TYPE = 773, K_SPACE = 774,
    K_SPACE_EX = 775, K_LABEL = 776, K_DOS_QUERY = 777, K_DOS_DEFINE = 778,
    K_VOLUME_NAME = 779, K_VOLUME_PATH = 780, K_VOLUME_PATHS = 781,
    K_VOLUME_INFO = 782, K_HANDLE_VOLUME = 783,
    K_VOLUME_FIRST = 784, K_VOLUME_NEXT = 785, K_VOLUME_CLOSE = 786,
    K_HOST = 787, K_HOST_EX = 788,
    K_INI_STRING = 791, K_INI_NAMES = 792, K_INI_SECTION = 793, K_INI_INT = 794,
    K_INI_WRITE = 795, K_INI_REPLACE = 796, K_INI_STRUCT = 797, K_INI_PACK = 798,
    K_OEM = 801, K_ANSI = 802, K_IS_ANSI = 803,
    NT_CREATE = 811, NT_OPEN = 812, NT_QUERY = 813, NT_SET = 814, NT_CLOSE = 815,
    NT_READ = 816, NT_WRITE = 817, NT_FLUSH = 818, NT_CANCEL = 819, NT_CANCEL_EX = 820,
    K_READ_EX = 821, K_WRITE_EX = 822, K_CANCEL = 823, K_CANCEL_EX = 824,
    K_ARM = 825, K_ABORT = 826, K_PORT = 827, K_MODES = 828, K_SETTLE = 829, K_ALIAS_MAP = 830,
    NEED_COMPLETION = -1025, STALE_IO = -1026, COMPLETION_BYTES = 72, K_ADOPT_DRIVE = 831,
    K_SCATTER = 832, K_GATHER = 833, NEED_SEGMENT = -1027,
    K_DRAIN = 834, K_RETIRE = 835,
    NT_BASIC = 836, NT_NETWORK = 837, NT_DELETE = 838, K_RESULT = 839,
    NT_DIRECTORY = 840, PIN_ISO = 841,
    K_WIN_STRING = 842, K_WIN_SECTION = 843, K_WIN_INT = 844, K_WIN_WRITE = 845,
    K_WIN_REPLACE = 846, K_OPEN_ID = 847, K_PATH_ID = 848,
    COPY_ACROSS = 849, COPY_NEW = 850,
    PROCESS_BUDGET = ((PID_LIMIT << 16) | ATTACHMENTS) as i32,
}

// Span ordinals skip the two handle words after the nine API arguments.
#[inline(always)]
fn call_span(i: usize) -> usize {
    if i < 9 { 4 * i } else { K_CATALOG() as usize + 4 * (i - 9) }
}

fn guest_range(width: usize, base: u64, length: u64) -> bool {
    base.checked_add(length).is_some_and(|end| {
        width == 8 || (base <= u32::MAX as u64 && end <= (1u64 << 32))
    })
}

impl Room {
    fn width(self) -> usize { self.get(GUEST_WIDTH) }
    fn kernel_ready(self) -> bool {
        self.get(ACTIVE) == 67 && (0..26).all(|i| self.get(LENGTHS + i) == 0)
            && (REQUEST..PATH_ONE).all(|i| self.get(i) == 0)
    }
    fn put_pointer(self, at: usize, value: u64) {
        if self.width() == 8 { put_quad(at, value); } else { put_long(at, value as u32); }
    }
    fn guest_base(self, backing: u64) -> u64 {
        let address = self.get_pair(K_GUEST() as usize);
        if address == 0 { backing } else { address }
    }
    fn arg(self, i: usize) -> usize { self.get(i * 4) }
    fn value(self, i: usize) -> u64 { self.get_pair(i * 4) }
    fn pointer(self, i: usize) -> usize { self.ptr(i * 4) }
    fn has(self, i: usize, bytes: usize) -> bool {
        self.len(i * 4) >= bytes && (bytes == 0 || self.pointer(i) != 0)
    }
    fn optional(self, i: usize, bytes: usize) -> bool {
        self.value(i) == 0 || self.has(i, bytes)
    }
    fn field(self, i: usize, at: usize, size: usize) {
        self.put_pair(i, at as u64);
        self.put(i + 2, size);
        self.put(i + 3, size);
    }
    fn result(self, value: u64) -> i32 {
        self.put_pair(K_RETURN() as usize, value);
        2
    }
    fn last_error(self, code: usize) {
        put_long(self.ptr(K_ERROR() as usize), code as u32);
    }
    fn stamp(self) -> u64 { self.get_pair(K_STAMP() as usize) }
    fn issued(self) -> usize { self.get(K_NEW() as usize) }
    fn reply(self) -> Room { Room(self.0 + K_REPLY() as usize * 4) }
    // Both paths borrow an immutable index and sector runs. Nested run data must
    // also miss the outer frame, including the completion and last-error cells.
    fn iso_bytes(self, t: Tree, r: Room, slot: usize, id: usize, base: u64,
        dst: usize, size: usize, page: bool) -> i32 {
        let runs = if page { 2 } else { 5 };
        let eof = if page { 4 } else { 8 };
        if self.len(eof * 4) != 8 || self.pointer(runs + 1) & 3 != 0
            || !self.has(runs + 1, ISO_HEADER() as usize * 4) { return BAD_RANGE(); }
        let q = r.request();
        q.field(A, self.pointer(runs), self.len(runs * 4));
        q.field(B, self.pointer(runs + 1), self.len((runs + 1) * 4));
        q.field(C, self.reply().0, 12);
        q.field(E, self.pointer(eof), 8);
        q.field(OUT, dst, size);
        if !q.disc_runs(t) { return BAD_RANGE(); }
        for i in 0..q.len(A) / RUN_BYTES {
            let run = q.run_at(i);
            let p = run.get_pair(2);
            let n = run.get(4) as u64;
            if overlaps(p, n, self.0 as u64, K_BYTES() as u64) { return BAD_RANGE(); }
            for j in 0..12 {
                let field = call_span(j);
                if overlaps(p, n, self.get_pair(field), self.len(field) as u64) {
                    return BAD_RANGE();
                }
            }
        }
        q.disc_slice(t, r, slot, id, base, page)
    }
    fn validate_call(self, t: Tree, op: i32) -> i32 {
        if !(PIN_PAGE()..=K_FILE_ID()).contains(&op) && !(K_CREATE()..=K_TYPE()).contains(&op)
            && !(K_SECTION()..=K_MARK()).contains(&op) && !(K_FULL()..=K_FIRST_EX()).contains(&op)
            && !(K_GET_TIME()..=K_FINAL()).contains(&op)
            && !(K_DRIVES()..=K_HOST_EX()).contains(&op)
            && !(K_INI_STRING()..=K_INI_PACK()).contains(&op)
            && !(K_OEM()..=K_IS_ANSI()).contains(&op)
            && !(NT_CREATE()..=K_PATH_ID()).contains(&op)
            && !(K_ROUTE()..=K_TEMP_NAME()).contains(&op) { return UNSUPPORTED(); }
        if (op == K_FULL() || op == K_MAP() || op == K_ALIAS_MAP())
            && self.len(K_GUEST() as usize) != 0 {
            return BAD_RANGE();
        }
        let mut missing = 0;
        for i in 0..12 {
            let field = call_span(i);
            let at = self.get_pair(field);
            let n = self.len(field) as u64;
            let ready = self.get(field + 3) as u64;
            if ready > n || n > i32::MAX as u64 { return BAD_RANGE(); }
            if n == 0 { continue; }
            if !t.pin(at, n) || t.view_overlap(at, n)
                || overlaps(at, n, self.0 as u64, K_BYTES() as u64) { return BAD_RANGE(); }
            for j in 0..i {
                // These outputs are assembled in full before the first guest store.
                if j == 0 && i == 1 && (op == K_LOCAL_FILE() || op == K_COMPARE_TIME())
                    && self.get_pair(0) == at { continue; }
                if j == 0 && ((op == K_FULL() && i == 2)
                    || (i == 1 && (op == K_LONG() || op == K_SHORT()))) { continue; }
                let prior = call_span(j);
                if overlaps(at, n, self.get_pair(prior), self.len(prior) as u64) {
                    return BAD_RANGE();
                }
            }
            if ready != n && missing == 0 { missing = i + 1; }
        }
        let cat = K_CATALOG() as usize;
        if self.len(K_ERROR() as usize) != 4 || (self.get_pair(cat) != 0
            && (self.ptr(cat) & 3 != 0 || self.len(cat) != 4 * CATALOG
                || t.drive_table().get(0) != 0)) { return BAD_RANGE(); }
        if missing != 0 {
            self.reply().put(0, missing);
            return NEED_ARGUMENT();
        }
        if self.ptr(cat) != 0 && !Room(self.ptr(cat)).catalog_valid() { return BAD_LAYOUT(); }
        0
    }
}

// Sorted by (number, page). Keep the seven-word descriptors contiguous so
// the two-pass transfer and mapping engines can consume them in place.
impl Tree {
    fn pin_ids(self) -> Room { self.detail(self.pool_limit()) }
    fn pinned(self, i: usize) -> Room {
        Room(self.pin_ids().0 + 4 * self.page_capacity()).loan(i)
    }
    // Keep an independent address ordering. A single pass verifies the permutation
    // and detects an overlap even if two unrelated files hold the grants.
    fn by_address(self) -> Room { self.pinned(self.page_capacity()) }
    fn leases(self) -> Room { Room(self.by_address().0 + 4 * self.page_capacity()) }
    fn erase_address(self, at: usize, remove: bool) {
        let order = self.by_address();
        let count = self.head.get(PIN_COUNT);
        let mut next = 0;
        for i in 0..count {
            let j = order.get(i);
            if j == at { continue; }
            order.put(next, j - (remove && j > at) as usize);
            next += 1;
        }
        order.put(next, 0);
    }
    fn add_address(self, at: usize, count: usize, insert: bool) {
        let addr = self.pinned(at).get_pair(L_ADDRESS);
        let order = self.by_address();
        let mut placed = false;
        let mut i = count;
        while i != 0 {
            i -= 1;
            let old = order.get(i);
            let j = old + (insert && old >= at) as usize;
            let other = self.pinned(j).get_pair(L_ADDRESS);
            if !placed && (other < addr || (other == addr && j < at)) {
                order.put(i + 1, at);
                placed = true;
            }
            order.put(i + (!placed) as usize, j);
        }
        if !placed { order.put(0, at); }
    }
    fn pin_start(self, id: usize) -> usize {
        let mut low = 0;
        let mut high = self.head.get(PIN_COUNT);
        let ids = self.pin_ids();
        while low < high {
            let mid = (low + high) / 2;
            if ids.get(mid) < id { low = mid + 1; } else { high = mid; }
        }
        low
    }
    fn has_pins(self, id: usize) -> bool {
        self.head.get(PIN_COUNT) != 0 && self.pin_start(id) < self.pin_start(id + 1)
    }
    fn pin_length(self, id: usize, start: usize) -> usize {
        self.pin_start(id + 1) - start
    }
    fn hits_pin(self, at: u64, len: u64) -> bool {
        let count = self.head.get(PIN_COUNT);
        let order = self.by_address();
        let mut low = 0;
        let mut high = count;
        while low < high {
            let mid = (low + high) / 2;
            let p = self.pinned(order.get(mid));
            if p.get_pair(L_ADDRESS) + p.get(L_ROOM) as u64 <= at { low = mid + 1; }
            else { high = mid; }
        }
        low < count && self.pinned(order.get(low)).get_pair(L_ADDRESS) < at + len
    }
    fn reserved(self, at: u64, len: u64) -> bool {
        if self.hits_pin(at, len) { return true; }
        for i in 1..=self.head.get(SEARCH_HIGH) {
            let row = self.row(i);
            if row.get(SEARCH_ID) != 0 && overlaps(at, len, row.get_pair(SEARCH_AT),
                row.get(SEARCH_SIZE) as u64) { return true; }
        }
        false
    }
    fn valid_pins(self) -> bool {
        let mut last = 0;
        let mut offset = 0;
        for i in 0..self.head.get(PIN_COUNT) {
            let id = self.pin_ids().get(i);
            let p = self.pinned(i);
            let base = p.get_pair(L_AT);
            let cap = p.get(L_ROOM);
            if self.leases().get(i) > self.head.get(PIN_SERIAL)
                || id < 64 || id >= self.head.get(NEXT_ID) || id < last
                || (id == last && base <= offset) || within(base) != 0
                || cap > PAGE as usize || p.get(L_READY) > cap || p.get(L_ACCESS) > UNREADABLE
                || (cap == 0 && (p.get(L_ACCESS) <= MUTABLE || p.get_pair(L_ADDRESS) != 0))
                || (cap != 0 && !self.pin(p.get_pair(L_ADDRESS), cap as u64)) {
                return false;
            }
            last = id;
            offset = base;
        }
        let mut end = 0;
        let mut prior = 0;
        for i in 0..self.head.get(PIN_COUNT) {
            let j = self.by_address().get(i);
            if j >= self.head.get(PIN_COUNT) { return false; }
            let p = self.pinned(j);
            let addr = p.get_pair(L_ADDRESS);
            if addr < end || (addr == 0 && j < prior) { return false; }
            end = addr + p.get(L_ROOM) as u64;
            prior = j + 1;
        }
        for i in 1..=self.head.get(SEARCH_HIGH) {
            let row = self.row(i);
            if row.get(SEARCH_ID) == 0 { continue; }
            let size = row.get(SEARCH_SIZE);
            let addr = row.get_pair(SEARCH_AT);
            if !self.active_process(row.get(SEARCH_PROCESS))
                || row.get(SEARCH_TOKEN) == 0 || (row.get(SEARCH_TOKEN) - 1) % 4096 + 1 != i {
                return false;
            }
            if size == 0 && addr == 0 && row.get(SEARCH_NEXT) == 0 { continue; }
            if size < 46 || size > i32::MAX as usize || row.get(SEARCH_NEXT) > size
                || addr & 1 != 0 || !self.pin(addr, size as u64)
                || self.hits_pin(addr, size as u64) { return false; }
            for j in 1..i {
                let prev = self.row(j);
                if prev.get(SEARCH_ID) != 0 && overlaps(addr, size as u64,
                    prev.get_pair(SEARCH_AT), prev.get(SEARCH_SIZE) as u64) { return false; }
            }
        }
        true
    }
    fn pin_call(self, r: Room, f: Room, op: i32) -> i32 {
        let id = f.arg(0);
        let base = f.value(1);
        if id < 64 || id >= self.head.get(NEXT_ID) || within(base) != 0 { return BAD_RANGE(); }
        let slot = self.numbered(id);
        if slot != 0 && !self.named_file(slot, id) { return BAD_LAYOUT(); }
        let count = self.head.get(PIN_COUNT);
        let ids = self.pin_ids();
        let mut at = self.pin_start(id);
        while at < count && ids.get(at) == id && self.pinned(at).get_pair(L_AT) < base {
            at += 1;
        }
        let p = self.pinned(at);
        let found = at < count && ids.get(at) == id && p.get_pair(L_AT) == base;
        let leases = self.leases();
        let generation = if found { leases.get(at) } else { 0 };
        let expected = f.get(K_EXPECT() as usize);
        if op != PIN_INFO() && expected != generation { return STALE_IO(); }
        let serial = f.issued();
        if op != PIN_INFO() && op != RELEASE_PAGE()
            && (serial != 0 && serial <= self.head.get(PIN_SERIAL)
                || serial == 0 && generation != 0) { return STALE_IO(); }
        let index = self.locate_page(slot, base);
        let dirty = if slot != 0 && self.indexed(index, slot, base) {
            self.index(index).get(P_DIRTY)
        } else { 0 };
        if op == PIN_INFO() {
            if !found { return NOT_FOUND(); }
            if generation != 0 { f.put(K_TOKEN() as usize, generation); }
            f.reply().put(0, p.get(L_READY));
            f.reply().put(1, dirty);
            f.reply().put_pair(2, p.get_pair(L_ADDRESS));
            f.reply().put(4, p.get(L_ROOM));
            f.reply().put(5, p.get(L_ACCESS));
            return 0;
        }
        if op == RELEASE_PAGE() {
            if !found { return NOT_FOUND(); }
            if dirty != f.arg(2) || f.value(3) != p.get_pair(L_ADDRESS) { return BUSY(); }
            if dirty != 0 { self.page_info(slot, base, dirty, Room(0)); }
            self.erase_address(at, true);
            let rest = count - at - 1;
            if rest != 0 {
                unsafe {
                    copy(self.pinned(at + 1).0 as *const u32, p.0 as *mut u32, rest * 7);
                    copy((ids.0 + 4 * (at + 1)) as *const u32,
                        (ids.0 + 4 * at) as *mut u32, rest);
                    copy((leases.0 + 4 * (at + 1)) as *const u32,
                        (leases.0 + 4 * at) as *mut u32, rest);
                }
            }
            ids.put(count - 1, 0);
            leases.put(count - 1, 0);
            self.pinned(count - 1).clear(7);
            self.head.put(PIN_COUNT, count - 1);
            return 0;
        }
        let addr = f.ptr(K_GRANT() as usize);
        let cap = f.len(K_GRANT() as usize);
        let iso = op == PIN_ISO();
        if slot != 0 && self.stream().get(DST_SLOT) == slot
            && base >= self.node(slot).get_pair(SIZE) { return BUSY(); }
        let access = if iso { 0 } else { f.arg(2) };
        if slot == 0 { return BAD_RANGE(); }
        let used = self.used(slot, base, index);
        let ready = if iso { used } else { f.arg(3) };
        if cap > PAGE as usize || ready > cap || access > UNREADABLE
            || (cap == 0 && (access <= MUTABLE || f.get_pair(K_GRANT() as usize) != 0))
            || (!iso && !found && f.value(4) != 0) || ready > used { return BAD_RANGE(); }
        if !found && count == self.page_capacity() { return NO_ROOM(); }
        if iso {
            if found { return BUSY(); }
            if ready == 0 { return BAD_RANGE(); }
            let code = f.iso_bytes(self, r, slot, id, base, addr, ready, true);
            r.request().clear(PATH_ONE - REQUEST);
            if code < 0 { return code; }
        }
        if found {
            // Moving a hold preserves the resident prefix, including unsaved edits.
            let old = p.get(L_READY).min(self.used(slot, base, index));
            if f.value(4) != p.get_pair(L_ADDRESS) || cap < old
                || (p.get(L_ROOM) != 0 && access != MUTABLE) {
                return BUSY();
            }
            if old != 0 { unsafe { copy(p.ptr(L_ADDRESS) as *const u8, addr as *mut u8, old); } }
            self.erase_address(at, false);
            p.put(L_READY, ready.max(old));
        } else {
            if at < count {
                unsafe {
                    copy(p.0 as *const u32, self.pinned(at + 1).0 as *mut u32, (count - at) * 7);
                    copy((ids.0 + 4 * at) as *const u32,
                        (ids.0 + 4 * (at + 1)) as *mut u32, count - at);
                    copy((leases.0 + 4 * at) as *const u32,
                        (leases.0 + 4 * (at + 1)) as *mut u32, count - at);
                }
            }
            ids.put(at, id);
            p.put_pair(L_AT, base);
            p.put(L_READY, ready);
            self.head.put(PIN_COUNT, count + 1);
        }
        p.put_pair(L_ADDRESS, addr as u64);
        p.put(L_ROOM, cap);
        p.put(L_ACCESS, access);
        leases.put(at, serial);
        if serial != 0 { self.head.put(PIN_SERIAL, serial); }
        self.add_address(at, count - found as usize, !found);
        0
    }
}

// A mount owner can replace the grant between worker cohorts. Slots, alias
// generations and pool offsets survive. Only the two hash divisors change.
impl Tree {
    fn movable(self, r: Room) -> bool {
        let high = self.head.get(HIGH);
        let mut free = 0;
        for i in 1..=high {
            let item = self.node(i);
            if i != ROOT && item.get(LENGTH) == 0 { free += 1; continue; }
            if !self.valid_file(i) || self.links(i) == 0 { return false; }
            let id = item.get(ID);
            if id != 0 && self.numbered(id) != i { return false; }
            if i != ROOT {
                let parent = self.parent(i);
                if !self.valid_file(parent) || !self.node(parent).directory_bit()
                    || self.child(r, parent, item.name()) != i
                    || self.write_path(i, LONG_PATH(), Text { p: 0, n: 0 }) < 0 { return false; }
            }
        }
        let mut slot = self.head.get(FREE);
        while slot != 0 {
            if free == 0 || slot > high || slot == ROOT || self.node(slot).get(LENGTH) != 0 {
                return false;
            }
            free -= 1;
            slot = self.parent(slot);
        }
        if free != 0 { return false; }
        for i in 1..=self.head.get(OPEN_HIGH) {
            let id = self.row(i).get(TOKEN);
            if id != 0 && self.resolve(id) != i as i32 { return false; }
        }
        let mut budget = self.head.get(POOL_USED);
        for i in 0..self.head.get(SLOTS) {
            let mut off = self.source_table().get(i);
            while off != 0 {
                if budget == 0 || !self.valid_source(off) { return false; }
                let s = self.detail(off);
                if self.source_bucket(r, s.target_text()) != i { return false; }
                budget -= 1;
                off = s.get(2);
            }
        }
        true
    }
    fn move_to(self, r: Room, to: Tree) {
        let high = self.head.get(HIGH);
        let count = self.head.get(PIN_COUNT);
        let capacity = self.capacity();
        let pages = self.head.get(PAGE_COUNT);
        let pool = self.head.get(POOL_USED);
        for i in HIGH..WORK_HIGH { to.head.put(i, self.head.get(i)); }
        for i in SECTION_HIGH..HEADER { to.head.put(i, self.head.get(i)); }
        unsafe {
            copy(self.node(1).0 as *const u32, to.node(1).0 as *mut u32, high * STRIDE);
            copy(self.row(1).0 as *const u32, to.row(1).0 as *mut u32, capacity * ROW);
            copy(self.index(0).0 as *const u32, to.index(0).0 as *mut u32, pages * INDEX_WORDS);
            copy(self.detail(0).0 as *const u32, to.detail(0).0 as *mut u32, pool);
            copy(self.pin_ids().0 as *const u32, to.pin_ids().0 as *mut u32, count);
            copy(self.pinned(0).0 as *const u32, to.pinned(0).0 as *mut u32, count * 7);
            copy(self.by_address().0 as *const u32, to.by_address().0 as *mut u32, count);
            copy(self.leases().0 as *const u32, to.leases().0 as *mut u32, count);
        }
        to.head.put(to.bucket(5), 0);
        for i in 1..=high {
            let item = to.node(i);
            if (i == ROOT || item.get(LENGTH) != 0) && item.get(ID) != 0 {
                to.number(i, item.get(ID));
            }
        }
        for i in 0..self.head.get(SLOTS) {
            let mut off = self.source_table().get(i);
            while off != 0 {
                let s = self.detail(off);
                let b = to.source_bucket(r, s.target_text());
                to.detail(off).put(2, to.source_table().get(b));
                to.source_table().put(b, off);
                off = s.get(2);
            }
        }
        // The old owner and its attachment are still disposable. No token
        // or external reservation remains live in their original placement.
        Room(self.head.0 + HIGH * 4).clear(WORK_HIGH - HIGH);
        Room(self.head.0 + SECTION_HIGH * 4).clear(
            tree_bytes(self.head.get(SLOTS) as u32) as usize / 4 - SECTION_HIGH);
        self.head.put(HIGH, ROOT);
        self.head.put(NEXT_ID, 64);
        self.head.put(POOL_USED, 1);
        self.node(ROOT).put(FLAGS, DIR);
        self.node(ROOT).put_pair(MS, DOS_EPOCH);
        self.number(ROOT, 5);
    }
}

#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn relocate(
    word: u32, slots: u32, private: u32, ticket: u32,
    dest: u32, capacity: u32, local: u32, other: u32,
) -> i32 {
    let t = Tree { head: room(word) };
    let to = Tree { head: room(dest) };
    if !t.linked(slots, private, ticket) || !to.linked(capacity, local, other)
        || t.head.get(PROFILE) != to.head.get(PROFILE)
        || room(private).width() != room(local).width() { return BAD_LAYOUT(); }
    if capacity < slots || !t.pin(to.head.0 as u64, tree_bytes(capacity) as u64)
        || !to.pin(t.head.0 as u64, tree_bytes(slots) as u64)
        || !t.pin(room(local).0 as u64, bytes() as u64)
        || !to.pin(room(private).0 as u64, bytes() as u64) { return BAD_RANGE(); }
    if !t.enter() { return BUSY(); }
    if !to.enter() { t.leave(); return BUSY(); }
    let status = if t.atomic(USERS).load(SeqCst) != 1 || to.atomic(USERS).load(SeqCst) != 1 {
        BUSY()
    } else if !t.sane() || !to.sane() || !t.valid_mappings() || !t.movable(room(private))
        || !t.valid_process(room(private)) || !to.valid_process(room(local))
        || room(private).get(PID) != room(local).get(PID) {
        BAD_LAYOUT()
    } else if t.view_overlap(to.head.0 as u64, tree_bytes(capacity) as u64)
        || t.view_overlap(room(local).0 as u64, bytes() as u64) { BAD_RANGE() }
    else if t.head.get(STREAM) != 0 || to.head.get(STREAM) != 0
        || to.head.get(HIGH) != ROOT || to.head.get(OPEN_HIGH) != 0
        || to.head.get(POOL_USED) != 1 || to.head.get(SEARCH_HIGH) != 0
        || to.head.get(PIN_COUNT) != 0 || to.head.get(SECTION_HIGH) != 0
        || to.head.get(VIEW_HIGH) != 0 || to.head.get(DRIVE) != 0
        || to.head.get(BIRTHS) > (room(local).get(PROCESS) != 0) as usize
        || to.head.get(SEALED) != 0 { BUSY() }
    else {
        t.move_to(room(private), to);
        room(local).put(PROCESS, room(private).get(PROCESS));
        room(private).put(SESSION, FLAT);
        0
    };
    to.leave();
    t.leave();
    status
}

impl Tree {
    fn linked(self, slots: u32, local: u32, lifetime: u32) -> bool {
        lifetime != 0 && lifetime <= i32::MAX as u32
            && self.attached(slots, local, lifetime | 0x80000000)
            && matches!(room(local).width(), 4 | 8)
    }
    fn native(self, r: Room, h: usize, kind: usize) -> usize {
        if h == 0 { return 0; }
        let high = if kind == SEARCH_ID { SEARCH_HIGH }
            else if kind == NATIVE_FILE { OPEN_HIGH } else { SECTION_HIGH };
        for i in 1..=self.head.get(high) {
            let item = self.row(i);
            let owner = if kind == SEARCH_ID { SEARCH_PROCESS }
                else if kind == NATIVE_FILE { FILE_PROCESS } else { SECTION + S_PROCESS };
            if item.get(kind) == h && item.get(owner) == r.get(PROCESS) { return i; }
        }
        0
    }
    fn issue(self, r: Room, h: usize) -> i32 {
        if h == 0 { return NEED_HANDLE(); }
        if h < 64 || h & 3 != 0 || self.native(r, h, NATIVE_FILE) != 0
            || self.native(r, h, SECTION + S_NATIVE) != 0 || self.native(r, h, SEARCH_ID) != 0 {
            return BAD_RANGE();
        }
        0
    }
    fn publish_file(self, r: Room, f: Room, token: usize, duplicate: bool) -> i32 {
        let row = self.row((token - 1) % 4096 + 1);
        let slot = self.row(row.get(DESCRIPTION)).get(FILE);
        let number = if slot == 0 { 0 } else { self.file_id(slot) as usize };
        row.put(NATIVE_FILE, f.issued());
        row.put(FILE_PROCESS, r.get(PROCESS));
        f.put(K_NUMBER() as usize, number);
        f.put(K_TOKEN() as usize, token);
        if duplicate {
            r.put_pointer(f.pointer(3), f.issued() as u64);
            f.result(1)
        } else { f.result(f.issued() as u64) }
    }
    fn kernel_open(self, r: Room, f: Room, path: Text, op: i32) -> i32 {
        let reopening = op == K_REOPEN() || op == K_OPEN_ID();
        let status = self.issue(r, f.issued());
        if status != 0 { return status; }
        if self.head.get(NEXT_ID) > i32::MAX as usize { return NO_ROOM(); }
        let disposition = if reopening { OPEN_EXISTING }
            else if op == K_CREATE2() { f.arg(3) } else { f.arg(4) };
        let flags = if op == K_CREATE2() {
            let p = f.pointer(4);
            if !f.optional(4, 16 + 2 * r.width()) { return BAD_RANGE(); }
            if p == 0 { 0 } else {
                (long_at(p + 4) | long_at(p + 8) | long_at(p + 12)) as usize
            }
        } else { f.arg(if reopening { 3 } else { 5 }) };
        if reopening && flags & 65535 != 0 { return INVALID_PARAMETER(); }
        let out = r.answer();
        let asynchronous = flags & 0x40000000 != 0;
        let kept = flags & !(if asynchronous { 0x98000000 } else { 0xb8000000 });
        let token = self.open_file(r, path, f.arg(1), disposition, f.arg(2),
            kept, f.stamp(), out, asynchronous, 0);
        if token < 0 { return token; }
        let open = self.row(self.row((token as usize - 1) % 4096 + 1).get(DESCRIPTION));
        open.put(NATIVE_MODE, (if asynchronous { 0 } else { 32 })
            | ((flags >> 30) & 2) | ((flags >> 25) & 4) | ((flags >> 26) & 8));
        f.last_error(out.get(0));
        self.publish_file(r, f, token as usize, false)
    }
    fn kernel_io(self, r: Room, f: Room, op: i32, token: usize, slot: usize) -> i32 {
        if slot == 0 { return NOT_FOUND(); }
        let alias = self.row((token - 1) % 4096 + 1);
        let open = self.row(alias.get(DESCRIPTION));
        let native = op == NT_READ() || op == NT_WRITE();
        let ex = op == K_READ_EX() || op == K_WRITE_EX();
        let vector = op == K_SCATTER() || op == K_GATHER();
        let write = op == K_WRITE() || op == K_WRITE_EX() || op == NT_WRITE();
        let block = if ex { 3 } else { 4 };
        let buffer = if native { 5 } else { 1 };
        let ov = f.pointer(block);
        let width = r.width();
        let block_bytes = if native { 2 * width } else { 3 * width + 8 };
        let n = f.arg(buffer + 1);
        if n > i32::MAX as usize || (!vector && f.value(buffer) != 0 && !f.has(buffer, n))
            || !f.optional(block, block_bytes) || (native && !f.optional(7, 8)) {
            return BAD_RANGE();
        }
        if vector {
            let code = f.segments(self, width, n);
            if code != 0 { return code; }
        }
        let serial = if r.get(PROCESS) != 0 { f.issued() } else { 0 };
        let address_slot = if native { 8 } else { 7 };
        if f.len(4 * address_slot) != 0 { return BAD_RANGE(); }
        let hint = f.value(address_slot);
        let guest = if hint == 0 { f.value(block) } else { hint };
        if serial != 0 {
            if ov == 0 { return BAD_RANGE(); }
            let ask = alias.pending_serial(serial);
            if ask.0 == 0 || ask.get(IO_THREAD) != r.get(THREAD_ID)
                || ask.get(IO_KIND) != op as usize || ask.get_pair(IO_BLOCK) != guest
                || f.get(K_EXPECT() as usize) != token { return STALE_IO(); }
        } else if (0..REQUEST_SLOTS).any(|i| alias.pending(i).get(IO_SERIAL) != 0) {
            return BUSY();
        }
        let at = f.pointer(if vector { 5 } else { buffer });
        let event = if native { f.arg(1) } else if ex || ov == 0 { 0 }
            else { long_at(ov + width * 2 + 8) as usize };
        let routine = if native { f.value(2) } else if ex { f.value(4) } else { 0 };
        let context = if native { f.value(3) } else { 0 };
        let port = if native || ex || ov == 0 { 0 } else { alias.get(PORT_ID) };
        let capacity = f.len(K_GRANT() as usize);
        let publishing = capacity != 0 || port != 0 || routine != 0 || (native && event != 0)
            || (r.get(PROCESS) != 0 && event != 0);
        if publishing {
            let ready = f.packet_ready();
            if ready != 0 { return ready; }
            if ov == 0 || !guest_range(width, guest, block_bytes as u64)
                || !guest_range(width, routine, 0) || !guest_range(width, context, 0) {
                return BAD_RANGE();
            }
        }
        if native && alias.get(PORT_ID) != 0 && routine != 0 { return f.nt(NT_PARAMETER); }
        if (ex || vector) && ov == 0 { return INVALID_PARAMETER(); }
        if native && ov == 0 { return BAD_RANGE(); }
        let number = self.data_node(slot).get(ID);
        let mut offset = 0;
        if native {
            let asynchronous = open.get(NATIVE_MODE) & 48 == 0;
            if f.value(7) == 0 && asynchronous { return f.nt(NT_PARAMETER); }
            offset = if f.value(7) == 0 { open.get_pair(POSITION_AT) }
                else { quad_at(f.pointer(7)) };
            if offset == u64::MAX && write { offset = self.data_node(slot).get_pair(SIZE); }
            else if offset == u64::MAX - 1 && !asynchronous { offset = open.get_pair(POSITION_AT); }
            else if offset > i64::MAX as u64 { return f.nt(NT_PARAMETER); }
        } else if ov != 0 { offset = quad_at(ov + 2 * width); }
        let transfer = if native || ex || vector { op }
            else if ov == 0 { if write { PAGE_WRITE() } else { PAGE_READ() } }
            else if write { WRITE_AT() } else { READ_AT() };
        let first = self.pin_start(number);
        let out = f.reply();
        let direct = (op == K_READ() || op == K_READ_EX())
            && self.head.get(DISC) != 0 && f.len(24) != 0;
        let code = if direct {
            if alias.get(GRANT) & 1 == 0 || self.node(slot).directory_bit() {
                return ACCESS_DENIED();
            }
            if at == 0 && n != 0 { return NO_ACCESS(); }
            if ov == 0 { offset = open.get_pair(POSITION_AT); }
            let read = f.iso_bytes(self, r, slot, number, offset, at, n, false);
            if read < 0 { return read; }
            if !ex && (ov == 0 || open.get(MODE) == 0) {
                open.put_pair(POSITION_AT, offset + read as u64);
            }
            out.put(0, read as usize);
            let pending = !ex && ov != 0 && open.get(MODE) == 2;
            if ov != 0 {
                out.put(1, if pending && read == 0 && n != 0 { NT_EOF as usize } else { 0 });
            }
            if pending { IO_PENDING() } else { 0 }
        } else {
            self.paged_transfer(transfer, token, number, offset, f.stamp(), at, n,
                self.pinned(first), self.pin_length(number, first), out)
        };
        if service(code) { return code; }
        if code != 0 && code != IO_PENDING() {
            if native && write && (code == DISK_FULL() || code == IO_DEVICE()) {
                if open.get(NATIVE_MODE) & 48 != 0 { open.put_pair(POSITION_AT, offset); }
                return f.report_io(r, block, nt_error(code), 0);
            }
            return if native { f.native_failure(code) } else { code };
        }
        let moved = out.get(0);
        if ex && !write && moved == 0 && n != 0 { return -38; }
        if !native && !ex && !vector && f.pointer(3) != 0 {
            put_long(f.pointer(3), moved as u32);
        }
        let status = if ov == 0 { 0 } else { out.get(1) };
        if ov != 0 {
            r.put_pointer(ov, status as u64);
            r.put_pointer(ov + width, moved as u64);
            out.put(2, event);
        }
        if code == IO_PENDING() { f.last_error(997); }
        if native { f.nt(status as u32); } else { f.result((code == 0) as u64); }
        if publishing {
            let skip = !vector && code != IO_PENDING() && alias.get(NOTIFY_MODE) & 1 != 0;
            let port = if skip { 0 } else { port };
            f.publish_io(r, r.get(THREAD_ID), op, alias, event, port, serial, routine,
                guest, context, status, moved);
        }
        2
    }
    fn transfer_call(self, r: Room, f: Room, op: i32, token: usize, slot: usize) -> i32 {
        let result = self.kernel_io(r, f, op, token, slot);
        if !service(result) && r.get(PROCESS) != 0 && f.issued() != 0 {
            let ask = self.row((token - 1) % 4096 + 1).pending_serial(f.issued());
            if ask.0 != 0 { ask.disarm(); }
        }
        result
    }
    fn kernel_handle(self, r: Room, f: Room, op: i32, wide: bool) -> i32 {
        let dup = op == K_DUP();
        let h = f.arg(dup as usize);
        if (op == K_READ() || op == K_WRITE()) && !f.optional(3, 4) { return BAD_RANGE(); }
        let width = r.width();
        if dup && f.value(3) == 0 && f.arg(6) & 1 == 0 { return INVALID_HANDLE(); }
        if dup && !f.optional(3, width) { return BAD_RANGE(); }
        let closing = op == K_CLOSE() || (dup && f.value(3) == 0);
        let i = self.native(r, h, NATIVE_FILE);
        if (op == K_READ() || op == K_WRITE()) && r.get(PROCESS) != 0 && f.issued() != 0
            && (i == 0 || f.get(K_EXPECT() as usize) != self.row(i).get(TOKEN)) {
            return STALE_IO();
        }
        if i == 0 {
            if closing { return self.section_handle(r, f, K_CLOSE(), h); }
            if dup { return self.section_handle(r, f, op, h); }
            return INVALID_HANDLE();
        }
        let alias = self.row(i);
        let token = alias.get(TOKEN);
        if self.resolve(token) != i as i32 { return BAD_LAYOUT(); }
        if !f.expects(token) { return INVALID_HANDLE(); }
        let open = self.row(alias.get(DESCRIPTION));
        let slot = open.get(FILE);
        let directory = slot != 0 && self.node(slot).directory_bit();
        if closing { return self.close_file(r, alias, open); }
        if dup {
            if f.arg(6) & 1 == 0 {
                let code = self.issue(r, f.issued());
                if code != 0 { return code; }
            } else if h != f.issued() { return BAD_RANGE(); }
            let copy = self.duplicate(alias, f.arg(4), f.arg(6));
            if copy < 0 { return copy; }
            return self.publish_file(r, f, copy as usize, true);
        }
        if op == K_REOPEN() {
            if f.arg(3) & 65535 != 0 { return INVALID_PARAMETER(); }
            if directory { return ACCESS_DENIED(); }
            if slot == 0 { return NOT_FOUND(); }
            let path = r.area(PATH_ONE).take(UNITS);
            let n = self.write_path(slot, LONG_PATH(), path);
            if n < 0 { return n; }
            let answer = self.kernel_open(r, f, path.take(n as usize), op);
            Room(path.p).clear((n as usize + 2) / 2);
            return answer;
        }
        if op == K_TYPE() { return f.result(1); }
        if op == K_FINAL() { return f.final_path(self, r, slot, wide); }
        if op == K_SET_INFO() { return f.set_info(self, r, alias, open, slot, f.arg(1)); }
        if op >= K_GET_TIME() { return f.kernel_info(self, r, op, token); }
        if directory { return INVALID_HANDLE(); }
        if op == K_READ() || op == K_WRITE() { return self.transfer_call(r, f, op, token, slot); }
        if op == K_FLUSH() { return 0; }
        if op == K_END() {
            let empty = r.area(WORK);
            return self.handle(r, SET_END(), token, f.stamp(), 0, empty, empty, r.answer());
        }
        if op == K_LOCK() || op == K_UNLOCK() || op == K_LOCK_EX() || op == K_UNLOCK_EX() {
            let ex = op == K_LOCK_EX() || op == K_UNLOCK_EX();
            let at = if op == K_UNLOCK_EX() { 2 } else { 3 };
            let start = if ex {
                if f.arg(at - 1) != 0 || f.value(at + 2) == 0 { return INVALID_PARAMETER(); }
                if !f.has(at + 2, 3 * width + 8) { return BAD_RANGE(); }
                quad_at(f.pointer(at + 2) + 2 * width)
            } else { address(f.arg(1) as u32, f.arg(2) as u32) };
            let length = address(f.arg(at) as u32, f.arg(at + 1) as u32);
            let kind = if op == K_UNLOCK() || op == K_UNLOCK_EX() { UNLOCK_RANGE() }
                else if ex && f.arg(1) & 2 == 0 { LOCK_SHARED() } else { LOCK_RANGE() };
            return self.range(r, open, token, kind, start, length);
        }
        let size = op == K_SIZE() || op == K_SIZE_EX();
        let ex = op == K_SIZE_EX() || op == K_SEEK_EX();
        let pointer = if size { 1 } else if ex && width == 4 { 3 } else { 2 };
        if !f.optional(pointer, if ex { 8 } else { 4 }) { return BAD_RANGE(); }
        let dst = f.pointer(pointer);
        if op == K_SIZE_EX() && dst == 0 { return INVALID_PARAMETER(); }
        let result = r.answer();
        let empty = r.area(WORK);
        let kind = if size { FILE_SIZE() } else if !ex && dst == 0 { SEEK_LONG() } else { SEEK() };
        let move_by = if size { 0 } else if ex && width == 8 { f.value(1) } else {
            address(f.arg(1) as u32, if ex { f.arg(2) as u32 }
                else if dst == 0 { 0 } else { long_at(dst) })
        };
        let origin = if size { 0 } else { f.arg(pointer + 1) as u64 };
        let code = self.handle(r, kind, token, move_by, origin, empty, empty, result);
        if code != 0 { return code; }
        if ex {
            if dst != 0 { put_quad(dst, result.get_pair(0)); }
            return 0;
        }
        if dst != 0 { put_long(dst, result.get(1) as u32); }
        f.last_error(0);
        f.result(result.get(0) as u64)
    }
}

impl Room {
    fn answer(self) -> Room { Room(self.0 + 4 * ANSWER) }
    fn request(self) -> Room { Room(self.0 + 4 * REQUEST) }
    fn expects(self, token: usize) -> bool {
        let expected = self.get(K_EXPECT() as usize);
        expected == 0 || expected == token
    }
    fn kernel_info(self, t: Tree, r: Room, op: i32, token: usize) -> i32 {
        let q = r.request();
        if op == K_INFO_EX() && matches!(self.arg(1), 10 | 11) {
            let cap = self.arg(3);
            if cap == 0 { return BAD_LENGTH(); }
            if self.value(2) == 0 { return NO_ACCESS(); }
            if !self.has(2, cap) { return BAD_RANGE(); }
            let description = t.row((token - 1) % 4096 + 1).get(DESCRIPTION);
            let open = t.row(description);
            let folder = open.get(FILE);
            if folder == 0 || !t.node(folder).directory_bit() { return INVALID_PARAMETER(); }
            // A duplicate refers to this same listing, even after the first alias closes.
            let mut off = open.get(LISTING);
            let mut words = open.get(LIST_WORDS);
            let end = t.head.get(POOL_USED);
            if off != 0 {
                if off >= end || words < CURSOR_BYTES / 4 || words > end - off {
                    return BAD_LAYOUT();
                }
                let old = t.detail(off);
                if old.get(0) != DIR_VERSION() as usize || old.get(1) != description
                    || old.get(2) > words * 4 || old.get(3) < CURSOR_BYTES
                    || old.get(3) > old.get(2) || (old.get(2) | old.get(3)) & 1 != 0 {
                    return BAD_LAYOUT();
                }
            } else if words != 0 {
                return BAD_LAYOUT();
            }
            if off == 0 || self.arg(1) == 11 {
                let need = t.snapshot(folder, description, Room(0), i32::MAX as usize, usize::MAX);
                if need < 0 && need != -18 { return need; }
                let size = (need.max(CURSOR_BYTES as i32) as usize + 3) / 4;
                let allocate = off == 0 || size > words;
                if allocate {
                    if !t.space(size) { return NO_ROOM(); }
                    off = end;
                    words = size;
                }
                let list = t.detail(off);
                if need == -18 {
                    list.put(0, DIR_VERSION() as usize);
                    list.put(1, description);
                    list.put(2, CURSOR_BYTES);
                    list.put(3, CURSOR_BYTES);
                } else {
                    let code = t.snapshot(folder, description, list, words * 4, usize::MAX);
                    if code != 0 { return code; }
                }
                if allocate { t.reserve(words); }
                open.put(LISTING, off);
                open.put(LIST_WORDS, words);
            }
            q.field(A, t.detail(off).0, words * 4);
            q.field(OUT, self.pointer(2), cap);
            return q.emit_directory(t, r, folder, description, t.detail(off), cap);
        }
        if op == K_GET_TIME() || op == K_SET_TIME() {
            for i in 1..=3 {
                if !self.optional(i, 8) { return BAD_RANGE(); }
            }
            if op == K_SET_TIME() {
                if self.pointer(3) != 0 { q.field(A, self.pointer(3), 8); }
                return q.file_info(t, r, SET_TIME(), token);
            }
            q.field(OUT, r.answer().0, 24);
            let code = q.file_info(t, r, GET_TIME(), token);
            if code < 0 { return code; }
            for i in 1..=3 {
                if self.pointer(i) != 0 {
                    put_quad(self.pointer(i), r.answer().get_pair((i - 1) * 2));
                }
            }
            return 1;
        }
        let basic = op == K_INFO();
        let arg = if basic { 1 } else { 2 };
        let n = if basic { 52 } else { self.arg(3) };
        let kind = if basic { HANDLE_INFO() } else if self.arg(1) == 0 { BASIC_INFO() }
            else if self.arg(1) == 1 { STANDARD_INFO() } else if self.arg(1) == 2 { NAME_INFO() }
            else if self.arg(1) == 9 { TAG_INFO() } else { return INVALID_PARAMETER(); };
        if self.value(arg) == 0 {
            return if basic { INVALID_PARAMETER() } else { BAD_LENGTH() };
        }
        if !self.has(arg, n) { return BAD_RANGE(); }
        let p = self.pointer(arg);
        q.field(OUT, p, n);
        let code = q.file_info(t, r, kind, token);
        if code > 0 {
            // The public handler exposes less than the native information record.
            if kind == STANDARD_INFO() { put_long(p + 16, 1); store(p + 20, 0); }
            if kind == TAG_INFO() { put_long(p + 4, 0); }
        }
        code
    }
}

// The normalized media request lives in private words. The only strings
// needing a copy are single-byte input and unaligned UTF-16.
impl Room {
    fn string_arg(self, r: Room, i: usize, field: usize, wide: bool, max: usize,
        list: bool) -> i32 {
        let q = r.request();
        if self.value(i) == 0 { q.field(field, 0, 0); return 0; }
        let p = self.pointer(i);
        let room = self.len(i * 4) >> wide as usize;
        let mut n = 0;
        loop {
            if n >= room { return BAD_RANGE(); }
            if n > max { return -206; }
            let unit = if wide { short_at(p + 2 * n) } else { byte(p + n) as u16 };
            if unit == 0 {
                if !list || n == 0 { break; }
                let prev = if wide { short_at(p + 2 * n - 2) } else { byte(p + n - 1) as u16 };
                if prev == 0 { break; }
            }
            n += 1;
        }
        if wide && p & 1 == 0 { q.field(field, p, n * 2); return 0; }
        let used = r.get(ANSWER + 22);
        if used > (NEW_PAGES - DECODE) * 2 { return BAD_LAYOUT(); }
        if n > (NEW_PAGES - DECODE) * 2 - used { return NO_ROOM(); }
        let out = r.area(DECODE).part(used, n);
        for j in 0..n {
            out.set(j, if wide { short_at(p + 2 * j) }
                else if r.get(ANSWER + 23) != 0 { oem_unit(byte(p + j)) }
                else { ansi_unit(byte(p + j)) });
        }
        r.put(ANSWER + 22, used + n);
        q.field(field, out.p, n * 2);
        0
    }
    fn buffer_arg(self, q: Room, field: usize, i: usize, units: usize, wide: bool) -> bool {
        if self.value(i) == 0 { q.field(field, 0, 0); return true; }
        if units > self.len(4 * i) >> wide as usize { return false; }
        q.field(field, self.pointer(i), units << wide as usize);
        true
    }
    fn give_string(self, r: Room, i: usize, size: usize, wide: bool, text: Text,
        part: usize) -> i32 {
        if self.value(i) == 0 || size <= text.n { return self.result(text.n as u64 + 1); }
        if !self.has(i, (text.n + 1) << wide as usize) { return BAD_RANGE(); }
        let at = self.pointer(i);
        let mut value = 0;
        if part != 0 {
            if !self.optional(3, r.width()) { return BAD_RANGE(); }
            let points_into_buffer = self.value(3) != 0 && part <= text.n;
            let base = self.guest_base(at as u64);
            if (points_into_buffer || self.get_pair(K_GUEST() as usize) != 0)
                && !guest_range(r.width(), base, (size as u64) << wide as usize) {
                return BAD_RANGE();
            }
            if points_into_buffer {
                value = base + (part << wide as usize) as u64;
            }
        }
        r.file_name(at, text, wide);
        if part != 0 && self.value(3) != 0 { r.put_pointer(self.pointer(3), value); }
        self.result(text.n as u64)
    }
}

fn section_grant(desired: usize) -> i32 {
    if desired & 0x01000000 != 0 { return PRIVILEGE_NOT_HELD(); }
    if desired & !0xf21f003f != 0 { return ACCESS_DENIED(); }
    if desired & (GENERIC_ALL | MAXIMUM) != 0 { return 0x1f003f; }
    let mut grant = desired & 0x1f003f;
    if desired & GENERIC_READ != 0 { grant |= 0x20005; }
    if desired & GENERIC_WRITE != 0 { grant |= 0x20002; }
    if desired & EXECUTE != 0 { grant |= 0x20008; }
    grant as i32
}

impl Tree {
    fn valid_section_name(self, s: Room) -> bool {
        let key = s.get(S_NAME);
        let end = self.head.get(POOL_USED);
        key == 0 || (key < end && self.detail(key).get(0) < UNITS
            && 1 + (self.detail(key).get(0) + 1) / 2 <= end - key)
    }
    fn section_copy(self, source: Room, grant: usize) -> i32 {
        for i in 1..=self.capacity() {
            let s = self.section(i);
            let generation = s.get(S_GENERATION);
            if s.get(S_TOKEN) != 0 || generation >= 0x7ffff { continue; }
            let token = (generation << 12) + i;
            s.put(S_TOKEN, token);
            s.put(S_GENERATION, generation + 1);
            s.put(S_SLOT, source.get(S_SLOT));
            s.put(S_NUMBER, source.get(S_NUMBER));
            s.put_pair(S_SIZE, source.get_pair(S_SIZE));
            s.put(S_PAGE, source.get(S_PAGE));
            s.put(S_NAME, source.get(S_NAME));
            s.put(S_RIGHTS, grant);
            self.head.put(SECTION_HIGH, self.head.get(SECTION_HIGH).max(i));
            return token as i32;
        }
        NO_ROOM()
    }
    fn publish_section(self, r: Room, f: Room, token: usize, duplicate: bool) -> i32 {
        let section = self.section((token - 1) % 4096 + 1);
        section.put(S_NATIVE, f.issued());
        section.put(S_PROCESS, r.get(PROCESS));
        f.put(K_NUMBER() as usize, section.get(S_NUMBER));
        f.put(K_TOKEN() as usize, token | if r.get(PROCESS) != 0 { FLAT } else { 0 });
        if duplicate {
            r.put_pointer(f.pointer(3), f.issued() as u64);
            f.result(1)
        } else { f.result(f.issued() as u64) }
    }
    fn kernel_section(self, r: Room, f: Room, op: i32, wide: bool) -> i32 {
        let opening = op == K_OPEN_SECTION();
        if !opening && f.get(K_EXPECT() as usize) != 0 {
            let i = self.native(r, f.arg(0), NATIVE_FILE);
            if i == 0 || !f.expects(self.row(i).get(TOKEN)) { return INVALID_HANDLE(); }
        }
        let code = f.string_arg(r, if opening { 2 } else { 5 }, B, wide, UNITS - 1, false);
        if code != 0 { return code; }
        let raw = r.request().text(B);
        if opening && raw.n == 0 { return INVALID_PARAMETER(); }
        let mut name = raw;
        if raw.n >= 6 && raw.at(5) == BS && r.fold(raw.at(0)) == 76 && r.fold(raw.at(1)) == 79
            && r.fold(raw.at(2)) == 67 && r.fold(raw.at(3)) == 65 && r.fold(raw.at(4)) == 76 {
            name = raw.after(6);
        }
        if name.cut(false) != 0 { return UNSUPPORTED(); }
        let check = self.issue(r, f.issued());
        if check != 0 { return check; }
        if name.n != 0 {
            for i in 1..=self.head.get(SECTION_HIGH) {
                let s = self.section(i);
                if s.get(S_TOKEN) == 0 || s.get(S_NAME) == 0 { continue; }
                let key = self.detail(s.get(S_NAME));
                if key.get(0) != name.n
                    || !(0..name.n).all(|j| key.area(1).unit(j) == name.unit(j)) { continue; }
                let page = f.arg(2) & 255;
                let rights = if opening {
                    section_grant(if f.arg(0) == 1 { 4 } else { f.arg(0) })
                } else { 0xf0005 | (through(page) as i32 * 2) | ((page >= 32) as i32 * 8) };
                if rights < 0 { return rights; }
                if rights == 0 { return ACCESS_DENIED(); }
                let token = self.section_copy(s, rights as usize);
                if token < 0 { return token; }
                if !opening { f.last_error(183); }
                return self.publish_section(r, f, token as usize, false);
            }
        }
        if opening { return NOT_FOUND(); }
        if f.arg(0) == 0 || f.arg(0) == u32::MAX as usize { return UNSUPPORTED(); }
        let i = self.native(r, f.arg(0), NATIVE_FILE);
        if i == 0 { return INVALID_HANDLE(); }
        let token = self.row(i).get(TOKEN);
        if self.resolve(token) != i as i32 { return BAD_LAYOUT(); }
        if !f.expects(token) { return INVALID_HANDLE(); }
        let slot = self.row(self.row(i).get(DESCRIPTION)).get(FILE);
        if slot == 0 { return NOT_FOUND(); }
        let n = 1 + (name.n + 1) / 2;
        if name.n != 0 && !self.space(n) { return NO_ROOM(); }
        let size = address(f.arg(4) as u32, f.arg(3) as u32);
        let made = self.create_mapping(token, self.data_node(slot).get(ID), f.arg(2), size,
            f.stamp(), r.answer());
        if made < 0 { return made; }
        if name.n != 0 {
            let offset = self.reserve(n);
            let key = self.detail(offset);
            key.put(0, name.send(key.area(1), 0));
            self.section((made as usize - 1) % 4096 + 1).put(S_NAME, offset);
        }
        f.last_error(0);
        self.publish_section(r, f, made as usize, false)
    }
    fn section_handle(self, r: Room, f: Room, op: i32, h: usize) -> i32 {
        let i = self.native(r, h, SECTION + S_NATIVE);
        if i == 0 { return INVALID_HANDLE(); }
        let s = self.section(i);
        let token = s.get(S_TOKEN);
        let expected = token | if r.get(PROCESS) != 0 { FLAT } else { 0 };
        if token == 0 || !f.expects(expected) { return INVALID_HANDLE(); }
        if op == K_CLOSE() { return self.close_mapping(r, s); }
        if op == K_DUP() {
            let rights = if f.arg(6) & 2 != 0 { s.get(S_RIGHTS) as i32 }
                else { section_grant(f.arg(4)) };
            if rights < 0 { return rights; }
            if f.arg(6) & 1 != 0 {
                if f.issued() != h { return BAD_RANGE(); }
                s.put(S_RIGHTS, rights as usize);
                return self.publish_section(r, f, token, true);
            }
            let check = self.issue(r, f.issued());
            if check != 0 { return check; }
            let copy = self.section_copy(s, rights as usize);
            if copy < 0 { return copy; }
            return self.publish_section(r, f, copy as usize, true);
        }
        let number = s.get(S_NUMBER);
        let start = self.pin_start(number);
        let offset = address(f.arg(3) as u32, f.arg(2) as u32);
        let alias = op == K_ALIAS_MAP();
        if alias && (f.get_pair(K_GRANT() as usize) != 0 || f.len(28) != 0
            || f.value(6) == 0 || f.value(7) == 0) { return BAD_RANGE(); }
        let at = if alias { f.value(7) } else { f.get_pair(K_GRANT() as usize) };
        let capacity = if alias { MAX_VIEW } else { f.len(K_GRANT() as usize) };
        let length = f.value(4);
        let requested = f.value(5);
        let guest = f.guest_base(if at == 0 { requested } else { at });
        if !guest_range(r.width(), requested, 0) || !guest_range(r.width(), guest, 0)
            || !guest_range(r.width(), length, 0) { return BAD_RANGE(); }
        if length > i32::MAX as u64 { return UNSUPPORTED(); }
        if requested % GRANULE != 0 { return MAPPED_ALIGNMENT(); }
        if requested != 0 && guest != requested { return INVALID_ADDRESS(); }
        let code = self.map(r, op, token, number, f.arg(1), offset, f.stamp(),
            length as usize, at, guest, capacity, capacity, self.pinned(start),
            self.pin_length(number, start), f.reply());
        if code != 0 { return code; }
        if r.get(PROCESS) != 0 { f.put(K_TOKEN() as usize, self.head.get(VIEW_SERIAL)); }
        f.result(guest)
    }
    fn kernel_view(self, r: Room, f: Room, op: i32) -> i32 {
        let at = f.value(0);
        let count = if op == K_UNMAP() { 0 } else { f.value(1) };
        if !guest_range(r.width(), at, count) || !guest_range(r.width(), count, 0) {
            return BAD_RANGE();
        }
        if count > i32::MAX as u64 { return UNSUPPORTED(); }
        for i in 1..=self.head.get(VIEW_HIGH) {
            let v = self.view(i);
            let address = v.get_pair(V_GUEST);
            if v.get(V_PROCESS) != r.get(PROCESS) || v.get(V_SLOT) == 0
                || at < address || at - address >= v.get(V_LENGTH) as u64 {
                continue;
            }
            if !f.expects(v.get(V_ORDER)) { return INVALID_ADDRESS(); }
            let number = v.get(V_NUMBER);
            let start = self.pin_start(number);
            let kind = if op == K_MARK() { DIRTY_VIEW() } else if op == K_UNMAP() { UNMAP_VIEW() }
                else { FLUSH_VIEW() };
            let backing = v.get_pair(V_ADDRESS) + (at - address);
            return self.view_call(kind, number, backing, count as usize,
                f.stamp(), self.pinned(start), self.pin_length(number, start), f.reply(), i);
        }
        if op == K_UNMAP() { INVALID_ADDRESS() } else { INVALID_PARAMETER() }
    }
}

// Search handles own a packed snapshot in a caller-supplied grant. Names
// stay UTF-16 there even if FindNext changes the output character width.
impl Tree {
    fn find_head(self, p: usize, slot: usize) {
        let n = self.data_node(slot);
        let time = ticks(n.get_pair(MS));
        put_long(p, n.attributes(self.head.get(SEALED) != 0, self.node(slot)) as u32);
        put_quad(p + 4, time);
        put_quad(p + 12, time);
        put_quad(p + 20, time);
        put_long(p + 28, n.get(SIZE + 1) as u32);
        put_long(p + 32, n.get(SIZE) as u32);
    }
    fn capture(self, r: Room, folder: usize, mask: Text, data: usize, room: usize,
        basic: bool) -> i32 {
        if mask.n == 0 { return NOT_FOUND(); }
        if mask.n > MASK_LIMIT() as usize { return UNSUPPORTED(); }
        if !self.valid_children(folder) { return BAD_LAYOUT(); }
        let text = r.area(STAGE);
        let expr = text.take(expression(mask, text) as usize);
        let dots = r.area(STAGE + 4096);
        dots.set(0, DOT);
        dots.set(1, DOT);
        let wild = mask.pattern() || (0..mask.n).any(|i| matches!(mask.unit(i), 34 | 60 | 62));
        let first = self.first(self.node(folder).get(CHILD));
        let mut writing = false;
        loop {
            let mut size = 0usize;
            let mut dot = if folder != ROOT && wild { 1 } else { 0 };
            let mut slot = if dot != 0 { folder } else { first };
            while slot != 0 {
                let name = if dot == 0 { self.node(slot).name() } else { dots.take(dot) };
                let alias = self.node(slot).short_name();
                if search(r, expr, name, r.area(WORK), true) != 0
                    || (dot == 0 && alias.n != 0
                        && search(r, expr, alias, r.area(WORK), true) != 0) {
                    let short = if dot != 0 || basic { 0 } else { alias.n };
                    let end = size + 44 + 2 * (name.n + short);
                    if end > i32::MAX as usize { return NO_ROOM(); }
                    if writing {
                        let p = data + size;
                        self.find_head(p, slot);
                        put_long(p + 36, self.data_node(slot).get(TAG) as u32);
                        put_long(p + 40, (name.n | (short << 16)) as u32);
                        name.send(Text { p: p + 44, n: name.n }, 0);
                        if short != 0 { alias.send(Text { p: p + 44, n: name.n + short }, name.n); }
                    }
                    size = end;
                }
                if dot == 1 { dot = 2; }
                else if dot == 2 { dot = 0; slot = first; }
                else { slot = self.next(slot); }
            }
            if size == 0 { return NOT_FOUND(); }
            if writing || size > room { return size as i32; }
            writing = true;
        }
    }
    fn find_next(self, r: Room, f: Room, wide: bool, row: Room, dest: usize) -> i32 {
        let at = row.get(SEARCH_NEXT);
        let size = row.get(SEARCH_SIZE);
        if at == size { return -18; }
        if at > size || size - at < 46 || (at | row.get(SEARCH_AT)) & 1 != 0 {
            return BAD_LAYOUT();
        }
        let p = row.ptr(SEARCH_AT) + at;
        let n = short_at(p + 40) as usize;
        let short = short_at(p + 42) as usize;
        if n == 0 || n > MAX_NAME || short > 12 || 44 + 2 * (n + short) > size - at {
            return BAD_LAYOUT();
        }
        let dst = f.pointer(dest);
        let bytes = if wide { 592 } else { 320 };
        if !f.has(dest, bytes) { return BAD_RANGE(); }
        unsafe {
            write_bytes(dst as *mut u8, 0, bytes);
            copy(p as *const u8, dst as *mut u8, 40);
        }
        r.file_name(dst + 44, Text { p: p + 44, n }, wide);
        if short != 0 {
            let alias = Text { p: p + 44 + 2 * n, n: short };
            r.file_name(dst + if wide { 564 } else { 304 }, alias, wide);
        }
        row.put(SEARCH_NEXT, at + 44 + 2 * (n + short));
        0
    }
    fn find_call(self, r: Room, f: Room, op: i32, wide: bool) -> i32 {
        let ex = op == K_FIRST_EX();
        if ex && (f.arg(1) > 1 || f.arg(3) > 1 || f.value(4) != 0 || f.arg(5) & !3 != 0) {
            return INVALID_PARAMETER();
        }
        let stream = op == K_STREAM_FIRST();
        if stream && (!wide || f.arg(1) != 0 || f.arg(3) != 0 || f.value(2) == 0) {
            return INVALID_PARAMETER();
        }
        if op != K_FIRST() && !ex && !stream {
            let i = self.native(r, f.arg(0), SEARCH_ID);
            if i == 0 { return INVALID_HANDLE(); }
            let row = self.row(i);
            if !f.expects(row.get(SEARCH_TOKEN)) { return INVALID_HANDLE(); }
            if op == K_STREAM_NEXT() { return -38; }
            if op == K_NEXT() { return self.find_next(r, f, wide, row, 1); }
            row.put(SEARCH_ID, 0);
            row.put(SEARCH_PROCESS, 0);
            Room(row.0 + 4 * SEARCH_AT).clear(4);
            let mut high = self.head.get(SEARCH_HIGH);
            while high > 0 && self.row(high).get(SEARCH_ID) == 0 { high -= 1; }
            self.head.put(SEARCH_HIGH, high);
            return 0;
        }
        let status = self.issue(r, f.issued());
        if status != 0 { return status; }
        let mut i = 1;
        while i <= self.capacity() && (self.row(i).get(SEARCH_ID) != 0
            || self.row(i).get(SEARCH_TOKEN) > 0x7fffefff) { i += 1; }
        if i > self.capacity() { return NO_ROOM(); }
        let code = f.string_arg(r, 0, B, wide, UNITS - 1, false);
        if code != 0 { return code; }
        let raw = r.request().text(B);
        if raw.n == 0 { return PATH_NOT_FOUND(); }
        if stream {
            if !f.has(2, 600) { return BAD_RANGE(); }
            let n = f.route_arg(self, r, raw, ROUTE(), PATH_ONE);
            if n < 0 { return n; }
            let at = self.find(r, r.area(PATH_ONE).take(n as usize));
            if at < 0 { return at; }
            let node = self.data_node(at as usize);
            if node.directory_bit() { return -38; }
            let dst = f.pointer(2);
            unsafe { write_bytes(dst as *mut u8, 0, 600); }
            put_quad(dst, node.get_pair(SIZE));
            put_quad(dst + 8, 0x0044_0024_003a_003a);
            put_quad(dst + 16, 0x0000_0041_0054_0041);
            self.start_search(r, f, i, 0, 0);
            f.last_error(0);
            return f.result(f.issued() as u64);
        }
        let cut = raw.cut(true).max(if raw.drive() != 0 { 2 } else { 0 });
        let mask = raw.after(cut);
        let dot = r.answer().area(0);
        dot.set(0, DOT);
        let part = if cut == 0 { dot.take(1) } else { raw.take(cut) };
        let n = f.route_arg(self, r, part, ROUTE(), PATH_ONE);
        if n < 0 { return n; }
        let found = self.walk_path(r, r.area(PATH_ONE).take(n as usize), true);
        if found == BAD_LAYOUT() { return found; }
        if found <= 0 || !self.node(found as usize).directory_bit() { return PATH_NOT_FOUND(); }
        let data = f.ptr(K_GRANT() as usize);
        let cap = f.len(K_GRANT() as usize);
        let dest = if ex { 2 } else { 1 };
        if data & 1 != 0 || !f.has(dest, if wide { 592 } else { 320 }) { return BAD_RANGE(); }
        let size = self.capture(r, found as usize, mask, data, cap, ex && f.arg(1) == 1);
        if size < 0 { return size; }
        if size as usize > cap { f.reply().put(0, size as usize); return NEED_CURSOR(); }
        self.start_search(r, f, i, data, size as usize);
        self.find_next(r, f, wide, self.row(i), dest);
        f.last_error(0);
        f.result(f.issued() as u64)
    }
    fn start_search(self, r: Room, f: Room, i: usize, data: usize, size: usize) {
        let row = self.row(i);
        let old = row.get(SEARCH_TOKEN);
        let token = if old == 0 { i } else { old + 4096 };
        row.put(SEARCH_TOKEN, token);
        if r.get(PROCESS) != 0 { f.put(K_TOKEN() as usize, token); }
        row.put(SEARCH_ID, f.issued());
        row.put(SEARCH_PROCESS, r.get(PROCESS));
        row.put_pair(SEARCH_AT, data as u64);
        row.put(SEARCH_SIZE, size);
        row.put(SEARCH_NEXT, 0);
        self.head.put(SEARCH_HIGH, i.max(self.head.get(SEARCH_HIGH)));
    }
}

impl Room {
    fn route_arg(self, t: Tree, r: Room, raw: Text, op: i32, place: usize) -> i32 {
        let q = r.request();
        q.field(A, t.catalog(self), if t.catalog(self) == 0 { 0 } else { 4 * CATALOG });
        q.field(B, raw.p, 2 * raw.n);
        q.field(OUT, r.area(place).p, 2 * UNITS);
        q.drive_route(t, r, op, 0, 0, 0)
    }
    fn current_path(self, t: Tree, r: Room, raw: Text, wide: bool, full_name: bool) -> i32 {
        let cat = t.catalog(self);
        if cat == 0 { return BAD_RANGE(); }
        let drive = t.active_drive(r, Room(cat));
        if drive != t.head.get(DRIVE) { return NOT_SAME_DEVICE(); }
        let cwd = t.cwd(r);
        let path = r.area(STAGE);
        root_text(path, 0, drive as u16);
        let n = if cwd <= ROOT { 0 } else {
            t.write_path(cwd, LONG_PATH(), path.part(3, UNITS))
        };
        if n < 0 { return n; }
        if !full_name {
            return self.give_string(r, 1, self.arg(0), wide, path.take(3 + n as usize), 0);
        }
        r.put(ACTIVE, drive);
        r.put(LENGTHS + drive - 65, path.part(3, n as usize).send(r.area(POOL), 0));
        let out = r.area(WORK);
        let length = full(r, raw, out);
        r.put(ACTIVE, 67);
        r.put(LENGTHS + drive - 65, 0);
        Room(r.area(POOL).p).clear((n as usize + 1) / 2);
        if length < 0 { return length; }
        self.give_string(r, 2, self.arg(1), wide, out.take(length as usize), r.get(TEMP))
    }
    fn kernel_path(self, t: Tree, r: Room, op: i32, wide: bool) -> i32 {
        if op == K_OPEN_ID() || op == K_PATH_ID() {
            let id = self.arg(0);
            if self.value(0) != id as u64 || (id != 5 && id < 64) { return INVALID_PARAMETER(); }
            let slot = t.numbered(id);
            if slot == 0 { return NOT_FOUND(); }
            if !t.valid_file(slot) { return BAD_LAYOUT(); }
            let path = r.area(PATH_ONE).take(UNITS);
            let n = t.write_path(slot, LONG_PATH(), path);
            if n < 0 { return n; }
            if op == K_OPEN_ID() { return t.kernel_open(r, self, path.take(n as usize), op); }
            return self.give_string(r, 1, self.arg(2), wide, path.take(n as usize), 0);
        }
        if op == K_FIRST() || op == K_FIRST_EX() || op == K_NEXT() || op == K_FIND_CLOSE()
            || op == K_STREAM_FIRST() || op == K_STREAM_NEXT() {
            return t.find_call(r, self, op, wide);
        }
        if op == K_TEMP_PATH() || op == K_TEMP_NAME() {
            return self.temp(t, r, wide, op == K_TEMP_NAME());
        }
        let q = r.request();
        if op == K_CURRENT() { return self.current_path(t, r, r.area(WORK), wide, false); }
        let code = self.string_arg(r, 0, B, wide, UNITS - 1, false);
        if code != 0 { return code; }
        let raw = q.text(B);
        if op == K_FULL() { return self.current_path(t, r, raw, wide, true); }
        if raw.p == 0 && (op == K_SHORT() || op == K_LONG()) { return INVALID_PARAMETER(); }
        if raw.n == 0 { return if op == K_CREATE() { PATH_NOT_FOUND() } else { INVALID_NAME() }; }
        let route = if op == K_CHDIR() { K_CHDIR() } else { ROUTE() };
        let n = self.route_arg(t, r, raw, route, PATH_ONE);
        if n < 0 || op == K_CHDIR() { return n; }
        let path = r.area(PATH_ONE).take(n as usize);
        if op == K_CREATE() || op == K_CREATE2() { return t.kernel_open(r, self, path, op); }
        let found = t.find(r, path);
        if found == BAD_LAYOUT() { return found; }
        if op == K_MKDIR() {
            if found > 0 { return ALREADY_EXISTS(); }
            if t.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
            let made = t.create(r, path, CREATE_DIR(), 0, self.stamp(), 0);
            return made.min(1);
        }
        if op == K_MOVE() || op == K_LINK() {
            let code = self.string_arg(r, 1, B, wide, UNITS - 1, false);
            if code != 0 { return code; }
            let n = self.route_arg(t, r, q.text(B), ROUTE(), PATH_TWO);
            if n < 0 { return n; }
            if t.head.get(SEALED) != 0 { return WRITE_PROTECTED(); }
            let second = r.area(PATH_TWO).take(n as usize);
            if op == K_LINK() {
                let source = t.find(r, second);
                if source < 0 { return source; }
                return t.link(r, source as usize, path);
            }
            if found < 0 { return found; }
            if self.arg(2) & !3 != 0 { return UNSUPPORTED(); }
            return t.rename(r, found as usize, second, self.arg(2) & 1 != 0, false, false);
        }
        if op == K_ATTRIBUTES_EX() && self.arg(1) != 0 { return INVALID_PARAMETER(); }
        if found < 0 { return found; }
        let slot = found as usize;
        let node = t.data_node(slot);
        let sealed = t.head.get(SEALED) != 0;
        if op == K_BINARY() { return self.binary_type(t, r, path, slot); }
        if op == K_FILE_ID() {
            let id = t.file_id(slot);
            if id < 0 { return id; }
            self.put(K_NUMBER() as usize, id as usize);
            return self.result(id as u64);
        }
        if op == K_ATTRIBUTES() {
            return self.result(node.attributes(sealed, t.node(slot)) as u64);
        }
        if op == K_ATTRIBUTES_EX() {
            if !self.has(2, 36) { return BAD_RANGE(); }
            t.find_head(self.pointer(2), slot);
            return 0;
        }
        if op == K_COMPRESSED() {
            if !self.optional(1, 4) { return BAD_RANGE(); }
            if self.pointer(1) != 0 { put_long(self.pointer(1), node.get(SIZE + 1) as u32); }
            self.last_error(0);
            return self.result(node.get(SIZE) as u64);
        }
        if op == K_SHORT() || op == K_LONG() {
            let tmp = r.area(STAGE);
            let mut end = raw.n;
            let mut start = UNITS;
            let mut at = slot;
            let prefix = if raw.drive() != 0 { 2 } else { 0 };
            // Work backwards so substitutions may grow or shrink a component.
            while end > prefix && at != ROOT {
                let past = end;
                while end > prefix && sep(raw.unit(end - 1)) { end -= 1; }
                if past - end > start { return -206; }
                start -= past - end;
                raw.part(end, past - end).send(tmp, start);
                if end == prefix { break; }
                let cut = raw.take(end).cut(true).max(prefix);
                let part = raw.part(cut, end - cut);
                if !t.valid_file(at) { return BAD_LAYOUT(); }
                let name = t.node(at).name();
                let alias = t.node(at).short_name();
                let long = compare(r, name, part) == 0;
                let short = alias.n != 0 && compare(r, alias, part) == 0;
                let value = if op == K_SHORT() && alias.n != 0 && (long || short) { alias }
                    else if op == K_LONG() && (short || (long && legal(part, false) == 1)) {
                        name
                    } else { part };
                if value.n > start { return -206; }
                start -= value.n;
                value.send(tmp, start);
                if !part.dots() { at = t.parent(at); }
                end = cut;
            }
            if end >= start { return -206; }
            start -= end;
            raw.take(end).send(tmp, start);
            return self.give_string(r, 1, self.arg(2), wide, tmp.part(start, UNITS - start), 0);
        }
        if sealed { return WRITE_PROTECTED(); }
        if op == K_SET_ATTRIBUTES() { node.set_attrs(self.arg(1) & SETTABLE, true); return 0; }
        if op == K_RMDIR() || op == K_DELETE() {
            return t.remove(r, slot, op == K_RMDIR());
        }
        UNSUPPORTED()
    }
}

impl Room {
    fn kernel_drive(self, t: Tree, r: Room, op: i32, wide: bool) -> i32 {
        let q = r.request();
        if op >= K_VOLUME_FIRST() {
            let mut flags = if wide { FLAT } else { 0 };
            let kind;
            if op >= K_HOST() {
                let ex = op == K_HOST_EX();
                let i = ex as usize;
                if ex && self.arg(0) > 7 || self.value(i + 1) == 0 { return INVALID_PARAMETER(); }
                if !self.has(i + 1, 4) { return BAD_RANGE(); }
                let size = self.pointer(i + 1);
                let room = long_at(size) as usize;
                if !self.buffer_arg(q, OUT, i, room, wide) { return BAD_RANGE(); }
                q.field(D, size, 4);
                if ex { flags |= self.arg(0); }
                kind = if ex { HOST_NAME_EX() } else { HOST_NAME() };
            } else {
                let first = op == K_VOLUME_FIRST();
                let i = (!first) as usize;
                if !first {
                    if self.arg(0) >= FLAT { return INVALID_PARAMETER(); }
                    flags |= self.arg(0);
                }
                if op != K_VOLUME_CLOSE() && !self.buffer_arg(q, OUT, i, self.arg(i + 1), wide) {
                    return BAD_RANGE();
                }
                kind = if first { VOLUME_FIRST() }
                    else if op == K_VOLUME_NEXT() { VOLUME_NEXT() } else { VOLUME_CLOSE() };
            }
            q.field(A, t.catalog(self), if t.catalog(self) == 0 { 0 } else { 4 * CATALOG });
            let code = q.drive(t, r, kind, flags, 0, r.width() as u64);
            return if code < 0 { code } else { self.result(code as u64) };
        }
        if op == K_VOLUME_INFO() || op == K_HANDLE_VOLUME() {
            let handle = op == K_HANDLE_VOLUME();
            let mut flags = if wide { FLAT } else { 0 };
            if handle {
                if !wide { return UNSUPPORTED(); }
                let i = t.native(r, self.arg(0), NATIVE_FILE);
                if i == 0 { return INVALID_HANDLE(); }
                let token = t.row(i).get(TOKEN);
                if !self.expects(token) { return INVALID_HANDLE(); }
                if t.resolve(token) != i as i32 { return BAD_LAYOUT(); }
                flags |= token;
            } else {
                let code = self.string_arg(r, 0, B, wide, UNITS - 1, false);
                if code != 0 { return code; }
            }
            if !self.buffer_arg(q, OUT, 1, self.arg(2), wide)
                || !self.buffer_arg(q, E, 6, self.arg(7), wide)
                || !(3..=5).all(|i| self.optional(i, 4)) { return BAD_RANGE(); }
            q.field(A, t.catalog(self), if t.catalog(self) == 0 { 0 } else { 4 * CATALOG });
            q.field(D, r.answer().0, 12);
            let kind = if handle { HANDLE_VOLUME() } else { VOLUME_INFO() };
            let code = q.drive(t, r, kind, flags, 0, r.width() as u64);
            if code < 0 { return code; }
            for i in 3..=5 {
                if self.pointer(i) != 0 {
                    put_long(self.pointer(i), r.answer().get(i - 3) as u32);
                }
            }
            return 0;
        }
        let kind = if op == K_DRIVES() { DRIVE_MASK() }
            else if op == K_DRIVE_STRINGS() { DRIVE_LIST() }
            else if op == K_DRIVE_TYPE() { DRIVE_TYPE() }
            else if op == K_SPACE() { DRIVE_SPACE() }
            else if op == K_SPACE_EX() { DRIVE_BYTES() }
            else if op == K_LABEL() { VOLUME_LABEL() }
            else if op == K_DOS_QUERY() { DOS_QUERY() }
            else if op == K_DOS_DEFINE() { DOS_DEFINE() }
            else if op == K_VOLUME_NAME() { VOLUME_NAME() }
            else if op == K_VOLUME_PATH() { VOLUME_PATH() }
            else if op == K_VOLUME_PATHS() { VOLUME_PATHS() }
            else { return UNSUPPORTED(); };
        let mut flags = if wide { FLAT } else { 0 };
        let mut stat = 0;
        if kind != DRIVE_MASK() && kind != DRIVE_LIST() {
            let code = self.string_arg(r, (kind == DOS_DEFINE()) as usize, B, wide,
                UNITS - 1, false);
            if code != 0 { return code; }
        }
        let raw = q.text(B);
        if (kind == DRIVE_BYTES() || kind == VOLUME_NAME()) && raw.n != 0 {
            let n = self.route_arg(t, r, raw, ROUTE(), PATH_ONE);
            if n == BAD_LAYOUT() || n == BAD_RANGE() { return n; }
            let at = if n < 0 { n } else { t.find(r, r.area(PATH_ONE).take(n as usize)) };
            if at == BAD_LAYOUT() { return at; }
            stat = if kind == VOLUME_NAME() { (at > 0) as usize }
                else if at < 0 { 1 } else if t.node(at as usize).directory_bit() { 0 } else { 2 };
        }
        q.field(A, t.catalog(self), if t.catalog(self) == 0 { 0 } else { 4 * CATALOG });
        if kind == DOS_DEFINE() || kind == VOLUME_LABEL() {
            let index = if kind == DOS_DEFINE() { flags |= self.arg(0); 2 } else { 1 };
            let code = self.string_arg(r, index, C, wide, UNITS - 1, false);
            if code != 0 { return code; }
        } else if kind == DRIVE_BYTES() || kind == DRIVE_SPACE() {
            let unit = if kind == DRIVE_BYTES() { 8 } else { 4 };
            let count = if unit == 8 { 3 } else { 4 };
            for i in 1..=count {
                if !self.optional(i, unit) { return BAD_RANGE(); }
            }
            q.field(OUT, r.answer().0, count * unit);
            let result = q.drive(t, r, kind, flags, stat, r.width() as u64);
            if result < 0 { return result; }
            for i in 1..=count {
                if self.pointer(i) != 0 {
                    unsafe { copy((r.answer().0 + (i - 1) * unit) as *const u8,
                        self.pointer(i) as *mut u8, unit); }
                }
            }
            return 0;
        } else if kind == DRIVE_LIST() || kind == DOS_QUERY()
            || (VOLUME_NAME()..=VOLUME_PATHS()).contains(&kind) {
            let size = self.arg(if kind == DRIVE_LIST() { 0 } else { 2 });
            if !self.buffer_arg(q, OUT, 1, size, wide) { return BAD_RANGE(); }
            if kind == VOLUME_PATHS() {
                if !self.optional(3, 4) { return BAD_RANGE(); }
                if self.pointer(3) != 0 { q.field(D, self.pointer(3), 4); }
            }
        }
        let result = q.drive(t, r, kind, flags, stat, r.width() as u64);
        if result < 0 { return result; }
        self.result(result as u64)
    }

    fn kernel_profile(self, t: Tree, r: Room, op: i32, wide: bool) -> i32 {
        let q = r.request();
        let fixed = op >= K_WIN_STRING();
        let op = if !fixed { op } else if op == K_WIN_STRING() { K_INI_STRING() }
            else { K_INI_SECTION() + op - K_WIN_SECTION() };
        let kind = if op == K_INI_STRING() { INI_STRING() }
            else if op == K_INI_NAMES() { INI_NAMES() }
            else if op == K_INI_SECTION() { INI_SECTION() }
            else if op == K_INI_INT() { INI_INT() }
            else if op == K_INI_WRITE() { INI_WRITE() }
            else if op == K_INI_REPLACE() { INI_REPLACE() }
            else if op == K_INI_STRUCT() { INI_STRUCT() }
            else if op == K_INI_PACK() { INI_PACK() }
            else { return UNSUPPORTED(); };
        let binary = kind == INI_PACK() || kind == INI_STRUCT();
        if kind == INI_SECTION() && (self.value(0) == 0 || self.value(1) == 0
            || self.arg(2) == 0) { return INVALID_PARAMETER(); }
        let file = if kind == INI_STRING() { 5 }
            else if binary { 4 }
            else if kind == INI_NAMES() || kind == INI_REPLACE() { 2 } else { 3 };
        if !fixed {
            let code = self.string_arg(r, file, B, wide, UNITS - 1, false);
            if code != 0 { return code; }
        }
        let edit = kind == INI_WRITE() || kind == INI_REPLACE() || kind == INI_PACK();
        let path = if !fixed && q.ptr(B) == 0 { Text { p: 0, n: 0 } } else {
            let n = self.route_arg(t, r, q.text(B), PROFILE_PATH(), PATH_ONE);
            if n < 0 { return n; }
            r.area(PATH_ONE).take(n as usize)
        };
        q.field(A, path.p, path.n * 2);
        q.field(B, self.reply().0, 24);
        q.field(OUT, 0, 0);
        if kind != INI_NAMES() {
            let code = self.string_arg(r, 0, C, wide, 4096, false);
            if code != 0 { return code; }
        }
        if binary || kind == INI_STRING() || kind == INI_INT() || kind == INI_WRITE() {
            let code = self.string_arg(r, 1, D, wide, 4096, false);
            if code != 0 { return code; }
        }
        if kind == INI_PACK() {
            if !self.buffer_arg(q, E, 2, self.arg(3), false) { return BAD_RANGE(); }
        } else if edit || kind == INI_STRING() {
            let list = kind == INI_REPLACE();
            let code = self.string_arg(r, if list { 1 } else { 2 }, E, wide, 65536, list);
            if code != 0 { return code; }
        }
        if kind == INI_INT() { q.field(OUT, r.answer().0, 4); }
        else if !edit && !self.buffer_arg(q, OUT, file - 2, self.arg(file - 1), wide && !binary) {
            return BAD_RANGE();
        }
        let found = if path.p == 0 { NOT_FOUND() } else { t.find(r, path) };
        if found == BAD_LAYOUT() { return found; }
        let id = if found > 0 {
            let node = t.data_node(found as usize);
            if node.get(ID) == 0 && !node.directory_bit() { return NEED_NUMBER(); }
            node.get(ID)
        } else { 0 };
        let mut start = t.pin_start(id);
        let mut count = t.pin_length(id, start);
        let mut loans = t.pinned(start);
        let create = edit && found == NOT_FOUND() && path.p != 0;
        if create {
            let grant = self.ptr(K_GRANT() as usize);
            let cap = self.len(K_GRANT() as usize);
            if cap > PROFILE_BYTES { return BAD_RANGE(); }
            count = (cap + 4095) / 4096;
            start = t.head.get(PIN_COUNT);
            if count > t.page_capacity() - start { return NO_ROOM(); }
            loans = Room(r.area(NEW_PAGES).p);
            for i in 0..count {
                let p = loans.loan(i);
                p.put_pair(L_AT, i as u64 * PAGE);
                p.put_pair(L_ADDRESS, (grant + 4096 * i) as u64);
                p.put(L_ROOM, (cap - 4096 * i).min(4096));
                p.put(L_ACCESS, MUTABLE);
            }
        }
        let mut result = q.ini(t, r, kind, id | if wide { FLAT } else { 0 }, self.arg(2),
            self.stamp(), loans, count);
        if result == SHARING_VIOLATION() && !edit && kind != INI_SECTION() {
            result = q.ini_get(r, kind, wide, self.arg(2), path.take(0));
            if result >= 0 { self.last_error(32); }
        }
        if create && result > 0 && count != 0 {
            let next = t.find(r, path);
            if next > 0 {
                let node = t.data_node(next as usize);
                let number = node.get(ID);
                for i in 0..count {
                    let p = loans.loan(i);
                    p.put(L_READY, prefix(node.get_pair(SIZE), p.get_pair(L_AT)));
                    t.pin_ids().put(start + i, number);
                    unsafe { copy(p.0 as *const u32, t.pinned(start + i).0 as *mut u32, 7); }
                    t.add_address(start + i, start + i, true);
                }
                t.head.put(PIN_COUNT, start + count);
                self.put(K_NUMBER() as usize, number);
            }
        }
        if create { loans.clear(7 * count); }
        if edit && (result == WRITE_PROTECTED() || result == PATH_NOT_FOUND()
            || result == ACCESS_DENIED() && found > 0 && !t.node(found as usize).directory_bit()) {
            return NOT_FOUND();
        }
        if result < 0 { return result; }
        if kind == INI_SECTION() { self.last_error(0); }
        if kind == INI_INT() { return self.result(r.answer().get(0) as u64); }
        self.result(result as u64)
    }
}

fn service(code: i32) -> bool {
    code == BAD_RANGE() || code == BAD_LAYOUT() || code == NO_ROOM() || code == BUSY()
        || code == UNSUPPORTED() || code == NEED_PAGE() || code == NEED_HANDLE()
        || code == NEED_VIEW() || code == NEED_CURSOR() || code == NEED_NUMBER()
        || code == NEED_COMPLETION() || code == STALE_IO() || code == NEED_SEGMENT()
        || code == NEED_SECTOR() || code == NEED_ZONE() || code == NEED_WAIT()
}

impl Room {
    fn needs_token(self, r: Room, op: i32) -> bool {
        if op == NT_CREATE() || op == NT_OPEN() || (NT_BASIC()..=NT_DELETE()).contains(&op) {
            let input = if op == NT_CREATE() || op == NT_OPEN() { 2 } else { 0 };
            return self.has(input, 6 * r.width())
                && long_at(self.pointer(input) + r.width()) != 0;
        }
        (K_REOPEN()..=K_TYPE()).contains(&op) || (K_GET_TIME()..=K_FINAL()).contains(&op)
            || op == K_SECTION() || (K_MAP()..=K_MARK()).contains(&op) || op == K_ALIAS_MAP()
            || op == K_NEXT() || op == K_FIND_CLOSE() || op == K_HANDLE_VOLUME()
            || (NT_QUERY()..=K_SETTLE()).contains(&op) || op == K_RESULT()
            || op == K_SCATTER() || op == K_GATHER() || op == NT_DIRECTORY() || op == NT_VOLUME()
            || op == K_CANCEL_PACKET() || op == K_STREAM_NEXT()
    }
    fn dispatch(self, t: Tree, r: Room, op: i32, wide: bool) -> i32 {
        if r.get(LAST_SESSION) & FLAT != 0 && self.get(K_EXPECT() as usize) == 0
            && self.needs_token(r, op) { return STALE_IO(); }
        if (PIN_PAGE()..=PIN_INFO()).contains(&op) || op == PIN_ISO() {
            return t.pin_call(r, self, op);
        }
        if op == K_ADOPT_DRIVE() {
            let source = Room(self.ptr(K_CATALOG() as usize));
            if source.0 == 0 || source.drive_at(t.head.get(DRIVE) as u16).0 == 0 {
                return BAD_RANGE();
            }
            if (0..32).any(|i| source.cursor(i).get(0) != 0) { return BUSY(); }
            unsafe { copy(source.0 as *const u32, t.drive_table().0 as *mut u32, CATALOG); }
            source.clear(CATALOG);
            return 0;
        }
        let process = t.process(r.get(PROCESS));
        if r.get(PROCESS) != 0 {
            if op == K_DUP() && (self.arg(0) != u32::MAX as usize
                || self.arg(2) != u32::MAX as usize || self.arg(5) != 0 || self.arg(6) & !3 != 0) {
                return UNSUPPORTED();
            }
            if (op == K_CREATE() && (self.value(3) != 0 || self.value(6) != 0))
                || ((op == K_MKDIR() || op == K_SECTION() || op == K_OPEN_SECTION())
                    && self.value(1) != 0)
                || (op == K_LINK() && self.value(2) != 0) { return UNSUPPORTED(); }
            if op == K_CREATE2() && self.value(4) != 0 {
                if !self.has(4, 16 + 2 * r.width()) { return BAD_RANGE(); }
                let at = self.pointer(4) + 16;
                if r.read_pointer(at) != 0 || r.read_pointer(at + r.width()) != 0 {
                    return UNSUPPORTED();
                }
            }
        }
        if (K_OEM()..=K_IS_ANSI()).contains(&op) {
            if op != K_IS_ANSI() { process.put(PROC_OEM, (op == K_OEM()) as usize); }
            self.result((op == K_IS_ANSI() && process.get(PROC_OEM) == 0) as u64);
            return 0;
        }
        if op == K_DRIVE_REV() {
            self.result(t.head.get(CATALOG_REV) as u64);
            return 0;
        }
        let paths = (K_FULL()..=K_FIRST_EX()).contains(&op) || op == K_ROUTE()
            || (K_STREAM_FIRST()..=K_TEMP_NAME()).contains(&op)
            || op == K_CREATE() || op == K_FILE_ID() || op == K_OPEN_ID() || op == K_PATH_ID();
        let profiles = (K_INI_STRING()..=K_INI_PACK()).contains(&op)
            || (K_WIN_STRING()..=K_WIN_REPLACE()).contains(&op);
        let drives = (K_DRIVES()..=K_HOST_EX()).contains(&op);
        if !wide && (paths || op == K_FINAL()) && process.get(PROC_OEM) != 0 {
            r.put(ANSWER + 23, 1);
        }
        let extended = (NT_CREATE()..=K_SETTLE()).contains(&op) || op == K_CANCEL_PACKET()
            || op == K_SCATTER() || op == K_GATHER() || (NT_BASIC()..=NT_DIRECTORY()).contains(&op);
        let update = (op == K_LABEL() || op == K_DOS_DEFINE()) && t.drive_table().get(0) != 0;
        if update && t.head.get(CATALOG_REV) == u32::MAX as usize { return NO_ROOM(); }
        let code = if op == K_DRAIN() || op == K_RETIRE() { t.end_scope(r, op == K_RETIRE()) }
            else if op == K_MOUNT_SET() { ACCESS_DENIED() }
            else if op == K_MOUNT_DELETE() { NOT_POINT() }
            else if op == NT_VOLUME() { self.nt_volume(t, r) }
            else if (K_FROM_DOS()..=K_ZONE_ENUM()).contains(&op) { self.kernel_clock(t, r, op) }
            else if op == K_ROUTE() { self.select_drive(t, r, wide) }
            else if extended { self.extended(t, r, op, wide) }
            else if paths { self.kernel_path(t, r, op, wide) }
            else if (K_REOPEN()..=K_TYPE()).contains(&op)
                || (K_GET_TIME()..=K_FINAL()).contains(&op) { t.kernel_handle(r, self, op, wide) }
            else if op == K_SECTION() || op == K_OPEN_SECTION() {
                t.kernel_section(r, self, op, wide)
            } else if op == K_MAP() || op == K_ALIAS_MAP() {
                t.section_handle(r, self, op, self.arg(0))
            }
            else if (K_UNMAP()..=K_MARK()).contains(&op) { t.kernel_view(r, self, op) }
            else if drives { self.kernel_drive(t, r, op, wide) }
            else if profiles { self.kernel_profile(t, r, op, wide) }
            else { UNSUPPORTED() };
        if update && code >= 0 { t.head.put(CATALOG_REV, t.head.get(CATALOG_REV) + 1); }
        if op == NT_QUERY() {
            Room(r.area(STAGE).p).clear(r.get(ANSWER + 21).div_ceil(4));
        } else if paths || profiles || drives || op == K_FINAL() || op == K_SET_INFO()
            || (NT_BASIC()..=NT_DELETE()).contains(&op)
            || op == NT_CREATE() || op == NT_OPEN()
            || (op == NT_SET() && matches!(self.arg(4), 10 | 65)) {
            Room(r.area(TEMP).p).clear(ROUTED - TEMP);
            Room(r.area(PATH_ONE).p).clear(UNITS);
        }
        let decoded = r.get(ANSWER + 22);
        if decoded != 0 { Room(r.area(DECODE).p).clear((decoded + 1) / 2); }
        r.request().clear(PATH_ONE - REQUEST);
        if service(code) { return code; }
        if code < 0 {
            if (op == K_READ() || op == K_WRITE()) && self.pointer(3) != 0 {
                put_long(self.pointer(3), 0);
            }
            let error = if code == INVALID_PATH() { INVALID_NAME() }
                else if code == IS_A_DIRECTORY() { ACCESS_DENIED() } else { code };
            self.last_error((-error) as usize);
            let invalid = op == K_CREATE() || op == K_CREATE2() || op == K_REOPEN()
                || op == K_OPEN_ID()
                || op == K_SEEK()
                || op == K_SIZE() || op == K_ATTRIBUTES() || op == K_FIRST()
                || op == K_COMPRESSED() || op == K_VOLUME_FIRST() || op == K_FIRST_EX()
                || op == K_UTC_ZONE() || op == K_UTC_DYNAMIC() || op == K_STREAM_FIRST();
            self.result(if invalid { u32::MAX as u64 } else { 0 });
        } else if code != 2 { self.result(1); }
        0
    }
}

#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn thunk(
    word: u32, slots: u32, private: u32, ticket: u32, op: i32, unit: u32,
    low: u32, high: u32, bytes: u32, ready: u32,
) -> i32 {
    let t = Tree { head: room(word) };
    if !t.linked(slots, private, ticket) { return BAD_LAYOUT(); }
    let at = address(low, high);
    if !matches!(unit, 1 | 2) || bytes != K_BYTES() as u32 || ready > bytes || at & 3 != 0
        || !t.pin(at, bytes as u64) { return BAD_RANGE(); }
    if ready < bytes { return NEED_REPLY(); }
    let r = room(private);
    if !t.enter() { return BUSY(); }
    let f = Room(at as usize);
    let status = if !t.sane() || !t.valid_process(r) || !t.valid_mappings()
        || !r.kernel_ready() { BAD_LAYOUT() }
        else if t.view_overlap(at, bytes as u64) { BAD_RANGE() }
        else { f.validate_call(t, op) };
    let code = if status == 0 { f.dispatch(t, r, op, unit == 2) } else { status };
    t.leave();
    code
}

#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn bind_thread(word: u32, slots: u32, private: u32, ticket: u32,
    lifetime: u32) -> i32 {
    // Compatibility for callers of the original same-width entry only.
    #[cfg(target_arch = "wasm32")]
    let legacy = 4;
    #[cfg(target_arch = "wasm64")]
    let legacy = 8;
    bind_thread_abi(word, slots, private, ticket, lifetime, legacy)
}

#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn bind_thread_abi(word: u32, slots: u32, private: u32, ticket: u32,
    lifetime: u32, pointer_size: u32) -> i32 {
    let t = Tree { head: room(word) };
    if !matches!(pointer_size, 4 | 8) { return BAD_RANGE(); }
    if lifetime == 0 || lifetime > i32::MAX as u32 || ticket > i32::MAX as u32
        || !t.attached(slots, private, ticket) { return BAD_LAYOUT(); }
    room(private).put(GUEST_WIDTH, pointer_size as usize);
    room(private).put(SESSION, lifetime as usize | FLAT);
    0
}

// These classes take counted records, including a non-terminated UTF-16
// name. They never borrow the open description's shared seek position.
impl Room {
    fn final_path(self, t: Tree, r: Room, slot: usize, wide: bool) -> i32 {
        if slot == 0 { return NOT_FOUND(); }
        let flags = self.arg(3);
        if flags & !15 != 0 || !matches!(flags & 7, 0 | 2 | 4) { return INVALID_PARAMETER(); }
        let drive = t.head.get(DRIVE) as u16;
        if drive == 0 { return BAD_LAYOUT(); }
        let path = r.area(STAGE);
        let prefix = if flags & 7 == 0 {
            ascii_word(path, 0, 0x5c3f5c5c);
            root_text(path, 4, drive)
        } else if flags & 7 == 2 {
            ascii_word(path, 0, 0x5c6563697665445c);
            ascii_word(path, 8, 0x6b73696464726148);
            let mut end = ascii_word(path, 16, 0x656d756c6f56);
            let number = drive.saturating_sub(66).max(1);
            if number >= 10 { path.set(end, 48 + number / 10); end += 1; }
            path.set(end, 48 + number % 10);
            path.set(end + 1, BS);
            end + 2
        } else { path.set(0, BS); 1 };
        let n = t.write_path(slot, LONG_PATH(), path.part(prefix, UNITS));
        if n < 0 { return n; }
        self.give_string(r, 1, self.arg(2), wide, path.take(prefix + n as usize), 0)
    }

    fn set_info(self, t: Tree, r: Room, alias: Room, open: Room, slot: usize,
        class: usize) -> i32 {
        let width = r.width();
        let need = if class == 0 { 40 } else if class == 3 || class == 22 { 2 * width + 8 }
            else if class == 4 { 1 } else if class == 5 || class == 6 { 8 }
            else if class == 12 || class == 21 { 4 } else { return INVALID_PARAMETER(); };
        let n = self.arg(3);
        if n < need || self.value(2) == 0 { return BAD_LENGTH(); }
        if !self.has(2, n) { return BAD_RANGE(); }
        if class == 12 { return 0; }
        if slot == 0 { return NOT_FOUND(); }
        let at = self.pointer(2);
        let rights = alias.get(GRANT);
        let item = t.node(slot);
        let node = t.data_node(slot);
        let sealed = t.head.get(SEALED) != 0;
        if class == 0 {
            if rights & 256 == 0 { return ACCESS_DENIED(); }
            let written = quad_at(at + 16);
            let attributes = long_at(at + 32) as usize;
            if !sealed {
                if written != 0 && written <= i64::MAX as u64 {
                    node.put_pair(MS, (written / 10000).wrapping_sub(FILETIME_EPOCH / 10000));
                }
                if attributes != 0 { node.set_attrs(attributes & SETTABLE, true); }
            }
            return 0;
        }
        if class == 5 || class == 6 {
            if rights & 6 == 0 || node.directory_bit() { return ACCESS_DENIED(); }
            let length = quad_at(at);
            if length > i64::MAX as u64 { return INVALID_PARAMETER(); }
            if class == 5 && length >= node.get_pair(SIZE) { return 0; }
            return t.resize_file(slot, rights, length, self.stamp());
        }
        let flags = if class < 21 { (byte(at) != 0) as usize } else { long_at(at) as usize };
        if class == 4 || class == 21 {
            if t.copy_hold(slot) { return BUSY(); }
            if rights & DELETE == 0 { return ACCESS_DENIED(); }
            let deleting = flags & 1;
            if deleting != 0 {
                if sealed || t.current_hold(slot) || t.mapped_as(slot) != 0
                    || (!node.directory_bit() && flags & 16 == 0 && node.get(ATTR) & 1 != 0) {
                    return ACCESS_DENIED();
                }
                if item.get(CHILD) != 0 && node.get(TAG) == 0 { return DIRECTORY_NOT_EMPTY(); }
                if flags & 10 == 2 {
                    if slot == ROOT || t.path_length(slot) > KEY_UNITS || open.get(ON_CLOSE) != 0
                        || item.get(FLAGS) & PENDING != 0 { return UNSUPPORTED(); }
                    open.put(POSIX, 1);
                    return 0;
                }
            }
            if deleting != 0 && open.get(POSIX) != 0 { return UNSUPPORTED(); }
            if flags & 8 != 0 { open.put(ON_CLOSE, deleting); }
            else { item.put(FLAGS, (item.get(FLAGS) & !PENDING) | deleting * PENDING); }
            return 0;
        }
        let bytes = long_at(at + 2 * width) as usize;
        let begin = 2 * width + 4;
        if bytes < 2 || bytes > n - begin { return INVALID_PARAMETER(); }
        if bytes / 2 >= UNITS { return -206; }
        if rights & DELETE == 0 { return ACCESS_DENIED(); }
        if sealed { return WRITE_PROTECTED(); }
        let name = r.area(PATH_TWO).take(bytes / 2);
        for i in 0..name.n { name.set(i, short_at(at + begin + 2 * i)); }
        let path = r.area(PATH_ONE);
        let end = if name.drive() != 0 || name.at(0) == BS {
            let code = self.route_arg(t, r, name, ROUTE(), PATH_ONE);
            if code < 0 { return code; }
            code as usize
        } else {
            if slot == ROOT { return ACCESS_DENIED(); }
            let prefix = t.write_path(t.parent(slot), LONG_PATH(), path.take(UNITS));
            if prefix < 0 { return prefix; }
            let prefix = prefix as usize;
            if prefix + (prefix != 0) as usize + name.n >= UNITS { return -206; }
            if prefix != 0 { path.set(prefix, BS); }
            name.send(path, prefix + (prefix != 0) as usize)
        };
        if end == 0 || !valid_path(path.take(end)) { return INVALID_NAME(); }
        t.rename(r, slot, path.take(end), flags & 1 != 0, true, flags & 64 != 0)
    }
}

// A copy keeps logical identities only. The store owns a draft until its receipt
// is acknowledged. The two trees publish progress while holding both locks.
numbers! {
    COPY_BEGIN = 851, COPY_STAGE = 852, COPY_COMMIT = 853, COPY_RETRY = 854,
    COPY_FINISH = 855, COPY_CANCEL = 856, COPY_STOP = 857, COPY_FAIL = 858,
    COPY_QUIET = 859, COPY_STATUS = 860, COPY_VERSION = 0x435001, COPY_BYTES = 44,
    COPY_CHUNK = 1048576, REQUEST_ABORTED = -1235, SYNC_DRIVES = 861,
    COPY_API_BYTES = 80, COPY_POLL = 888,
    PENDING_BUDGET = ((REQUEST_SLOTS << 16) | REQUEST_WORDS) as i32,
}
const COPY_OWNER: usize = 0;
const COPY_TID: usize = 1;
const PEER: usize = 2;
const SRC_SLOT: usize = 3;
const DST_SLOT: usize = 4;
const CAN_DELETE: usize = 5;
const SRC_ID: usize = 6;
const DST_ID: usize = 7;
const TOTAL: usize = 8;
const DONE: usize = 10;
const RECEIPT: usize = 12;
const STAGED: usize = 13;
const QUIET: usize = 14;
const COPY_MODE: usize = 15;
const COPY_TIME: usize = 16;
const MODIFIED: usize = 18;
const COPY_ATTR: usize = 20;
const COPY_SET: usize = 21;
const STREAM_WORDS: usize = 22;

impl Tree {
    fn stream(self) -> Room { Room(self.head.0 + STREAM * 4) }
    fn copy_unlink(self, slot: usize) -> bool {
        slot != 0 && (1..=self.head.get(OPEN_HIGH)).any(|i| {
            let open = self.row(i);
            open.get(REFS) != 0 && open.get(FILE) == slot
                && (open.get(POSIX) != 0 || open.get(ON_CLOSE) != 0)
        })
    }
    fn copy_hold(self, slot: usize) -> bool {
        if slot == 0 || self.head.get(STREAM) == 0 { return false; }
        let owner = self.owner(slot);
        let s = self.stream();
        owner == s.get(SRC_SLOT) || owner == s.get(DST_SLOT)
    }
    fn valid_stream(self) -> bool {
        let s = self.stream();
        let owner = s.get(COPY_OWNER);
        if owner == 0 { return (1..STREAM_WORDS).all(|i| s.get(i) == 0); }
        if !self.active_process(owner) || s.get(COPY_TID) == 0 || s.get(PEER) == 0
            || self.head.get(COPY_SERIAL) == 0 || s.get(CAN_DELETE) > 1 { return false; }
        let src = s.get(SRC_SLOT);
        let dst = s.get(DST_SLOT);
        if src == dst || (src != 0 && dst != 0) != (s.get(PEER) == self.head.get(TREE_AT))
            || (src == 0) != (s.get(SRC_ID) == 0) || (dst == 0) != (s.get(DST_ID) == 0)
            || dst == 0 && s.get(CAN_DELETE) != 0 {
            return false;
        }
        if dst != 0 && (!self.named_file(dst, s.get(DST_ID))
            || self.node(dst).get(WRITTEN) != 1
            || self.node(dst).get_pair(SIZE) != self.node(dst).get_pair(STORED)
            || self.node(dst).get_pair(SIZE) > MAX_FILE) { return false; }
        if src == 0 { return (TOTAL..STREAM_WORDS).all(|i| s.get(i) == 0); }
        let total = s.get_pair(TOTAL);
        let done = s.get_pair(DONE);
        self.named_file(src, s.get(SRC_ID)) && self.node(src).get_pair(SIZE) == total
            && (dst == 0 || self.node(dst).get_pair(SIZE) == done)
            && total <= MAX_FILE && done <= total
            && (done == total || done % COPY_CHUNK() as u64 == 0)
            && (done == 0 || s.get(RECEIPT) != 0)
            && s.get(STAGED) <= 1 && (s.get(STAGED) == 0 || done < total && s.get(RECEIPT) != 0)
            && s.get(QUIET) <= 1 && s.get(COPY_SET) <= 1
            && (s.get(COPY_MODE) == COPY_NEW() as usize
                || s.get(COPY_MODE) == COPY_ACROSS() as usize)
    }
    fn own_copy(self, r: Room, peer: Tree, serial: usize) {
        self.head.put(COPY_SERIAL, serial);
        let s = self.stream();
        s.put(COPY_OWNER, r.get(PROCESS));
        s.put(COPY_TID, r.get(THREAD_ID));
        s.put(PEER, peer.head.get(TREE_AT));
    }
    fn owns_copy(self, r: Room, peer: Tree, serial: usize) -> bool {
        let s = self.stream();
        self.head.get(COPY_SERIAL) == serial && s.get(COPY_OWNER) == r.get(PROCESS)
            && s.get(COPY_TID) == r.get(THREAD_ID) && s.get(PEER) == peer.head.get(TREE_AT)
    }
}

impl Room {
    fn copy_progress(self, from: Tree, to: Tree) -> i32 {
        let s = from.stream();
        let d = to.stream();
        let reply = Room(self.ptr(E));
        reply.put(0, d.get(DST_ID));
        reply.put(1, from.head.get(COPY_SERIAL));
        reply.put_pair(2, s.get_pair(DONE));
        reply.put_pair(4, s.get_pair(TOTAL));
        reply.put(6, s.get(RECEIPT));
        reply.put(7, s.get(STAGED) | (s.get(QUIET) << 1) | (d.get(CAN_DELETE) << 2));
        d.get(DST_ID) as i32
    }
    fn begin_copy(self, from: Tree, to: Tree, r: Room, other: Room, number: usize,
        stamp: u64, control: Room) -> i32 {
        let mode = control.get(2);
        let serial = control.get(1);
        if mode != COPY_NEW() as usize && mode != COPY_ACROSS() as usize
            || (3..8).any(|i| control.get(i) != 0) || !self.wide(A, LIMIT() as usize)
            || !self.wide(B, LIMIT() as usize) { return BAD_RANGE(); }
        let a = self.text(A);
        let b = self.text(B);
        if a.n == 0 || b.n == 0 { return PATH_NOT_FOUND(); }
        if !valid_path(a) || !valid_path(b) { return INVALID_PATH(); }
        let src = from.find(r, a);
        if src < 0 { return src; }
        let src = src as usize;
        if !from.named_file(src, number) {
            return if from.node(src).directory_bit() { ACCESS_DENIED() } else { STALE_IO() };
        }
        let parent = to.container(r, b);
        if parent < 0 { return parent; }
        let old = to.child(r, parent as usize, b.after(b.cut(false)));
        if old == usize::MAX { return BAD_LAYOUT(); }
        let s = from.stream();
        let d = to.stream();
        if s.get(COPY_OWNER) != 0 || d.get(COPY_OWNER) != 0 {
            if !from.owns_copy(r, to, serial) || !to.owns_copy(other, from, serial) {
                return BUSY();
            }
            if s.get(SRC_SLOT) != src || d.get(DST_SLOT) != old || s.get(COPY_MODE) != mode
                || s.get_pair(COPY_TIME) != stamp { return STALE_IO(); }
            return self.copy_progress(from, to);
        }
        if serial <= from.head.get(COPY_SERIAL) || serial <= to.head.get(COPY_SERIAL) {
            return STALE_IO();
        }
        if old != 0 && mode == COPY_NEW() as usize {
            return if from.head.0 == to.head.0 && old == src { SHARING_VIOLATION() }
                else { FILE_EXISTS() };
        }
        let code = self.copy_access(from, to, r, src, old, mode == COPY_NEW() as usize);
        if code != 0 { return code; }
        if from.links(src) != 1 || old != 0 && to.links(old) != 1 { return UNSUPPORTED(); }
        if from.copy_unlink(src) || to.copy_unlink(old) { return BUSY(); }
        let deletable = !to.conflicts(r, b, old, 6, 3);
        let dst = if old != 0 {
            to.cut_pages(old, 0);
            old
        } else {
            let made = to.create(r, b, CREATE_FILE(), 0, stamp, 0);
            if made < 0 { return made; }
            made as usize
        };
        let id = to.file_id(dst);
        let node = to.node(dst);
        node.put(WRITTEN, 1);
        node.put_pair(SIZE, 0);
        node.put_pair(STORED, 0);
        node.put_pair(MS, stamp);
        let source = from.node(src);
        from.own_copy(r, to, serial);
        to.own_copy(other, from, serial);
        s.put(SRC_SLOT, src);
        s.put(SRC_ID, number);
        s.put(COPY_MODE, mode);
        s.put_pair(TOTAL, source.get_pair(SIZE));
        s.put_pair(COPY_TIME, stamp);
        s.put_pair(MODIFIED, source.get_pair(MS));
        s.put(COPY_ATTR, source.get(ATTR));
        s.put(COPY_SET, (source.get(FLAGS) & MARKED != 0) as usize);
        d.put(DST_SLOT, dst);
        d.put(DST_ID, id as usize);
        d.put(CAN_DELETE, deletable as usize);
        self.copy_progress(from, to)
    }

    // Only the current chunk is ever resident. A sparse source contributes
    // zeros so that a dense durable prefix needs no per-page metadata.
    fn stage_copy(self, from: Tree, to: Tree) -> i32 {
        let s = from.stream();
        let id = s.get(SRC_ID);
        let slot = s.get(SRC_SLOT);
        let start = s.get_pair(DONE);
        let end = (start + COPY_CHUNK() as u64).min(s.get_pair(TOTAL));
        if start == end { return STALE_IO(); }
        if s.get(RECEIPT) == u32::MAX as usize { return NO_ROOM(); }
        let first = from.pin_start(id);
        let pinned = self.len(C) == 0;
        let src = if pinned { from.pinned(first) } else { Room(self.ptr(C)) };
        let n = if pinned { from.pin_length(id, first) } else { self.len(C) / 28 };
        let dst = Room(self.ptr(D));
        let m = self.len(D) / 28;
        for field in 0..2 {
            let loans = if field == 0 { Room(self.ptr(C)) } else { dst };
            let count = if field == 0 { self.len(C) / 28 } else { m };
            for i in 0..count {
                let key = loans.loan(i).get_pair(L_AT);
                if key < start || key >= end { return BAD_RANGE(); }
                if field == 0
                    && from.pinned(first).find_loan(from.pin_length(id, first), key).0 != 0 {
                    return BUSY();
                }
            }
        }
        let mut write = false;
        loop {
            let mut base = start;
            while base < end {
                let len = prefix(end, base);
                let used = from.used(slot, base, from.locate_page(slot, base));
                let pin = from.pinned(first).find_loan(from.pin_length(id, first), base);
                let a = if pin.0 != 0 { pin } else { src.find_loan(n, base) };
                let b = dst.find_loan(m, base);
                if !write {
                    let reply = Room(self.ptr(E));
                    let mut code = a.require(n, id, base, used, 0, reply);
                    if code == 0 {
                        code = b.require(m, to.stream().get(DST_ID), base, 0, len, reply);
                    }
                    if code != 0 {
                        if code == NEED_PAGE() { reply.put_pair(6, start); }
                        return code;
                    }
                } else {
                    unsafe {
                        let dest = b.ptr(L_ADDRESS);
                        if used != 0 {
                            copy(a.ptr(L_ADDRESS) as *const u8, dest as *mut u8, used);
                        }
                        if used < len { write_bytes((dest + used) as *mut u8, 0, len - used); }
                    }
                }
                base += PAGE;
            }
            if write { break; }
            write = true;
        }
        s.put(RECEIPT, s.get(RECEIPT) + 1);
        s.put(STAGED, 1);
        self.copy_progress(from, to)
    }
    fn stream_call(self, from: Tree, to: Tree, r: Room, other: Room, number: usize,
        op: i32, stamp: u64) -> i32 {
        let api = self.len(OUT) == COPY_API_BYTES() as usize;
        if (!api && (self.len(OUT) != COPY_BYTES() as usize || op == COPY_POLL()))
            || self.ptr(OUT) & 3 != 0
            || !self.move_loans(from, to, COPY_CHUNK() as usize / PAGE as usize)
            || op != COPY_STAGE() && (self.len(C) != 0 || self.len(D) != 0) {
            return BAD_RANGE();
        }
        let c = Room(self.ptr(OUT));
        if c.get(0) != COPY_VERSION() as usize || c.get(1) == 0 { return BAD_LAYOUT(); }
        if c.get(8) != r.get(PID) || c.get(9) != r.get(THREAD_ID) || c.get(10) != number {
            return STALE_IO();
        }
        if api {
            for half in 0..2 {
                let i = 12 + half * 4;
                let at = c.get_pair(i);
                if i == 16 && at == 0 && c.get_pair(i + 2) == 0 { continue; }
                if c.len(i) != 4 || c.get(i + 3) > 4 || !from.pin(at, 4) || !to.pin(at, 4)
                    || from.view_overlap(at, 4) || to.view_overlap(at, 4)
                    || self.intersects(at, 4) || i == 16 && overlaps(at, 4, c.get_pair(12), 4) {
                    return BAD_RANGE();
                }
                let mut field = C;
                while field <= D {
                    for j in 0..self.len(field) / 28 {
                        let loan = Room(self.ptr(field)).loan(j);
                        if overlaps(at, 4, loan.get_pair(L_ADDRESS), loan.get(L_ROOM) as u64) {
                            return BAD_RANGE();
                        }
                    }
                    field += 4;
                }
                if c.get(i + 3) != 4 { return NEED_ARGUMENT(); }
            }
        }
        if op == COPY_BEGIN() {
            let code = self.begin_copy(from, to, r, other, number, stamp, c);
            if api && code < 0 && !service(code) && from.head.get(STREAM) == 0
                && to.head.get(STREAM) == 0 {
                c.put(11, 0);
                let error = if code == INVALID_PATH() { INVALID_NAME() } else { code };
                put_long(c.ptr(12), (-error) as u32);
            }
            return code;
        }
        let s = from.stream();
        let d = to.stream();
        if self.ptr(A) != 0 || self.ptr(B) != 0 || op != COPY_FAIL() && c.get(7) != 0 {
            return BAD_RANGE();
        }
        if !from.owns_copy(r, to, c.get(1)) || !to.owns_copy(other, from, c.get(1))
            || number == 0 || number != s.get(SRC_ID) || c.get(2) != s.get(COPY_MODE)
            || c.get(3) != d.get(DST_ID) || d.get(DST_SLOT) == 0
            || stamp != s.get_pair(COPY_TIME) { return STALE_IO(); }
        let dst = d.get(DST_SLOT);
        let node = to.node(dst);
        let done = s.get_pair(DONE);
        let end = s.get_pair(TOTAL);
        if node.get_pair(SIZE) != done { return BAD_LAYOUT(); }
        if op == COPY_STATUS() { return self.copy_progress(from, to); }
        if c.get_pair(4) != done || c.get(6) != s.get(RECEIPT) { return STALE_IO(); }
        if op == COPY_POLL() && (c.ptr(16) == 0 || long_at(c.ptr(16)) == 0) {
            return self.copy_progress(from, to);
        }
        if op == COPY_STAGE() {
            if s.get(STAGED) != 0 { return STALE_IO(); }
            return self.stage_copy(from, to);
        }
        if op == COPY_COMMIT() || op == COPY_RETRY() {
            if s.get(STAGED) == 0 { return STALE_IO(); }
            if op == COPY_COMMIT() {
                let next = (done + COPY_CHUNK() as u64).min(end);
                node.put_pair(STORED, next);
                node.put_pair(SIZE, next);
                node.put_pair(MS, stamp);
                s.put_pair(DONE, next);
            }
            s.put(STAGED, 0);
            return self.copy_progress(from, to);
        }
        if op == COPY_QUIET() {
            s.put(QUIET, 1);
            return self.copy_progress(from, to);
        }
        let code = if op == COPY_FINISH() {
            if done != end { return BUSY(); }
            0
        } else if op == COPY_FAIL() {
            if c.get(7) == 112 { DISK_FULL() }
            else if c.get(7) == 1117 { IO_DEVICE() } else { return BAD_RANGE(); }
        } else { REQUEST_ABORTED() };
        let discard = d.get(CAN_DELETE) != 0
            && (op == COPY_CANCEL() || op == COPY_POLL() || code == DISK_FULL());
        if discard {
            if to.has_pins(d.get(DST_ID)) { return BUSY(); }
            if !to.can_release(dst) { return BAD_LAYOUT(); }
            if to.path_length(dst) > KEY_UNITS {
                for i in 1..=to.head.get(OPEN_HIGH) {
                    let open = to.row(i);
                    if open.get(REFS) != 0 && open.get(FILE) == dst { return UNSUPPORTED(); }
                }
            }
        }
        if code == 0 {
            if s.get_pair(MODIFIED) != 0 { node.put_pair(MS, s.get_pair(MODIFIED)); }
            node.set_attrs(s.get(COPY_ATTR), s.get(COPY_SET) != 0);
        }
        let result = self.copy_progress(from, to);
        s.clear(STREAM_WORDS);
        d.clear(STREAM_WORDS);
        if discard {
            if to.held(dst) { to.detach_names(dst); }
            to.unlink(dst);
            to.release(r, dst);
        }
        if api {
            c.put(11, (code == 0) as usize);
            put_long(c.ptr(12), (-code) as u32);
        }
        if code == 0 { result } else { code }
    }
}

numbers! {
    K_ROUTE = 862, K_DRIVE_REV = 863, K_MOUNT_SET = 864, K_MOUNT_DELETE = 865,
    K_FROM_DOS = 866, K_TO_DOS = 867, K_FROM_SYSTEM = 868, K_TO_SYSTEM = 869,
    K_LOCAL_FILE = 870, K_ZONE_LOCAL = 871, K_ZONE_UTC = 872, K_UTC_ZONE = 873,
    K_UTC_DYNAMIC = 874, K_COMPARE_TIME = 875, K_SET_CLOCK = 876,
    K_DYNAMIC_LOCAL = 877, K_DYNAMIC_UTC = 878, K_ZONE_YEAR = 879, K_ZONE_ENUM = 880,
    NT_VOLUME = 881, K_CANCEL_PACKET = 882, NEED_ZONE = -1028, NEED_WAIT = -1029,
    K_STREAM_FIRST = 883, K_STREAM_NEXT = 884, K_BINARY = 885, K_TEMP_PATH = 886,
    K_TEMP_NAME = 887,
}

impl Room {
    // The source is the catalog authority. Add the peer's own mount once.
    // Cursors refer to positions in their original prefix, never reorder it.
    fn sync_drives(self, from: Tree, to: Tree, r: Room, other: Room) -> i32 {
        if self.len(A) != 8 || self.ptr(B) != 0 || self.ptr(C) != 0 || self.ptr(D) != 0
            || self.ptr(E) != 0 || self.ptr(OUT) != 0 { return BAD_RANGE(); }
        let a = from.drive_table();
        let b = to.drive_table();
        let letter = to.head.get(DRIVE);
        if a.get(0) == 0 || b.get(0) == 0 || letter == from.head.get(DRIVE) {
            return BAD_LAYOUT();
        }
        let left = from.head.get(CATALOG_REV);
        let right = to.head.get(CATALOG_REV);
        if long_at(self.ptr(A)) as usize != left || long_at(self.ptr(A) + 4) as usize != right {
            return STALE_IO();
        }
        if left.max(right) == u32::MAX as usize { return NO_ROOM(); }
        let n = a.get(LETTERS);
        let append = a.drive_at(letter as u16).0 == 0;
        if append && n == 26 { return NO_ROOM(); }
        let mut reorder = false;
        for i in 0..b.get(LETTERS) {
            let mount = b.mount(i);
            let name = mount.get(0);
            let existing = a.drive_at(name as u16);
            if existing.0 == 0 {
                if name != letter { return NOT_SAME_DEVICE(); }
                reorder |= i != n;
            } else {
                if (1..5).any(|j| mount.get(j) != existing.get(j)) { return BAD_LAYOUT(); }
                reorder |= existing.0 != a.mount(i).0;
            }
        }
        if reorder && (0..32).any(|i| b.cursor(i).get(0) != 0) { return BUSY(); }
        if append {
            unsafe {
                copy(b.drive_at(letter as u16).0 as *const u32, a.mount(n).0 as *mut u32,
                    MOUNT_WORDS);
            }
            a.put(LETTERS, n + 1);
        }
        unsafe {
            copy(a.mount(0).0 as *const u32, b.mount(0).0 as *mut u32,
                a.get(LETTERS) * MOUNT_WORDS);
            copy(a.target(0).0 as *const u32, b.target(0).0 as *mut u32,
                a.get(DEFINITIONS) * TARGET_WORDS);
        }
        b.put(LETTERS, a.get(LETTERS));
        b.put(DEFINITIONS, a.get(DEFINITIONS));
        to.process(other.get(PROCESS)).put(PROC_OEM, from.process(r.get(PROCESS)).get(PROC_OEM));
        let process = from.process(r.get(PROCESS));
        let peer = to.process(other.get(PROCESS));
        let next = process.get(PROC_TEMP).max(peer.get(PROC_TEMP));
        process.put(PROC_TEMP, next);
        peer.put(PROC_TEMP, next);
        from.head.put(CATALOG_REV, left + 1);
        to.head.put(CATALOG_REV, right + 1);
        1
    }
    fn select_drive(self, t: Tree, r: Room, wide: bool) -> i32 {
        let catalog = Room(t.catalog(self));
        if catalog.0 == 0 || self.arg(1) > 1 { return BAD_RANGE(); }
        let code = self.string_arg(r, 0, B, wide, UNITS - 1, false);
        if code != 0 { return code; }
        let raw = r.request().text(B);
        let letter = route_letter(raw, self.arg(1) == 1);
        let drive = if letter == 0 { t.active_drive(r, catalog) } else { letter as usize };
        if catalog.drive_at(drive as u16).0 == 0 { return -15; }
        self.result(drive as u64)
    }
    fn nt_volume(self, t: Tree, r: Room) -> i32 {
        let width = r.width();
        let cap = self.arg(3);
        if !self.optional(1, width * 2) || !self.has(2, cap) { return BAD_RANGE(); }
        let i = t.native(r, self.arg(0), NATIVE_FILE);
        if i == 0 || !self.expects(t.row(i).get(TOKEN)) { return self.nt(NT_BAD_HANDLE); }
        if t.resolve(t.row(i).get(TOKEN)) != i as i32 { return BAD_LAYOUT(); }
        let catalog = Room(t.catalog(self));
        if catalog.0 == 0 { return BAD_LAYOUT(); }
        let mount = catalog.drive_at(t.head.get(DRIVE) as u16);
        if mount.0 == 0 { return BAD_LAYOUT(); }
        let q = r.request();
        q.field(OUT, self.pointer(2), cap);
        if self.value(1) != 0 { q.field(E, self.pointer(1), width * 2); }
        self.nt(mount.volume_record(q, r.answer().area(0), self.arg(4), width) as u32)
    }
    fn kernel_clock(self, t: Tree, r: Room, op: i32) -> i32 {
        if op == K_SET_CLOCK() { return PRIVILEGE_NOT_HELD(); }
        let q = r.request();
        let temp = r.answer();
        let dynamic = op >= K_DYNAMIC_LOCAL();
        let zone = op == K_ZONE_LOCAL() || op == K_ZONE_UTC()
            || op == K_DYNAMIC_LOCAL() || op == K_DYNAMIC_UTC();
        let current = op == K_UTC_ZONE() || op == K_UTC_DYNAMIC();
        let year = op == K_ZONE_YEAR();
        let list = op == K_ZONE_ENUM();
        let compare = op == K_COMPARE_TIME();
        let unpack = op == K_FROM_DOS();
        let pack = op == K_TO_DOS();
        let output = if current { 0 } else if zone || unpack || year { 2 } else { 1 };
        let size = if list || op == K_UTC_DYNAMIC() { 432 }
            else if year || current { 172 }
            else if zone || op == K_TO_SYSTEM() { 16 } else if pack { 2 } else { 8 };
        if self.value(output) == 0 {
            return if list { self.result(87) } else { INVALID_PARAMETER() };
        }
        if !self.has(output, size) { return BAD_RANGE(); }
        q.field(OUT, self.pointer(output), size);
        if unpack {
            put_short(temp.0, self.arg(0) as u16);
            put_short(temp.0 + 2, self.arg(1) as u16);
            q.field(A, temp.0, 4);
        } else if !current && !year && !list {
            let i = zone as usize;
            let need = if zone || op == K_FROM_SYSTEM() { 16 } else { 8 };
            if self.value(i) == 0 { return INVALID_PARAMETER(); }
            if !self.has(i, need) { return BAD_RANGE(); }
            q.field(A, self.pointer(i), need);
        }
        if compare {
            q.field(B, self.pointer(1), 8);
            q.field(OUT, temp.0, 4);
        }
        if pack {
            if self.value(2) == 0 { return INVALID_PARAMETER(); }
            if !self.has(2, 2) { return BAD_RANGE(); }
            q.field(OUT, temp.0, 4);
        }
        if year || zone {
            let i = year as usize;
            let n = if dynamic { 432 } else { 172 };
            if !self.optional(i, n) { return BAD_RANGE(); }
            if self.value(i) != 0 { q.field(B, self.pointer(i), n); }
        }
        let code = if dynamic {
            let grant = K_GRANT() as usize;
            let bytes = self.len(grant);
            if bytes % ZONE_ROW() as usize != 0 { return BAD_RANGE(); }
            let supplied = self.get_pair(grant) != 0;
            let p = q.ptr(B);
            if (p | self.ptr(grant)) & 1 != 0 { return BAD_RANGE(); }
            if zone && system_ms(q.ptr(A)) == i64::MIN { return INVALID_PARAMETER(); }
            if !supplied && (list || p != 0 && (year || byte(p + 428) == 0)
                && !(zone_key(p).n == 3 && quad_at(p + 172) == 0x0043_0054_0055)) {
                let y = if list { self.arg(2) } else if year { self.arg(0) & 65535 }
                    else { field(q.ptr(A), 0) as usize };
                self.reply().put(0, op as usize);
                self.reply().put(1, y);
                return NEED_ZONE();
            }
            q.field(C, self.ptr(grant), bytes);
            q.dynamic_zone(DYNAMIC_LOCAL() + op - K_DYNAMIC_LOCAL(), self.arg(0), self.arg(2))
        } else {
            q.clock(t, r, FROM_DOS() + op - K_FROM_DOS(), 0)
        };
        if code < 0 { return code; }
        if pack {
            put_short(self.pointer(1), short_at(temp.0));
            put_short(self.pointer(2), short_at(temp.0 + 2));
        }
        if compare { return self.result(temp.get(0) as u64); }
        self.result(code as u64)
    }
}

fn route_letter(raw: Text, profile: bool) -> u16 {
    if profile && raw.cut(true) == 0 { return 67; }
    let guid = volume_letter(raw);
    if guid != 0 { guid } else if raw.literal() { raw.after(4).drive() } else { raw.drive() }
}

// The scheduler supplies ordered delivery numbers, including after executor handoff.
// A skipped lower entry consumes its delivery just as an insertion does.
#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn mount(
    word: u32, slots: u32, local: u32, lifetime: u32, serial: u32,
    op: i32, layer: u32, flags: u32, ms: u32, upper: u32,
    low: u32, high: u32, length: u32, ready: u32,
) -> i32 {
    let t = Tree { head: room(word) };
    if !t.linked(slots, local, lifetime) { return BAD_LAYOUT(); }
    if !(LATE_FILE()..=LATE_REPLACE()).contains(&op) { return UNSUPPORTED(); }
    let at = address(low, high);
    if length != MEDIA_BYTES() as u32 || ready > length || at & 3 != 0
        || !t.pin(at, length as u64) || serial == 0 { return BAD_RANGE(); }
    if ready < length { return NEED_REPLY(); }
    if !t.enter() { return BUSY(); }
    let r = room(local);
    let q = Room(at as usize);
    let code = if !t.sane() || !t.valid_mappings() || !t.valid_process(r)
        || !r.kernel_ready() || r.get(PROCESS) == 0 { BAD_LAYOUT() }
        else if serial as usize <= t.head.get(MOUNT_SERIAL) { STALE_IO() }
        else if t.view_overlap(at, length as u64) { BAD_RANGE() }
        else { q.validate_media(t) };
    let result = if code != 0 { code } else {
        q.namespace(t, r, op, layer as usize, flags as usize, address(ms, upper))
    };
    if result >= 0 { t.head.put(MOUNT_SERIAL, serial as usize); }
    t.leave();
    result
}

// File probes borrow at most two pages for each prefix. Do not settle views
// or advance any description while the second header is still unavailable.
impl Room {
    fn binary_type(self, t: Tree, r: Room, path: Text, slot: usize) -> i32 {
        if !self.optional(1, 4) { return BAD_RANGE(); }
        let owner = t.owner(slot);
        let node = t.node(owner);
        if node.directory_bit() || t.node(slot).get(FLAGS) & PENDING != 0
            || t.conflicts(r, path, slot, 1, 7) { return ACCESS_DENIED(); }
        let id = node.get(ID);
        if id == 0 { return NEED_NUMBER(); }
        let first = t.pin_start(id);
        let count = t.pin_length(id, first);
        let pins = t.pinned(first);
        let work = r.area(STAGE).p;
        let size = node.get_pair(SIZE);
        let n = size.min(64) as usize;
        let code = t.preview(owner, 0, n, work, pins, count, self.reply());
        if code != 0 { return code; }
        let mut kind = 1;
        if n >= 2 && short_at(work) == 0x5a4d {
            if n == 64 {
                let offset = long_at(work + 60) as u64;
                let length = size.saturating_sub(offset).min(26) as usize;
                if length >= 2 {
                    let skip = within(offset);
                    let code = t.preview(owner, offset - skip as u64, skip + length, work,
                        pins, count, self.reply());
                    if code != 0 { return code; }
                    let at = work + skip;
                    if length == 26 && long_at(at) == 0x4550 {
                        if short_at(at + 22) & 0x2000 != 0 { return -193; }
                        kind = if short_at(at + 24) == 0x20b { 6 } else { 0 };
                    } else if short_at(at) == 0x454e { kind = 2; }
                }
            }
        } else if path.n < 4 || path.unit(path.n - 4) != DOT
            || ascii_upper(path.unit(path.n - 3)) != 67
            || ascii_upper(path.unit(path.n - 2)) != 79
            || ascii_upper(path.last()) != 77 { return -193; }
        if self.value(1) != 0 { put_long(self.pointer(1), kind); }
        0
    }

    // Environment values are read on every call. Slot 7 distinguishes the
    // machine default from an installed environment with three empty values.
    fn temp(self, t: Tree, r: Room, wide: bool, file: bool) -> i32 {
        let q = r.request();
        let fallback = r.area(PATH_TWO);
        let mut folder = ascii_word(fallback, 0, 0x4f444e49575c3a43);
        folder = ascii_word(fallback, folder, 0x5357);
        let mut raw = fallback.take(folder);
        if file && self.value(0) != 0 {
            let code = self.string_arg(r, 0, B, wide, UNITS - 1, false);
            if code != 0 { return code; }
            raw = q.text(B);
        } else if self.arg(7) == 0 {
            raw = fallback.take(ascii_word(fallback, folder, 0x504d45545c));
        } else {
            if self.arg(7) != 1 { return BAD_RANGE(); }
            for i in 4..=6 {
                let code = self.string_arg(r, i, B, true, UNITS - 1, false);
                if code != 0 { return code; }
                if q.len(B) != 0 { raw = q.text(B); break; }
            }
        }
        let n = self.route_arg(t, r, raw, ROUTE(), PATH_ONE);
        if n < 0 { return n; }
        let path = r.area(PATH_ONE).take(n as usize);
        let out = r.area(STAGE);
        root_text(out, 0, t.head.get(DRIVE) as u16);
        let mut end = path.send(out, 3);
        if path.n != 0 { out.set(end, BS); end += 1; }
        if !file {
            let room = self.arg(0);
            if wide && room != 0 && self.value(1) != 0 {
                let bytes = room.min(UNITS - 1) * 2;
                if !self.has(1, bytes) || (room > end && !self.has(1, 2 * (end + 1))) {
                    return BAD_RANGE();
                }
                unsafe { write_bytes(self.pointer(1) as *mut u8, 0, bytes); }
            }
            return self.give_string(r, 1, room, wide, out.take(end), 0);
        }
        let found = t.find(r, path);
        if found == BAD_LAYOUT() { return found; }
        if found <= 0 || !t.node(found as usize).directory_bit() { return NOT_A_DIRECTORY(); }
        let code = self.string_arg(r, 1, B, wide, UNITS - 1, false);
        if code != 0 { return code; }
        let stem = q.text(B);
        end = stem.take(stem.n.min(3)).send(out, end);
        let supplied = self.arg(2) & 65535;
        let process = t.process(r.get(PROCESS));
        let mut number = if supplied == 0 { process.get(PROC_TEMP).max(1) } else { supplied };
        while number <= 65535 {
            let digits = (usize::BITS - number.leading_zeros()).div_ceil(4) as usize;
            for j in 0..digits {
                out.set(end + digits - 1 - j, digit((number >> (4 * j)) & 15));
            }
            let len = ascii_word(out, end + digits, 0x706d742e);
            if len >= UNITS { return -206; }
            let name = out.part(3, len - 3);
            if !valid_path(name) { return INVALID_NAME(); }
            let show = len.min(259);
            if !self.optional(3, (show + 1) << wide as usize) { return BAD_RANGE(); }
            if supplied == 0 {
                let prior = t.find(r, name);
                if prior == BAD_LAYOUT() { return prior; }
                if prior > 0 { number += 1; continue; }
                if t.head.get(SEALED) != 0 || prior != NOT_FOUND()
                    || t.conflicts(r, name, 0, 3, 5) {
                    process.put(PROC_TEMP, number + 1);
                    return ACCESS_DENIED();
                }
                let made = t.create(r, name, CREATE_FILE(), 0, self.stamp(), 0);
                if made == NO_ROOM() || made == BAD_LAYOUT() { return made; }
                process.put(PROC_TEMP, number + 1);
                if made < 0 { return ACCESS_DENIED(); }
            }
            if self.value(3) != 0 { r.file_name(self.pointer(3), out.take(show), wide); }
            self.last_error(0);
            return self.result(number as u64);
        }
        ACCESS_DENIED()
    }
}
