/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Stage interfaces and pass entry points. All references are row numbers in an immutable
//! checked program. One private, initially clear work area holds the walk and the sizes.

#![no_std]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::ptr::{read_unaligned, write_bytes, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

macro_rules! layout {
    ($($key:ident = $value:expr),* $(,)?) => {
        $(const $key: u32 = $value;)*
        mod offsets {
            $(#[allow(non_snake_case)]
            #[no_mangle]
            pub extern "C" fn $key() -> u32 { super::$key })*
        }
    }
}

layout! {
    VERSION = 1, ADDRESS_BYTES = core::mem::size_of::<usize>() as u32,
    ROW = 8, MAX_ROWS = 65536, HEADER = 58, LINK = 12,
    VERTEX = 1, CONTROL = 2, EVALUATION = 3, GEOMETRY = 4, FRAGMENT = 5, COMPUTE = 6,
    PATCH_INPUT = 7,
    TEXT = 1, UNIT = 2, LAYOUT = 3, TYPE = 4, FIELD = 5, GLOBAL = 6, MEMBER = 7,
    FUNCTION = 8, CALL = 9, USE = 10, IMPLEMENTS = 11, STRUCT = 12, STREAM = 13,
    INITIAL = 14, PROLOGUE = 15, CAPTURE = 16, ATTRIBUTE = 17, BODY = 18,
    FLOAT = 1, INT = 2, UINT = 3, BOOL = 4, DOUBLE = 5, RECORD = 6, ARRAY = 7, OPAQUE = 8,
    INPUT = 1, OUTPUT = 2, VARYING = 3, UNIFORM = 4, ATTRIB = 5, BUFFER = 6, SHARED = 7,
    VARIABLE = 8, CONSTANT = 9,
    SMOOTH = 1, FLAT = 2, LINEAR = 3, CENTROID = 4, SAMPLE = 8, PATCH = 16,
    FLAT_COLOR = 1, TWO_SIDE = 2, FEEDBACK = 4,
    BAD_SPAN = (-1i32) as u32, BAD_UNIT = (-2i32) as u32, NEED_WORK = (-3i32) as u32,
    DIRTY = (-4i32) as u32, LIMIT = (-5i32) as u32,
    TOTAL = 0, OK = 1, LOG = 2, MASK = 4, LINKS = 5, DOMAIN = 6, PARTITION = 7,
    PRIMITIVE = 8, CLOCKWISE = 9, POINT_MODE = 10, VERTICES = 11,
    GS_IN = 12, GS_OUT = 13, MAX_VERTICES = 14, INVOCATIONS = 15,
    LOCAL_X = 16, LOCAL_Y = 17, LOCAL_Z = 18, VS_REG = 19, POINT_REG = 20,
    PATCH_REG = 21, GS_REG = 22, FIELD_COUNT = 23, GS_WRITES = 24,
    VS_DECL = 25, VS_ENTRY = 27, TC_DECL = 29, TC_ENTRY = 31, TE_DECL = 33,
    TE_ENTRY = 35, GS_DECL = 37, GS_ENTRY = 39, DRAW = 41, INTERFACE = 43, CS_ENTRY = 45,
    VS_CODE = 47, TC_CODE = 49, TE_CODE = 51, GS_CODE = 53, CS_CODE = 55,
    LINK_KIND = 0, LINK_TYPE = 1, FIRST = 2, REGISTERS = 3, QUALIFIERS = 4,
    NAME = 5, FROM_PATH = 7, PATH = 9, PRODUCER = 11,
}

fn get(at: usize, k: u32) -> u32 {
    unsafe { read_unaligned((at + k as usize * 4) as *const u32) }
}

fn set(at: usize, k: u32, v: u32) {
    unsafe { write_unaligned((at + k as usize * 4) as *mut u32, v) }
}

fn wide(lo: u32, hi: u32) -> u64 {
    lo as u64 | ((hi as u64) << 32)
}

fn fits(at: u64, size: u32) -> bool {
    let end = (wasm::memory_size::<0>() as u64) << 16;
    (at != 0 || size == 0) && at <= end && size as u64 <= end - at
        && at <= usize::MAX as u64
}

fn separate(a: u64, n: u32, b: u64, m: u32) -> bool {
    n == 0 || m == 0 || a + n as u64 <= b || b + m as u64 <= a
}

#[derive(Clone, Copy)]
struct Input(usize);

impl Input {
    fn at(self, i: u32, k: u32) -> u32 {
        get(self.0, i * ROW + k)
    }

    fn end(self) -> u32 {
        self.at(0, 1)
    }

    fn kind(self, i: u32) -> u32 {
        if i == 0 || i >= self.end() { 0 } else { self.at(i, 0) }
    }

    fn owner(self, i: u32) -> u32 {
        self.at(i, 1)
    }

    fn name(self, i: u32) -> u32 {
        self.at(i, 2)
    }

    fn ty(self, i: u32) -> u32 {
        self.at(i, 3)
    }

    fn ptr(self, id: u32) -> usize {
        self.0 + self.owner(id) as usize
    }

    fn len(self, id: u32) -> u32 {
        if id == 0 { 0 } else { self.name(id) }
    }

    fn same(self, a: u32, b: u32) -> bool {
        if a == b {
            return true;
        }
        if self.len(a) != self.len(b) {
            return false;
        }
        for k in 0..self.len(a) as usize {
            unsafe {
                if *((self.ptr(a) + k) as *const u8) != *((self.ptr(b) + k) as *const u8) {
                    return false;
                }
            }
        }
        true
    }

    fn text(self, id: u32) -> bool {
        self.kind(id) == TEXT && self.len(id) != 0
    }

    fn optional(self, id: u32) -> bool {
        id == 0 || self.text(id)
    }

    fn zero(self, i: u32, mut k: u32) -> bool {
        while k < ROW {
            if self.at(i, k) != 0 { return false; }
            k += 1;
        }
        true
    }

    fn row(self, i: u32, bytes: u32) -> bool {
        let a = self.owner(i);
        let b = self.name(i);
        let c = self.ty(i);
        let d = self.at(i, 4);
        let e = self.at(i, 5);
        let f = self.at(i, 6);
        let g = self.at(i, 7);
        let unit = self.kind(a) == UNIT;
        match self.kind(i) {
            TEXT => a >= self.end() * ROW * 4 && a <= bytes && b <= bytes - a && b != 0
                && self.zero(i, 3),
            UNIT => (VERTEX..=COMPUTE).contains(&a) && b % 10 == 0
                && ((110..=150).contains(&b) || b == 330 || (400..=460).contains(&b))
                && self.zero(i, 3),
            LAYOUT => unit && self.text(b) && (c == INPUT || c == OUTPUT) && e <= 1
                && (e == 1 || d == 0) && f == 0 && g == 0,
            TYPE => self.text(b) && f == 0 && g == 0 && match a {
                FLOAT..=DOUBLE => (1..=4).contains(&c) && d <= 4 && e == 0
                    && (d == 0 || (d >= 2 && c >= 2 && (a == FLOAT || a == DOUBLE))),
                RECORD => {
                    if c == 0 || c >= i || d == 0 || d > i - c || e != 0 {
                        return false;
                    }
                    let end = c + d;
                    let mut j = c;
                    while j < end {
                        if self.kind(j) != FIELD { return false; }
                        j += 1;
                    }
                    true
                }
                ARRAY => c < i && self.kind(c) == TYPE && e == 0,
                OPAQUE => c == 0 && d == 0 && e == 0,
                _ => false,
            },
            FIELD => a == 0 && self.text(b) && c < i && self.kind(c) == TYPE && self.zero(i, 4),
            GLOBAL => unit && self.text(b) && self.kind(c) == TYPE && (1..=CONSTANT).contains(&d)
                && e < 32 && self.optional(f) && self.optional(g) && (g == 0 || f != 0)
                && (e & PATCH == 0 || (self.owner(a) == CONTROL && d == OUTPUT)
                    || (self.owner(a) == EVALUATION && d == INPUT)),
            MEMBER => self.kind(a) == GLOBAL && self.text(b) && self.kind(c) == TYPE
                && d < 32 && self.zero(i, 5),
            FUNCTION | CALL | IMPLEMENTS | STRUCT | INITIAL | PROLOGUE => {
                let owner_ok = match self.kind(i) {
                    IMPLEMENTS => self.kind(a) == FUNCTION,
                    CALL => unit || self.kind(a) == FUNCTION,
                    STRUCT => unit && self.kind(b) == TYPE && self.owner(b) == RECORD,
                    INITIAL => (VERTEX..=COMPUTE).contains(&a) && a != FRAGMENT,
                    PROLOGUE => a == VERTEX || a == COMPUTE,
                    _ => unit,
                };
                owner_ok && (self.kind(i) == STRUCT || self.text(b)) && self.zero(i, 3)
            }
            USE => (unit || self.kind(a) == FUNCTION) && self.text(b)
                && self.optional(c) && self.zero(i, 4),
            STREAM => self.kind(a) == FUNCTION && b > 0 && self.zero(i, 3),
            CAPTURE => a == 0 && self.text(b) && self.kind(c) == TYPE && self.zero(i, 4),
            ATTRIBUTE => a < 32 && self.text(b) && self.text(c) && (1..=3).contains(&d)
                && (1..=4).contains(&e) && g == 0,
            BODY => (VERTEX..=COMPUTE).contains(&a) && a != FRAGMENT
                && self.optional(b) && self.optional(c) && self.optional(d) && self.text(e)
                && f == 0 && g == 0,
            _ => false,
        }
    }

    // Keep the cursors scalar. Range::try_fold can spill a captured visitor to the Wasm stack.
    fn valid(self, bytes: u32) -> bool {
        let end = self.end();
        if bytes > i32::MAX as u32 || get(self.0, 0) != VERSION || end == 0 || end > MAX_ROWS
            || end * ROW * 4 > bytes || get(self.0, 2) != bytes || get(self.0, 3) >= 8
            || !self.zero(0, 4) {
            return false;
        }
        let mut i = 1;
        while i < end {
            if !self.row(i, bytes) { return false; }
            i += 1;
        }
        i = 1;
        while i < end {
            if !self.consistent(i) { return false; }
            i += 1;
        }
        true
    }

    // Text offsets and all references are known good before comparing any names.
    fn consistent(self, i: u32) -> bool {
        match self.kind(i) {
            GLOBAL => {
                if self.at(i, 7) == 0 { return true; }
                if !self.instance(i) { return false; }
                let mut t = self.ty(i);
                while self.owner(t) == ARRAY {
                    t = self.ty(t);
                }
                if self.owner(t) != RECORD { return false; }
                let count = self.at(t, 4);
                let mut k = 0;
                for j in 1..self.end() {
                    if self.kind(j) == MEMBER && self.owner(j) == i {
                        let field = self.ty(t) + k;
                        if j <= i || k >= count || self.ty(j) != self.ty(field)
                            || !self.same(self.name(j), self.name(field)) {
                            return false;
                        }
                        k += 1;
                    }
                }
                k == count
            }
            MEMBER => self.instance(self.owner(i)),
            ATTRIBUTE => self.format(i) != 0,
            CAPTURE => self.at(0, 3) & FEEDBACK != 0,
            BODY => {
                let mut j = 1;
                while j < i {
                    if self.kind(j) == BODY && self.owner(j) == self.owner(i) {
                        return false;
                    }
                    j += 1;
                }
                true
            }
            _ => true,
        }
    }
}

// Literals are packed at compile time. No address of a literal survives into the module.
const fn pack(s: &str, at: usize) -> u64 {
    let mut bits = 0;
    let mut k = 0;
    while k < 8 && at + k < s.len() {
        bits |= (s.as_bytes()[at + k] as u64) << (8 * k);
        k += 1;
    }
    bits
}

macro_rules! say {
    ($w:expr, $($s:literal),+ $(,)?) => {{
        $(
            const _: () = assert!($s.len() <= 96);
            say!(@parts $w, $s, 0, 8, 16, 24, 32, 40, 48, 56, 64, 72, 80, 88);
        )+
    }};
    (@parts $w:expr, $s:literal, $($at:literal),+) => {
        $(if $s.len() > $at {
            $w.chunk(const { pack($s, $at) }, $s.len().saturating_sub($at) as u32);
        })+
    };
}

macro_rules! is {
    ($src:expr, $id:expr, $text:literal) => {{
        const _: () = assert!($text.len() <= 32);
        let src = $src;
        let id = $id;
        src.len(id) == $text.len() as u32
            && src.part(id, 0) == const { pack($text, 0) }
            && src.part(id, 8) == const { pack($text, 8) }
            && src.part(id, 16) == const { pack($text, 16) }
            && src.part(id, 24) == const { pack($text, 24) }
    }};
}

impl Input {
    fn part(self, id: u32, start: u32) -> u64 {
        let mut bits = 0;
        for k in start..self.len(id).min(start + 8) {
            let b = unsafe { *((self.ptr(id) + k as usize) as *const u8) };
            bits |= (b as u64) << (8 * (k - start));
        }
        bits
    }
}

// Work header starts with the result header. Each row then has independent scratch words.
const SRC: u32 = HEADER;
const DST: u32 = SRC + 2;
const CURSOR: u32 = DST + 2;
const MAIN: u32 = CURSOR + 1;
const LANGUAGE: u32 = MAIN + 7;
const NEXT_REG: u32 = LANGUAGE + 7;
const BODIES: u32 = NEXT_REG + 8;
const WORK: u32 = BODIES + 7;
const STRIDE: u32 = 8;
const STATE: u32 = 0;
const PARENT: u32 = 1;
const EDGE: u32 = 2;
const BIND: u32 = 3;
const SOURCE: u32 = 4;
const START: u32 = 5;
const FLAGS: u32 = 6;
const SIZE: u32 = 7;

#[no_mangle]
pub extern "C" fn work_bytes(rows: u32) -> u32 {
    if rows == 0 || rows > MAX_ROWS { 0 } else { (WORK + rows * STRIDE) * 4 }
}

#[derive(Clone, Copy)]
struct Job(usize);

impl Job {
    fn read(self, k: u32) -> u32 {
        get(self.0, k)
    }

    fn put(self, k: u32, v: u32) {
        set(self.0, k, v);
    }

    fn value(self, i: u32, key: u32) -> u32 {
        self.read(WORK + i * STRIDE + key)
    }

    fn mark(self, i: u32, key: u32, v: u32) {
        self.put(WORK + i * STRIDE + key, v);
    }

    fn pointer(self, k: u32) -> usize {
        unsafe { read_unaligned((self.0 + k as usize * 4) as *const usize) }
    }

    fn src(self) -> Input {
        Input(self.pointer(SRC))
    }

    fn pos(self) -> u32 {
        self.read(CURSOR)
    }

    fn span(self, key: u32, start: u32) {
        self.put(key, start);
        self.put(key + 1, self.pos() - start);
    }

    // Only the second pass has a destination. Saturation is terminal on the sizing pass.
    #[inline(never)]
    fn chunk(self, mut bits: u64, left: u32) {
        let n = left.min(8);
        let at = self.pos();
        let dst = self.pointer(DST);
        if dst != 0 {
            let p = dst + at as usize;
            if n == 8 {
                unsafe { write_unaligned(p as *mut u64, bits) };
            } else {
                for j in 0..n as usize {
                    unsafe { *((p + j) as *mut u8) = bits as u8 };
                    bits >>= 8;
                }
            }
        }
        self.put(CURSOR, at.saturating_add(n));
    }

    fn text(self, id: u32) {
        let s = self.src();
        let n = s.len(id);
        let dst = self.pointer(DST);
        if dst != 0 && n > 0 {
            unsafe {
                core::ptr::copy_nonoverlapping(s.ptr(id) as *const u8,
                    (dst + self.pos() as usize) as *mut u8, n as usize);
            }
        }
        self.put(CURSOR, self.pos().saturating_add(n));
    }

    fn number(self, mut n: u32) {
        let mut power = 1;
        while power <= n / 10 {
            power *= 10;
        }
        while power != 0 {
            self.chunk((48 + n / power) as u64, 1);
            n %= power;
            power /= 10;
        }
    }

    fn stage(self, stage: u32) {
        match stage {
            VERTEX => say!(self, "vertex"),
            CONTROL => say!(self, "tessControl"),
            EVALUATION => say!(self, "tessEvaluation"),
            GEOMETRY => say!(self, "geometry"),
            FRAGMENT => say!(self, "fragment"),
            _ => say!(self, "compute"),
        }
    }

    fn error(self, stage: u32) {
        say!(self, "ERROR: ");
        self.stage(stage);
        say!(self, " shader: ");
    }

    fn has(self, stage: u32) -> bool {
        self.read(MAIN + stage) != 0
    }
}

impl Input {
    fn in_stage(self, i: u32, kind: u32, stage: u32) -> bool {
        self.kind(i) == kind && self.owner(self.owner(i)) == stage
    }

    fn equal_type(self, a: u32, b: u32) -> bool {
        self.same(self.name(a), self.name(b))
    }

    fn equal_struct(self, a: u32, b: u32) -> bool {
        let count = self.at(a, 4);
        if count != self.at(b, 4) { return false; }
        let mut k = 0;
        while k < count {
            let x = self.ty(a) + k;
            let y = self.ty(b) + k;
            if !self.same(self.name(x), self.name(y))
                || !self.equal_type(self.ty(x), self.ty(y)) {
                return false;
            }
            k += 1;
        }
        true
    }

    // STRUCT names a type row. Functions and globals name text directly.
    fn named(self, stage: u32, kind: u32, key: u32, end: u32) -> u32 {
        let mut j = 1;
        while j < end {
            if self.in_stage(j, kind, stage) {
                let id = self.name(j);
                let name = if kind == STRUCT { self.name(id) } else { id };
                if self.same(name, key) { return j; }
            }
            j += 1;
        }
        0
    }

    fn implements(self, f: u32, name: u32) -> bool {
        let end = self.end();
        let mut j = 1;
        while j < end {
            if self.kind(j) == IMPLEMENTS && self.owner(j) == f
                && self.same(self.name(j), name) {
                return true;
            }
            j += 1;
        }
        false
    }
}

impl Job {
    fn enter(self, stage: u32, key: u32, parent: u32) -> u32 {
        let s = self.src();
        let f = s.named(stage, FUNCTION, key, s.end());
        if f == 0 {
            self.error(stage);
            say!(self, "function '");
            self.text(key);
            say!(self, "' is called and not defined\n");
        } else if self.value(f, STATE) == 1 {
            self.error(stage);
            say!(self, "recursion is not allowed ('");
            self.text(key);
            say!(self, "')\n");
        } else if self.value(f, STATE) == 0 {
            self.mark(f, STATE, 1);
            self.mark(f, PARENT, parent);
            self.mark(f, EDGE, 1);
            return f;
        }
        parent
    }

    // Calls precede reads of subroutine uniforms. Resume each parent at its next edge.
    fn visit(self, stage: u32, key: u32) {
        let s = self.src();
        let mut f = self.enter(stage, key, 0);
        'walk: while f != 0 {
            let mut j = self.value(f, EDGE);
            while j < s.end() {
                if s.kind(j) == CALL && s.owner(j) == f {
                    self.mark(f, EDGE, j + 1);
                    f = self.enter(stage, s.name(j), f);
                    continue 'walk;
                }
                j += 1;
            }
            for u in self.value(f, BIND).max(1)..s.end() {
                if s.kind(u) != USE || s.owner(u) != f || s.ty(u) == 0 {
                    continue;
                }
                for other in self.value(f, SOURCE).max(1)..s.end() {
                    if s.in_stage(other, FUNCTION, stage) && s.implements(other, s.ty(u))
                        && s.named(stage, FUNCTION, s.name(other), other) == 0 {
                        self.mark(f, BIND, u);
                        self.mark(f, SOURCE, other + 1);
                        f = self.enter(stage, s.name(other), f);
                        continue 'walk;
                    }
                }
                self.mark(f, SOURCE, 0);
            }
            self.mark(f, BIND, 0);
            self.mark(f, STATE, 2);
            f = self.value(f, PARENT);
        }
    }

    fn merge(self, stage: u32) {
        let s = self.src();
        let mut version = 0;
        for i in 1..s.end() {
            if s.kind(i) == UNIT && s.owner(i) == stage {
                version = version.max(s.name(i));
            }
            if !s.in_stage(i, FUNCTION, stage) {
                continue;
            }
            let key = s.name(i);
            if s.named(stage, FUNCTION, key, i) != 0 {
                self.error(stage);
                say!(self, "function '");
                self.text(key);
                say!(self, "' is defined more than once\n");
            } else if is!(s, key, "main()") {
                self.put(MAIN + stage, i);
            }
        }
        if version == 0 {
            return;
        }
        if !self.has(stage) {
            self.error(stage);
            say!(self, "no 'main' function is defined\n");
            return;
        }
        self.put(LANGUAGE + stage, version);
        self.put(MASK, self.read(MASK) | (1 << (stage - 1)));
        for i in 1..s.end() {
            if !s.in_stage(i, GLOBAL, stage) {
                continue;
            }
            let j = s.named(stage, GLOBAL, s.name(i), i);
            if j != 0 {
                if !s.equal_type(s.ty(i), s.ty(j)) || s.at(i, 4) != s.at(j, 4) {
                    self.error(stage);
                    say!(self, "'");
                    self.text(s.name(i));
                    say!(self, "' is declared differently in two shaders\n");
                }
            } else {
                self.mark(i, STATE, 1);
            }
        }
        for i in 1..s.end() {
            if s.in_stage(i, STRUCT, stage) {
                let t = s.name(i);
                let j = s.named(stage, STRUCT, s.name(t), i);
                if j != 0 && !s.equal_struct(s.name(j), t) {
                    self.error(stage);
                    say!(self, "struct '");
                    self.text(s.name(t));
                    say!(self, "' is declared differently in two shaders\n");
                }
            }
        }
        for i in 1..s.end() {
            if s.kind(i) == CALL && s.kind(s.owner(i)) == UNIT && s.in_stage(i, CALL, stage) {
                self.visit(stage, s.name(i));
            }
        }
        self.visit(stage, s.name(self.read(MAIN + stage)));
        for i in 1..s.end() {
            if s.kind(i) == USE {
                let a = s.owner(i);
                if (s.kind(a) == UNIT && s.owner(a) == stage)
                    || (s.in_stage(a, FUNCTION, stage) && self.value(a, STATE) == 2) {
                    self.mark(i, STATE, stage);
                }
            }
        }
    }

    fn used(self, stage: u32, name: u32) -> bool {
        let s = self.src();
        let end = s.end();
        let mut i = 1;
        while i < end {
            if s.kind(i) == USE && self.value(i, STATE) == stage && s.same(s.name(i), name) {
                return true;
            }
            i += 1;
        }
        false
    }
}

macro_rules! uses {
    ($w:expr, $stage:expr, $name:literal) => {{
        let input = $w.src();
        let end = input.end();
        let mut i = 1;
        while i < end {
            if input.kind(i) == USE && $w.value(i, STATE) == $stage
                && is!(input, input.name(i), $name) {
                break;
            }
            i += 1;
        }
        i < end
    }};
}

// Layout scans are grouped by property, as in the language linker. In a conflict the last
// declaration still participates in subsequent checks.
const ABSENT: u64 = 1 << 32;
// Compare a bare qualifier by name before narrowing to its numeric result.
const BARE: u64 = 2 << 32;

impl Input {
    fn property(self, i: u32, key: u32) -> u64 {
        let name = self.name(i);
        let value = self.at(i, 4) as u64;
        let number = self.at(i, 5) != 0;
        let side = self.ty(i);
        if key == GS_IN && side == INPUT {
            if is!(self, name, "points") { return 1; }
            if is!(self, name, "lines") { return 2; }
            if is!(self, name, "triangles") { return 3; }
            if is!(self, name, "lines_adjacency") { return 4; }
            if is!(self, name, "triangles_adjacency") { return 6; }
        }
        if key == GS_OUT && side == OUTPUT {
            if is!(self, name, "points") { return 1; }
            if is!(self, name, "line_strip") { return 2; }
            if is!(self, name, "triangle_strip") { return 3; }
        }
        if side == OUTPUT {
            if key == MAX_VERTICES && is!(self, name, "max_vertices") {
                return if number { value } else { BARE };
            }
            if key == VERTICES && number && is!(self, name, "vertices") { return value; }
        } else if key == INVOCATIONS && is!(self, name, "invocations") {
            return if number { value } else { BARE };
        } else if key == DOMAIN {
            if is!(self, name, "isolines") { return 0; }
            if is!(self, name, "triangles") { return 1; }
            if is!(self, name, "quads") { return 2; }
        } else if key == PARTITION {
            if is!(self, name, "equal_spacing") { return 0; }
            if is!(self, name, "fractional_odd_spacing") { return 2; }
            if is!(self, name, "fractional_even_spacing") { return 3; }
        } else if key == CLOCKWISE {
            if is!(self, name, "ccw") { return 0; }
            if is!(self, name, "cw") { return 1; }
        } else if key == POINT_MODE && is!(self, name, "point_mode") {
            return 1;
        }
        ABSENT
    }
}

impl Job {
    fn said(self, stage: u32, key: u32, default: u32) -> bool {
        let s = self.src();
        let mut prev = ABSENT;
        for i in 1..s.end() {
            if !s.in_stage(i, LAYOUT, stage) {
                continue;
            }
            let v = s.property(i, key);
            if v == ABSENT {
                continue;
            }
            if prev != ABSENT && prev != v {
                if stage == GEOMETRY {
                    self.error(stage);
                    say!(self, "two shaders declare different ");
                    if key == GS_IN || key == INVOCATIONS {
                        say!(self, "input layouts\n");
                    } else {
                        say!(self, "output layouts\n");
                    }
                } else if stage == CONTROL {
                    say!(self, "ERROR: tessellation control shader: two shaders declare ",
                        "different output vertices\n");
                } else {
                    say!(self, "ERROR: tessellation evaluation shader: two shaders declare ",
                        "different ");
                    match key {
                        DOMAIN => say!(self, "primitive modes\n"),
                        PARTITION => say!(self, "spacings\n"),
                        _ => say!(self, "vertex orders\n"),
                    }
                }
            }
            prev = v;
        }
        self.put(key, if prev == ABSENT { default } else { prev as u32 });
        prev != ABSENT
    }

    fn geometry_layout(self) {
        let input = self.said(GEOMETRY, GS_IN, 0);
        let output = self.said(GEOMETRY, GS_OUT, 0);
        let most = self.said(GEOMETRY, MAX_VERTICES, 0);
        self.said(GEOMETRY, INVOCATIONS, 1);
        if !(1..=32).contains(&self.read(INVOCATIONS)) {
            say!(self, "ERROR: geometry shader: invocations must be 1 to 32\n");
        }
        if !input {
            say!(self, "ERROR: geometry shader: no input primitive is declared\n");
        }
        if !output {
            say!(self, "ERROR: geometry shader: no output primitive is declared\n");
        }
        if !most {
            say!(self, "ERROR: geometry shader: max_vertices is not declared\n");
        }
    }

    fn tessellation(self) {
        let control = self.has(CONTROL);
        if !self.has(EVALUATION) {
            if control {
                say!(self, "ERROR: a tessellation control shader is attached with no ",
                    "tessellation evaluation shader\n");
            }
            return;
        }
        if !self.has(VERTEX) {
            say!(self, "ERROR: a tessellation shader is attached with no vertex shader\n");
            return;
        }
        let mut valid = true;
        if control {
            if !self.said(CONTROL, VERTICES, 0) {
                say!(self, "ERROR: tessellation control shader: ",
                    "no output vertices are declared\n");
                valid = false;
            } else if !(1..=32).contains(&self.read(VERTICES)) {
                say!(self, "ERROR: tessellation control shader: ");
                self.number(self.read(VERTICES));
                say!(self, " output vertices, past the 32 a patch may have\n");
                valid = false;
            }
        }
        let mode = self.said(EVALUATION, DOMAIN, 0);
        self.said(EVALUATION, PARTITION, 0);
        self.said(EVALUATION, CLOCKWISE, 0);
        self.said(EVALUATION, POINT_MODE, 0);
        if !mode {
            say!(self, "ERROR: tessellation evaluation shader: ",
                "no primitive mode is declared\n");
            return;
        }
        let primitive = if self.read(POINT_MODE) != 0 { 0 }
            else if self.read(DOMAIN) == 0 { 1 } else { 2 + self.read(CLOCKWISE) };
        self.put(PRIMITIVE, primitive);
        if valid {
            if control {
                self.connect(VERTEX, CONTROL);
            }
            self.connect(if control { CONTROL } else { VERTEX }, EVALUATION);
        }
    }

    fn local_size(self) {
        let s = self.src();
        let mut known = false;
        for u in 1..s.end() {
            if s.kind(u) != UNIT || s.owner(u) != COMPUTE {
                continue;
            }
            let mut x = 1;
            let mut y = 1;
            let mut z = 1;
            let mut declared = false;
            for i in 1..s.end() {
                if s.kind(i) != LAYOUT || s.owner(i) != u || s.ty(i) != INPUT
                    || s.at(i, 5) == 0 {
                    continue;
                }
                let n = s.name(i);
                let v = s.at(i, 4);
                if is!(s, n, "local_size_x") { x = v; }
                else if is!(s, n, "local_size_y") { y = v; }
                else if is!(s, n, "local_size_z") { z = v; }
                else { continue; }
                declared = true;
            }
            if !declared {
                continue;
            }
            if known && (x != self.read(LOCAL_X) || y != self.read(LOCAL_Y)
                || z != self.read(LOCAL_Z)) {
                say!(self, "ERROR: compute shader: the local size is declared differently ",
                    "in two shaders\n");
            }
            known = true;
            self.put(LOCAL_X, x);
            self.put(LOCAL_Y, y);
            self.put(LOCAL_Z, z);
        }
        if !known {
            say!(self, "ERROR: compute shader: no local size is declared\n");
        } else if self.read(LOCAL_X).saturating_mul(self.read(LOCAL_Y))
            .saturating_mul(self.read(LOCAL_Z)) > 256 {
            say!(self, "ERROR: compute shader: a work group of ");
            self.number(self.read(LOCAL_X));
            say!(self, " by ");
            self.number(self.read(LOCAL_Y));
            say!(self, " by ");
            self.number(self.read(LOCAL_Z));
            say!(self, " is more than GL_MAX_COMPUTE_WORK_GROUP_INVOCATIONS (256)\n");
        }
    }
}

impl Input {
    fn global(self, i: u32) -> u32 {
        if self.kind(i) == MEMBER { self.owner(i) } else { i }
    }

    fn instance(self, g: u32) -> bool {
        self.at(g, 6) != 0 && self.same(self.at(g, 7), self.name(g))
    }

    fn arrayed(self, g: u32) -> bool {
        let stage = self.owner(self.owner(g));
        let input = self.at(g, 4) == INPUT;
        (stage == CONTROL || (input && (stage == EVALUATION || stage == GEOMETRY)))
            && self.at(g, 5) & PATCH == 0 && self.owner(self.ty(g)) == ARRAY
    }

    fn value_type(self, i: u32) -> u32 {
        if self.kind(i) == GLOBAL && self.arrayed(i) { self.ty(self.ty(i)) } else { self.ty(i) }
    }

    fn flags(self, i: u32) -> u32 {
        let own = self.at(self.global(i), 5);
        if self.kind(i) != MEMBER {
            return own;
        }
        let member = self.at(i, 4);
        (if member & 3 != 0 { own & !3 } else { own }) | (member & 15)
    }

    fn base(self, mut t: u32) -> u32 {
        while self.owner(t) == ARRAY {
            t = self.ty(t);
        }
        self.owner(t)
    }
}

impl Job {
    fn sizes(self) {
        let s = self.src();
        for i in 1..s.end() {
            if s.kind(i) != TYPE {
                continue;
            }
            let n = match s.owner(i) {
                ARRAY => self.value(s.ty(i), SIZE).saturating_mul(s.at(i, 4)),
                RECORD => {
                    let mut sum = 0u32;
                    for k in s.ty(i)..s.ty(i) + s.at(i, 4) {
                        sum = sum.saturating_add(self.value(s.ty(k), SIZE));
                    }
                    sum
                }
                _ => s.at(i, 4).max(1),
            };
            self.mark(i, SIZE, n);
        }
        for kind in CONTROL..=PATCH_INPUT {
            self.put(NEXT_REG + kind, if kind == FRAGMENT { 0 } else { 2 });
        }
        for i in 1..s.end() {
            if s.kind(i) == BODY {
                self.put(BODIES + s.owner(i), i);
            }
        }
    }

    fn interface_value(self, i: u32, stage: u32, side: u32) -> bool {
        let s = self.src();
        if s.kind(i) != GLOBAL && s.kind(i) != MEMBER {
            return false;
        }
        let g = s.global(i);
        if !s.in_stage(g, GLOBAL, stage) || self.value(g, STATE) != 1
            || (s.at(g, 4) != side && s.at(g, 4) != VARYING) {
            return false;
        }
        s.kind(i) == MEMBER || !s.instance(g)
    }

    fn block_errors(self, stage: u32, side: u32) {
        let s = self.src();
        for i in 1..s.end() {
            if s.in_stage(i, GLOBAL, stage) && self.value(i, STATE) == 1
                && (s.at(i, 4) == side || s.at(i, 4) == VARYING)
                && s.instance(i) && s.owner(s.ty(i)) == ARRAY {
                self.error(stage);
                say!(self, "an array of blocks '");
                self.text(s.at(i, 6));
                say!(self, "' is passed between stages, which this implementation does not do\n");
                self.mark(i, STATE, 3);
            }
        }
    }

    fn name(self, i: u32) {
        let s = self.src();
        let block = s.at(s.global(i), 6);
        if block != 0 {
            self.text(block);
            say!(self, ".");
        }
        self.text(s.name(i));
    }

    fn label(self, stage: u32, tess: bool) {
        if stage == CONTROL {
            say!(self, "tessellation control");
        } else if stage == EVALUATION && tess {
            say!(self, "tessellation evaluation");
        } else {
            self.stage(stage);
        }
    }

    fn interpolation(self, flags: u32) {
        if flags & 3 == FLAT { say!(self, "flat"); }
        else if flags & 3 == LINEAR { say!(self, "noperspective"); }
        else { say!(self, "smooth"); }
    }

    // The last output with this name wins. Its patch qualifier is checked after lookup.
    fn producer(self, before: u32, i: u32) -> u32 {
        let s = self.src();
        let block = s.at(s.global(i), 6);
        let mut j = s.end();
        while j > 1 {
            j -= 1;
            if self.interface_value(j, before, OUTPUT) && s.same(s.name(j), s.name(i))
                && s.same(s.at(s.global(j), 6), block) {
                return j;
            }
        }
        0
    }

    fn connect(self, before: u32, stage: u32) {
        let s = self.src();
        let tess = stage == CONTROL || stage == EVALUATION;
        if !tess {
            self.block_errors(before, OUTPUT);
            if stage == FRAGMENT {
                self.block_errors(stage, INPUT);
            }
        }
        for i in 1..s.end() {
            if !self.interface_value(i, stage, INPUT) || !self.used(stage, s.name(s.global(i))) {
                continue;
            }
            let flags = s.flags(i);
            let patch = flags & PATCH != 0;
            let j = self.producer(before, i);
            let legacy = stage == FRAGMENT && s.kind(i) == GLOBAL && s.at(i, 4) == VARYING;
            if j == 0 || (tess && (s.flags(j) & PATCH != 0) != patch) {
                say!(self, "ERROR: ");
                self.label(stage, tess);
                say!(self, " shader ");
                if patch { say!(self, "patch "); }
                if legacy { say!(self, "varying '"); } else { say!(self, "input '"); }
                self.name(i);
                say!(self, "' is not declared ");
                if patch { say!(self, "patch out "); }
                say!(self, "in the ");
                self.label(before, tess);
                say!(self, " shader\n");
                continue;
            }
            let t = s.value_type(i);
            let other = s.value_type(j);
            let a = s.flags(j) & 3;
            let b = flags & 3;
            let same = s.equal_type(other, t);
            let early = self.read(LANGUAGE + stage).min(self.read(LANGUAGE + before)) < 430;
            if !same || (stage == FRAGMENT && early && a.max(1) != b.max(1)) {
                if legacy { say!(self, "ERROR: varying '"); }
                else { say!(self, "ERROR: input '"); }
                self.name(i);
                if same {
                    say!(self, "' is interpolated ");
                    self.interpolation(a);
                } else {
                    say!(self, "' has type ");
                    self.text(s.name(other));
                }
                say!(self, " in the ");
                self.label(before, tess);
                say!(self, " shader and ");
                if same {
                    self.interpolation(b);
                } else {
                    self.text(s.name(t));
                    if stage == CONTROL || stage == GEOMETRY { say!(self, "[]"); }
                }
                say!(self, " in the ");
                self.label(stage, tess);
                say!(self, " shader\n");
                continue;
            }
            let kind = if patch { PATCH_INPUT } else { stage };
            let first = self.read(NEXT_REG + kind);
            self.put(NEXT_REG + kind, first.saturating_add(self.value(t, SIZE)));
            self.mark(i, BIND, kind);
            self.mark(i, SOURCE, j);
            self.mark(i, START, first);
            if stage == FRAGMENT {
                let mode = if matches!(s.base(t), INT | UINT | DOUBLE) { FLAT }
                    else if b != 0 { b } else { a.max(SMOOTH) };
                self.mark(i, FLAGS, (flags & (CENTROID | SAMPLE)) | mode);
            }
            self.put(LINKS, self.read(LINKS) + 1);
        }
    }

    fn link(self) {
        let s = self.src();
        let mut first_unit = 1;
        while first_unit < s.end() && s.kind(first_unit) != UNIT {
            first_unit += 1;
        }
        if first_unit == s.end() {
            say!(self, "ERROR: no shaders are attached\n");
            return;
        }
        for stage in VERTEX..=COMPUTE {
            self.merge(stage);
        }
        if self.has(GEOMETRY) {
            self.geometry_layout();
        }
        self.tessellation();
        if self.has(COMPUTE) {
            if self.read(MASK) != 32 {
                say!(self, "ERROR: a compute shader is linked with shaders of other stages\n");
            }
            self.local_size();
        }
        if self.has(GEOMETRY) && !self.has(VERTEX) {
            say!(self, "ERROR: a geometry shader is attached with no vertex shader\n");
        }
        if self.pos() != HEADER * 4 {
            return;
        }
        let mut last = if self.has(EVALUATION) { EVALUATION } else { VERTEX };
        if self.has(GEOMETRY) {
            self.connect(last, GEOMETRY);
            last = GEOMETRY;
        }
        if self.has(last) && self.has(FRAGMENT) {
            self.connect(last, FRAGMENT);
        }
        if s.at(0, 3) & FEEDBACK != 0 {
            let mut first = 0i32;
            for i in 1..s.end() {
                if s.kind(i) == STREAM && s.in_stage(s.owner(i), FUNCTION, GEOMETRY)
                    && self.value(s.owner(i), STATE) == 2 {
                    let stream = s.name(i) as i32;
                    if first == 0 || stream < first {
                        first = stream;
                    }
                }
            }
            if first != 0 {
                say!(self, "ERROR: geometry shader: transform feedback with vertices emitted ",
                    "to stream ");
                if first < 0 { say!(self, "-"); }
                self.number(first.unsigned_abs());
                say!(self, " is not supported\n");
            }
        }
    }

    fn kept(self) -> u32 {
        if self.has(CONTROL) { CONTROL } else if self.has(EVALUATION) { EVALUATION }
        else if self.has(GEOMETRY) { GEOMETRY } else { CAPTURE }
    }

    fn capture(self, i: u32, vertex: bool) -> bool {
        let s = self.src();
        s.kind(i) == CAPTURE && !is!(s, s.name(i), "gl_Position")
            && !(vertex && is!(s, s.name(i), "gl_PointSize"))
    }

    fn counts(self) -> bool {
        let s = self.src();
        let mut vs = 2u32;
        let mut gs = 0u32;
        for i in 1..s.end() {
            if self.capture(i, false) {
                let n = self.value(s.ty(i), SIZE);
                gs = gs.saturating_add(n);
                if self.capture(i, true) {
                    vs = vs.saturating_add(n);
                }
            }
            if self.value(i, BIND) != 0 && s.base(s.value_type(i)) == OPAQUE {
                return false;
            }
        }
        if self.kept() != CAPTURE {
            vs = self.read(NEXT_REG + self.kept());
        }
        self.put(VS_REG, vs);
        self.put(POINT_REG, self.read(NEXT_REG + EVALUATION));
        self.put(PATCH_REG, self.read(NEXT_REG + PATCH_INPUT));
        let inputs = if self.has(GEOMETRY) { self.read(NEXT_REG + GEOMETRY) } else { vs };
        self.put(GS_REG, inputs);
        let fields = self.read(NEXT_REG + FRAGMENT);
        if fields > 65536 || gs > 65536 {
            return false;
        }
        let mut k = VS_REG;
        while k <= GS_REG {
            if self.read(k) > 65536 { return false; }
            k += 1;
        }
        if self.has(GEOMETRY) || self.has(EVALUATION) {
            let count = self.fields(COUNT);
            self.put(FIELD_COUNT, count);
            if self.has(GEOMETRY) {
                self.put(GS_WRITES, 1 + count + gs);
            }
        }
        true
    }

    fn result(self, key: u32, value: u32) {
        let dst = self.pointer(DST);
        if dst != 0 {
            set(dst, key, value);
        }
    }

    fn result_span(self, key: u32, start: u32) {
        self.result(key, start);
        self.result(key + 1, self.pos() - start);
    }

    fn records(self) {
        let s = self.src();
        let mut k = HEADER;
        for kind in CONTROL..=PATCH_INPUT {
            for i in 1..s.end() {
                if self.value(i, BIND) != kind {
                    continue;
                }
                let j = self.value(i, SOURCE);
                let t = s.value_type(i);
                self.result(k + LINK_KIND, kind);
                self.result(k + LINK_TYPE, t);
                self.result(k + FIRST, self.value(i, START));
                self.result(k + REGISTERS, self.value(t, SIZE));
                self.result(k + QUALIFIERS, self.value(i, FLAGS));
                self.result(k + PRODUCER, j);
                let start = self.pos();
                self.name(i);
                self.result_span(k + NAME, start);
                let start = self.pos();
                self.path(j, 0, 0);
                self.result_span(k + FROM_PATH, start);
                let start = self.pos();
                self.path(i, 0, 0);
                self.result_span(k + PATH, start);
                k += LINK;
            }
        }
    }
}

// A leaf's low nibble is its scalar base, the next its lane count.
const VEC4F: u32 = 64 + FLOAT;
const I32: u32 = 16 + INT;
const F32: u32 = 16 + FLOAT;
const COUNT: u32 = 0;
const STRUCTURE: u32 = 1;
const EMIT: u32 = 2;
const READ: u32 = 3;
const ROUTE: u32 = 4;
const RETURN: u32 = 5;

impl Job {
    fn prefix(self, stage: u32) {
        let letters = const { pack(" vceyfc", 0) };
        self.chunk(letters >> (stage * 8), 1);
    }

    fn path(self, i: u32, stage: u32, vertex: u32) {
        let s = self.src();
        if stage != 0 {
            self.prefix(stage);
        }
        if s.kind(i) == CAPTURE {
            self.text(s.name(i));
            return;
        }
        let g = s.global(i);
        say!(self, "g_");
        self.text(s.name(g));
        if s.arrayed(g) {
            say!(self, "[");
            if stage == GEOMETRY { self.number(vertex); }
            else if stage == EVALUATION { say!(self, "teJ"); }
            else if stage == CONTROL {
                if s.at(g, 4) == OUTPUT { say!(self, "tcInvocation"); }
                else { say!(self, "tcJ"); }
            }
            say!(self, "]");
        }
        if i != g {
            say!(self, ".m_");
            self.text(s.name(i));
        }
    }

    fn index(self, k: u32) {
        say!(self, "[");
        self.number(k);
        say!(self, "]");
    }

    // Walk to the nth leaf by subtree sizes. The same walk counts and writes its path.
    fn leaf(self, mut t: u32, mut n: u32, path: bool) -> u32 {
        let s = self.src();
        loop {
            let base = s.owner(t);
            if base == RECORD {
                let mut field = s.ty(t);
                while field < s.ty(t) + s.at(t, 4) {
                    let count = self.value(s.ty(field), SIZE);
                    if n < count { break; }
                    n -= count;
                    field += 1;
                }
                if path {
                    say!(self, ".m_");
                    self.text(s.name(field));
                }
                t = s.ty(field);
            } else if base == ARRAY {
                t = s.ty(t);
                let width = self.value(t, SIZE).max(1);
                if path {
                    self.index(n / width);
                }
                n %= width;
            } else if s.at(t, 4) != 0 {
                if path { self.index(n); }
                return 16 * s.ty(t) + FLOAT;
            } else {
                return 16 * s.ty(t) + base;
            }
        }
    }

    fn wgsl_type(self, ty: u32) {
        let n = ty >> 4;
        let base = ty & 15;
        if n > 1 {
            say!(self, "vec");
            self.number(n);
            if base == BOOL {
                say!(self, "<bool>");
                return;
            }
        } else if base == BOOL {
            say!(self, "bool");
            return;
        }
        if base == INT { say!(self, "i"); }
        else if base == UINT { say!(self, "u"); }
        else { say!(self, "f"); }
        if n == 1 { say!(self, "32"); }
    }

    fn lanes(ty: u32) -> u32 {
        if ty & 15 == BOOL { 1 } else { ty >> 4 }
    }

    fn pack_begin(self, ty: u32) {
        let n = Self::lanes(ty);
        if n != 4 { say!(self, "vec4u("); }
        if n == 1 {
            say!(self, "bitcast<u32>(");
        } else {
            say!(self, "bitcast<vec");
            self.number(n);
            say!(self, "u>(");
        }
    }

    fn pack_end(self, ty: u32) {
        let n = Self::lanes(ty);
        say!(self, ")");
        if n != 4 {
            for _ in n..4 { say!(self, ", 0u"); }
            say!(self, ")");
        }
    }

    fn swizzle(self, n: u32) {
        match n {
            1 => say!(self, ".x"),
            2 => say!(self, ".xy"),
            3 => say!(self, ".xyz"),
            _ => {}
        }
    }

    fn unpack(self, ty: u32, kind: u32, vertex: u32, reg: u32) {
        say!(self, "bitcast<");
        self.wgsl_type(ty);
        say!(self, ">(");
        match kind {
            CONTROL => say!(self, "tcIn[tcFrom"),
            EVALUATION => say!(self, "tePoints[teFrom"),
            PATCH_INPUT => say!(self, "teConstants[teAtPatch"),
            GEOMETRY => {
                say!(self, "gsIn[in");
                self.number(vertex);
            }
            _ => say!(self, "gsVertices[base"),
        }
        if reg != 0 {
            say!(self, " + ");
            self.number(reg);
            say!(self, "u");
        }
        say!(self, "]");
        self.swizzle(Self::lanes(ty));
        say!(self, ")");
    }

    fn loads(self, kind: u32, vertex: u32) {
        let stage = if kind == PATCH_INPUT { EVALUATION } else { kind };
        if kind != PATCH_INPUT && uses!(self, stage, "gl_in") {
            for reg in 0..2 {
                if stage != GEOMETRY { say!(self, "    "); }
                say!(self, "    ");
                self.prefix(stage);
                say!(self, "gl_in[");
                if stage == CONTROL { say!(self, "tcJ"); }
                else if stage == EVALUATION { say!(self, "teJ"); }
                else { self.number(vertex); }
                if reg == 0 { say!(self, "].m_gl_Position = "); }
                else { say!(self, "].m_gl_PointSize = "); }
                self.unpack(if reg == 0 { VEC4F } else { F32 }, kind, vertex, reg);
                say!(self, ";\n");
            }
        }
        let s = self.src();
        for i in 1..s.end() {
            if self.value(i, BIND) != kind { continue; }
            let t = s.value_type(i);
            for k in 0..self.value(t, SIZE) {
                if kind == CONTROL || kind == EVALUATION { say!(self, "    "); }
                say!(self, "    ");
                self.path(i, stage, vertex);
                let ty = self.leaf(t, k, true);
                say!(self, " = ");
                self.unpack(ty, kind, vertex, self.value(i, START) + k);
                say!(self, ";\n");
            }
        }
    }

    fn emit_at(self, reg: u32) {
        say!(self, "    gsVertices[at * ");
        self.number(self.read(GS_WRITES));
        say!(self, "u + ");
        self.number(reg);
        say!(self, "u] = ");
    }

    fn stores(self, stage: u32, kind: u32) {
        let s = self.src();
        let mut reg = if stage == GEOMETRY { self.read(FIELD_COUNT) + 1 } else { 2 };
        for i in 1..s.end() {
            let source = if kind == CAPTURE {
                if !self.capture(i, stage == VERTEX) { continue; }
                i
            } else {
                if self.value(i, BIND) != kind { continue; }
                self.value(i, SOURCE)
            };
            let t = s.value_type(i);
            for k in 0..self.value(t, SIZE) {
                if stage == GEOMETRY {
                    self.emit_at(reg);
                } else {
                    if stage == VERTEX { say!(self, "    vsOut[base + "); }
                    else if stage == EVALUATION { say!(self, "    teOut[teBase + "); }
                    else if kind == PATCH_INPUT { say!(self, "        tcConstants[tcAt + "); }
                    else { say!(self, "    tcPoints[tcPoint + "); }
                    self.number(reg);
                    say!(self, "u] = ");
                }
                let ty = self.leaf(t, k, false);
                self.pack_begin(ty);
                self.path(source, stage, 0);
                self.leaf(t, k, true);
                self.pack_end(ty);
                say!(self, ";\n");
                reg += 1;
            }
        }
    }

    fn attribute(self, flags: u32) {
        if flags & 3 == FLAT {
            say!(self, "@interpolate(flat) ");
        } else if flags & 3 == LINEAR || flags & (CENTROID | SAMPLE) != 0 {
            if flags & 3 == LINEAR { say!(self, "@interpolate(linear"); }
            else { say!(self, "@interpolate(perspective"); }
            if flags & SAMPLE != 0 { say!(self, ", sample"); }
            else if flags & CENTROID != 0 { say!(self, ", centroid"); }
            say!(self, ") ");
        }
    }

    fn axis(self, field: u32) {
        if field == 16 { say!(self, "x"); } else { say!(self, "y"); }
    }

    fn field(self, op: u32, at: u32, i: u32, part: u32, ty: u32, flags: u32) {
        if op == COUNT { return; }
        if op == STRUCTURE {
            say!(self, "\n    @location(");
            self.number(at);
            say!(self, ") ");
            self.attribute(flags);
            say!(self, "i");
            self.number(at);
            say!(self, ": ");
            self.wgsl_type(ty);
            say!(self, ",");
            return;
        }
        if op == ROUTE {
            if i == 0 && part >= 16 {
                say!(self, "    if (uniforms.route.");
                self.axis(part);
                say!(self, " >= 0.0 && bitcast<i32>(gsVertices[base + ");
                self.number(at + 1);
                say!(self, "u].x) != i32(uniforms.route.");
                self.axis(part);
                say!(self, ")) { out.position = vec4f(2.0, 2.0, 2.0, 1.0); }\n");
            }
            return;
        }
        if op == EMIT {
            self.emit_at(at + 1);
            self.pack_begin(ty);
        } else {
            say!(self, "    out.i");
            self.number(at);
            say!(self, " = ");
        }
        if op == READ {
            self.unpack(ty, FRAGMENT, 0, at + 1);
        } else {
            let stage = if self.has(GEOMETRY) { GEOMETRY } else { EVALUATION };
            if i != 0 {
                self.path(self.value(i, SOURCE), stage, 0);
                self.leaf(self.src().value_type(i), part, true);
            } else {
                self.builtin_field(stage, part);
            }
        }
        if op == EMIT { self.pack_end(ty); }
        say!(self, ";\n");
    }

    fn builtin_field(self, stage: u32, part: u32) {
        if part < 4 {
            macro_rules! colour {
                ($name:literal) => {
                    if uses!(self, stage, $name) {
                        say!(self, "clamp(");
                        self.prefix(stage);
                        say!(self, $name, ", vec4f(0.0f), vec4f(1.0f))");
                    } else { say!(self, "vec4f(0.0f)"); }
                };
            }
            match part {
                0 => { colour!("gl_FrontColor"); }
                1 => { colour!("gl_BackColor"); }
                2 => { colour!("gl_FrontSecondaryColor"); }
                _ => { colour!("gl_BackSecondaryColor"); }
            }
        } else if part < 12 {
            if uses!(self, stage, "gl_TexCoord") {
                self.prefix(stage);
                say!(self, "gl_TexCoord");
                self.index(part - 4);
            } else { say!(self, "vec4f(0.0f)"); }
        } else if part == 12 {
            if uses!(self, stage, "gl_FogFragCoord") {
                self.prefix(stage);
                say!(self, "gl_FogFragCoord");
            } else { say!(self, "0.0f"); }
        } else if part == 15 { say!(self, "ygl_PrimitiveID"); }
        else if part == 16 { say!(self, "ygl_ViewportIndex"); }
        else { say!(self, "ygl_Layer"); }
    }

    fn fields(self, op: u32) -> u32 {
        let s = self.src();
        let mut at = 0;
        for i in 1..s.end() {
            if self.value(i, BIND) == FRAGMENT {
                let t = s.value_type(i);
                for k in 0..self.value(t, SIZE) {
                    self.field(op, at, i, k, self.leaf(t, k, false), self.value(i, FLAGS));
                    at += 1;
                }
            }
        }
        let options = s.at(0, 3);
        for part in 0..4 {
            if part % 2 == 1 && options & TWO_SIDE == 0 { continue; }
            let used = if part < 2 { uses!(self, FRAGMENT, "gl_Color") }
                else { uses!(self, FRAGMENT, "gl_SecondaryColor") };
            if used {
                let mode = if options & FLAT_COLOR != 0 { FLAT } else { 0 };
                self.field(op, at, 0, part, VEC4F, mode);
                at += 1;
            }
        }
        if uses!(self, FRAGMENT, "gl_TexCoord") {
            for part in 4..12 {
                self.field(op, at, 0, part, VEC4F, 0);
                at += 1;
            }
        }
        if uses!(self, FRAGMENT, "gl_FogFragCoord") {
            self.field(op, at, 0, 12, F32, 0);
            at += 1;
        }
        if self.has(GEOMETRY) {
            if uses!(self, FRAGMENT, "gl_PrimitiveID") {
                self.field(op, at, 0, 15, I32, FLAT);
                at += 1;
            }
            if uses!(self, GEOMETRY, "gl_ViewportIndex") {
                self.field(op, at, 0, 16, I32, FLAT);
                at += 1;
            }
            if uses!(self, GEOMETRY, "gl_Layer") {
                self.field(op, at, 0, 17, I32, FLAT);
                at += 1;
            }
        }
        at
    }

    fn lines(self, stage: u32, kind: u32) {
        let s = self.src();
        for i in 1..s.end() {
            if s.kind(i) == kind && s.owner(i) == stage {
                self.text(s.name(i));
                say!(self, "\n");
            }
        }
    }

    fn run_main(self, stage: u32) {
        self.lines(stage, INITIAL);
        say!(self, "    ");
        self.prefix(stage);
        say!(self, "main();\n");
    }

    fn position(self) {
        say!(self, "    out.position = vec4f(clip.x, clip.y * uniforms.clipControl.x,",
            " clip.z * uniforms.clipControl.y + clip.w * uniforms.clipControl.z, clip.w);\n");
    }

    fn interface(self) {
        let begin = self.pos();
        say!(self, "struct VertexOut {\n    @builtin(position) @invariant position: vec4f,");
        self.fields(STRUCTURE);
        say!(self, "\n};");
        self.span(INTERFACE, begin);
    }
}

impl Job {
    fn control(self) {
        let start = self.pos();
        say!(self, "\nstruct TessRecord {\n    kind: vec4u,\n",
            "    f0: vec4f,\n    f1: vec4f,\n}\n\n",
            "fn tessRecord(kind: vec4u, outer: vec4f, inner: vec4f) -> TessRecord {\n",
            "    if (kind.x == 0u) {\n",
            "        return TessRecord(kind, vec4f(outer.xy, 0.0, 0.0), vec4f(0.0));\n",
            "    }\n    if (kind.x == 1u) {\n",
            "        return TessRecord(kind, vec4f(outer.xyz, inner.x), vec4f(0.0));\n",
            "    }\n    return TessRecord(kind, outer, vec4f(inner.xy, 0.0, 0.0));\n}\n\n",
            "struct TcParams { patches: u32, perInstance: u32, points: u32, pad: u32, }\n",
            "@group(1) @binding(0) var<storage, read> tcIn: array<vec4u>;\n",
            "@group(1) @binding(1) var<storage, read_write> tcPoints: array<vec4u>;\n",
            "@group(1) @binding(2) var<storage, read_write> tcConstants: array<vec4u>;\n",
            "@group(1) @binding(3) var<storage, read_write> tcPatches: array<TessRecord>;\n",
            "@group(1) @binding(4) var<uniform> tcParams: TcParams;");
        self.span(TC_DECL, start);
        let begin = self.pos();
        say!(self, "@compute @workgroup_size(");
        self.number(self.read(VERTICES));
        say!(self, ")\nfn controlMain(@builtin(workgroup_id) tcGroup: vec3u,\n",
            "    @builtin(local_invocation_index) tcInvocation: u32) {\n",
            "    let tcPatch = tcGroup.x + tcGroup.y * 65535u;\n",
            "    if (tcPatch >= tcParams.patches) { return; }\n",
            "    let tcCount = min(tcParams.points, 32u);\n",
            "    for (var tcJ = 0u; tcJ < tcCount; tcJ++) {\n",
            "        let tcFrom = (tcPatch * tcParams.points + tcJ) * ");
        self.number(self.read(VS_REG));
        say!(self, "u;\n");
        let before = self.pos();
        self.loads(CONTROL, 0);
        if self.pos() == before { say!(self, "\n"); }
        say!(self, "    }\n");
        if uses!(self, CONTROL, "gl_PatchVerticesIn") {
            say!(self, "    cgl_PatchVerticesIn = i32(tcParams.points);\n");
        }
        if uses!(self, CONTROL, "gl_PrimitiveID") {
            say!(self, "    cgl_PrimitiveID = i32(tcPatch % max(1u, tcParams.perInstance));\n");
        }
        if uses!(self, CONTROL, "gl_InvocationID") {
            say!(self, "    cgl_InvocationID = i32(tcInvocation);\n");
        }
        self.run_main(CONTROL);
        say!(self, "    workgroupBarrier();\n    let tcPoint = (tcPatch * ");
        self.number(self.read(VERTICES));
        say!(self, "u + tcInvocation) * ");
        self.number(self.read(POINT_REG));
        say!(self, "u;\n");
        if uses!(self, CONTROL, "gl_out") {
            say!(self, "    tcPoints[tcPoint] = bitcast<vec4u>(",
                "cgl_out[tcInvocation].m_gl_Position);",
                "\n    tcPoints[tcPoint + 1u] = vec4u(bitcast<u32>(",
                "cgl_out[tcInvocation].m_gl_PointSize), 0u, 0u, 0u);\n");
        } else {
            say!(self, "    tcPoints[tcPoint] = vec4u(0u);\n",
                "    tcPoints[tcPoint + 1u] = vec4u(bitcast<u32>(1.0f), 0u, 0u, 0u);\n");
        }
        self.stores(CONTROL, EVALUATION);
        say!(self, "    if (tcInvocation == 0u) {\n        let tcAt = tcPatch * ");
        self.number(self.read(PATCH_REG));
        say!(self, "u;\n        let tcOuter = vec4f(");
        if uses!(self, CONTROL, "gl_TessLevelOuter") {
            say!(self, "cgl_TessLevelOuter[0], cgl_TessLevelOuter[1], ",
                "cgl_TessLevelOuter[2], cgl_TessLevelOuter[3]");
        } else { say!(self, "0.0f"); }
        say!(self, ");\n        let tcInner = vec4f(");
        if uses!(self, CONTROL, "gl_TessLevelInner") {
            say!(self, "cgl_TessLevelInner[0], cgl_TessLevelInner[1], 0.0f, 0.0f");
        } else { say!(self, "0.0f"); }
        say!(self, ");\n        tcConstants[tcAt] = bitcast<vec4u>(tcOuter);\n",
            "        tcConstants[tcAt + 1u] = bitcast<vec4u>(tcInner);\n");
        self.stores(CONTROL, PATCH_INPUT);
        say!(self, "        tcPatches[tcPatch] = tessRecord(vec4u(");
        self.number(self.read(DOMAIN));
        say!(self, "u, ");
        self.number(self.read(PARTITION));
        say!(self, "u, ");
        self.number(self.read(PRIMITIVE));
        say!(self, "u, 0u), tcOuter, tcInner);\n    }\n}");
        self.span(TC_ENTRY, begin);
    }

    fn evaluation(self) {
        let compute = self.has(GEOMETRY);
        let start = self.pos();
        for binding in 0..6 {
            if binding != 0 { say!(self, "\n"); }
            say!(self, "@group(");
            self.number(if compute { 1 } else { 2 });
            say!(self, ") @binding(");
            self.number(binding);
            match binding {
                0 => say!(self, ") var<storage, read> tePoints: array<vec4u>;"),
                1 => say!(self, ") var<storage, read> teConstants: array<vec4u>;"),
                2 => say!(self, ") var<storage, read> teUv: array<vec2f>;"),
                3 => say!(self, ") var<storage, read> teIndices: array<u32>;"),
                4 => say!(self, ") var<storage, read> teOffsets: array<vec2u>;"),
                _ => say!(self, ") var<uniform> teParams: array<vec4u, 2>;"),
            }
        }
        if compute {
            say!(self, "\n\n@group(1) @binding(6) var<storage, read_write> ",
                "teOut: array<vec4u>;\n",
                "@group(1) @binding(7) var<storage, read> teLimit: array<u32>;");
        }
        self.span(TE_DECL, start);
        let begin = self.pos();
        if compute {
            say!(self, "@compute @workgroup_size(64)\n",
                "fn evaluationCompute(@builtin(global_invocation_id) teId: vec3u) {\n",
                "    let teVertex = teId.x;\n    if (teVertex >= teLimit[0]) { return; }\n");
        } else {
            say!(self, "@vertex\nfn vertexMain(@builtin(vertex_index) teVertex: u32)",
                " -> VertexOut {\n");
        }
        say!(self, "    // The last patch whose indices start at or before this one: a patch\n",
            "    // that made none starts where the next one does.\n",
            "    var teLow = 0u;\n    var teHigh = max(teParams[0].x, 1u) - 1u;\n",
            "    loop {\n        if (teLow >= teHigh) { break; }\n",
            "        let teMid = (teLow + teHigh + 1u) / 2u;\n",
            "        if (teOffsets[teMid].y <= teVertex) { teLow = teMid; }\n",
            "        else { teHigh = teMid - 1u; }\n    }\n    let tePatch = teLow;\n",
            "    let teAt = teUv[teOffsets[tePatch].x + teIndices[teVertex]];\n",
            "    let tePerPatch = teParams[1].x;\n    let teCount = min(tePerPatch, 32u);\n",
            "    for (var teJ = 0u; teJ < teCount; teJ++) {\n",
            "        let teFrom = (tePatch * tePerPatch + teJ) * ");
        self.number(self.read(POINT_REG));
        say!(self, "u;\n");
        self.loads(EVALUATION, 0);
        say!(self, "    }\n");
        if uses!(self, EVALUATION, "gl_TessCoord") {
            say!(self, "    egl_TessCoord = vec3f(teAt.x, teAt.y, ");
            if self.read(DOMAIN) == 1 { say!(self, "1.0f - teAt.x - teAt.y"); }
            else { say!(self, "0.0f"); }
            say!(self, ");\n");
        }
        if uses!(self, EVALUATION, "gl_PatchVerticesIn") {
            say!(self, "    egl_PatchVerticesIn = i32(tePerPatch);\n");
        }
        if uses!(self, EVALUATION, "gl_PrimitiveID") {
            say!(self, "    egl_PrimitiveID = i32(tePatch % max(1u, teParams[0].y));\n");
        }
        say!(self, "    let teAtPatch = tePatch * ");
        self.number(self.read(PATCH_REG));
        say!(self, "u;\n");
        if uses!(self, EVALUATION, "gl_TessLevelOuter") {
            say!(self, "    let teOuter = bitcast<vec4f>(teConstants[teAtPatch]);\n");
            for k in 0..4 {
                say!(self, "    egl_TessLevelOuter");
                self.index(k);
                say!(self, " = teOuter");
                self.index(k);
                say!(self, ";\n");
            }
        }
        if uses!(self, EVALUATION, "gl_TessLevelInner") {
            say!(self, "    let teInner = bitcast<vec4f>(teConstants[teAtPatch + 1u]);\n");
            for k in 0..2 {
                say!(self, "    egl_TessLevelInner");
                self.index(k);
                say!(self, " = teInner");
                self.index(k);
                say!(self, ";\n");
            }
        }
        self.loads(PATCH_INPUT, 0);
        self.run_main(EVALUATION);
        if compute {
            self.vertex_result(EVALUATION);
        } else {
            say!(self, "    var out: VertexOut;\n    let clip = egl_Position;\n");
            self.position();
            self.fields(RETURN);
            say!(self, "    return out;\n");
        }
        say!(self, "}");
        self.span(TE_ENTRY, begin);
    }

    fn vertex_result(self, stage: u32) {
        if stage == VERTEX {
            say!(self, "    let base = id.x * ");
            self.number(self.read(VS_REG));
            say!(self, "u;\n    vsOut[base] = bitcast<vec4u>(vgl_Position);\n",
                "    vsOut[base + 1u] = vec4u(bitcast<u32>(");
        } else {
            say!(self, "    let teBase = teVertex * ");
            self.number(self.read(GS_REG));
            say!(self, "u;\n    teOut[teBase] = bitcast<vec4u>(egl_Position);\n",
                "    teOut[teBase + 1u] = vec4u(bitcast<u32>(");
        }
        if uses!(self, stage, "gl_PointSize") {
            self.prefix(stage);
            say!(self, "gl_PointSize");
        } else { say!(self, "1.0f"); }
        say!(self, "), 0u, 0u, 0u);\n");
        self.stores(stage, if stage == VERTEX { self.kept() } else { GEOMETRY });
    }

    fn geometry(self) {
        let begin = self.pos();
        let most = self.read(MAX_VERTICES).max(1);
        let vertices = self.read(GS_IN);
        let runs = self.read(INVOCATIONS);
        say!(self, "struct GsParams { invocations: u32, prims: u32, pad0: u32, pad1: u32, }\n",
            "@group(1) @binding(0) var<storage, read> gsIn: array<vec4u>;\n",
            "@group(1) @binding(1) var<storage, read_write> gsVertices: array<vec4u>;\n",
            "@group(1) @binding(2) var<storage, read_write> gsStarts: array<u32>;\n",
            "@group(1) @binding(3) var<storage, read_write> gsCounts: array<vec4u>;\n",
            "@group(1) @binding(4) var<uniform> gsParams: GsParams;\n",
            "var<private> gsInvocation: u32;\nvar<private> gsEmitted: u32;\n",
            "var<private> gsMade: u32;\nvar<private> gsStrip: u32;\n",
            "fn yemit() {\n    if (gsEmitted >= ");
        self.number(most);
        say!(self, "u) { return; }\n    let at = gsInvocation * ");
        self.number(most);
        say!(self, "u + gsEmitted;\n    gsVertices[at * ");
        self.number(self.read(GS_WRITES));
        say!(self, "u] = bitcast<vec4u>(ygl_Position);\n");
        self.fields(EMIT);
        self.stores(GEOMETRY, CAPTURE);
        say!(self, "    gsStarts[at] = select(0u, 1u, gsStrip == 0u);\n",
            "    gsEmitted += 1u;\n    gsStrip += 1u;\n    if (gsStrip >= ");
        self.number(self.read(GS_OUT));
        say!(self, "u) { gsMade += 1u; }\n}\nfn ycut() {\n    gsStrip = 0u;\n}");
        if self.has(EVALUATION) {
            say!(self, "\n\n@group(1) @binding(5) var<storage, read> gsLimit: array<u32>;");
        }
        self.span(GS_DECL, begin);
        let start = self.pos();
        say!(self, "@compute @workgroup_size(64)\n",
            "fn geometryMain(@builtin(global_invocation_id) id: vec3u) {\n",
            "    if (id.x >= gsParams.invocations) { return; }\n",
            "    gsInvocation = id.x;\n    let primitive = id.x / ");
        self.number(runs);
        say!(self, "u;\n");
        if self.has(EVALUATION) {
            say!(self, "    if ((primitive + 1u) * ");
            self.number(vertices);
            say!(self, "u > gsLimit[0]) {\n        gsCounts[id.x * 2u] = vec4u(0u);\n",
                "        gsCounts[id.x * 2u + 1u] = vec4u(0u);\n        return;\n    }\n");
        }
        if uses!(self, GEOMETRY, "gl_PrimitiveIDIn") {
            say!(self, "    ygl_PrimitiveIDIn = i32(primitive % max(1u, gsParams.prims));\n");
        }
        if uses!(self, GEOMETRY, "gl_InvocationID") {
            say!(self, "    ygl_InvocationID = i32(id.x % ");
            self.number(runs);
            say!(self, "u);\n");
        }
        for j in 0..vertices {
            say!(self, "    let in");
            self.number(j);
            say!(self, " = (primitive * ");
            self.number(vertices);
            say!(self, "u + ");
            self.number(j);
            say!(self, "u) * ");
            self.number(self.read(GS_REG));
            say!(self, "u;\n");
            self.loads(GEOMETRY, j);
        }
        self.run_main(GEOMETRY);
        say!(self, "    gsCounts[id.x * 2u] = vec4u(gsMade, 0u, 0u, 0u);\n",
            "    gsCounts[id.x * 2u + 1u] = vec4u(gsEmitted, 0u, 0u, 0u);\n}");
        self.span(GS_ENTRY, start);
        let draw = self.pos();
        say!(self, "@group(2) @binding(0) var<storage, read> gsVertices: array<vec4u>;\n\n",
            "@vertex\nfn vertexMain(@builtin(vertex_index) gsVertex: u32) -> VertexOut {\n",
            "    let base = gsVertex * ");
        self.number(self.read(GS_WRITES));
        say!(self, "u;\n    var out: VertexOut;\n",
            "    let clip = bitcast<vec4f>(gsVertices[base]);\n");
        self.position();
        self.fields(READ);
        if self.read(FIELD_COUNT) == 0 { say!(self, "\n"); }
        self.fields(ROUTE);
        say!(self, "    return out;\n}");
        self.span(DRAW, draw);
    }

    fn compute(self) {
        let begin = self.pos();
        say!(self, "@compute @workgroup_size(");
        self.number(self.read(LOCAL_X));
        say!(self, ", ");
        self.number(self.read(LOCAL_Y));
        say!(self, ", ");
        self.number(self.read(LOCAL_Z));
        say!(self, ")\nfn computeMain(");
        let start = self.pos();
        for phase in 0..2 {
            macro_rules! builtin {
                ($name:literal, $kind:literal, $ty:literal) => {
                    if uses!(self, COMPUTE, $name) {
                        if phase == 0 {
                            if self.pos() != start { say!(self, ", "); }
                            say!(self, "@builtin(", $kind, ") ", $name, "In: ", $ty);
                        } else {
                            say!(self, "    c", $name, " = ", $name, "In;\n");
                        }
                    }
                };
            }
            builtin!("gl_GlobalInvocationID", "global_invocation_id", "vec3u");
            builtin!("gl_LocalInvocationID", "local_invocation_id", "vec3u");
            builtin!("gl_WorkGroupID", "workgroup_id", "vec3u");
            builtin!("gl_NumWorkGroups", "num_workgroups", "vec3u");
            builtin!("gl_LocalInvocationIndex", "local_invocation_index", "u32");
            if phase == 0 { say!(self, ") {\n"); }
        }
        self.lines(COMPUTE, PROLOGUE);
        self.run_main(COMPUTE);
        say!(self, "}");
        self.span(CS_ENTRY, begin);
    }
}

const UNORM: u32 = 4;
const SNORM: u32 = 5;
const BGRA: u32 = 6;
const TENS: u32 = 7;
const SMALL: u32 = 8;

impl Input {
    // Pack the decoder kind, component width and count in a scalar.
    fn format(self, i: u32) -> u32 {
        let id = self.ty(i);
        if is!(self, id, "unorm8x4-bgra") { return BGRA | (8 << 8) | (4 << 16); }
        if is!(self, id, "unorm10-10-10-2") { return TENS | (8 << 8) | (4 << 16); }
        if is!(self, id, "rg11b10ufloat") { return SMALL | (8 << 8) | (4 << 16); }
        if self.len(id) > 9 { return 0; }
        let head = self.part(id, 0);
        let short = head & 0xffff_ffff;
        let long = head & 0xff_ffff_ffff;
        let kind = if short == const { pack("uint", 0) } { UINT }
            else if short == const { pack("sint", 0) } { INT }
            else if long == const { pack("float", 0) } { FLOAT }
            else if long == const { pack("unorm", 0) } { UNORM }
            else if long == const { pack("snorm", 0) } { SNORM }
            else { return 0; };
        let start = if kind == INT || kind == UINT { 4 } else { 5 };
        let digits = self.part(id, start);
        let bits = if digits as u8 == b'8' { 8 }
            else if digits & 65535 == const { pack("16", 0) } { 16 }
            else if digits & 65535 == const { pack("32", 0) } { 32 }
            else { return 0; };
        let end = start + if bits == 8 { 1 } else { 2 };
        let tail = self.part(id, end);
        let n = if self.len(id) == end { 1 }
            else if self.len(id) == end + 2 && tail as u8 == b'x' {
                ((tail >> 8) as u32).wrapping_sub(48)
            } else { 0 };
        if !(1..=4).contains(&n) { return 0; }
        kind | (bits << 8) | (n << 16)
    }
}

impl Job {
    fn address(self, i: u32) {
        say!(self, "vsAt");
        self.number(self.src().owner(i));
        say!(self, " + ");
        self.number(self.src().at(i, 6));
        say!(self, "u");
    }

    fn extract(self, i: u32, at: u32, bits: u32, signed: bool) {
        if bits < 32 { say!(self, "extractBits("); }
        if signed { say!(self, "bitcast<i32>("); }
        say!(self, "vsWord");
        self.number(self.src().owner(i));
        say!(self, "(");
        self.address(i);
        say!(self, " + ");
        self.number(at / 32 * 4);
        say!(self, "u)");
        if signed { say!(self, ")"); }
        if bits < 32 {
            say!(self, ", ");
            self.number(at % 32);
            say!(self, "u, ");
            self.number(bits);
            say!(self, "u)");
        }
    }

    fn small(self, i: u32, at: u32, m: u32) {
        say!(self, "select(select(((");
        self.extract(i, at + m, 5, false);
        say!(self, " + 112u) << 23u) | ");
        for k in 0..2 {
            if k != 0 { say!(self, ", 0x7f800000u | "); }
            say!(self, "(");
            self.extract(i, at, m, false);
            say!(self, " << ");
            self.number(23 - m);
            say!(self, "u)");
        }
        say!(self, ", ");
        self.extract(i, at + m, 5, false);
        say!(self, " == 31u), bitcast<u32>(f32(");
        self.extract(i, at, m, false);
        if m == 6 { say!(self, ") * 9.5367431640625e-7), "); }
        else { say!(self, ") * 0.0000019073486328125), "); }
        self.extract(i, at + m, 5, false);
        say!(self, " == 0u)");
    }

    // Same split reciprocal as vertexFetch. Preserve the decimal spelling of both terms.
    fn normalized(self, i: u32, at: u32, bits: u32, signed: bool) {
        let n = bits - signed as u32;
        say!(self, "bitcast<u32>(");
        if signed { say!(self, "max("); }
        say!(self, "fma(f32(");
        self.extract(i, at, bits, signed);
        match n {
            2 => say!(self, "), 0.33333325386047363, f32("),
            7 => say!(self, "), 0.007874011993408203, f32("),
            8 => say!(self, "), 0.0039215087890625, f32("),
            10 => say!(self, "), 0.0009775161743164062, f32("),
            15 => say!(self, "), 0.000030517578125, f32("),
            16 => say!(self, "), 0.0000152587890625, f32("),
            _ => say!(self, "), 0, f32("),
        }
        self.extract(i, at, bits, signed);
        match n {
            2 => say!(self, ") * 7.947286206899662e-8)"),
            7 => say!(self, ") * 3.75462327895093e-9)"),
            8 => say!(self, ") * 5.983839201917363e-8)"),
            10 => say!(self, ") * 9.322329574956711e-10)"),
            15 => say!(self, ") * 9.31350996324909e-10)"),
            16 => say!(self, ") * 2.3283419636754843e-10)"),
            31 => say!(self, ") * 4.656612873077393e-10)"),
            _ => say!(self, ") * 2.3283064365386963e-10)"),
        }
        if signed { say!(self, ", -1.0)"); }
        say!(self, ")");
    }

    fn fetch(self, i: u32) {
        let s = self.src();
        let fmt = s.format(i);
        let kind = fmt & 255;
        let bits = (fmt >> 8) & 255;
        let count = fmt >> 16;
        let scalar = s.at(i, 4);
        say!(self, "    if (");
        self.address(i);
        say!(self, " + ");
        self.number(count * bits / 8);
        say!(self, "u <= arrayLength(&vsSlot");
        self.number(s.owner(i));
        say!(self, ") * 4u) {\n        vertex.");
        self.text(s.name(i));
        say!(self, " = ");
        if scalar == FLOAT { say!(self, "bitcast<vec4f>("); }
        if scalar == INT { say!(self, "bitcast<vec4i>("); }
        say!(self, "vec4<u32>(");
        for c in 0..4 {
            if c != 0 { say!(self, ", "); }
            let at = if kind == BGRA && c < 3 { (2 - c) * 8 } else { c * bits };
            if c >= count || (kind == SMALL && c == 3) {
                if c != 3 { say!(self, "0u"); }
                else if kind == UINT || kind == INT { say!(self, "1u"); }
                else { say!(self, "0x3f800000u"); }
            } else if kind == SMALL {
                self.small(i, c * 11, if c == 2 { 5 } else { 6 });
            } else if kind == TENS {
                self.normalized(i, c * 10, if c == 3 { 2 } else { 10 }, false);
            } else if kind >= UNORM {
                self.normalized(i, at, bits, kind == SNORM);
            } else if kind == FLOAT && bits == 16 {
                say!(self, "bitcast<u32>(unpack2x16float(");
                self.extract(i, at, bits, false);
                say!(self, ").x)");
            } else if kind == INT {
                say!(self, "bitcast<u32>(");
                self.extract(i, at, bits, true);
                say!(self, ")");
            } else {
                self.extract(i, at, bits, false);
            }
        }
        say!(self, ")");
        if scalar != UINT { say!(self, ")"); }
        self.swizzle(s.at(i, 5));
        say!(self, ";\n    }\n");
    }

    fn vertex(self) {
        let s = self.src();
        let begin = self.pos();
        let mut slots = 0;
        for i in 1..s.end() {
            if s.kind(i) == ATTRIBUTE {
                slots = slots.max(s.owner(i) + 1);
            }
        }
        say!(self, "struct VsParams { count: u32, perInstance: u32, indexBytes: u32,",
            " indexOffset: u32,\n    first: u32, baseVertex: i32, pad0: u32, pad1: u32,\n",
            "    slots: array<vec4u, ");
        self.number(slots.max(1));
        say!(self, ">, }\n@group(1) @binding(0) var<storage, read> vsIndices: array<u32>;\n",
            "@group(1) @binding(1) var<storage, read_write> vsOut: array<vec4u>;\n",
            "@group(1) @binding(2) var<uniform> vsParams: VsParams;\n");
        for k in 0..slots.max(1) {
            say!(self, "@group(1) @binding(");
            self.number(3 + k);
            say!(self, ") var<storage, read> vsSlot");
            self.number(k);
            say!(self, ": array<u32>;\n");
        }
        for k in 0..slots.max(1) {
            say!(self, "fn vsWord");
            self.number(k);
            say!(self, "(at: u32) -> u32 {\n    let w = at >> 2u;\n",
                "    let n = arrayLength(&vsSlot");
            self.number(k);
            say!(self, ");\n    if (w >= n) { return 0u; }\n",
                "    let s = (at & 3u) * 8u;\n    let lo = vsSlot");
            self.number(k);
            say!(self, "[w];\n    if (s == 0u) { return lo; }\n    let hi = select(0u, vsSlot");
            self.number(k);
            say!(self, "[min(w + 1u, n - 1u)], w + 1u < n);\n",
                "    return (lo >> s) | (hi << (32u - s));\n}\n");
        }
        say!(self, "fn vsIndex(i: u32) -> u32 {\n",
            "    let at = vsParams.indexOffset + i * vsParams.indexBytes;\n",
            "    if ((at >> 2u) >= arrayLength(&vsIndices)) { return 0u; }\n",
            "    let word = vsIndices[at >> 2u];\n",
            "    if (vsParams.indexBytes == 2u) { ",
            "return extractBits(word, (at & 2u) * 8u, 16u); }",
            "\n    return word;\n}");
        self.span(VS_DECL, begin);
        let start = self.pos();
        say!(self, "@compute @workgroup_size(64)\n",
            "fn vertexCompute(@builtin(global_invocation_id) id: vec3u) {\n",
            "    if (id.x >= vsParams.count) { return; }\n",
            "    let instanceIndex = id.x / max(1u, vsParams.perInstance);\n",
            "    let point = id.x % max(1u, vsParams.perInstance);\n",
            "    var vertexIndex = vsParams.first + point;\n",
            "    if (vsParams.indexBytes != 0u) {\n",
            "        vertexIndex = bitcast<u32>(bitcast<i32>(vsIndex(vsParams.first + point))",
            " + vsParams.baseVertex);\n    }\n");
        if slots != 0 {
            say!(self, "    var vertex: VertexIn;\n");
            let mut used = 0u32;
            for i in 1..s.end() {
                if s.kind(i) != ATTRIBUTE { continue; }
                let k = s.owner(i);
                if used & (1 << k) != 0 { continue; }
                used |= 1 << k;
                say!(self, "    let vsAt");
                self.number(k);
                say!(self, " = vsParams.slots");
                self.index(k);
                say!(self, ".x + select(vertexIndex, instanceIndex, vsParams.slots");
                self.index(k);
                say!(self, ".z != 0u) * vsParams.slots");
                self.index(k);
                say!(self, ".y;\n");
            }
            for i in 1..s.end() {
                if s.kind(i) == ATTRIBUTE { self.fetch(i); }
            }
        }
        self.lines(VERTEX, PROLOGUE);
        if uses!(self, VERTEX, "gl_VertexID") {
            say!(self, "    vgl_VertexID = i32(vertexIndex) + vu.id_bias.x;\n");
        }
        if uses!(self, VERTEX, "gl_BaseVertex") {
            say!(self, "    vgl_BaseVertex = vu.id_bias.y;\n");
        }
        if uses!(self, VERTEX, "gl_BaseInstance") {
            say!(self, "    vgl_BaseInstance = vu.id_bias.z;\n");
        }
        if uses!(self, VERTEX, "gl_DrawID") {
            say!(self, "    vgl_DrawID = vu.id_bias.w;\n");
        }
        if uses!(self, VERTEX, "gl_InstanceID") {
            say!(self, "    vgl_InstanceID = i32(instanceIndex);\n");
        }
        self.run_main(VERTEX);
        self.vertex_result(VERTEX);
        say!(self, "}");
        self.span(VS_ENTRY, start);
    }
}

impl Job {
    fn build(self, input: u64, output: u64) -> i32 {
        self.put(SRC, input as u32);
        self.put(SRC + 1, (input >> 32) as u32);
        self.put(DST, output as u32);
        self.put(DST + 1, (output >> 32) as u32);
        self.sizes();
        self.put(CURSOR, HEADER * 4);
        self.link();
        if self.pos() > HEADER * 4 {
            for k in 0..HEADER { self.put(k, 0); }
            self.span(LOG, HEADER * 4);
        } else {
            if !self.counts() {
                return LIMIT as i32;
            }
            self.put(OK, 1);
            self.put(CURSOR, 4 * (HEADER + self.read(LINKS) * LINK));
            self.records();
            let capture = self.src().at(0, 3) & FEEDBACK != 0;
            if self.has(VERTEX) && (self.kept() != CAPTURE || capture) {
                self.vertex();
            }
            if self.has(CONTROL) { self.control(); }
            if self.has(EVALUATION) { self.evaluation(); }
            if self.has(GEOMETRY) { self.geometry(); }
            if self.has(GEOMETRY) || self.has(EVALUATION) { self.interface(); }
            if self.has(COMPUTE) { self.compute(); }
            if !self.assemble() { return BAD_UNIT as i32; }
        }
        let bytes = self.pos();
        if bytes > i32::MAX as u32 {
            return LIMIT as i32;
        }
        self.put(TOTAL, bytes);
        for k in 0..HEADER {
            self.result(k, self.read(k));
        }
        bytes as i32
    }

    fn pass(self, input: u64, output: u64, room: u32) -> i32 {
        let answer = self.build(input, output);
        unsafe { write_bytes(self.0 as *mut u8, 0, room as usize) };
        answer
    }
}

/// Positive is the exact output capacity needed. A shader diagnostic is a complete answer.
#[no_mangle]
pub extern "C" fn stages(
    in_lo: u32, in_hi: u32, bytes: u32,
    work_lo: u32, work_hi: u32, room: u32,
    out_lo: u32, out_hi: u32, capacity: u32,
) -> i32 {
    let input = wide(in_lo, in_hi);
    let work = wide(work_lo, work_hi);
    let output = wide(out_lo, out_hi);
    if !fits(input, bytes) || !fits(work, room) || !fits(output, capacity)
        || !separate(input, bytes, work, room) || !separate(input, bytes, output, capacity)
        || !separate(work, room, output, capacity) {
        return BAD_SPAN as i32;
    }
    let s = Input(input as usize);
    if bytes < ROW * 4 || !s.valid(bytes) {
        return BAD_UNIT as i32;
    }
    let needed = work_bytes(s.end());
    if room < needed {
        return NEED_WORK as i32;
    }
    let job = Job(work as usize);
    for k in 0..needed / 4 {
        if job.read(k) != 0 { return DIRTY as i32; }
    }
    let n = job.pass(input, 0, needed);
    if n < 0 || capacity < n as u32 {
        return n;
    }
    job.pass(input, output, needed);
    0
}

// StageText supplies the common writer's sections. Only declarations emitted here and
// the entry are reused from the earlier, disjoint prefix of this result.
impl Job {
    fn append(self, key: u32) {
        let n = self.read(key + 1);
        let dst = self.pointer(DST);
        if dst != 0 && n > 0 {
            unsafe {
                core::ptr::copy_nonoverlapping((dst + self.read(key) as usize) as *const u8,
                    (dst + self.pos() as usize) as *mut u8, n as usize);
            }
        }
        self.put(CURSOR, self.pos().saturating_add(n));
    }

    fn separator(self, start: u32) {
        if self.pos() != start { say!(self, "\n\n"); }
    }

    // Keep block-name choices in instructions even if the optimiser merges identical tails.
    #[inline(never)]
    fn block<const NAME_BITS: u64>(self, length: u32) {
        self.chunk(NAME_BITS, length);
    }

    fn module(self, stage: u32, decl: u32, entry: u32, code: u32) -> bool {
        let body = self.read(BODIES + stage);
        if body == 0 { return true; }
        if self.read(entry + 1) == 0 { return false; }
        let s = self.src();
        let start = self.pos();
        self.text(s.name(body));
        if decl != 0 {
            self.separator(start);
            self.append(decl);
        }
        if s.ty(body) != 0 {
            self.separator(start);
            self.text(s.ty(body));
            say!(self, "\n@group(0) @binding(");
            if stage == VERTEX || stage == EVALUATION { say!(self, "17"); }
            else if stage == COMPUTE { say!(self, "20"); }
            else { say!(self, "19"); }
            say!(self, ") var<uniform> ");
            self.prefix(stage);
            say!(self, "u: ");
            match stage {
                VERTEX => self.block::<{ pack("Vertex", 0) }>(6),
                CONTROL => self.block::<{ pack("Control", 0) }>(7),
                EVALUATION => {
                    self.block::<{ pack("Evaluati", 0) }>(8);
                    say!(self, "on");
                }
                GEOMETRY => self.block::<{ pack("Geometry", 0) }>(8),
                _ => self.block::<{ pack("Compute", 0) }>(7),
            }
            say!(self, "Block;");
        }
        if s.at(body, 4) != 0 {
            self.separator(start);
            self.text(s.at(body, 4));
        }
        if stage == GEOMETRY {
            if !uses!(self, GEOMETRY, "gl_Position") {
                self.separator(start);
                say!(self, "var<private> ygl_Position: vec4f;");
            }
            if !uses!(self, GEOMETRY, "gl_PrimitiveID") {
                self.separator(start);
                say!(self, "var<private> ygl_PrimitiveID: i32;");
            }
            if !uses!(self, GEOMETRY, "gl_PointSize") {
                let mut i = 1;
                while i < s.end() {
                    if s.kind(i) == CAPTURE && is!(s, s.name(i), "gl_PointSize") {
                        self.separator(start);
                        say!(self, "var<private> ygl_PointSize: f32;");
                        break;
                    }
                    i += 1;
                }
            }
        }
        self.separator(start);
        self.text(s.at(body, 5));
        say!(self, "\n\n");
        self.append(entry);
        self.span(code, start);
        true
    }

    fn assemble(self) -> bool {
        self.module(VERTEX, VS_DECL, VS_ENTRY, VS_CODE)
            && self.module(CONTROL, TC_DECL, TC_ENTRY, TC_CODE)
            && self.module(EVALUATION, TE_DECL, TE_ENTRY, TE_CODE)
            && self.module(GEOMETRY, GS_DECL, GS_ENTRY, GS_CODE)
            && self.module(COMPUTE, 0, CS_ENTRY, CS_CODE)
    }
}
