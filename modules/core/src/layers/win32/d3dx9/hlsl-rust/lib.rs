/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! HLSL to D3D9. All references inside a compilation are byte offsets in a cleared grant.

#![no_std]
#![allow(internal_features)]
#![feature(core_intrinsics)]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::ptr::{copy_nonoverlapping, read_unaligned, write_bytes, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

macro_rules! layout {
    ($($name:ident = $value:expr),* $(,)?) => {
        $(const $name: u32 = $value;)*
        mod exported {
            $(#[allow(non_snake_case)]
            #[no_mangle]
            pub extern "C" fn $name() -> u32 { super::$name })*
        }
    };
}

layout! {
    VERSION = 1, ADDRESS_BYTES = core::mem::size_of::<usize>() as u32,
    MAX_SOURCE = 65536, MAX_NAME = 1024, MAX_DEPTH = 64,
    BAD_SPAN = -1i32 as u32, NEED_INPUT = -2i32 as u32, NEED_WORK = -3i32 as u32,
    DIRTY = -4i32 as u32, LIMIT = -5i32 as u32, UNSUPPORTED = -6i32 as u32,
    DONE = 0,
    HEADER = 64, TOTAL = 0, OK = 4, MESSAGES = 8, LENGTH = 12, TOKENS = 16, COUNT = 20,
    SYMBOLS = 24, NAMES = 28, IR = 32, INSTRUCTIONS = 36, SHADER = 40, WORDS = 44,
    CTAB = 48, TABLE_BYTES = 52, TARGET = 56, ABI = 60,
    TOKEN = 32, KIND = 0, START = 4, SIZE = 8, LINE = 12, COLUMN = 16, SUFFIX = 20, VALUE = 24,
    EOF = 0, IDENT = 1, INT = 2, FLOAT = 3, PUNCT = 4, STRING = 5,
    SYMBOL = 48, NAME = 0, ROLE = 4, WIDTH = 8, ROWS = 12, CLASS = 16, TYPE = 20,
    USAGE = 24, INDEX = 28, CENTROID = 32, MASK = 36, FILE = 40, REGISTER = 44,
    GLOBAL = 1, PARAM = 2, INPUT = 3, LOCAL = 4, OUTPUT = 5, STATIC = 6,
    INSTRUCTION = 96, OP = 0, DEST = 4, WRITE = 8, FLAGS = 12, SOURCES = 16,
    OPERAND = 24, ORIGIN = 0, ID = 4, LANES = 8, MODIFIER = 12, SELECT = 16, OFFSET = 20,
    TEMP = 1, ATTRIBUTE = 2, UNIFORM = 3, SAMPLER = 4, DEF = 5, SPECIAL = 6, INT_DEF = 9,
}

// Zero is the absent reference. The reason for a failed walk is in STATUS.
macro_rules! need {
    ($v:expr) => {{
        let x = $v;
        if x == 0 { return 0; }
        x
    }};
}

fn wide(lo: u32, hi: u32) -> u64 {
    lo as u64 | (hi as u64) << 32
}

fn valid(a: u64, n: u32) -> bool {
    let end = (wasm::memory_size::<0>() as u64) << 16;
    (n == 0 || a != 0) && a as usize as u64 == a && a <= end && n as u64 <= end - a
}

fn apart(a: u64, n: u32, b: u64, m: u32) -> bool {
    n == 0 || m == 0 || a + n as u64 <= b || b + m as u64 <= a
}

fn byte(a: usize) -> u32 {
    unsafe { *(a as *const u8) as u32 }
}

fn digit(c: u32) -> bool {
    c >= 48 && c <= 57
}

fn letter(c: u32) -> bool {
    (c | 32) >= 97 && (c | 32) <= 122 || c == 95
}

fn part(c: u32) -> bool {
    letter(c) || digit(c)
}

fn lower(c: u32) -> u32 {
    if c >= 65 && c <= 90 { c + 32 } else { c }
}

// The strings are instruction immediates. No static base or library formatting.
const fn chunk(s: &[u8], mut i: usize) -> u64 {
    let mut x = 0;
    let mut shift = 0;
    while i < s.len() && shift < 64 {
        x |= (s[i] as u64) << shift;
        shift += 8;
        i += 1;
    }
    x
}

macro_rules! say {
    ($c:expr, $s:literal) => {{
        const S: &[u8] = $s.as_bytes();
        const _: () = assert!(S.len() <= 64);
        $c.append(const { chunk(S, 0) });
        if S.len() > 8 { $c.append(const { chunk(S, 8) }); }
        if S.len() > 16 { $c.append(const { chunk(S, 16) }); }
        if S.len() > 24 { $c.append(const { chunk(S, 24) }); }
        if S.len() > 32 { $c.append(const { chunk(S, 32) }); }
        if S.len() > 40 { $c.append(const { chunk(S, 40) }); }
        if S.len() > 48 { $c.append(const { chunk(S, 48) }); }
        if S.len() > 56 { $c.append(const { chunk(S, 56) }); }
    }};
}

macro_rules! is {
    ($c:expr, $t:expr, $s:literal) => {{
        const S: &[u8] = $s.as_bytes();
        const _: () = assert!(S.len() <= 16);
        $c.matches($t, S.len() as u32, const { chunk(S, 0) }, const { chunk(S, 8) })
    }};
}

const STATUS: u32 = 64;
const FREE: u32 = 68;
const END: u32 = 72;
const SRC: u32 = 76;
const LEN: u32 = 84;
const ENTRY: u32 = 88;
const ENTRY_LEN: u32 = 96;
const PROFILE: u32 = 100;
const PROFILE_LEN: u32 = 108;
const MODEL: u32 = 112;
const PACK: u32 = 116;
const CUR: u32 = 120;
const FUNCTION: u32 = 124;
const TOK: u32 = 128;
const NT: u32 = 132;
const SYM: u32 = 136;
const NS: u32 = 140;
const HEAD: u32 = 144;
const TAIL: u32 = 148;
const LOG: u32 = 152;
const PEN: u32 = 156;
const STOP: u32 = 160;
const DEFS: u32 = 164;
const ND: u32 = 168;
const NEXT_ID: u32 = 172;
const CODE: u32 = 176;
const CODE_END: u32 = 180;
const TABLE: u32 = 184;
const CLAMPED: u32 = 188;
const COUNT_IR: u32 = 192;
const RESULT: u32 = 196;
const TARGET_B: u32 = 200;
const STRUCTS: u32 = 204;
const RETURN_TYPE: u32 = 208;
const RETURN_LOCAL: u32 = 212;
const TEMPS: u32 = 216;
const ORDER: u32 = 220;
const READ_SEQ: u32 = 224;
const HELPERS: u32 = 228;
const FRAME: u32 = 232;
const PRAGMAS: u32 = 236;
const LOOP: u32 = 240;
const ROW: u32 = 92;
const DATA: u32 = 48;
const EXPLICIT: u32 = 52;
const DEFAULT: u32 = 56;
const REFERRED: u32 = 60;
const READ: u32 = 64;
const ELEMENTS: u32 = 68;
const SEM: u32 = 72;
const CONST: u32 = 76;
const OWNER: u32 = 80;
const PUBLIC: u32 = 84;
const RECORD: u32 = 88;
const OUT_PARAM: u32 = 7;

#[derive(Clone, Copy)]
struct Compiler(usize);

impl Compiler {
    fn ptr(self, p: u32) -> usize {
        self.0 + p as usize
    }

    fn get(self, p: u32) -> u32 {
        unsafe { read_unaligned(self.ptr(p) as *const u32) }
    }

    fn put(self, p: u32, x: u32) {
        unsafe { write_unaligned(self.ptr(p) as *mut u32, x) }
    }

    fn address(self, p: u32) -> usize {
        wide(self.get(p), self.get(p + 4)) as usize
    }

    fn fail(self, why: u32) -> u32 {
        self.put(STATUS, why);
        0
    }

    fn take(self, n: u32) -> u32 {
        let p = self.get(FREE);
        if p > self.get(END) || n > self.get(END) - p { return self.fail(LIMIT); }
        let size = (n + 3) & !3;
        if size > self.get(END) - p { return self.fail(LIMIT); }
        self.put(FREE, p + size);
        p
    }

    fn ch(self, at: u32) -> u32 {
        if at >= self.get(LEN) { 0 } else { byte(self.address(SRC) + at as usize) }
    }

    fn write(self, c: u32) {
        let p = self.get(PEN);
        if p >= self.get(STOP) {
            self.put(STATUS, LIMIT);
            return;
        }
        unsafe { *(self.ptr(p) as *mut u8) = c as u8; }
        self.put(PEN, p + 1);
    }

    #[inline(never)]
    fn append(self, mut x: u64) {
        while x != 0 {
            self.write(x as u32);
            x >>= 8;
        }
    }

    fn decimal(self, x: u32) {
        let mut d = 1;
        while d <= x / 10 { d *= 10; }
        while d != 0 {
            self.write(48 + x / d % 10);
            d /= 10;
        }
    }

    fn text(self, a: usize, n: u32) {
        for i in 0..n { self.write(byte(a + i as usize)); }
    }

    fn token_text(self, t: u32) {
        self.text(self.address(SRC) + self.get(t + START) as usize, self.get(t + SIZE));
    }

    fn quoted(self, t: u32) {
        self.write(39);
        self.token_text(t);
        self.write(39);
    }

    fn diagnostic(self, t: u32, code: u32, warning: bool) {
        if t != 0 {
            say!(self, "memory(");
            self.decimal(self.get(t + LINE));
            self.write(44);
            self.decimal(self.get(t + COLUMN));
            say!(self, "): ");
        }
        if warning { say!(self, "warning X"); } else { say!(self, "error X"); }
        self.decimal(code);
        say!(self, ": ");
    }

    fn rejected(self) -> u32 {
        self.write(10);
        if self.get(STATUS) != LIMIT { self.put(STATUS, DONE); }
        0
    }

    fn syntax(self, t: u32) -> u32 {
        self.diagnostic(t, 3000, false);
        if self.get(t) == EOF {
            say!(self, "syntax error: unexpected end of file");
        } else {
            say!(self, "syntax error: unexpected token ");
            self.quoted(t);
        }
        self.rejected()
    }

    fn target(self) {
        let m = self.get(MODEL);
        if self.pixel() { self.write(112); } else { self.write(118); }
        say!(self, "s_");
        self.write(48 + (m >> 8 & 255));
        self.write(95);
        if m & 255 == 1 && !self.one() {
            self.write(97 + self.get(TARGET_B));
        } else {
            self.write(48 + (m & 255));
        }
    }

    fn pixel(self) -> bool { self.get(MODEL) >> 16 == 0xffff }
    fn one(self) -> bool { self.get(MODEL) & 0xff00 == 0x100 }
    fn three(self) -> bool { self.get(MODEL) & 0xff00 == 0x300 }
    fn legacy(self) -> bool { self.pixel() && self.one() }
    fn fourth(self) -> bool { self.get(MODEL) == 0xffff0104 }

    fn profile(self) -> u32 {
        let p = self.address(PROFILE);
        let n = self.get(PROFILE_LEN);
        if n == 6 || n == 7 {
            let ps = lower(byte(p)) == 112;
            let vs = lower(byte(p)) == 118;
            let major = byte(p + 3).wrapping_sub(48);
            let ending = lower(byte(p + 5));
            let sw = n == 7 && ending == 115 && lower(byte(p + 6)) == 119;
            let mut minor = 255;
            if n == 6 && major == 1 {
                if vs && (ending == 48 || ending == 49) { minor = 1; }
                if ps && ending >= 49 && ending <= 52 { minor = ending - 48; }
            } else if major == 2 || major == 3 {
                if sw || n == 6 && ending == 48 { minor = 0; }
                if major == 2 && n == 6 && (ending == 97 || ending == 120 || ps && ending == 98) {
                    minor = 1;
                    self.put(TARGET_B, (ending == 98) as u32);
                }
            }
            if (ps || vs) && lower(byte(p + 1)) == 115 && byte(p + 2) == 95
                && byte(p + 4) == 95 && minor < 5
            {
                self.put(MODEL, 0xfffe0000 | (ps as u32) << 16 | major << 8 | minor);
                return 1;
            }
        }
        self.diagnostic(0, 3506, false);
        self.write(39);
        self.text(p, n);
        say!(self, "': invalid compiler target; this compiler targets vs_1_1, ");
        say!(self, "vs_2_0, vs_2_a, vs_3_0, ps_1_1 to ps_1_4, ps_2_0, ps_2_a, ");
        say!(self, "ps_2_b and ps_3_0");
        self.rejected()
    }

    fn matches(self, t: u32, n: u32, a: u64, b: u64) -> bool {
        if self.get(t + SIZE) != n { return false; }
        let start = self.get(t + START);
        for i in 0..n {
            let x = if i < 8 { a } else { b };
            if self.ch(start + i) != (x >> ((i & 7) * 8)) as u32 & 255 { return false; }
        }
        true
    }

    fn same(self, a: u32, b: u32) -> bool {
        let n = self.get(a + SIZE);
        if n != self.get(b + SIZE) { return false; }
        for i in 0..n {
            if self.ch(self.get(a + START) + i) != self.ch(self.get(b + START) + i) {
                return false;
            }
        }
        true
    }

    fn entry(self, t: u32) -> bool {
        let n = self.get(ENTRY_LEN);
        if n == 0 { return is!(self, t, "main"); }
        if self.get(t + SIZE) != n { return false; }
        for i in 0..n {
            if self.ch(self.get(t + START) + i) != byte(self.address(ENTRY) + i as usize) {
                return false;
            }
        }
        true
    }


    fn number(self, t: u32, at: u32) -> u32 {
        let mut i = at;
        let mut x = 0.0f64;
        let mut float = false;
        let mut hex = false;
        if self.ch(i) == 48 && lower(self.ch(i + 1)) == 120 {
            i += 2;
            while i < at + 20 {
                let c = lower(self.ch(i));
                let d = if digit(c) { c - 48 } else if c >= 97 && c <= 102 {
                    c - 87
                } else {
                    break;
                };
                x = x * 16.0 + d as f64;
                i += 1;
            }
            hex = i > at + 2;
            if !hex { i = at; }
            if i - at > 15 { return self.fail(UNSUPPORTED); }
        }
        if !hex {
            let mut scale = 0i32;
            while digit(self.ch(i)) || !float && self.ch(i) == 46 {
                if self.ch(i) == 46 {
                    float = true;
                } else {
                    x = x * 10.0 + (self.ch(i) - 48) as f64;
                    if float { scale -= 1; }
                }
                i += 1;
            }
            if lower(self.ch(i)) == 101 {
                let neg = self.ch(i + 1) == 45;
                let start = i + 1 + (neg || self.ch(i + 1) == 43) as u32;
                if digit(self.ch(start)) {
                    float = true;
                    i = start;
                    let mut e = 0;
                    while digit(self.ch(i)) {
                        e = e * 10 + (self.ch(i) - 48) as i32;
                        if e > 1000 { return self.fail(UNSUPPORTED); }
                        i += 1;
                    }
                    scale += if neg { -e } else { e };
                }
            }
            // One rounded operation on exactly representable decimal integers.
            if x > 9007199254740991.0 || scale.abs() > 22 { return self.fail(UNSUPPORTED); }
            let mut power = 1.0;
            for _ in 0..scale.abs() { power *= 10.0; }
            if scale < 0 { x /= power; } else { x *= power; }
        }
        let mut suffix = lower(self.ch(i));
        let next = lower(self.ch(i + 1));
        if !hex && (suffix == 117 && next == 108 || suffix == 108 && next == 117)
            && !part(self.ch(i + 2))
        {
            i += 2;
            suffix = 117;
        } else if (suffix == 117 || suffix == 108 || !hex && (suffix == 102 || suffix == 104))
            && (hex || !part(self.ch(i + 1)))
        {
            i += 1;
            float |= suffix == 102 || suffix == 104;
        } else {
            suffix = 0;
        }
        if part(self.ch(i)) {
            self.diagnostic(t, 3000, false);
            say!(self, "syntax error: malformed number '");
            self.text(self.address(SRC) + at as usize, i - at + 1);
            self.write(39);
            return self.rejected();
        }
        self.put(t, if float { FLOAT } else { INT });
        self.put(t + SUFFIX, suffix);
        unsafe { write_unaligned(self.ptr(t + VALUE) as *mut f64, x); }
        i
    }

    fn spaces(self, mut i: u32) -> u32 {
        while matches!(self.ch(i), 9 | 11 | 12 | 32) { i += 1; }
        i
    }

    fn directive_word(self, t: u32, at: u32) -> u32 {
        let start = self.spaces(at);
        let mut i = start;
        while part(self.ch(i)) { i += 1; }
        self.put(t + START, start);
        self.put(t + SIZE, i - start);
        self.spaces(i)
    }

    fn pragma(self, t: u32, at: u32) -> u32 {
        let i = self.directive_word(t, at + 1);
        if !is!(self, t, "pragma") { return self.fail(UNSUPPORTED); }
        let i = self.directive_word(t, i);
        if !is!(self, t, "pack_matrix") || self.ch(i) != 40 {
            return self.fail(UNSUPPORTED);
        }
        let i = self.directive_word(t, i + 1);
        let row = is!(self, t, "row_major");
        if !row && !is!(self, t, "column_major") || self.ch(i) != 41 {
            return self.fail(UNSUPPORTED);
        }
        let end = self.spaces(i + 1);
        if end != self.get(LEN) && !matches!(self.ch(end), 10 | 13) {
            return self.fail(UNSUPPORTED);
        }
        let record = need!(self.take(12));
        self.put(record, t);
        self.put(record + 4, row as u32);
        self.put(record + 8, self.get(PRAGMAS));
        self.put(PRAGMAS, record);
        self.put(t + SIZE, 0);
        end
    }

    fn packing(self) -> bool {
        let mut p = self.get(PRAGMAS);
        while p != 0 {
            if self.get(p) <= self.current() { return self.get(p + 4) != 0; }
            p = self.get(p + 8);
        }
        self.get(PACK) != 0
    }

    fn lex(self) -> u32 {
        let mut i = 0;
        let mut line = 1;
        let mut col = 1;
        let n = self.get(LEN);
        let tokens = need!(self.take((n + 2) * TOKEN));
        self.put(TOK, tokens);
        self.put(CUR, tokens);
        loop {
            let c = self.ch(i);
            let d = self.ch(i + 1);
            if c == 10 || c == 13 {
                line += 1;
                col = 1;
                i += 1 + (c == 13 && d == 10) as u32;
                continue;
            }
            if c == 32 || c >= 9 && c <= 12 {
                col += 1;
                i += 1;
                continue;
            }
            if c == 47 && d == 47 {
                while i < n && self.ch(i) != 10 { i += 1; }
                continue;
            }
            if c == 47 && d == 42 {
                col += 1;
                i += 2;
                while i < n {
                    if self.ch(i) == 42 && self.ch(i + 1) == 47 {
                        i += 2;
                        break;
                    }
                    if self.ch(i) == 10 {
                        line += 1;
                        col = 1;
                    }
                    i += 1;
                }
                continue;
            }
            let t = tokens + self.get(NT) * TOKEN;
            if c == 35 && (t == tokens || self.get(t - TOKEN + LINE) < line) {
                let end = need!(self.pragma(t, i));
                col += end - i;
                i = end;
                continue;
            }
            self.put(t + LINE, line);
            self.put(t + COLUMN, col);
            self.put(t + START, i);
            if i == n {
                self.put(NT, self.get(NT) + 1);
                return 1;
            }
            let start = i;
            if letter(c) {
                i += 1;
                while part(self.ch(i)) { i += 1; }
                self.put(t, IDENT);
            } else if digit(c) || c == 46 && digit(d) {
                i = need!(self.number(t, i));
            } else if c == 34 {
                i += 1;
                while i < n && self.ch(i) != 34 && self.ch(i) != 10 && self.ch(i) != 13 {
                    if self.ch(i) == 92 { return self.fail(UNSUPPORTED); }
                    i += 1;
                }
                if self.ch(i) != 34 {
                    self.diagnostic(t, 3000, false);
                    say!(self, "syntax error: unterminated string");
                    return self.rejected();
                }
                self.put(t, STRING);
                self.put(t + START, start + 1);
                i += 1;
            } else if c == 35 || c == 92 {
                return self.fail(UNSUPPORTED);
            } else if matches!(c, 33 | 37 | 38 | 40..=47 | 58..=63 | 91 | 93 | 94 | 123..=126) {
                let e = self.ch(i + 2);
                i += if (c == 60 || c == 62) && c == d && e == 61
                    || c == 46 && d == 46 && e == 46 { 3 }
                else if c == d && matches!(c, 38 | 43 | 45 | 58 | 60..=62 | 124)
                    || c == 45 && d == 62
                    || d == 61
                        && matches!(c, 33 | 37 | 38 | 42 | 43 | 45 | 47 | 60..=62 | 94 | 124)
                { 2 } else { 1 };
                self.put(t, PUNCT);
            } else {
                self.diagnostic(t, 3000, false);
                say!(self, "syntax error: unexpected character '");
                self.write(c);
                self.write(39);
                return self.rejected();
            }
            self.put(t + SIZE, i - start - 2 * (c == 34) as u32);
            if is!(self, t, "asm") { return self.fail(UNSUPPORTED); }
            self.put(NT, self.get(NT) + 1);
            col += i - start;
        }
    }

    fn current(self) -> u32 { self.get(CUR) }

    fn advance(self) -> u32 {
        let t = self.current();
        if self.get(t) != EOF { self.put(CUR, t + TOKEN); }
        t
    }

    fn punctuation(self, t: u32) -> u32 {
        if self.get(t) == PUNCT && self.get(t + SIZE) == 1 {
            self.ch(self.get(t + START))
        } else { 0 }
    }

    fn eat(self, c: u8) -> bool {
        if self.punctuation(self.current()) != c as u32 { return false; }
        self.advance();
        true
    }

    fn expect(self, c: u8) -> u32 {
        if self.eat(c) { 1 } else { self.syntax(self.current()) }
    }

    fn ident(self) -> u32 {
        let t = self.current();
        if self.get(t) != IDENT { self.syntax(t) } else { self.advance() }
    }

    fn index(self, t: u32, mut j: u32) -> u32 {
        let mut x = 0;
        while j < self.get(t + SIZE) {
            let c = self.ch(self.get(t + START) + j);
            if !digit(c) || x > 6553 { return u32::MAX; }
            x = x * 10 + c - 48;
            j += 1;
        }
        x
    }

    fn matching(self, t: u32, mut n: u32, word: u64, tail: u64) -> bool {
        if n > 16 { return false; }
        while n > 0 {
            n -= 1;
            let x = if n < 8 { word } else { tail };
            if lower(self.ch(self.get(t + START) + n)) != (x >> ((n & 7) * 8)) as u32 & 255 {
                return false;
            }
        }
        true
    }

    fn semantic(self, s: u32, t: u32) -> u32 {
        let mut n = self.get(t + SIZE);
        let start = self.get(t + START);
        if n > 9 {
            let mut j = 0;
            while j < 9 {
                let x = if j == 8 { 100 }
                    else { (0x696f72746e65635fu64 >> (8 * j)) as u32 & 255 };
                if lower(self.ch(start + n - 9 + j)) != x { break; }
                j += 1;
            }
            if j == 9 {
                n -= 9;
                if self.pixel() && matches!(self.get(s + ROLE), PARAM | INPUT) {
                    self.put(s + CENTROID, 1);
                }
            }
        }
        let mut end = n;
        while end > 0 && digit(self.ch(start + end - 1)) { end -= 1; }
        let mut index = 0;
        for j in end..n {
            index = index * 10 + self.ch(start + j) - 48;
            if index > 65535 { return self.fail(LIMIT); }
        }
        macro_rules! named {
            ($s:literal) => {{
                const S: &[u8] = $s.as_bytes();
                end == S.len() as u32 &&
                    self.matching(t, end, const { chunk(S, 0) }, const { chunk(S, 8) })
            }};
        }
        let usage = if named!("position") || named!("sv_position") { 0 }
            else if named!("blendweight") { 1 }
            else if named!("blendindices") { 2 }
            else if named!("normal") { 3 }
            else if named!("psize") { 4 }
            else if named!("texcoord") { 5 }
            else if named!("tangent") { 6 }
            else if named!("binormal") { 7 }
            else if named!("tessfactor") { 8 }
            else if named!("positiont") { 9 }
            else if named!("color") || named!("sv_target") { 10 }
            else if named!("fog") { 11 }
            else if named!("depth") || named!("sv_depth") { 12 }
            else if named!("sample") { 13 }
            else if named!("vpos") && end == n { 14 }
            else if named!("vface") && end == n { 15 }
            else { 16 };
        self.put(s + SEM, t);
        self.put(s + USAGE, usage);
        self.put(s + INDEX, index);
        1
    }


    fn symbol(self, i: u32) -> u32 {
        let order = self.get(ORDER);
        if order == 0 { self.get(SYM) + i * ROW } else { self.get(order + i * 4) }
    }

    // The reference sorts constants stably by declaration sequence. Parameters
    // have sequence zero, tied with the first global in order of first use.
    fn order(self) -> u32 {
        let n = self.get(NS);
        let order = need!(self.take(n * 4));
        let active = need!(self.take(n * 4));
        let mut count = 0;
        for i in 0..n {
            let s = self.symbol(i);
            self.put(order + i * 4, s);
            if !matches!(self.get(s + ROLE), GLOBAL | PARAM) || self.get(s + REFERRED) == 0 {
                continue;
            }
            self.put(active + count * 4, i);
            let mut j = count;
            count += 1;
            if self.get(s + ROLE) != PARAM { continue; }
            while j > 0 {
                let prev = self.get(order + 4 * self.get(active + (j - 1) * 4));
                if (prev == self.get(SYM) || self.get(prev + ROLE) == PARAM)
                    && self.get(prev + REFERRED) < self.get(s + REFERRED)
                { break; }
                self.put(order + 4 * self.get(active + j * 4), prev);
                j -= 1;
            }
            self.put(order + 4 * self.get(active + j * 4), s);
        }
        self.put(ORDER, order);
        for i in 0..n { self.put(self.symbol(i) + PUBLIC, i); }
        1
    }

    fn lookup(self, t: u32) -> u32 {
        let mut i = self.get(NS);
        let frame = self.get(FRAME);
        while i != 0 {
            i -= 1;
            let s = self.symbol(i);
            if frame != 0 && i < self.get(frame)
                && !matches!(self.get(s + ROLE), GLOBAL | STATIC)
            {
                continue;
            }
            if self.get(s + ROLE) != OUTPUT && self.get(s + OWNER) == 0
                && self.same(t, self.get(s + NAME)) { return s; }
        }
        0
    }

    fn declare(self, name: u32, ty: u32, role: u32, row: bool) -> u32 {
        if self.get(NS) >= self.get(NT).min(512) { return self.fail(LIMIT); }
        if role != OUTPUT && role != INPUT && self.lookup(name) != 0 {
            self.diagnostic(name, 3003, false);
            say!(self, "redefinition of ");
            self.quoted(name);
            return self.rejected();
        }
        let s = self.symbol(self.get(NS));
        self.put(NS, self.get(NS) + 1);
        let integer = ty >= BOOL_TYPE;
        if integer && !matches!(role, GLOBAL | PARAM | LOCAL | STATIC) {
            return self.fail(UNSUPPORTED);
        }
        let class = if integer { ((ty & 7) > 1) as u32 }
        else if ty >= 256 { 4 } else if ty > 4 {
            if row { 2 } else { 3 }
        } else if ty == 1 { 0 } else { 1 };
        self.put(s + CLASS, class);
        self.put(s + TYPE, if integer { ty >> 12 } else if class == 4 { ty >> 8 } else { 3 });
        self.put(s + WIDTH, ty & 7);
        self.put(s + ROWS, if class == 2 || class == 3 { ty >> 4 } else { 1 });
        self.put(s + NAME, name);
        self.put(s + ROLE, role);
        self.put(s + ELEMENTS, 1);
        s
    }

    fn ty(self, t: u32) -> u32 {
        if self.get(t) != IDENT { return 0; }
        if is!(self, t, "int") { return INT_TYPE; }
        if is!(self, t, "int2") { return INT_TYPE + 1; }
        if is!(self, t, "int3") { return INT_TYPE + 2; }
        if is!(self, t, "int4") { return INT_TYPE + 3; }
        if is!(self, t, "bool") { return BOOL_TYPE; }
        if is!(self, t, "vector") { return 4; }
        if is!(self, t, "matrix") { return 0x44; }
        if is!(self, t, "sampler2D") { return 12 << 8 | 1; }
        if is!(self, t, "sampler") { return 10 << 8 | 1; }
        if is!(self, t, "samplerCUBE") { return 14 << 8 | 1; }
        if is!(self, t, "sampler3D") { return 13 << 8 | 1; }
        let n = self.get(t + SIZE);
        let p = self.get(t + START);
        let prefix = if n >= 5 && self.ch(p) == 102 && self.ch(p + 1) == 108
            && self.ch(p + 2) == 111 && self.ch(p + 3) == 97 && self.ch(p + 4) == 116
        { 5 } else if n >= 4 && self.ch(p) == 104 && self.ch(p + 1) == 97
            && self.ch(p + 2) == 108 && self.ch(p + 3) == 102 { 4 }
        else { return 0; };
        if n == prefix { return 1; }
        let a = self.ch(p + prefix).wrapping_sub(48);
        if a < 2 || a > 4 { return 0; }
        if n == prefix + 1 { return a; }
        if n == prefix + 3 && self.ch(p + prefix + 1) == 120 {
            let b = self.ch(p + prefix + 2).wrapping_sub(48);
            if b >= 2 && b <= 4 { return a << 4 | b; }
        }
        0
    }
}

// Operands are immutable. Selectors of a literal contain the actual f32 bits.
const LITERAL: u32 = 7;
const MATRIX: u32 = 8;
const BOOL_TYPE: u32 = 0x1001;
const INT_TYPE: u32 = 0x2001;
const V: u32 = 40;
// Source type is independent of the float representation in D3D9 registers.
const TRUTH: u32 = 36;
const SIGNED: u32 = 2;
const UNSIGNED: u32 = 3;
const PARTS: u32 = 16;
const DELTA: u32 = 32;
const LINK: u32 = 28;
const PREV: u32 = 32;
const INST: u32 = 36;
const MAKER: u32 = 0;
const READS: u32 = 4;
const LANENO: u32 = 8;
const HOME: u32 = 12;
const UNTIL: u32 = 16;
const NUMBER: u32 = 20;
const SPAN: u32 = 24;
const WRITERS: u32 = 28;
const PIN: u32 = 32;
const CARRIED: u32 = 36;
const VREG: u32 = 40;
const REP: u32 = 38;
const ENDREP: u32 = 39;
const BREAKC: u32 = 45;
const SAT: u32 = 1 << 20;
const OUT: u32 = 1 << 31;
const MOV: u32 = 1;
const ADD: u32 = 2;
const SUB: u32 = 3;
const MAD: u32 = 4;
const MUL: u32 = 5;
const RCP: u32 = 6;
const RSQ: u32 = 7;
const DP3: u32 = 8;
const DP4: u32 = 9;
const MIN: u32 = 10;
const MAX: u32 = 11;
const LRP: u32 = 18;
const FRC: u32 = 19;
const KILL: u32 = 65;
const TEX: u32 = 66;
const DP2: u32 = 90;

fn mask(n: u32) -> u32 { (1 << n) - 1 }

fn dot(op: u32) -> bool { op == DP2 || op == DP3 || op == DP4 }
fn sample(op: u32) -> bool { op == TEX || op == 95 }
fn scalar(op: u32) -> bool { op == RCP || op == RSQ || op == 14 || op == 15 || op == 32 }
fn control(op: u32) -> bool { op == REP || op == ENDREP || op == BREAKC }
fn component(op: u32) -> bool { !dot(op) && !sample(op) && !scalar(op) && !control(op) }

impl Compiler {
    fn operand(self, kind: u32, id: u32, w: u32) -> u32 {
        if w == 0 || w > 4 { return self.fail(UNSUPPORTED); }
        let v = need!(self.take(V));
        self.put(v, kind);
        self.put(v + ID, id);
        self.put(v + LANES, w);
        for j in 0..w { self.put(v + PARTS + j * 4, j); }
        v
    }

    fn width(self, v: u32) -> u32 { self.get(v + LANES) }
    fn id(self, v: u32) -> u32 { self.get(v + ID) }

    fn lane(self, v: u32, j: u32) -> u32 {
        self.get(v + PARTS + j.min(self.width(v).saturating_sub(1)) * 4)
    }

    fn literal(self, x: f32, w: u32) -> u32 {
        let v = need!(self.operand(LITERAL, 0, w));
        for j in 0..w { self.put(v + PARTS + j * 4, x.to_bits()); }
        v
    }

    fn all(self, v: u32, x: f32) -> bool {
        if self.get(v) != LITERAL { return false; }
        for j in 0..self.width(v) {
            if self.lane(v, j) != x.to_bits() { return false; }
        }
        true
    }

    fn select(self, v: u32, w: u32, swizzle: u32, neg: bool) -> u32 {
        let a = need!(self.operand(self.get(v), self.id(v), w));
        self.put(a + TRUTH, self.get(v + TRUTH));
        let imm = self.get(v) == LITERAL;
        let m = self.get(v + MODIFIER);
        self.put(a + MODIFIER, if neg && !imm {
            if m >= 11 { 23 - m } else { m ^ 1 }
        } else { m });
        self.put(a + DELTA, self.get(v + DELTA));
        for j in 0..w {
            let x = self.lane(v, swizzle >> (2 * j) & 3);
            self.put(a + PARTS + j * 4, if neg && imm { x ^ OUT } else { x });
        }
        a
    }

    fn fit(self, v: u32, w: u32) -> u32 {
        if self.width(v) == w { return v; }
        if self.width(v) < w && self.width(v) != 1 { return self.fail(UNSUPPORTED); }
        self.select(v, w, 0xe4, false)
    }

    fn typed(self, v: u32, base: u32) -> u32 {
        if self.get(v + TRUTH) == base { return v; }
        let copy = need!(self.select(v, self.width(v), 0xe4, false));
        self.put(copy + TRUTH, base);
        copy
    }

    fn truncate(self, v: u32) -> u32 {
        let magnitude = need!(self.absolute(v));
        let fraction = need!(self.math(FRC, magnitude, 0, 0));
        let whole = need!(self.math(SUB, magnitude, fraction, 0));
        let w = self.width(v);
        let negative = need!(self.select(whole, w, 0xe4, true));
        if self.pixel() {
            if self.get(MODEL) == 0xffff0101 && self.get(v) != LITERAL {
                return self.fail(UNSUPPORTED);
            }
            return self.math(88, v, whole, negative);
        }
        let test = need!(self.math(13, v, need!(self.literal(0.0, w)), 0));
        self.choose(need!(self.typed(test, 1)), whole, negative)
    }

    fn cast(self, v: u32, ty: u32) -> u32 {
        if matches!(self.get(v), SAMPLER | MATRIX) { return self.fail(UNSUPPORTED); }
        let w = ty & 7;
        let base = ty >> 12;
        let from = self.get(v + TRUTH);
        if (base == SIGNED && from == 0 || base == 1 && from != 1) && self.width(v) > 1 {
            let parts = need!(self.take(16));
            for j in 0..self.width(v).min(w) {
                let x = need!(self.select(v, 1, j, false));
                self.put(parts + 4 * j, need!(self.cast(x, base << 12 | 1)));
            }
            if w > self.width(v) { return self.fail(UNSUPPORTED); }
            return self.typed(need!(self.cat(parts, w)), base);
        }
        let value = if base == SIGNED && from == 0 { need!(self.truncate(v)) }
            else if base == 1 { need!(self.truth(v)) } else { v };
        self.typed(need!(self.fit(value, w)), base)
    }

    fn convert(self, v: u32, ty: u32, t: u32) -> u32 {
        let w = ty & 7;
        if self.get(v) == SAMPLER || self.get(v) == MATRIX { return self.fail(UNSUPPORTED); }
        if self.width(v) > w {
            self.diagnostic(t, 3206, true);
            say!(self, "implicit truncation of vector type\n");
        } else if self.width(v) < w && self.width(v) != 1 {
            self.diagnostic(t, 3017, false);
            say!(self, "cannot convert from 'float");
            self.decimal(self.width(v));
            say!(self, "' to 'float");
            self.decimal(w);
            self.write(39);
            return self.rejected();
        }
        self.cast(v, ty)
    }

    fn temp(self, w: u32) -> u32 {
        let r = need!(self.take(VREG));
        self.put(r + SPAN, w);
        self.put(r + NUMBER, self.get(NEXT_ID));
        self.put(NEXT_ID, self.get(NEXT_ID) + 1);
        r
    }

    fn instruction(self, op: u32, dest: u32, bits: u32, a: u32, b: u32, c: u32) -> u32 {
        let i = need!(self.take(INST));
        self.put(i, op);
        self.put(i + DEST, dest);
        self.put(i + WRITE, bits & 15);
        self.put(i + FLAGS, bits & !15);
        self.put(i + SOURCES, a);
        self.put(i + SOURCES + 4, b);
        self.put(i + SOURCES + 8, c);
        let last = self.get(TAIL);
        if last == 0 { self.put(HEAD, i); } else { self.put(last + LINK, i); }
        self.put(i + PREV, last);
        self.put(TAIL, i);
        self.put(COUNT_IR, self.get(COUNT_IR) + 1);
        if self.get(COUNT_IR) > 2048 { return self.fail(LIMIT); }
        if dest & OUT == 0 { self.put(dest + MAKER, i); }
        i
    }

    fn equal(self, a: u32, b: u32) -> bool {
        if a == b { return true; }
        if a == 0 || b == 0 { return false; }
        for j in 0..9 {
            if self.get(a + 4 * j) != self.get(b + 4 * j) { return false; }
        }
        true
    }

    fn emit(self, op: u32, w: u32, a: u32, b: u32, c: u32, flags: u32) -> u32 {
        if self.legacy()
            && !matches!(op, MOV | ADD | SUB | MAD | MUL | DP3 | DP4 | LRP | TEX | 88)
        {
            self.diagnostic(self.get(FUNCTION), 4532, false);
            if op == RSQ { say!(self, "rsq"); }
            else if op == RCP { say!(self, "rcp"); }
            else if op == FRC { say!(self, "frc"); }
            else if op == MIN { say!(self, "min"); }
            else if op == MAX { say!(self, "max"); }
            else { return self.fail(UNSUPPORTED); }
            say!(self, " is not an operation ");
            self.target();
            say!(self, " has");
            return self.rejected();
        }
        let mut i = self.get(TAIL);
        while i != 0 && !sample(op) && !control(self.get(i)) {
            let r = self.get(i + DEST);
            if r & OUT == 0 && self.get(i) == op && self.get(i + FLAGS) == flags
                && self.get(i + WRITE) == mask(w)
                && self.get(r + SPAN) == w && self.equal(a, self.get(i + SOURCES))
                && self.equal(b, self.get(i + SOURCES + 4))
                && self.equal(c, self.get(i + SOURCES + 8))
            {
                return self.operand(TEMP, r, w);
            }
            i = self.get(i + PREV);
        }
        let r = need!(self.temp(w));
        need!(self.instruction(op, r, mask(w) | flags, a, b, c));
        self.operand(TEMP, r, w)
    }

    // Assemble constructor lanes in order of first use of each source.
    fn cat(self, list: u32, w: u32) -> u32 {
        let mut left = mask(w);
        let mut dest = 0;
        while left != 0 {
            let first = left.trailing_zeros();
            let a = self.get(list + first * 4);
            let one = need!(self.select(a, w, 0, false));
            let mut used = 0;
            for j in first..w {
                let b = self.get(list + j * 4);
                if self.get(b) == self.get(a) && self.id(b) == self.id(a)
                    && self.get(b + DELTA) == self.get(a + DELTA)
                    && self.get(b + MODIFIER) == self.get(a + MODIFIER)
                {
                    used |= 1 << j;
                    self.put(one + PARTS + 4 * j, self.lane(b, 0));
                }
            }
            if used == mask(w) { return one; }
            if dest == 0 { dest = need!(self.temp(w)); }
            need!(self.instruction(MOV, dest, used, one, 0, 0));
            left &= !used;
        }
        self.operand(TEMP, dest, w)
    }

    fn math(self, op: u32, a: u32, b: u32, c: u32) -> u32 {
        if self.get(a) >= MATRIX || self.get(a) == SAMPLER
            || self.get(b) >= MATRIX || self.get(b) == SAMPLER
            || self.get(c) >= MATRIX || self.get(c) == SAMPLER
        { return self.fail(UNSUPPORTED); }
        let w = self.width(a).max(self.width(b)).max(self.width(c));
        let a = need!(self.fit(a, w));
        let b = if b == 0 { 0 } else { need!(self.fit(b, w)) };
        let c = if c == 0 { 0 } else { need!(self.fit(c, w)) };
        if (op == ADD || op == SUB) && self.all(b, 0.0) || op == MUL && self.all(b, 1.0) {
            return a;
        }
        if op == ADD && self.all(a, 0.0) || op == MUL && self.all(a, 1.0) { return b; }
        if self.get(a) == LITERAL && (b == 0 || self.get(b) == LITERAL)
            && (c == 0 || self.get(c) == LITERAL)
        {
            let v = need!(self.literal(0.0, w));
            for j in 0..w {
                let x = f32::from_bits(self.lane(a, j));
                let y = f32::from_bits(self.lane(b, j));
                let z = f32::from_bits(self.lane(c, j));
                let f = match op {
                    ADD => x + y, SUB => x - y, MAD => x * y + z, MUL => x * y,
                    MIN => x.min(y), MAX => x.max(y), LRP => x * (y - z) + z,
                    12 => (x < y) as u32 as f32, 13 => (x >= y) as u32 as f32,
                    88 => if x >= 0.0 { y } else { z },
                    FRC => x - core::intrinsics::floorf32(x),
                    RCP => if x == 0.0 { f32::INFINITY } else { 1.0 / x },
                    RSQ => (1.0 / core::intrinsics::sqrtf64((x as f64).abs())) as f32,
                    _ => return self.fail(UNSUPPORTED),
                };
                if f.is_nan() { return self.fail(UNSUPPORTED); }
                self.put(v + PARTS + j * 4, f.to_bits());
            }
            return v;
        }
        if op == MUL {
            for j in 0..2 {
                let x = if j == 0 { a } else { b };
                let k = if j == 0 { b } else { a };
                if self.get(k) != LITERAL || self.get(x) != TEMP || self.get(x + MODIFIER) != 0 {
                    continue;
                }
                let made = self.get(self.id(x) + MAKER);
                if self.get(made) != MUL { continue; }
                let p = self.get(made + SOURCES);
                let q = self.get(made + SOURCES + 4);
                if self.get(p) != LITERAL && self.get(q) != LITERAL { continue; }
                let sw = self.swizzle(x);
                let first = self.get(p) == LITERAL;
                let v = need!(self.select(if first { q } else { p }, w, sw, false));
                let l = need!(self.select(if first { p } else { q }, w, sw, false));
                let scale = need!(self.math(MUL, l, k, 0));
                if self.all(scale, 1.0) { return v; }
                return self.emit(MUL, w, v, scale, 0, 0);
            }
        }
        if scalar(op) && w > 1 {
            let list = need!(self.take(16));
            for j in 0..w {
                let x = need!(self.select(a, 1, j, false));
                let y = if b == 0 { 0 } else { need!(self.select(b, 1, j, false)) };
                self.put(list + 4 * j, need!(self.emit(op, 1, x, y, 0, 0)));
            }
            return self.cat(list, w);
        }
        if self.legacy() && self.get(MODEL) & 255 > 1 && (op == MIN || op == MAX) {
            let v = need!(self.math(SUB, a, b, 0));
            return if op == MIN { self.emit(88, w, v, b, a, 0) }
                else { self.emit(88, w, v, a, b, 0) };
        }
        self.emit(op, w, a, b, c, 0)
    }

    fn swizzle(self, v: u32) -> u32 {
        let mut sw = 0;
        for i in 0..4 { sw |= self.lane(v, i) << (i * 2); }
        sw
    }

    fn product(self, a: u32, b: u32) -> u32 {
        let n = self.width(a);
        if n != self.width(b) { return self.fail(UNSUPPORTED); }
        if n == 1 { return self.math(MUL, a, b, 0); }
        if self.get(a) == LITERAL && self.get(b) == LITERAL {
            let mut f = 0.0;
            for j in 0..n {
                f += f32::from_bits(self.lane(a, j)) * f32::from_bits(self.lane(b, j));
            }
            return self.literal(f, 1);
        }
        if n == 2 {
            if self.pixel() && !self.legacy() {
                return self.emit(DP2, 1, a, b, need!(self.literal(0.0, 1)), 0);
            }
            let v = need!(self.math(MUL, a, b, 0));
            return self.math(ADD, need!(self.select(v, 1, 0, false)),
                need!(self.select(v, 1, 1, false)), 0);
        }
        if n == 4 && self.get(MODEL) == 0xffff0101 {
            let part = need!(self.emit(DP3, 1, a, b, 0, 0));
            return self.math(MAD, need!(self.select(a, 1, 3, false)),
                need!(self.select(b, 1, 3, false)), part);
        }
        self.emit(if n == 3 { DP3 } else { DP4 }, 1, a, b, 0, 0)
    }

    fn matrix(self, a: u32, b: u32) -> u32 {
        let left = self.get(a) == MATRIX;
        let v = if left { b } else { a };
        let s = self.id(if left { a } else { b });
        let rows = self.get(s + ROWS);
        let cols = self.get(s + WIDTH);
        if self.get(v) == MATRIX || self.width(v) != if left { cols } else { rows } {
            return self.fail(UNSUPPORTED);
        }
        let row = self.get(s + CLASS) == 2;
        let width = if row { cols } else { rows };
        let count = if row { rows } else { cols };
        let list = need!(self.take(16));
        let mut acc = 0;
        for j in 0..count {
            let reg = need!(self.operand(UNIFORM, s, width));
            self.put(reg + DELTA, j);
            if row == left {
                let p = if left { self.product(reg, v) } else { self.product(v, reg) };
                self.put(list + j * 4, need!(p));
            } else {
                let x = need!(self.select(v, 1, j, false));
                acc = need!(self.math(if j == 0 { MUL } else { MAD }, x, reg, acc));
            }
        }
        if row == left { self.cat(list, count) } else { acc }
    }


    fn unavailable(self, t: u32) -> u32 {
        self.diagnostic(t, 3000, false);
        self.quoted(t);
        say!(self, " is not available in ");
        self.target();
        self.rejected()
    }

    fn texture(self, t: u32, a: u32, uv: u32) -> u32 {
        if self.get(a) != SAMPLER || self.get(uv) == MATRIX { return self.fail(UNSUPPORTED); }
        let s = self.id(a);
        let dim = if is!(self, t, "texCUBE") { 3 } else if is!(self, t, "tex3D") { 4 } else { 2 };
        let lod = is!(self, t, "tex2Dlod");
        let project = is!(self, t, "tex2Dproj");
        let bias = is!(self, t, "tex2Dbias");
        let width = if lod || project || bias { 4 } else if dim == 2 { 2 } else { 3 };
        let expected = if dim == 3 { 14 } else if dim == 4 { 13 } else { 12 };
        if self.get(s + TYPE) != 10 && self.get(s + TYPE) != expected {
            return self.fail(UNSUPPORTED);
        }
        if !self.pixel() && !lod || lod && !self.three() || bias && self.one() {
            return self.unavailable(t);
        }
        if self.width(uv) != width { return self.fail(UNSUPPORTED); }
        self.put(s + READ, dim);
        let mut flags = if project { 1 } else if bias { 2 } else { 0 };
        if self.legacy() {
            let direct = self.get(uv) == ATTRIBUTE && self.get(self.id(uv) + USAGE) == 5
                && self.swizzle(uv) & mask(width * 2) == 0xe4 & mask(width * 2);
            if project && (!direct || !self.fourth()) {
                self.diagnostic(self.get(FUNCTION), 4532, false);
                say!(self, "this texture read is not available in ");
                self.target();
                return self.rejected();
            }
            if !self.fourth() {
                if !direct {
                    self.diagnostic(self.get(FUNCTION),
                        if self.get(uv) == TEMP { 4523 } else { 4515 }, false);
                    self.target();
                    say!(self, " reads a texture only at the coordinates of its own stage: ");
                    say!(self, "the sampler must be read at the TEXCOORD of its number");
                    return self.rejected();
                }
                let index = self.get(self.id(uv) + INDEX);
                if self.get(s + EXPLICIT) != 0 && self.get(s + REGISTER) != index {
                    self.diagnostic(self.get(FUNCTION), 4515, false);
                    self.target();
                    say!(self, ": sampler ");
                    self.quoted(self.get(s + NAME));
                    say!(self, " is at s");
                    self.decimal(self.get(s + REGISTER));
                    say!(self, " but read at TEXCOORD");
                    self.decimal(index);
                    return self.rejected();
                }
                self.put(s + REGISTER, index);
                self.put(s + EXPLICIT, 1);
            } else if !direct { return self.fail(UNSUPPORTED); }
            flags = 0;
        }
        let uv = if self.legacy() && project {
            let x = need!(self.select(uv, 4, 0xe4, false));
            self.put(x + MODIFIER, 10);
            x
        } else { uv };
        let result = need!(self.emit(if lod { 95 } else { TEX }, 4, uv, a, 0, flags << 16));
        if self.legacy() { self.put(self.id(result) + PIN, s); }
        result
    }

    fn call(self, t: u32, depth: u32) -> u32 {
        let args = need!(self.take(16));
        let mut n = 0;
        if !self.eat(b')') {
            loop {
                if n == 4 { return self.fail(UNSUPPORTED); }
                let v = need!(self.expr(0, depth + 1));
                self.put(args + n * 4, v);
                n += 1;
                if !self.eat(b',') { break; }
            }
            need!(self.expect(b')'));
        }
        let ty = self.ty(t);
        if ty != 0 {
            if ty > 4 && ty < BOOL_TYPE { return self.fail(UNSUPPORTED); }
            let w = ty & 7;
            let mut j = 0;
            let list = need!(self.take(16));
            for i in 0..n {
                let v = self.get(args + i * 4);
                if self.get(v) == SAMPLER || self.get(v) == MATRIX {
                    return self.fail(UNSUPPORTED);
                }
                for k in 0..self.width(v) {
                    if j < 4 {
                        let x = need!(self.select(v, 1, k, false));
                        self.put(list + 4 * j, need!(self.cast(x, (ty & !7) | 1)));
                    }
                    j += 1;
                }
            }
            if j == 1 { return self.fit(self.get(list), w); }
            if j == w { return self.typed(need!(self.cat(list, w)), ty >> 12); }
            self.diagnostic(t, 3014, false);
            say!(self, "incorrect number of arguments to numeric-type constructor");
            return self.rejected();
        }
        let mut helper = self.get(HELPERS);
        while helper != 0 {
            if self.same(t, self.get(helper)) {
                return self.invoke(helper, args, n, depth);
            }
            helper = self.get(helper + 4);
        }
        let result = need!(self.intrinsic(t, args, n));
        let mut base = 0;
        if is!(self, t, "abs") || is!(self, t, "min") || is!(self, t, "max")
            || is!(self, t, "mad") || is!(self, t, "clamp")
        {
            base = SIGNED;
            for i in 0..n {
                let src = self.get(self.get(args + i * 4) + TRUTH);
                if src < SIGNED { base = 0; break; }
                base = base.max(src);
            }
        }
        self.typed(result, base)
    }

    fn saturate(self, a: u32) -> u32 {
        let w = self.width(a);
        if self.pixel() && self.get(a) != LITERAL { return self.emit(MOV, w, a, 0, 0, SAT); }
        let x = need!(self.math(MAX, a, need!(self.literal(0.0, w)), 0));
        self.math(MIN, x, need!(self.literal(1.0, w)), 0)
    }

    fn intrinsic(self, t: u32, args: u32, n: u32) -> u32 {
        let a = self.get(args);
        let b = self.get(args + 4);
        let c = self.get(args + 8);
        let texture = is!(self, t, "tex2D") || is!(self, t, "tex2Dproj")
            || is!(self, t, "tex2Dbias") || is!(self, t, "tex2Dlod")
            || is!(self, t, "tex3D") || is!(self, t, "texCUBE");
        let expected = if texture || is!(self, t, "dot") || is!(self, t, "mul")
            || is!(self, t, "min") || is!(self, t, "max") || is!(self, t, "pow")
            || is!(self, t, "cross") || is!(self, t, "distance") { 2 }
        else if is!(self, t, "lerp") || is!(self, t, "mad") || is!(self, t, "clamp")
            || is!(self, t, "smoothstep") { 3 }
        else if is!(self, t, "abs") || is!(self, t, "saturate") || is!(self, t, "normalize")
            || is!(self, t, "frac") || is!(self, t, "floor") || is!(self, t, "ceil")
            || is!(self, t, "sqrt") || is!(self, t, "rsqrt") || is!(self, t, "rcp")
            || is!(self, t, "ddx") || is!(self, t, "ddy") || is!(self, t, "length")
            || is!(self, t, "exp2") || is!(self, t, "log2") || is!(self, t, "degrees")
            || is!(self, t, "radians") { 1 }
        else { return self.fail(UNSUPPORTED); };
        if n != expected {
            if texture && n == 4 { return self.fail(UNSUPPORTED); }
            self.diagnostic(t, 3013, false);
            self.quoted(t);
            say!(self, ": no matching ");
            self.decimal(n);
            say!(self, " parameter intrinsic function");
            return self.rejected();
        }
        if texture { return self.texture(t, a, b); }
        if is!(self, t, "mul") && (self.get(a) == MATRIX || self.get(b) == MATRIX) {
            return self.matrix(a, b);
        }
        for i in 0..n {
            let kind = self.get(self.get(args + i * 4));
            if kind == MATRIX || kind == SAMPLER { return self.fail(UNSUPPORTED); }
        }
        let w = self.width(a);
        if is!(self, t, "mul") && (w == 1 || self.width(b) == 1) {
            return self.math(MUL, a, b, 0);
        }
        if is!(self, t, "dot") || is!(self, t, "mul") { return self.product(a, b); }
        if is!(self, t, "min") { return self.math(MIN, a, b, 0); }
        if is!(self, t, "max") { return self.math(MAX, a, b, 0); }
        if is!(self, t, "mad") { return self.math(MAD, a, b, c); }
        if is!(self, t, "clamp") {
            return self.math(MIN, need!(self.math(MAX, a, b, 0)), c, 0);
        }
        if is!(self, t, "lerp") {
            if self.one() && !self.pixel() {
                return self.math(MAD, c, need!(self.math(SUB, b, a, 0)), a);
            }
            return self.math(LRP, c, b, a);
        }
        if is!(self, t, "cross") {
            if w != 3 || self.width(b) != 3 { return self.fail(UNSUPPORTED); }
            let p = need!(self.math(MUL, need!(self.select(a, 3, 9, false)),
                need!(self.select(b, 3, 18, false)), 0));
            return self.math(MAD, need!(self.select(a, 3, 18, false)),
                need!(self.select(b, 3, 9, true)), p);
        }
        if is!(self, t, "ddx") || is!(self, t, "ddy") {
            if !(self.pixel() && (self.three()
                || self.get(MODEL) == 0xffff0201 && self.get(TARGET_B) == 0))
            {
                self.diagnostic(self.get(FUNCTION), 4532, false);
                say!(self, "ddx and ddy are not available in ");
                self.target();
                return self.rejected();
            }
            return self.emit(if is!(self, t, "ddx") { 91 } else { 92 }, w, a, 0, 0, 0);
        }
        if is!(self, t, "abs") { return self.absolute(a); }
        if is!(self, t, "saturate") { return self.saturate(a); }
        if is!(self, t, "smoothstep") {
            let w = w.max(self.width(b)).max(self.width(c));
            let lo = need!(self.fit(a, w));
            let diff = need!(self.math(SUB, c, lo, 0));
            let span = need!(self.math(SUB, b, lo, 0));
            let scale = need!(self.math(RCP, span, 0, 0));
            let x = need!(self.saturate(need!(self.math(MUL, diff, scale, 0))));
            let square = need!(self.math(MUL, x, x, 0));
            let cubic = need!(self.math(MAD, x, need!(self.literal(-2.0, w)),
                need!(self.literal(3.0, w))));
            return self.math(MUL, square, cubic, 0);
        }
        if is!(self, t, "frac") { return self.math(FRC, a, 0, 0); }
        if is!(self, t, "floor") || is!(self, t, "ceil") {
            let up = is!(self, t, "ceil");
            let x = need!(self.select(a, w, 0xe4, up));
            return self.math(if up { ADD } else { SUB }, a, need!(self.math(FRC, x, 0, 0)), 0);
        }
        if is!(self, t, "degrees") || is!(self, t, "radians") {
            let k = if is!(self, t, "degrees") { 180.0 / core::f64::consts::PI }
                else { core::f64::consts::PI / 180.0 };
            return self.math(MUL, a, need!(self.literal(k as f32, 1)), 0);
        }
        if is!(self, t, "rcp") { return self.math(RCP, a, 0, 0); }
        if is!(self, t, "rsqrt") { return self.math(RSQ, a, 0, 0); }
        if is!(self, t, "exp2") { return self.math(14, a, 0, 0); }
        if is!(self, t, "log2") { return self.math(15, a, 0, 0); }
        if is!(self, t, "pow") {
            if self.one() { return self.fail(UNSUPPORTED); }
            return self.math(32, a, b, 0);
        }
        let v = if is!(self, t, "distance") { need!(self.math(SUB, a, b, 0)) } else { a };
        let x = if is!(self, t, "sqrt") { v } else {
            if w == 1 && !is!(self, t, "normalize") { return self.fail(UNSUPPORTED); }
            need!(self.product(v, v))
        };
        let r = need!(self.math(RSQ, x, 0, 0));
        if is!(self, t, "normalize") { self.math(MUL, a, r, 0) }
        else { self.math(RCP, r, 0, 0) }
    }

    fn reference(self, t: u32) -> u32 {
        let mut s = self.lookup(t);
        if s == 0 && self.punctuation(self.current()) == 46 {
            for j in 0..self.get(NS) {
                let field = self.symbol(j);
                let owner = self.get(field + OWNER);
                if owner != 0 && self.same(t, owner)
                    && self.same(self.current() + TOKEN, self.get(field + NAME))
                {
                    self.advance();
                    self.advance();
                    s = field;
                    break;
                }
            }
        }
        s
    }

    fn read_symbol(self, t: u32) -> u32 {
        let s = self.reference(t);
        if s == 0 {
            self.diagnostic(t, 3004, false);
            say!(self, "undeclared identifier ");
            self.quoted(t);
            return self.rejected();
        }
        if self.get(s + DATA) != 0 { return self.get(s + DATA); }
        if matches!(self.get(s + ROLE), LOCAL | STATIC) { return self.fail(UNSUPPORTED); }
        let mut offset = 0;
        if self.get(s + ELEMENTS) > 1 {
            if !self.eat(b'[') || self.get(self.current()) != INT {
                return self.fail(UNSUPPORTED);
            }
            let i = self.advance();
            offset = self.index(i, 0);
            if offset >= self.get(s + ELEMENTS) { return self.fail(UNSUPPORTED); }
            need!(self.expect(b']'));
        }
        let cls = self.get(s + CLASS);
        let kind = if self.get(s + ROLE) == INPUT {
            if self.get(s + USAGE) >= 14 { SPECIAL } else { ATTRIBUTE }
        } else if cls == 4 { SAMPLER } else if cls >= 2 { MATRIX } else { UNIFORM };
        if self.get(s + REFERRED) == 0 {
            self.put(READ_SEQ, self.get(READ_SEQ) + 1);
            self.put(s + REFERRED, self.get(READ_SEQ));
        }
        if cls == 5 {
            if !self.eat(b'.') { return self.fail(UNSUPPORTED); }
            let field = need!(self.ident());
            let mut t = self.get(self.get(s + RECORD) + 4);
            for j in 0..self.get(s + WIDTH) {
                if self.same(t + TOKEN, field) {
                    let v = need!(self.operand(UNIFORM, s, self.ty(t)));
                    self.put(v + DELTA, j);
                    return v;
                }
                t = self.next_member(t);
            }
            self.diagnostic(field, 3018, false);
            say!(self, "invalid subscript ");
            self.quoted(field);
            return self.rejected();
        }
        let v = need!(self.operand(kind, s, self.get(s + WIDTH)));
        self.put(v + DELTA, offset);
        if self.get(s + TYPE) <= 2 { self.put(v + TRUTH, self.get(s + TYPE)); }
        v
    }

    fn member(self, v: u32, dot: u32) -> u32 {
        if self.get(v) == MATRIX || self.get(v) == SAMPLER { return self.fail(UNSUPPORTED); }
        let sw = need!(self.selector(self.width(v), dot));
        self.select(v, sw >> 8, sw & 255, false)
    }

    fn selector(self, width: u32, dot: u32) -> u32 {
        let t = need!(self.ident());
        let n = self.get(t + SIZE);
        let mut set = 0;
        let mut sw = 0;
        for i in 0..n {
            let c = self.ch(self.get(t + START) + i);
            let xy = c == 120 || c == 121 || c == 122 || c == 119;
            set |= if xy { 1 } else { 2 };
            let j = if c == 120 || c == 114 { 0 } else if c == 121 || c == 103 { 1 }
                else if c == 122 || c == 98 { 2 } else if c == 119 || c == 97 { 3 } else { 4 };
            if n > 4 || set == 3 || j >= width {
                self.diagnostic(dot, 3018, false);
                say!(self, "invalid subscript ");
                self.quoted(t);
                return self.rejected();
            }
            sw |= j << (i * 2);
        }
        n << 8 | sw
    }

    fn absolute(self, a: u32) -> u32 {
        let w = self.width(a);
        if self.legacy() && self.get(MODEL) != 0xffff0101 && self.get(a) != LITERAL {
            return self.emit(88, w, a, a, need!(self.select(a, w, 0xe4, true)), 0);
        }
        let v = need!(self.select(a, w, 0xe4, false));
        if self.get(a) == LITERAL {
            for j in 0..w { self.put(v + PARTS + 4 * j, self.lane(a, j) & !OUT); }
        } else { self.put(v + MODIFIER, 11); }
        v
    }

    fn binary(self, op: u32, a: u32, b: u32) -> u32 {
        if self.width(a) != self.width(b) && self.width(a) != 1 && self.width(b) != 1 {
            return self.fail(UNSUPPORTED);
        }
        let x = self.get(a + TRUTH);
        let y = self.get(b + TRUTH);
        let base = if x == 0 || y == 0 { 0 } else { x.max(y).max(SIGNED) };
        let result = if op == 47 {
            let x = need!(self.math(RCP, b, 0, 0));
            let q = need!(self.math(MUL, a, x, 0));
            if base == SIGNED { need!(self.truncate(q)) } else { q }
        } else {
            let op = if op == 43 { ADD } else if op == 45 { SUB } else { MUL };
            need!(self.math(op, a, b, 0))
        };
        self.typed(result, base)
    }

    fn equality(self, a: u32, b: u32, equal: bool) -> u32 {
        if self.get(MODEL) == 0xffff0101 { return self.fail(UNSUPPORTED); }
        let result = if self.pixel() {
            let d = need!(self.math(SUB, a, b, 0));
            let w = self.width(d);
            let neg = need!(self.select(need!(self.absolute(d)), w, 0xe4, true));
            let yes = need!(self.literal(equal as u32 as f32, w));
            let no = need!(self.literal((!equal) as u32 as f32, w));
            need!(self.math(88, neg, yes, no))
        } else {
            let op = if equal { 13 } else { 12 };
            let first = need!(self.math(op, a, b, 0));
            let second = need!(self.math(op, b, a, 0));
            need!(self.math(if equal { MUL } else { ADD }, first, second, 0))
        };
        self.put(result + TRUTH, 1);
        result
    }

    fn truth(self, a: u32) -> u32 {
        if self.get(a + TRUTH) == 1 { return a; }
        self.equality(a, need!(self.literal(0.0, 1)), false)
    }

    fn compare(self, t: u32, a: u32, b: u32) -> u32 {
        if self.get(MODEL) == 0xffff0101 { return self.fail(UNSUPPORTED); }
        let reverse = is!(self, t, ">") || is!(self, t, "<=");
        let ge = is!(self, t, ">=") || is!(self, t, "<=");
        let x = if reverse { b } else { a };
        let y = if reverse { a } else { b };
        let result = if self.pixel() {
            let d = need!(self.math(SUB, x, y, 0));
            let yes = need!(self.literal(ge as u32 as f32, self.width(d)));
            let no = need!(self.literal((!ge) as u32 as f32, self.width(d)));
            need!(self.math(88, d, yes, no))
        } else { need!(self.math(if ge { 13 } else { 12 }, x, y, 0)) };
        self.put(result + TRUTH, 1);
        result
    }

    fn choose(self, test: u32, a: u32, b: u32) -> u32 {
        let x = self.get(a + TRUTH);
        let y = self.get(b + TRUTH);
        let base = if x == 0 || y == 0 { 0 } else { x.max(y) };
        self.typed(need!(self.choice(test, a, b)), base)
    }

    fn choice(self, test: u32, a: u32, b: u32) -> u32 {
        if matches!(self.get(a), MATRIX | SAMPLER) || matches!(self.get(b), MATRIX | SAMPLER) {
            return self.fail(UNSUPPORTED);
        }
        if self.width(test) != 1 || self.get(test + TRUTH) == 0
            || self.get(MODEL) == 0xffff0101
        { return self.fail(UNSUPPORTED); }
        let w = self.width(a).max(self.width(b));
        let a = need!(self.fit(a, w));
        let b = need!(self.fit(b, w));
        if self.get(test) == LITERAL {
            return if self.lane(test, 0) == 0 { b } else { a };
        }
        if self.equal(a, b) { return a; }
        let t = need!(self.fit(test, w));
        if self.pixel() {
            return self.math(88, need!(self.select(t, w, 0xe4, true)), b, a);
        }
        let taken = need!(self.math(MUL, t, a, 0));
        let other = need!(self.math(SUB, need!(self.literal(1.0, w)), t, 0));
        self.math(MAD, other, b, taken)
    }

    fn expr(self, min: u32, depth: u32) -> u32 {
        if depth > MAX_DEPTH { return self.fail(LIMIT); }
        let t = self.advance();
        let k = self.get(t);
        let p = self.punctuation(t);
        let mut v;
        if p == 40 {
            if self.ty(self.current()) != 0 && self.punctuation(self.current() + TOKEN) == 41 {
                let w = self.ty(self.advance());
                if w > 4 && w < BOOL_TYPE { return self.fail(UNSUPPORTED); }
                self.advance();
                let x = need!(self.expr(7, depth + 1));
                if matches!(self.get(x), MATRIX | SAMPLER) { return self.fail(UNSUPPORTED); }
                v = need!(self.cast(x, w));
            } else {
                v = need!(self.expr(0, depth + 1));
                need!(self.expect(b')'));
            }
        } else if p == 33 || p == 43 || p == 45 {
            v = need!(self.expr(7, depth + 1));
            if matches!(self.get(v), MATRIX | SAMPLER) { return self.fail(UNSUPPORTED); }
            if p == 33 {
                let one = need!(self.literal(1.0, 1));
                v = need!(self.math(SUB, one, need!(self.truth(v)), 0));
                self.put(v + TRUTH, 1);
            } else if p == 45 {
                if self.get(t + TOKEN + SUFFIX) == 117 && self.get(t + TOKEN) == INT {
                    let x = unsafe { read_unaligned(self.ptr(t + TOKEN + VALUE) as *const f64) };
                    v = need!(self.literal(0u32.wrapping_sub(x as u64 as u32) as f32, 1));
                    self.put(v + TRUTH, UNSIGNED);
                } else { v = need!(self.select(v, self.width(v), 0xe4, true)); }
            }
        } else if k == INT || k == FLOAT {
            let x = unsafe { read_unaligned(self.ptr(t + VALUE) as *const f64) };
            let value = if k == FLOAT { x as f32 }
                else if self.get(t + SUFFIX) == 117 { x as u64 as u32 as f32 }
                else { x as u64 as i32 as f32 };
            v = need!(self.literal(value, 1));
            if k == INT {
                let unsigned = self.get(t + SUFFIX) == 117;
                self.put(v + TRUTH, if unsigned { UNSIGNED } else { SIGNED });
            }
        } else if k == IDENT {
            if self.eat(b'(') { v = need!(self.call(t, depth)); }
            else if is!(self, t, "true") || is!(self, t, "false") {
                v = need!(self.literal(if is!(self, t, "true") { 1.0 } else { 0.0 }, 1));
                self.put(v + TRUTH, 1);
            } else { v = need!(self.read_symbol(t)); }
        } else { return self.syntax(t); }
        loop {
            let token = self.current();
            if self.eat(b'.') {
                v = need!(self.member(v, token));
                continue;
            }
            let op = self.punctuation(token);
            let prec = if op == 43 || op == 45 { 5 } else if op == 42 || op == 47 { 6 }
                else if op == 60 || op == 62 || is!(self, token, "<=")
                    || is!(self, token, ">=")
                {
                    4
                } else if is!(self, token, "==") || is!(self, token, "!=") { 3 }
                else if is!(self, token, "&&") { 2 }
                else if is!(self, token, "||") { 1 } else { 0 };
            if prec <= min { break; }
            self.advance();
            if prec <= 2 { v = need!(self.truth(v)); }
            let b = need!(self.expr(prec, depth + 1));
            v = if prec <= 2 {
                let b = need!(self.truth(b));
                let value = need!(self.math(if prec == 1 { MAX } else { MUL }, v, b, 0));
                self.put(value + TRUTH, 1);
                value
            } else if prec == 3 { need!(self.equality(v, b, is!(self, token, "=="))) }
            else if prec == 4 { need!(self.compare(token, v, b)) }
            else { need!(self.binary(op, v, b)) };
        }
        if min == 0 && self.eat(b'?') {
            v = need!(self.truth(v));
            let yes = need!(self.expr(0, depth + 1));
            need!(self.expect(b':'));
            let no = need!(self.expr(0, depth + 1));
            return self.choose(v, yes, no);
        }
        v
    }


    fn finish(self) -> u32 {
        if self.eat(b';') { return 1; }
        let p = self.current();
        if self.get(p) == EOF || self.punctuation(p) == 125 || self.get(p) == IDENT {
            return self.syntax(p);
        }
        self.fail(UNSUPPORTED)
    }

    fn binding(self, s: u32) -> u32 {
        if !self.eat(b':') { return 1; }
        let name = need!(self.ident());
        if !is!(self, name, "register") { return self.semantic(s, name); }
        need!(self.expect(b'('));
        let reg = need!(self.ident());
        let index = self.index(reg, 1);
        let file = if self.get(s + CLASS) == 4 { 115 } else { 99 };
        if self.get(reg + SIZE) < 2 || self.ch(self.get(reg + START)) != file || index > 2047 {
            return self.fail(UNSUPPORTED);
        }
        self.put(s + EXPLICIT, 1);
        self.put(s + REGISTER, index);
        self.expect(b')')
    }

    fn variable(self, name: u32, ty: u32, role: u32, row: bool, constant: bool) -> u32 {
        let s = need!(self.declare(name, ty, role, row));
        self.put(s + CONST, constant as u32);
        if role == GLOBAL || role == PARAM {
            if self.eat(b'[') {
                if ty > 4 || self.get(self.current()) != INT { return self.fail(UNSUPPORTED); }
                let count = self.index(self.advance(), 0);
                if count < 2 || count > 256 { return self.fail(UNSUPPORTED); }
                self.put(s + ELEMENTS, count);
                need!(self.expect(b']'));
            }
            need!(self.binding(s));
        } else if ty > 4 && ty < BOOL_TYPE { return self.fail(UNSUPPORTED); }
        if self.eat(b'=') {
            if ty > 4 && ty < BOOL_TYPE || role == PARAM || self.get(s + ELEMENTS) != 1 {
                return self.fail(UNSUPPORTED);
            }
            let t = self.current();
            let x = need!(self.expr(0, 0));
            let x = need!(self.convert(x, ty, t));
            if role != LOCAL && self.get(x) != LITERAL { return self.fail(UNSUPPORTED); }
            self.put(s + if role == GLOBAL { DEFAULT } else { DATA }, x);
        } else if role == LOCAL || role == STATIC {
            let zero = need!(self.literal(0.0, ty & 7));
            self.put(zero + TRUTH, ty >> 12);
            self.put(s + DATA, zero);
        }
        s
    }

    // Keep a checked span of declarators. Members acquire bindings only at the entry.
    fn structure(self) -> u32 {
        let name = need!(self.ident());
        need!(self.expect(b'{'));
        let record = need!(self.take(16));
        self.put(record, name);
        self.put(record + 4, self.current());
        self.put(record + 8, self.get(STRUCTS));
        self.put(STRUCTS, record);
        while !self.eat(b'}') {
            let ty = self.ty(self.advance());
            if ty == 0 || ty > 4 { return self.fail(UNSUPPORTED); }
            need!(self.ident());
            if self.eat(b':') { need!(self.ident()); }
            need!(self.expect(b';'));
            self.put(record + 12, self.get(record + 12) + 1);
        }
        self.expect(b';')
    }

    fn next_member(self, t: u32) -> u32 {
        if self.punctuation(t + 2 * TOKEN) == 58 { t + 5 * TOKEN } else { t + 3 * TOKEN }
    }

    fn record(self, ty: u32) -> u32 {
        let mut record = self.get(STRUCTS);
        while record != 0 && !self.same(ty, self.get(record)) { record = self.get(record + 8); }
        record
    }

    fn members(self, ty: u32, owner: u32, output: bool) -> u32 {
        let record = self.record(ty);
        if record == 0 { return self.fail(UNSUPPORTED); }
        if self.lookup(owner) != 0 { return self.fail(UNSUPPORTED); }
        let mut t = self.get(record + 4);
        while self.punctuation(t) != 125 {
            if self.punctuation(t + 2 * TOKEN) != 58 { return self.fail(UNSUPPORTED); }
            let s = need!(self.declare(t + TOKEN, self.ty(t), INPUT, false));
            self.put(s + OWNER, owner);
            if output {
                self.put(s + ROLE, OUT_PARAM);
                self.put(s + DATA, need!(self.literal(0.0, self.get(s + WIDTH))));
            }
            need!(self.semantic(s, t + 3 * TOKEN));
            if self.get(s + USAGE) >= 14 { return self.fail(UNSUPPORTED); }
            t += TOKEN * 5;
        }
        1
    }

    fn params(self) -> u32 {
        if is!(self, self.current(), "void") { self.advance(); }
        if self.eat(b')') { return 1; }
        loop {
            let mut uniform = false;
            let mut out = false;
            let mut row = self.packing();
            loop {
                let t = self.current();
                if is!(self, t, "uniform") { uniform = true; }
                else if is!(self, t, "out") { out = true; }
                else if is!(self, t, "row_major") { row = true; }
                else if is!(self, t, "column_major") { row = false; }
                else if !is!(self, t, "in") && !is!(self, t, "const") { break; }
                self.advance();
            }
            let t = self.advance();
            if self.get(t) != IDENT { return self.syntax(t); }
            let ty = self.ty(t);
            let name = need!(self.ident());
            if ty == 0 {
                if uniform || out { return self.fail(UNSUPPORTED); }
                need!(self.members(t, name, false));
                if self.eat(b',') { continue; }
                break;
            }
            let s = need!(self.variable(name, ty, PARAM, row, false));
            let sem = self.get(s + SEM);
            if out {
                if uniform || ty > 4 || self.get(s + ELEMENTS) != 1 || self.get(s + USAGE) >= 14 {
                    return self.fail(UNSUPPORTED);
                }
                self.put(s + ROLE, OUT_PARAM);
                self.put(s + DATA, need!(self.literal(0.0, ty)));
                self.put(s + CENTROID, 0);
            } else if sem != 0 && !uniform {
                if ty > 4 || self.get(s + ELEMENTS) != 1 { return self.fail(UNSUPPORTED); }
                self.put(s + ROLE, INPUT);
                let u = self.get(s + USAGE);
                if u == 16 {
                    self.diagnostic(name, 4502, false);
                    say!(self, "unknown semantic ");
                    self.quoted(sem);
                    return self.rejected();
                }
                if u >= 14 {
                    if !self.pixel() || !self.three() {
                        self.diagnostic(name, 3000, false);
                        self.token_text(sem);
                        say!(self, " is not available in ");
                        self.target();
                        return self.rejected();
                    }
                    if ty > 16 - u { return self.fail(UNSUPPORTED); }
                }
            }
            if !self.eat(b',') { break; }
        }
        self.expect(b')')
    }

    fn discard(self, t: u32) -> u32 {
        self.advance();
        let x = if is!(self, t, "clip") {
            need!(self.expect(b'('));
            let v = need!(self.expr(0, 0));
            need!(self.expect(b')'));
            if self.get(v) == SAMPLER || self.get(v) == MATRIX { return self.fail(UNSUPPORTED); }
            let mut least = need!(self.select(v, 1, 0, false));
            for j in 1..self.width(v) {
                let part = need!(self.select(v, 1, j, false));
                least = need!(self.math(MIN, least, part, 0));
            }
            least
        } else { need!(self.literal(-1.0, 1)) };
        need!(self.finish());
        if !self.pixel() {
            self.diagnostic(t, 3000, false);
            say!(self, "discard is only available in a pixel shader");
            return self.rejected();
        }
        if self.legacy() {
            self.diagnostic(self.get(FUNCTION), 4532, false);
            say!(self, "discard and clip are not available in ");
            self.target();
            return self.rejected();
        }
        // All four components decide the kill, even for a scalar argument.
        let r = need!(self.temp(4));
        need!(self.instruction(MOV, r, 15, need!(self.fit(x, 4)), 0, 0));
        self.instruction(KILL, u32::MAX, 0, need!(self.operand(TEMP, r, 4)), 0, 0)
    }

    fn skip_group(self, open: u32, close: u32) -> u32 {
        let mut nesting = 1;
        while nesting != 0 {
            let t = self.advance();
            if self.get(t) == EOF { return self.syntax(t); }
            if self.punctuation(t) == open { nesting += 1; }
            if self.punctuation(t) == close { nesting -= 1; }
        }
        1
    }

    // Keep token ranges. Arguments are immutable values in a private lexical frame.
    fn helper(self, name: u32, ty: u32) -> u32 {
        let mut prev = self.get(HELPERS);
        while prev != 0 {
            if self.same(self.get(prev), name) { return self.fail(UNSUPPORTED); }
            prev = self.get(prev + 4);
        }
        let h = need!(self.take(20));
        self.put(h, name);
        self.put(h + 4, self.get(HELPERS));
        self.put(h + 8, self.current());
        self.put(h + 12, ty);
        self.put(HELPERS, h);
        need!(self.skip_group(40, 41));
        if self.eat(b':') { need!(self.ident()); }
        if self.eat(b';') { return self.fail(UNSUPPORTED); }
        need!(self.expect(b'{'));
        self.skip_group(123, 125)
    }

    fn invoke(self, h: u32, args: u32, n: u32, depth: u32) -> u32 {
        let ty = self.get(h + 12);
        if ty == 0 || self.get(h + 16) != 0 { return self.fail(UNSUPPORTED); }
        let parent = self.get(FRAME);
        let level = if parent == 0 { 1 } else { self.get(parent + 4) + 1 };
        if level + depth > MAX_DEPTH || level > 16 { return self.fail(LIMIT); }
        let frame = need!(self.take(8));
        let base = self.get(NS);
        let resume = self.current();
        self.put(frame, base);
        self.put(frame + 4, level);
        self.put(FRAME, frame);
        self.put(h + 16, 1);
        self.put(CUR, self.get(h + 8));
        for j in 0..n {
            if j != 0 { need!(self.expect(b',')); }
            if is!(self, self.current(), "in") { self.advance(); }
            let arg = self.ty(self.advance());
            if arg == 0 || arg > 4 && arg < BOOL_TYPE { return self.fail(UNSUPPORTED); }
            let name = need!(self.ident());
            let s = need!(self.declare(name, arg, LOCAL, false));
            let v = need!(self.cast(self.get(args + j * 4), arg));
            self.put(s + DATA, v);
        }
        if !self.eat(b')') || !self.eat(b'{') { return self.fail(UNSUPPORTED); }
        while !is!(self, self.current(), "return") {
            let t = self.current();
            let local = self.ty(t);
            if local != 0 {
                self.advance();
                let name = need!(self.ident());
                need!(self.variable(name, local, LOCAL, false, false));
                need!(self.finish());
            } else { need!(self.statement(0)); }
        }
        self.advance();
        let first = self.current();
        let value = need!(self.expr(0, depth + 1));
        let result = need!(self.convert(value, ty, first));
        need!(self.finish());
        if !self.eat(b'}') { return self.fail(UNSUPPORTED); }
        self.leave_scope(base);
        self.put(FRAME, parent);
        self.put(h + 16, 0);
        self.put(CUR, resume);
        result
    }

    fn leave_scope(self, base: u32) {
        let bytes = (self.get(NS) - base) * ROW;
        if bytes != 0 {
            unsafe { write_bytes(self.ptr(self.symbol(base)) as *mut u8, 0, bytes as usize); }
        }
        self.put(NS, base);
    }

    fn assignment(self, depth: u32) -> u32 {
        let t = self.advance();
        if self.get(t) != IDENT { return self.fail(UNSUPPORTED); }
        let s = self.reference(t);
        if s == 0 || !matches!(self.get(s + ROLE), LOCAL | OUT_PARAM) {
            return self.fail(UNSUPPORTED);
        }
        if self.get(s + CONST) != 0 {
            self.diagnostic(t, 3025, false);
            say!(self, "l-value specifies const object");
            return self.rejected();
        }
        let old = self.get(s + DATA);
        if old == 0 { return self.fail(UNSUPPORTED); }
        let w = self.get(s + WIDTH);
        let dot = self.current();
        let sw = if self.eat(b'.') { need!(self.selector(w, dot)) } else { 0 };
        let lhs = if sw == 0 { old } else {
            need!(self.select(old, sw >> 8, sw & 255, false))
        };
        let operator = self.advance();
        let op = if is!(self, operator, "=") { 0 } else if is!(self, operator, "+=") { 43 }
            else if is!(self, operator, "-=") { 45 } else if is!(self, operator, "*=") { 42 }
            else if is!(self, operator, "/=") { 47 } else { return self.fail(UNSUPPORTED); };
        let start = self.current();
        let mut v = need!(self.expr(0, depth + 1));
        if op != 0 { v = need!(self.binary(op, lhs, v)); }
        let base = self.get(old + TRUTH);
        let value = need!(self.convert(v, base << 12 | self.width(lhs), start));
        let updated = if sw == 0 { value } else {
            // Read the whole right side before replacing even the first lane.
            let list = need!(self.take(16));
            for j in 0..w {
                let mut lane = need!(self.select(old, 1, j, false));
                let mut seen = false;
                for k in 0..(sw >> 8) {
                    if sw >> (2 * k) & 3 == j {
                        if seen { return self.fail(UNSUPPORTED); }
                        seen = true;
                        lane = need!(self.select(value, 1, k, false));
                    }
                }
                self.put(list + 4 * j, lane);
            }
            self.typed(need!(self.cat(list, w)), base)
        };
        self.put(s + DATA, need!(updated));
        self.put(s + REFERRED, 1);
        self.finish()
    }

    fn statement(self, depth: u32) -> u32 {
        if depth > MAX_DEPTH { return self.fail(LIMIT); }
        if self.eat(b';') { return 1; }
        if self.eat(b'{') {
            while !self.eat(b'}') { need!(self.statement(depth + 1)); }
            return 1;
        }
        if !is!(self, self.current(), "if") { return self.assignment(depth); }
        self.advance();
        need!(self.expect(b'('));
        let test = need!(self.truth(need!(self.expr(0, depth + 1))));
        if self.width(test) != 1 { return self.fail(UNSUPPORTED); }
        need!(self.expect(b')'));
        let n = self.get(NS);
        let saved = need!(self.take(n * 8));
        for j in 0..n {
            self.put(saved + j * 8, self.get(self.symbol(j) + DATA));
        }
        need!(self.statement(depth + 1));
        for j in 0..n {
            let p = self.symbol(j) + DATA;
            self.put(saved + 8 * j + 4, self.get(p));
            self.put(p, self.get(saved + j * 8));
        }
        if is!(self, self.current(), "else") {
            self.advance();
            need!(self.statement(depth + 1));
        }
        for j in 0..n {
            let p = self.symbol(j) + DATA;
            let a = self.get(saved + 8 * j + 4);
            let b = self.get(p);
            if a != b { self.put(p, need!(self.choose(test, a, b))); }
        }
        1
    }

    // A counted loop has a scalar int counter, an invariant bound and a unit step.
    // Locate the end without evaluating the body, even for zero iterations.
    fn counted(self) -> u32 {
        let start = self.advance();
        need!(self.expect(b'('));
        let scope = self.get(NS);
        let local = self.ty(self.current()) == INT_TYPE;
        if local { self.advance(); }
        let name = need!(self.ident());
        let counter = if local {
            need!(self.declare(name, INT_TYPE, LOCAL, false))
        } else { self.lookup(name) };
        if counter == 0 || self.get(counter + TYPE) != SIGNED || self.get(counter + WIDTH) != 1
            || self.get(counter + ROLE) != LOCAL || self.get(counter + CONST) != 0
        { return self.fail(UNSUPPORTED); }
        need!(self.expect(b'='));
        let initial = need!(self.expr(0, 0));
        if self.width(initial) != 1 { return self.fail(UNSUPPORTED); }
        self.put(counter + DATA, need!(self.cast(initial, INT_TYPE)));
        need!(self.expect(b';'));
        if !self.same(name, self.advance()) { return self.fail(UNSUPPORTED); }
        let cmp = self.advance();
        if !is!(self, cmp, "<") && !is!(self, cmp, ">")
            && !is!(self, cmp, "<=") && !is!(self, cmp, ">=")
        { return self.fail(UNSUPPORTED); }
        let bound_token = self.current();
        let bound = need!(self.expr(0, 0));
        if self.width(bound) != 1 || !matches!(self.get(bound), LITERAL | UNIFORM) {
            return self.fail(UNSUPPORTED);
        }
        need!(self.expect(b';'));
        let prefix = !self.same(name, self.current());
        if !prefix { self.advance(); }
        let step = self.advance();
        if prefix && !self.same(name, self.advance()) { return self.fail(UNSUPPORTED); }
        let sign = if is!(self, step, "++") { 1.0 } else if is!(self, step, "--") { -1.0 }
            else { return self.fail(UNSUPPORTED); };
        need!(self.expect(b')'));
        let body = self.current();
        if self.eat(b'{') { need!(self.skip_group(123, 125)); }
        else {
            while !self.eat(b';') {
                if self.get(self.current()) == EOF || self.punctuation(self.current()) == 125 {
                    return self.syntax(self.current());
                }
                self.advance();
            }
        }
        let end = self.current();
        let changing = need!(self.take(self.get(NS) * 4));
        let mut t = body;
        while t < end {
            let op = t + TOKEN;
            if is!(self, op, "=") || is!(self, op, "+=") || is!(self, op, "-=")
                || is!(self, op, "*=") || is!(self, op, "/=")
            {
                if self.punctuation(t - TOKEN) == 46 { return self.fail(UNSUPPORTED); }
                let s = self.lookup(t);
                if s == 0 || s == counter || self.get(s + ROLE) != LOCAL {
                    return self.fail(UNSUPPORTED);
                }
                self.put(changing + (s - self.get(SYM)) / ROW * 4, 1);
            }
            t += TOKEN;
        }
        t = bound_token;
        while t < step && self.punctuation(t) != 59 {
            if self.get(t) == IDENT {
                let s = self.lookup(t);
                if s == counter || s != 0
                    && self.get(changing + (s - self.get(SYM)) / ROW * 4) != 0
                {
                    return self.fail(UNSUPPORTED);
                }
            }
            t += TOKEN;
        }
        let runtime = self.get(bound) != LITERAL || self.get(initial) != LITERAL;
        let delta = need!(self.literal(sign, 1));
        self.put(delta + TRUTH, SIGNED);
        if runtime {
            if !self.three() {
                self.diagnostic(start, 3511, false);
                say!(self, "unable to unroll loop, loop does not appear to ");
                say!(self, "terminate in a timely manner (1024 iterations)");
                return self.rejected();
            }
            if self.get(LOOP) != 0 { return self.fail(UNSUPPORTED); }
            self.put(LOOP, 1);
            for j in 0..self.get(NS) {
                let s = self.symbol(j);
                if s != counter && self.get(changing + j * 4) == 0 { continue; }
                let w = self.get(s + WIDTH);
                let value = self.get(s + DATA);
                let reg = need!(self.temp(w));
                self.put(reg + CARRIED, 1);
                need!(self.instruction(MOV, reg, mask(w), value, 0, 0));
                let read = need!(self.operand(TEMP, reg, w));
                self.put(read + TRUTH, self.get(value + TRUTH));
                self.put(changing + j * 4, read);
                self.put(s + DATA, read);
            }
            let limit = need!(self.operand(INT_DEF, 0, 1));
            need!(self.instruction(REP, u32::MAX, 0, limit, 0, 0));
        }
        let mut count = 0;
        loop {
            let test = need!(self.compare(cmp, self.get(counter + DATA), bound));
            if runtime {
                let stop = need!(self.math(SUB, need!(self.literal(1.0, 1)), test, 0));
                let zero = need!(self.literal(0.0, 1));
                need!(self.instruction(BREAKC, u32::MAX, 5 << 16, stop, zero, 0));
            } else {
                if self.get(test) != LITERAL { return self.fail(UNSUPPORTED); }
                if self.lane(test, 0) == 0 { break; }
                if count >= 1024 { return self.fail(LIMIT); }
            }
            self.put(CUR, body);
            need!(self.statement(0));
            if self.current() != end { return self.fail(UNSUPPORTED); }
            let next = need!(self.binary(43, self.get(counter + DATA), delta));
            self.put(counter + DATA, next);
            if runtime { break; }
            count += 1;
        }
        if runtime {
            for j in 0..self.get(NS) {
                let into = self.get(changing + j * 4);
                if into == 0 { continue; }
                let s = self.symbol(j);
                let value = self.get(s + DATA);
                if !self.equal(into, value) {
                    let bits = mask(self.width(into));
                    need!(self.instruction(MOV, self.id(into), bits, value, 0, 0));
                }
                self.put(s + DATA, into);
            }
            need!(self.instruction(ENDREP, u32::MAX, 0, 0, 0, 0));
        }
        self.leave_scope(scope);
        self.put(CUR, end);
        1
    }

    fn body(self, name: u32, width: u32, sem: u32) -> u32 {
        let mut result = 0;
        let record = self.get(RETURN_TYPE);
        if record != 0 && sem != 0 { return self.fail(UNSUPPORTED); }
        while !self.eat(b'}') {
            if self.eat(b';') { continue; }
            let mut t = self.current();
            if self.get(t) == EOF { return self.syntax(t); }
            if result != 0 { return self.fail(UNSUPPORTED); }
            if is!(self, t, "return") {
                self.advance();
                if record != 0 {
                    let owner = self.get(RETURN_LOCAL);
                    if owner == 0 || !self.same(self.current(), owner) {
                        return self.fail(UNSUPPORTED);
                    }
                    self.advance();
                    need!(self.finish());
                    result = 1;
                    continue;
                }
                if self.eat(b';') {
                    if width == 0 { result = 1; continue; }
                    self.diagnostic(t, 3080, false);
                    self.quoted(name);
                    say!(self, ": function must return a value");
                    return self.rejected();
                }
                if width == 0 {
                    self.diagnostic(t, 3079, false);
                    self.quoted(name);
                    say!(self, ": void functions cannot return a value");
                    return self.rejected();
                }
                let start = self.current();
                let x = need!(self.expr(0, 0));
                need!(self.finish());
                result = need!(self.convert(x, width, start));
                continue;
            }
            if record != 0 && self.same(t, record) {
                if self.get(RETURN_LOCAL) != 0 { return self.fail(UNSUPPORTED); }
                self.advance();
                let owner = need!(self.ident());
                self.put(RETURN_LOCAL, owner);
                need!(self.members(t, owner, true));
                if self.eat(b'=') {
                    if !self.eat(b'(') || !self.same(self.advance(), record) || !self.eat(b')')
                        || !is!(self, self.advance(), "0")
                    { return self.fail(UNSUPPORTED); }
                }
                need!(self.finish());
                continue;
            }
            let constant = is!(self, t, "const");
            if constant { self.advance(); t = self.current(); }
            let ty = self.ty(t);
            if ty != 0 {
                self.advance();
                loop {
                    let var = need!(self.ident());
                    need!(self.variable(var, ty, LOCAL, false, constant));
                    if !self.eat(b',') { break; }
                }
                need!(self.finish());
                continue;
            }
            if is!(self, t, "clip") || is!(self, t, "discard") {
                need!(self.discard(t));
                continue;
            }
            if is!(self, t, "for") { need!(self.counted()); }
            else { need!(self.statement(0)); }
        }
        if self.get(self.current()) != EOF { return self.fail(UNSUPPORTED); }
        if record != 0 && result == 0 { return self.fail(UNSUPPORTED); }
        for j in 0..self.get(NS) {
            let s = self.symbol(j);
            if self.get(s + ROLE) != OUT_PARAM { continue; }
            if width != 0 || self.get(s + REFERRED) == 0 { return self.fail(UNSUPPORTED); }
            if self.get(s + SEM) == 0 {
                self.diagnostic(self.get(s + NAME), 3503, false);
                self.quoted(self.get(s + NAME));
                say!(self, ": output parameter ");
                self.quoted(self.get(s + NAME));
                say!(self, " is missing a semantic");
                return self.rejected();
            }
            self.put(s + ROLE, OUTPUT);
            let bits = mask(self.get(s + WIDTH));
            self.put(s + MASK, bits);
            need!(self.instruction(MOV, OUT | s, bits, self.get(s + DATA), 0, 0));
        }
        if width == 0 { return 1; }
        if result == 0 {
            self.diagnostic(name, 3507, false);
            self.quoted(name);
            say!(self, ": Not all control paths return a value");
            return self.rejected();
        }
        if sem == 0 {
            self.diagnostic(name, 3503, false);
            self.quoted(name);
            say!(self, ": output parameter ");
            self.quoted(name);
            say!(self, " is missing a semantic");
            return self.rejected();
        }
        let out = need!(self.declare(name, width, OUTPUT, false));
        need!(self.semantic(out, sem));
        if self.get(out + USAGE) >= 14 {
            self.diagnostic(name, 4503, false);
            say!(self, "unknown output semantic ");
            self.quoted(sem);
            return self.rejected();
        }
        self.put(out + MASK, mask(width));
        self.instruction(MOV, OUT | out, mask(width), result, 0, 0)
    }

    fn parse(self) -> u32 {
        let base = need!(self.take(self.get(NT).min(512) * ROW));
        self.put(SYM, base);
        while self.get(self.current()) != EOF {
            if self.eat(b';') { continue; }
            if is!(self, self.current(), "struct") {
                self.advance();
                need!(self.structure());
                continue;
            }
            let mut row = self.packing();
            let mut role = GLOBAL;
            let mut constant = false;
            loop {
                let t = self.current();
                if is!(self, t, "static") { role = STATIC; }
                else if is!(self, t, "const") { constant = true; }
                else if is!(self, t, "row_major") { row = true; }
                else if is!(self, t, "column_major") { row = false; }
                else if !is!(self, t, "uniform") && !is!(self, t, "extern") { break; }
                self.advance();
            }
            let t = self.advance();
            let ty = self.ty(t);
            if ty == 0 && !is!(self, t, "void") {
                if self.get(t) != IDENT { return self.syntax(t); }
                if self.record(t) == 0 { return self.fail(UNSUPPORTED); }
            }
            let name = need!(self.ident());
            if self.eat(b'(') {
                if !self.entry(name) {
                    if ty > 4 && ty < BOOL_TYPE { return self.fail(UNSUPPORTED); }
                    need!(self.helper(name, ty));
                    continue;
                }
                if ty > 4 { return self.fail(UNSUPPORTED); }
                if ty == 0 && !is!(self, t, "void") { self.put(RETURN_TYPE, t); }
                self.put(FUNCTION, name);
                need!(self.params());
                let sem = if self.eat(b':') { need!(self.ident()) } else { 0 };
                if self.eat(b';') { break; }
                need!(self.expect(b'{'));
                return self.body(name, ty, sem);
            }
            if ty == 0 {
                let record = self.record(t);
                if record == 0 || role != GLOBAL { return self.fail(UNSUPPORTED); }
                let count = self.get(record + 12);
                if count == 0 || count > 256 { return self.fail(LIMIT); }
                let s = need!(self.declare(name, 1, GLOBAL, false));
                self.put(s + CLASS, 5);
                self.put(s + TYPE, 0);
                self.put(s + WIDTH, count);
                self.put(s + RECORD, record);
                need!(self.binding(s));
                need!(self.finish());
                continue;
            }
            need!(self.variable(name, ty, role, row, constant));
            while self.eat(b',') {
                let next = need!(self.ident());
                need!(self.variable(next, ty, role, row, constant));
            }
            need!(self.finish());
        }
        if self.get(self.current()) != EOF { return self.fail(UNSUPPORTED); }
        self.diagnostic(0, 3501, false);
        self.write(39);
        if self.get(ENTRY_LEN) == 0 { say!(self, "main"); }
        else { self.text(self.address(ENTRY), self.get(ENTRY_LEN)); }
        say!(self, "': entrypoint not found");
        self.rejected()
    }


    fn prune(self) {
        let mut i = self.get(TAIL);
        while i != 0 {
            let r = self.get(i + DEST);
            if r & OUT == 0 && self.get(r + READS) == 0 && self.get(r + CARRIED) == 0 {
                self.put(i, 0);
            } else {
                if r & OUT == 0 { self.put(r + WRITERS, self.get(r + WRITERS) + 1); }
                for j in 0..3 {
                    let v = self.get(i + SOURCES + j * 4);
                    if self.get(v) == TEMP {
                        let p = self.id(v) + READS;
                        self.put(p, self.get(p) + 1);
                    }
                }
            }
            i = self.get(i + PREV);
        }
    }

    fn single(self, v: u32) -> u32 {
        if self.get(v) != TEMP { return 0; }
        let r = self.id(v);
        if self.get(r + CARRIED) != 0 { return 0; }
        if self.get(r + READS) == 1 && self.get(r + WRITERS) == 1 { self.get(r + MAKER) }
        else { 0 }
    }

    fn port(self, v: u32) -> u32 {
        if self.get(v) == UNIFORM { 1 + self.get(self.id(v) + REGISTER) + self.get(v + DELTA) }
        else if self.get(v) == DEF { 1 + self.id(v) }
        else { 0 }
    }

    // A producer cannot be moved into or out of a loop, even with one static use.
    fn same_region(self, maker: u32, use_at: u32) -> bool {
        if self.get(LOOP) == 0 { return true; }
        let mut p = maker;
        while p != use_at {
            if p == 0 || control(self.get(p)) { return false; }
            p = self.get(p + LINK);
        }
        true
    }

    fn fuse(self, i: u32) -> u32 {
        let op = self.get(i);
        for j in 0..2 {
            let v = self.get(i + SOURCES + j * 4);
            let maker = self.single(v);
            if self.get(maker) != MUL || self.get(v + MODIFIER) > 1 { continue; }
            if !self.same_region(maker, i) { continue; }
            let other = self.get(i + SOURCES + 4 - j * 4);
            let a = self.get(maker + SOURCES);
            let b = self.get(maker + SOURCES + 4);
            if !self.pixel() {
                let mut key = 0;
                let mut imm = 0;
                let mut legal = true;
                for k in 0..3 {
                    let src = if k == 0 { a } else if k == 1 { b } else { other };
                    if self.get(src) == LITERAL {
                        if imm != 0 && !self.equal(src, imm) { legal = false; }
                        imm = src;
                    }
                    let port = self.port(src);
                    if port != 0 {
                        if key != 0 && key != port { legal = false; }
                        key = port;
                    }
                }
                if !legal || key != 0 && imm != 0 { continue; }
            }
            let sw = self.swizzle(v);
            let flip = (self.get(v + MODIFIER) != 0) != (op == SUB && j == 1);
            let c = if op == SUB && j == 0 {
                need!(self.select(other, self.width(other), 0xe4, true))
            } else { other };
            self.put(i, MAD);
            self.put(i + SOURCES, need!(self.select(a, 4, sw, flip)));
            self.put(i + SOURCES + 4, need!(self.select(b, 4, sw, false)));
            self.put(i + SOURCES + 8, c);
            self.put(maker, 0);
            break;
        }
        1
    }

    fn legacy_fold(self, i: u32) {
        let a = self.get(i + SOURCES);
        let b = self.get(i + SOURCES + 4);
        if self.get(i) == MUL {
            let k = if self.get(a) == LITERAL { a } else { b };
            let shift = if self.all(k, 2.0) { 1 } else if self.all(k, 4.0) { 2 }
                else if self.all(k, 0.5) { 15 } else if !self.fourth() { 0 }
                else if self.all(k, 8.0) { 3 } else if self.all(k, 0.25) { 14 }
                else if self.all(k, 0.125) { 13 } else { 0 };
            if shift != 0 {
                self.put(i, MOV);
                self.put(i + FLAGS, shift << 24);
                self.put(i + SOURCES, if k == a { b } else { a });
                self.put(i + SOURCES + 4, 0);
            }
        }
    }

    fn merge(self, i: u32) -> u32 {
        if self.get(self.get(i + LINK)) == KILL { return 1; }
        let v = self.get(i + SOURCES);
        if self.get(v) != TEMP || self.get(v + MODIFIER) != 0 { return 1; }
        let r = self.id(v);
        let dest = self.get(i + DEST);
        if self.get(r + CARRIED) != 0 || dest & OUT == 0 && self.get(dest + CARRIED) != 0 {
            return 1;
        }
        if !self.same_region(self.get(r + MAKER), i) { return 1; }
        let bits = self.get(i + WRITE);
        let flags = self.get(i + FLAGS);
        if self.get(r + READS) != 1 || flags & !SAT != 0 { return 1; }
        if dest & OUT != 0 {
            if flags != 0 || bits != mask(self.get(r + SPAN))
                || self.swizzle(v) & mask(2 * self.width(v)) != 0xe4 & mask(2 * self.width(v))
            { return 1; }
            let mut j = self.get(HEAD);
            while j != i {
                if self.get(j) != 0 && self.get(j + DEST) == r {
                    if sample(self.get(j)) || self.legacy() && !self.fourth()
                        && self.get(r + WRITERS) > 1
                        && !matches!(self.get(j + WRITE), 7 | 8 | 15)
                    { return 1; }
                }
                j = self.get(j + LINK);
            }
            j = self.get(HEAD);
            while j != i {
                if self.get(j + DEST) == r { self.put(j + DEST, dest); }
                j = self.get(j + LINK);
            }
        } else {
            let j = self.single(v);
            if j == 0 || self.get(j) == 0 || sample(self.get(j))
                || flags != 0 && self.get(j + FLAGS) != 0 || self.get(j + DEST) != r
            { return 1; }
            if component(self.get(j)) {
                let mut sw = 0;
                for k in 0..4 {
                    let lane = if bits & 1 << k == 0 { bits.trailing_zeros() } else { k };
                    sw |= self.lane(v, lane) << (2 * k);
                }
                for k in 0..3 {
                    let p = j + SOURCES + 4 * k;
                    if self.get(p) != 0 {
                        self.put(p, need!(self.select(self.get(p), 4, sw, false)));
                    }
                }
            }
            self.put(j + DEST, dest);
            self.put(j + WRITE, bits);
            self.put(j + FLAGS, self.get(j + FLAGS) | flags);
        }
        self.put(i, 0);
        1
    }

    fn optimize(self) -> u32 {
        self.prune();
        let mut i = self.get(HEAD);
        while i != 0 {
            if self.get(i) == ADD || self.get(i) == SUB { need!(self.fuse(i)); }
            i = self.get(i + LINK);
        }
        i = self.get(HEAD);
        while i != 0 {
            if self.get(i) != 0 {
                if self.legacy() { self.legacy_fold(i); }
                if self.get(i) == MOV { need!(self.merge(i)); }
            }
            i = self.get(i + LINK);
        }
        i = self.get(HEAD);
        while i != 0 {
            if self.get(i) != 0 {
                for j in 0..3 {
                    let v = self.get(i + SOURCES + j * 4);
                    if self.get(v) == ATTRIBUTE || self.get(v) == SPECIAL {
                        self.put(self.id(v) + READ, 1);
                    }
                }
            }
            i = self.get(i + LINK);
        }
        1
    }

    fn registers(self, s: u32) -> u32 {
        if self.get(s + CLASS) == 2 { self.get(s + ROWS) }
        else if matches!(self.get(s + CLASS), 3 | 5) { self.get(s + WIDTH) }
        else { self.get(s + ELEMENTS) }
    }

    fn occupied(self, set: u32, at: u32, n: u32, skip: u32) -> bool {
        for j in 0..self.get(NS) {
            let s = self.symbol(j);
            if s == skip || self.get(s + FILE) != set { continue; }
            let first = self.get(s + REGISTER);
            if at + n > first && first + self.registers(s) > at { return true; }
        }
        false
    }

    fn invalid_io(self, s: u32, input: bool) -> u32 {
        self.diagnostic(self.get(FUNCTION), if input { 4502 } else { 4503 }, false);
        say!(self, "invalid ");
        self.target();
        if input { say!(self, " input semantic '"); }
        else { say!(self, " output semantic '"); }
        let sem = self.get(s + SEM);
        let usage = self.get(s + USAGE);
        if usage == 0 { say!(self, "POSITION"); }
        else if usage == 10 { say!(self, "COLOR"); }
        else if usage == 12 { say!(self, "DEPTH"); }
        else {
            for j in 0..self.get(sem + SIZE) {
                let c = self.ch(self.get(sem + START) + j);
                if digit(c) || c == 95 { break; }
                self.write(c & !32);
            }
        }
        self.decimal(self.get(s + INDEX));
        self.write(39);
        if !input && self.legacy() { say!(self, ": the colour is the only result"); }
        self.rejected()
    }

    fn bind(self) -> u32 {
        let mut count = 0;
        let mut outputs = 0;
        for explicit in (0..2).rev() {
            for j in 0..self.get(NS) {
                let s = self.symbol(j);
                let role = self.get(s + ROLE);
                if (role != PARAM && role != GLOBAL) || self.get(s + REFERRED) == 0
                    || self.get(s + EXPLICIT) != explicit { continue; }
                let set = if self.get(s + CLASS) == 4 { 10 } else { 2 };
                let n = self.registers(s);
                let mut r = self.get(s + REGISTER);
                while self.occupied(set, r, n, s) {
                    if explicit != 0 {
                        while !self.occupied(set, r, 1, s) { r += 1; }
                        self.diagnostic(self.get(FUNCTION), 3115, false);
                        self.write(39);
                        if role == PARAM { self.write(36); }
                        self.token_text(self.get(s + NAME));
                        self.write(39);
                        say!(self, ": register ");
                        self.write(if set == 2 { 102 } else { 115 });
                        self.decimal(r);
                        say!(self, " is already in use");
                        return self.rejected();
                    }
                    r += 1;
                }
                if r + n > 2048 { return self.fail(LIMIT); }
                self.put(s + FILE, set);
                self.put(s + REGISTER, r);
            }
        }
        for j in 0..self.get(NS) {
            let s = self.symbol(j);
            let u = self.get(s + USAGE);
            let index = self.get(s + INDEX);
            if self.get(s + ROLE) == INPUT && self.get(s + READ) != 0 {
                if u >= 14 {
                    self.put(s + FILE, 17);
                    self.put(s + REGISTER, u - 14);
                } else if !self.pixel() || self.three() {
                    if count >= if self.pixel() { 10 } else { 16 } {
                        return self.fail(UNSUPPORTED);
                    }
                    self.put(s + FILE, 1);
                    self.put(s + REGISTER, count);
                    count += 1;
                } else {
                    let bound = if self.fourth() { 6 } else if self.legacy() { 4 } else { 8 };
                    if !(u == 10 && index < 2 || u == 5 && index < bound) {
                        // The modern backend aborts when reading an unassigned input.
                        if !self.legacy() { return self.fail(UNSUPPORTED); }
                        return self.invalid_io(s, true);
                    }
                    self.put(s + FILE, if u == 10 { 1 } else { 3 });
                    self.put(s + REGISTER, index);
                }
            }
            if self.get(s + ROLE) != OUTPUT { continue; }
            if self.pixel() {
                if self.legacy() {
                    if u != 10 || index != 0 { return self.invalid_io(s, false); }
                } else if u == 10 && index < 4 {
                    self.put(s + FILE, 8);
                    self.put(s + REGISTER, index);
                } else if u == 12 { self.put(s + FILE, 9); }
                else { return self.invalid_io(s, false); }
            } else if self.three() {
                if outputs >= 12 { return self.invalid_io(s, false); }
                self.put(s + FILE, 6);
                self.put(s + REGISTER, outputs);
                outputs += 1;
            }
            else if u == 0 || u == 9 || u == 11 || u == 4 {
                self.put(s + FILE, 4);
                self.put(s + REGISTER, if u == 11 { 1 } else if u == 4 { 2 } else { 0 });
            } else if u == 10 && index < 2 || u == 5 && index < 8 {
                self.put(s + FILE, if u == 10 { 5 } else { 6 });
                self.put(s + REGISTER, index);
            } else { return self.invalid_io(s, false); }
        }
        1
    }


    fn def(self, j: u32) -> u32 { self.get(DEFS) + j * 24 }

    fn find(self, d: u32, x: u32) -> u32 {
        for j in 0..self.get(d + 4) {
            if self.get(d + 8 + 4 * j) == x { return j; }
        }
        4
    }

    fn place_literal(self, v: u32, bits: u32) -> u32 {
        let legacy = self.legacy();
        let mut n = self.width(v);
        let mut v = v;
        if legacy {
            if bits.count_ones() == 1 { n = 1; }
            let sw = if n == 1 { bits.trailing_zeros() } else { 0xe4 };
            v = need!(self.select(v, n, sw, false));
            for j in 0..n {
                let x = f32::from_bits(self.lane(v, j));
                if x < -1.0 || x > 1.0 {
                    if self.get(CLAMPED) == 0 {
                        self.diagnostic(self.get(FUNCTION), 4704, true);
                        say!(self, "literal values outside range -1 to 1 ");
                        say!(self, "are clamped on all ps_1_x shading models\n");
                        self.put(CLAMPED, 1);
                    }
                    self.put(v + PARTS + 4 * j, x.max(-1.0).min(1.0).to_bits());
                }
            }
        }
        let mut chosen = 0;
        for i in 0..self.get(ND) {
            let d = self.def(i);
            let mut add = 0;
            for k in 0..n {
                let x = self.lane(v, k);
                if legacy {
                    if self.get(d + 8 + 4 * k) != x { add += 1; }
                } else if self.find(d, x) == 4 {
                    let mut duplicate = false;
                    for j in 0..k { duplicate |= self.lane(v, j) == x; }
                    if !duplicate { add += 1; }
                }
            }
            if add == 0 && (!legacy || n == self.get(d + 4)) { chosen = d; break; }
            if chosen == 0 && !legacy && add + self.get(d + 4) <= 4 { chosen = d; }
        }
        if chosen == 0 {
            let count = self.get(ND);
            chosen = self.def(count);
            let mut r = if count == 0 { 0 } else { self.get(self.def(count - 1)) + 1 };
            while self.occupied(2, r, 1, 0) { r += 1; }
            if r > 2047 { return self.fail(LIMIT); }
            self.put(chosen, r);
            self.put(ND, count + 1);
        }
        let src = need!(self.operand(DEF, self.get(chosen), n));
        if legacy {
            self.put(chosen + 4, n);
            for j in 0..4 { self.put(chosen + 8 + j * 4, self.lane(v, j)); }
            if n == 1 { self.put(src + PARTS, 3); }
        } else {
            for j in 0..n {
                let x = self.lane(v, j);
                let mut k = self.find(chosen, x);
                if k == 4 {
                    k = self.get(chosen + 4);
                    if k >= 4 { return self.fail(LIMIT); }
                    self.put(chosen + 8 + k * 4, x);
                    self.put(chosen + 4, k + 1);
                }
                self.put(src + PARTS + j * 4, k);
            }
        }
        src
    }

    fn lanes(self, i: u32, k: u32) -> u32 {
        let op = self.get(i);
        if component(op) { return self.get(i + WRITE); }
        if scalar(op) || op == DP2 && k == 2 { return 1; }
        let count = self.width(self.get(i + SOURCES + k * 4));
        mask(if op == DP3 { 3.min(count) } else if op == DP2 { 2.min(count) } else { count })
    }

    fn literals(self) -> u32 {
        self.put(DEFS, need!(self.take(self.get(COUNT_IR) * 3 * 24)));
        for width in (1..=4).rev() {
            let mut i = self.get(HEAD);
            while i != 0 {
                if self.get(i) != 0 {
                    for k in 0..3 {
                        let p = i + SOURCES + k * 4;
                        let v = self.get(p);
                        if self.get(v) == LITERAL && (self.legacy() || self.width(v) == width) {
                            self.put(p, need!(self.place_literal(v, self.lanes(i, k))));
                        }
                    }
                }
                i = self.get(i + LINK);
            }
            if self.legacy() { break; }
        }
        1
    }

    fn insert(self, i: u32, op: u32, a: u32, b: u32) -> u32 {
        let w = self.width(a);
        let r = need!(self.temp(w));
        let j = need!(self.take(INST));
        self.put(j, op);
        self.put(j + DEST, r);
        self.put(j + WRITE, mask(w));
        self.put(j + SOURCES, a);
        self.put(j + SOURCES + 4, b);
        self.put(j + LINK, i);
        let before = self.get(i + PREV);
        self.put(j + PREV, before);
        self.put(i + PREV, j);
        if before == 0 { self.put(HEAD, j); } else { self.put(before + LINK, j); }
        self.put(COUNT_IR, self.get(COUNT_IR) + 1);
        self.operand(TEMP, r, w)
    }

    // Rewrite reads of an input or a constant whose physical lane is already known.
    // Do this before placing literals so that a selector is packed in program order.
    fn legacy_lanes(self) -> u32 {
        let mut i = self.get(HEAD);
        while i != 0 {
            let op = self.get(i);
            let bits = self.get(i + WRITE);
            if op != 0 && component(op) && self.get(i + DEST) & OUT != 0 {
                let mut split = false;
                for k in 0..3 {
                    let p = i + SOURCES + k * 4;
                    let v = self.get(p);
                    if !matches!(self.get(v), ATTRIBUTE | UNIFORM) { continue; }
                    let first = self.lane(v, bits.trailing_zeros());
                    let mut plain = true;
                    let mut same = true;
                    for j in 0..4 {
                        if bits & 1 << j != 0 {
                            let x = self.lane(v, j);
                            plain &= x == j;
                            same &= x == first;
                        }
                    }
                    if plain { continue; }
                    if self.fourth() {
                        split |= !same;
                    } else if same && first < 3 && !(bits == 8 && first == 2)
                        && self.swizzle(v) == first * 85
                    {
                        let whole = need!(self.operand(self.get(v), self.id(v), 4));
                        self.put(whole + DELTA, self.get(v + DELTA));
                        self.put(whole + MODIFIER, self.get(v + MODIFIER));
                        let selector = need!(self.literal(0.0, 4));
                        self.put(selector + PARTS + first * 4, 1.0f32.to_bits());
                        self.put(p, need!(self.insert(i, DP3, whole, selector)));
                    }
                }
                if split {
                    let mut rest = bits;
                    while rest.count_ones() > 1 {
                        let j = need!(self.take(INST));
                        self.copy(j, i, INST);
                        let before = self.get(i + PREV);
                        if before == 0 { self.put(HEAD, j); }
                        else { self.put(before + LINK, j); }
                        self.put(j + LINK, i);
                        self.put(i + PREV, j);
                        self.put(j + WRITE, 1 << rest.trailing_zeros());
                        rest &= rest - 1;
                        self.put(COUNT_IR, self.get(COUNT_IR) + 1);
                    }
                    self.put(i + WRITE, rest);
                }
            }
            i = self.get(i + LINK);
        }
        1
    }

    fn legalize(self) -> u32 {
        let mut i = self.get(HEAD);
        while i != 0 {
            let op = self.get(i);
            if op != 0 {
                let mut input = 0;
                let mut constant = 0;
                for k in 0..3 {
                    let p = i + SOURCES + k * 4;
                    let mut v = self.get(p);
                    if v == 0 { break; }
                    if self.get(v + MODIFIER) >= 11 && !self.three()
                        && (self.pixel() || self.one())
                    {
                        if self.legacy() {
                            self.diagnostic(self.get(FUNCTION), 4532, false);
                            self.target();
                            say!(self, " has no absolute value");
                            return self.rejected();
                        }
                        let x = need!(self.select(v, self.width(v), 0xe4, false));
                        self.put(x + MODIFIER, 0);
                        let y = if self.pixel() { need!(self.insert(i, 35, x, 0)) } else {
                            let neg = need!(self.select(x, self.width(x), 0xe4, true));
                            need!(self.insert(i, MAX, x, neg))
                        };
                        if self.get(v + MODIFIER) == 12 { self.put(y + MODIFIER, 1); }
                        v = y;
                    }
                    let port = self.port(v);
                    let attr = self.get(v) == ATTRIBUTE;
                    let copy = if sample(op) {
                        port != 0 || self.get(v) == SPECIAL
                            || !self.three() && attr && self.get(self.id(v) + USAGE) == 10
                    } else if !self.pixel() {
                        if port != 0 && constant == 0 { constant = port; }
                        if attr && input == 0 { input = self.id(v); }
                        port != 0 && constant != port || attr && input != self.id(v)
                    } else { false };
                    if copy { v = need!(self.insert(i, MOV, v, 0)); }
                    self.put(p, v);
                }
            }
            i = self.get(i + LINK);
        }
        1
    }

    fn allocate(self) -> u32 {
        let mut i = self.get(HEAD);
        let mut time = 0;
        let mut first_out = u32::MAX;
        let mut arithmetic = false;
        let mut opened = 0;
        let mut closed = 0;
        while i != 0 {
            let op = self.get(i);
            if op != 0 {
                time += 1;
                if op == REP { opened = time; }
                if op == ENDREP { closed = time; }
                if self.legacy() && sample(op) && arithmetic { return self.fail(UNSUPPORTED); }
                arithmetic |= !sample(op);
                let r = self.get(i + DEST);
                if r & OUT == 0 { self.put(r + UNTIL, time); }
                else { first_out = first_out.min(time); }
                for k in 0..3 {
                    let v = self.get(i + SOURCES + k * 4);
                    if self.get(v) == TEMP {
                        self.put(self.id(v) + UNTIL, time);
                    } else if self.get(v) == ATTRIBUTE || self.get(v) == SPECIAL {
                        let s = self.id(v);
                        let mut bits = self.get(s + MASK);
                        for j in 0..4 {
                            if self.lanes(i, k) & 1 << j != 0 { bits |= 1 << self.lane(v, j); }
                        }
                        if self.legacy() {
                            if !sample(op) && self.get(s + FILE) == 3 {
                                return self.fail(UNSUPPORTED);
                            }
                            bits = if self.get(s + FILE) == 1 { 15 } else { 0 };
                        }
                        self.put(s + MASK, bits);
                    }
                }
            }
            i = self.get(i + LINK);
        }
        let busy = need!(self.take(64 * 16));
        i = self.get(HEAD);
        time = 0;
        let mut temps = 0;
        while i != 0 {
            let r = self.get(i + DEST);
            if self.get(i) != 0 {
                time += 1;
                if r & OUT == 0 && self.get(r + HOME) == 0 {
                    let w = self.get(r + SPAN);
                    let pin = self.get(r + PIN);
                    let mut end = self.get(r + UNTIL);
                    if time < opened && end > opened { end = end.max(closed); }
                    let mut reg = if pin != 0 { self.get(pin + REGISTER) } else { 0 };
                    let mut base = if self.legacy() && w == 1 { 3 } else { 0 };
                    let len = if self.legacy() && w == 2 { 3 } else { w };
                    if pin != 0 && !self.fourth() {
                        self.put(r + HOME, encoded(3, reg));
                    } else {
                        loop {
                            if reg >= 64 { return self.fail(LIMIT); }
                            let mut free = !self.legacy() || reg != 0 || end <= first_out;
                            let p = busy + reg * 16 + base * 4;
                            for k in 0..len { free &= self.get(p + k * 4) <= time; }
                            if free {
                                for k in 0..len { self.put(p + k * 4, end); }
                                self.put(r + HOME, encoded(0, reg));
                                self.put(r + LANENO, base);
                                if pin == 0 { temps = temps.max(reg + 1); }
                                break;
                            }
                            if pin != 0 { return self.fail(UNSUPPORTED); }
                            base += if w == 2 { 2 } else { 1 };
                            if self.legacy() || base + w > 4 {
                                reg += 1;
                                base = if self.legacy() && w == 1 { 3 } else { 0 };
                            }
                        }
                    }
                }
            }
            i = self.get(i + LINK);
        }
        self.put(COUNT_IR, time);
        if self.legacy() && !self.fourth() && temps > 2 { return self.fail(UNSUPPORTED); }
        self.put(TEMPS, temps);
        1
    }

    fn table_name(self, h: u32, names: u32, name: u32) -> u32 {
        let target = self.get(h + 24);
        if self.get(name + SIZE) == 6 && self.matches(name, 6, unsafe {
            read_unaligned(self.ptr(h + target) as *const u32) as u64
                | (read_unaligned(self.ptr(h + target + 4) as *const u16) as u64) << 32
        }, 0) { return target; }
        let n = self.get(names);
        for i in 0..n {
            let entry = names + 4 + i * 8;
            if self.same(self.get(entry), name) { return self.get(entry + 4); }
        }
        let offset = self.get(PEN) - h;
        self.put(names + 4 + n * 8, name);
        self.put(names + 8 + n * 8, offset);
        self.put(names, n + 1);
        self.token_text(name);
        self.write(0);
        offset
    }

    fn ctab(self) -> u32 {
        let mut count = 0;
        let mut members = 0;
        for j in 0..self.get(NS) {
            let s = self.symbol(j);
            let file = self.get(s + FILE);
            if file == 2 || file == 10 {
                count += 1;
                if self.get(s + CLASS) == 5 { members += self.get(s + WIDTH); }
            }
        }
        let size = 28 + count * 36 + members * 24;
        if size >= 32767 * 4 { return self.fail(LIMIT); }
        let names = need!(self.take(4 + (count + members) * 8));
        let start = need!(self.take(12 + size));
        self.put(CODE, start);
        let h = start + 12;
        self.put(start, self.get(MODEL));
        self.put(start + 8, 0x42415443);
        self.put(h, 28);
        self.put(h + 4, size);
        self.put(h + 8, self.get(MODEL));
        self.put(h + 12, count);
        if count != 0 { self.put(h + 16, 28); }
        let log_end = self.get(PEN);
        self.put(PEN, h + size);
        self.put(STOP, self.get(END));
        say!(self, "Bottlify HLSL compiler");
        self.write(0);
        let target = self.get(PEN) - h;
        self.put(h + 24, target);
        self.target();
        self.write(0);
        if self.get(STATUS) == LIMIT { return 0; }
        let mut index = 0;
        let mut info = h + 28 + count * 20;
        for j in 0..self.get(NS) {
            let s = self.symbol(j);
            let file = self.get(s + FILE);
            if file != 2 && file != 10 { continue; }
            let at = h + 28 + index * 20;
            let name = self.get(s + NAME);
            if self.get(s + ROLE) == GLOBAL {
                self.put(at, self.table_name(h, names, name));
            } else {
                self.put(at, self.get(PEN) - h);
                if self.get(s + ROLE) == PARAM { self.write(36); }
                self.token_text(name);
                self.write(0);
            }
            self.put(at + 4, (self.get(s + REGISTER) << 16) | if file == 2 { 2 } else { 3 });
            self.put(at + 8, self.registers(s));
            self.put(at + 12, info - h);
            self.put(info, self.get(s + CLASS) | self.get(s + TYPE) << 16);
            self.put(info + 4, self.get(s + ROWS) | self.get(s + WIDTH) << 16);
            self.put(info + 8, self.get(s + ELEMENTS));
            if self.get(s + CLASS) == 5 {
                let n = self.get(s + WIDTH);
                self.put(info + 8, 1 | n << 16);
                self.put(info + 12, info + 16 - h);
                info += n * 24;
            }
            info += 16;
            let x = self.get(s + DEFAULT);
            if x != 0 {
                let p = (self.get(PEN) + 3) & !3;
                if p + 16 > self.get(END) { return self.fail(LIMIT); }
                self.put(at + 16, p - h);
                for k in 0..self.width(x) { self.put(p + 4 * k, self.lane(x, k)); }
                self.put(PEN, p + 16);
            }
            index += 1;
        }
        // Member names follow all constant names and aligned default blocks.
        index = 0;
        for j in 0..self.get(NS) {
            let s = self.symbol(j);
            if !matches!(self.get(s + FILE), 2 | 10) { continue; }
            let at = h + 28 + index * 20;
            index += 1;
            if self.get(s + CLASS) != 5 { continue; }
            let n = self.get(s + WIDTH);
            let table = h + self.get(at + 12) + 16;
            let mut t = self.get(self.get(s + RECORD) + 4);
            for k in 0..n {
                let entry = table + k * 8;
                let field = table + n * 8 + k * 16;
                let w = self.ty(t);
                self.put(entry, self.table_name(h, names, t + TOKEN));
                self.put(entry + 4, field - h);
                self.put(field, (w > 1) as u32 | 3 << 16);
                self.put(field + 4, 1 | w << 16);
                self.put(field + 8, 1);
                t = self.next_member(t);
            }
        }
        let end = (self.get(PEN) + 3) & !3;
        self.put(FREE, end);
        self.put(PEN, log_end);
        self.put(STOP, self.get(TOK));
        if self.get(STATUS) == LIMIT || end - h >= 32767 * 4 { return self.fail(LIMIT); }
        self.put(start + 4, 0xfffe | (1 + (end - h) / 4) << 16);
        self.put(TABLE, end - h);
        1
    }


    fn opcode(self, op: u32, length: u32) -> u32 {
        if self.one() { op } else { op | length << 24 }
    }

    fn headers(self) -> u32 {
        for j in 0..self.get(ND) {
            let d = self.def(j);
            let p = need!(self.take(24));
            self.put(p, self.opcode(81, 5));
            self.put(p + 4, encoded(2, self.get(d)) | 15 << 16);
            for k in 0..4 { self.put(p + 8 + k * 4, self.get(d + 8 + k * 4)); }
        }
        if self.get(LOOP) != 0 {
            let p = need!(self.take(24));
            self.put(p, self.opcode(48, 5));
            self.put(p + 4, encoded(7, 0) | 15 << 16);
            self.put(p + 8, 255);
        }
        if self.legacy() { return 1; }
        for pass in 0..5 {
            for j in 0..self.get(NS) {
                let s = self.symbol(j);
                let file = self.get(s + FILE);
                let index = self.get(s + REGISTER);
                let mut bits = self.get(s + MASK);
                let mut usage = 0;
                if file == 1 || file == 3 {
                    if pass != 0 { continue; }
                    if !self.pixel() { bits = 15; }
                    bits |= self.get(s + CENTROID) << 6;
                    if !self.pixel() || self.three() {
                        usage = self.get(s + USAGE) | self.get(s + INDEX) << 16;
                    }
                } else if file == 17 {
                    if pass != 1 + index { continue; }
                    if index == 1 { bits = 15; }
                } else if self.get(s + ROLE) == OUTPUT && !self.pixel() && self.three() {
                    if pass != 3 { continue; }
                    usage = self.get(s + USAGE) | self.get(s + INDEX) << 16;
                } else if file == 10 {
                    if pass != 4 { continue; }
                    usage = self.get(s + READ) << 27;
                    bits = 15;
                } else { continue; }
                let p = need!(self.take(12));
                self.put(p, self.opcode(31, 2));
                self.put(p + 4, OUT | usage);
                self.put(p + 8, encoded(file, index) | bits << 16);
            }
        }
        1
    }

    fn source(self, i: u32, k: u32, base: u32) -> u32 {
        let v = self.get(i + SOURCES + k * 4);
        // REP reads an integer constant with the identity swizzle.
        if self.get(v) == INT_DEF { return encoded(7, 0) | (0xe4 << 16); }
        let id = self.id(v);
        let op = self.get(i);
        let bits = self.get(i + WRITE);
        let temp = self.get(v) == TEMP;
        let home = if temp { self.get(id + HOME) }
            else if self.get(v) == DEF { encoded(2, id) }
            else {
                encoded(self.get(id + FILE), self.get(id + REGISTER) + self.get(v + DELTA))
            };
        let offset = if temp { self.get(id + LANENO) } else { 0 };
        let mut sw = 0;
        if self.legacy() {
            let mut plain = true;
            let mut replicate = true;
            let lanes = self.lanes(i, k);
            let first = self.lane(v, lanes.trailing_zeros()) + offset;
            for j in 0..4 {
                if lanes & 1 << j != 0 {
                    let x = self.lane(v, j) + offset;
                    plain &= x == j + if component(op) { base } else { 0 };
                    replicate &= x == first;
                }
            }
            if plain { sw = 0xe4; }
            else if replicate && (self.fourth() || first == 3 || first == 2 && bits << base == 8) {
                sw = first * 85;
            } else if !replicate && !self.fourth() && op == MOV {
                self.diagnostic(self.get(FUNCTION), 4533, false);
                self.target();
                say!(self, " mov: a source is read as it is or with one component ");
                say!(self, "replicated -- alpha, or blue into alpha alone; this one is ");
                say!(self, "read as .");
                for j in 0..4 {
                    if lanes & 1 << j != 0 {
                        self.write(0x61626772u32 >> ((self.lane(v, j) + offset) * 8));
                    }
                }
                return self.rejected();
            } else { return self.fail(UNSUPPORTED); }
        } else {
            for j in 0..4 {
                let lane = if component(op) {
                    if bits << base & 1 << j != 0 { j - base } else { bits.trailing_zeros() }
                } else if scalar(op) || op == DP2 && k == 2 { 0 } else { j };
                let x = if self.get(v) == SAMPLER { j } else { self.lane(v, lane) + offset };
                sw |= x << (j * 2);
            }
        }
        home | sw << 16 | self.get(v + MODIFIER) << 24
    }

    fn register_limit(self, code: u32, limit: u32, count: u32) {
        if count <= limit { return; }
        self.diagnostic(self.get(FUNCTION), code, true);
        if code == 4505 { say!(self, "Temporary"); }
        else if code == 4510 { say!(self, "Sampler"); }
        else { say!(self, "Constant"); }
        say!(self, " register limit of ");
        self.decimal(limit);
        say!(self, " exceeded; ");
        self.decimal(count);
        say!(self, " registers needed to compile program\n");
    }

    fn slot_limit(self, texture: bool, separate: bool, limit: u32, count: u32) {
        if count <= limit { return; }
        self.diagnostic(self.get(FUNCTION), if texture { 5609 } else { 5608 }, true);
        say!(self, "Compiled shader code uses too many ");
        if texture { say!(self, "texture "); }
        else if separate { say!(self, "arithmetic "); }
        say!(self, "instruction slots (");
        self.decimal(count);
        say!(self, "). Max. allowed by the target (");
        self.target();
        say!(self, ") is ");
        self.decimal(limit);
        say!(self, ".\n");
    }

    fn machine(self) -> u32 {
        need!(self.ctab());
        need!(self.headers());
        let mut i = self.get(HEAD);
        let mut slots = 0;
        let mut tex = 0;
        let mut pair = 0;
        while i != 0 {
            let op = self.get(i);
            if control(op) {
                let n = if op == REP { 1 } else if op == BREAKC { 2 } else { 0 };
                let p = need!(self.take(4 + n * 4));
                self.put(p, self.opcode(op, n) | self.get(i + FLAGS));
                for k in 0..n { self.put(p + 4 + k * 4, need!(self.source(i, k, 0))); }
                slots += if op == ENDREP { 2 } else { 3 };
                i = self.get(i + LINK);
                continue;
            }
            if op == KILL {
                let src = self.get(i + SOURCES);
                let p = need!(self.take(8));
                self.put(p, self.opcode(KILL, 1));
                self.put(p + 4, self.get(self.id(src) + HOME) | 15 << 16);
                tex += 1;
                i = self.get(i + LINK);
                continue;
            }
            if op != 0 {
                let r = self.get(i + DEST);
                let out = r & OUT != 0;
                let s = r & !OUT;
                let home = if out { encoded(self.get(s + FILE), self.get(s + REGISTER)) }
                    else { self.get(r + HOME) };
                let base = if out { 0 } else { self.get(r + LANENO) };
                let mut bits = self.get(i + WRITE) << base;
                if self.legacy() && !self.fourth() && bits != 8 && bits != 15 {
                    if bits & 8 != 0 || !out && self.get(r + SPAN) == 4 && bits != 7 {
                        return self.fail(UNSUPPORTED);
                    }
                    bits = 7;
                }
                let mut n = 1 + (self.get(i + SOURCES + 4) != 0) as u32
                    + (self.get(i + SOURCES + 8) != 0) as u32;
                if sample(op) && self.legacy() { n = self.fourth() as u32; }
                let flags = self.get(i + FLAGS);
                let p = need!(self.take(8 + 4 * n));
                let mut coissue = self.legacy() && pair != 0 && bits == 8 && component(op);
                for k in 0..n {
                    let src = need!(self.source(i, k, base));
                    self.put(p + 8 + 4 * k, src);
                    if src & 0xf0001fff == pair { coissue = false; }
                }
                let skip = self.legacy() && op == MOV && flags == 0
                    && self.get(p + 8) == home | 0xe4 << 16;
                if skip {
                    // The next allocation relies on all bytes still being zero.
                    self.put(p + 8, 0);
                    self.put(FREE, p);
                } else {
                    pair = if bits == 7 && component(op) { home } else { 0 };
                    let ctrl = if sample(op) { flags } else { 0 };
                    self.put(p, self.opcode(op, n + 1) | ctrl | (coissue as u32) << 30);
                    self.put(p + 4, home | bits << 16 | (flags & !ctrl));
                    if sample(op) { tex += 1; }
                    else if !coissue {
                        slots += if self.legacy() { 1 } else if op == 32 { 3 }
                            else if op == LRP || op == 91 || op == 92 { 2 } else { 1 };
                    }
                }
            }
            i = self.get(i + LINK);
        }
        let end = need!(self.take(4));
        self.put(end, 0xffff);
        self.put(CODE_END, end + 4);
        let separate = self.get(MODEL) == 0xffff0200 || self.legacy();
        let limit = if self.legacy() { 8 } else if separate { 64 } else if self.one() { 128 }
            else if !self.pixel() && !self.three() { 256 } else { 512 };
        let used = if separate { slots } else { slots + tex };
        let mut constants = 0;
        let mut samplers = 0;
        for j in 0..self.get(NS) {
            let s = self.symbol(j);
            if self.get(s + FILE) == 10 { samplers += self.get(s + ELEMENTS); }
            if self.get(s + FILE) == 2 {
                constants = constants.max(self.get(s + REGISTER) + self.registers(s));
            }
        }
        if self.get(ND) > 0 {
            constants = constants.max(self.get(self.def(self.get(ND) - 1)) + 1);
        }
        let max = if self.legacy() { 8 } else if !self.pixel() { 256 }
            else if self.three() { 224 } else { 32 };
        if self.legacy() {
            if self.fourth() && slots > 8 { return self.fail(UNSUPPORTED); }
            self.register_limit(4507, max, constants);
            self.register_limit(4505, if self.fourth() { 6 } else { 2 }, self.get(TEMPS));
            self.slot_limit(false, true, limit, used);
            self.slot_limit(true, true, if self.fourth() { 6 } else { 4 }, tex);
        } else {
            self.slot_limit(false, separate, limit, used);
            if separate { self.slot_limit(true, true, 32, tex); }
            let temps = if self.three() || self.get(TARGET_B) != 0 { 32 }
                else if self.get(MODEL) == 0xffff0201 { 22 }
                else if self.get(MODEL) == 0xfffe0201 { 13 } else { 12 };
            self.register_limit(4505, temps, self.get(TEMPS));
            self.register_limit(4510, if self.pixel() { 16 } else { 4 }, samplers);
            self.register_limit(4507, max, constants);
        }
        1
    }

    fn pipeline(self) -> u32 {
        need!(self.profile());
        need!(self.lex());
        need!(self.parse());
        need!(self.order());
        need!(self.optimize());
        need!(self.bind());
        if self.legacy() { need!(self.legacy_lanes()); }
        need!(self.literals());
        need!(self.legalize());
        need!(self.allocate());
        self.machine()
    }

    fn copy(self, to: u32, from: u32, n: u32) {
        if n != 0 {
            unsafe {
                copy_nonoverlapping(self.ptr(from) as *const u8, self.ptr(to) as *mut u8,
                    n as usize);
            }
        }
    }

    fn publish(self, ok: u32) -> u32 {
        let reply = need!(self.take(HEADER));
        self.put(RESULT, reply);
        self.put(reply + ABI, VERSION);
        self.put(reply + OK, ok);
        self.put(reply + TARGET, self.get(MODEL));
        let m = self.get(PEN) - self.get(LOG);
        self.put(reply + LENGTH, m);
        self.put(reply + MESSAGES, need!(self.take(m + 1)) - reply);
        self.copy(reply + HEADER, self.get(LOG), m);
        let n = self.get(NT);
        self.put(reply + COUNT, n);
        let tokens = need!(self.take(n * TOKEN));
        self.put(reply + TOKENS, tokens - reply);
        self.copy(tokens, self.get(TOK), n * TOKEN);
        if ok != 0 {
            let count = self.get(NS);
            let symbols = need!(self.take(count * SYMBOL));
            self.put(reply + SYMBOLS, symbols - reply);
            self.put(reply + NAMES, count);
            for j in 0..count {
                let s = self.symbol(j);
                let p = symbols + j * SYMBOL;
                self.copy(p, s, SYMBOL);
                self.put(p + NAME, (self.get(s + NAME) - self.get(TOK)) / TOKEN);
            }
            let ir = need!(self.take(self.get(COUNT_IR) * INSTRUCTION));
            self.put(reply + IR, ir - reply);
            self.put(reply + INSTRUCTIONS, self.get(COUNT_IR));
            let mut i = self.get(HEAD);
            let mut p = ir;
            while i != 0 {
                if self.get(i) != 0 {
                    let r = self.get(i + DEST);
                    self.put(p + OP, self.get(i));
                    self.put(p + WRITE, self.get(i + WRITE));
                    self.put(p + FLAGS, self.get(i + FLAGS));
                    self.put(p + DEST, if r == u32::MAX { r }
                        else if r & OUT == 0 { self.get(r + NUMBER) }
                        else { OUT | self.get((r & !OUT) + PUBLIC) });
                    for k in 0..3 {
                        let v = self.get(i + SOURCES + k * 4);
                        if v == 0 { break; }
                        let q = p + SOURCES + k * OPERAND;
                        let kind = self.get(v);
                        self.put(q + ORIGIN, kind);
                        self.put(q + ID, if kind == TEMP { self.get(self.id(v) + NUMBER) }
                            else if kind == DEF || kind == INT_DEF { self.id(v) }
                            else { self.get(self.id(v) + PUBLIC) });
                        self.put(q + LANES, self.width(v));
                        self.put(q + MODIFIER, self.get(v + MODIFIER));
                        self.put(q + SELECT, self.swizzle(v));
                        self.put(q + OFFSET, self.get(v + DELTA));
                    }
                    p += INSTRUCTION;
                }
                i = self.get(i + LINK);
            }
            let size = self.get(CODE_END) - self.get(CODE);
            let shader = need!(self.take(size));
            self.copy(shader, self.get(CODE), size);
            self.put(reply + SHADER, shader - reply);
            self.put(reply + WORDS, size / 4);
            self.put(reply + CTAB, shader - reply + 12);
            self.put(reply + TABLE_BYTES, self.get(TABLE));
        }
        let size = self.get(FREE) - reply;
        self.put(reply + TOTAL, size);
        size
    }
}

fn encoded(file: u32, index: u32) -> u32 {
    OUT | (file & 7) << 28 | (file & 24) << 8 | (index & 2047)
}

#[no_mangle]
pub extern "C" fn work_bytes(length: u32) -> u32 {
    if length > MAX_SOURCE { 0 } else { 65536 + length * 512 }
}

#[no_mangle]
pub extern "C" fn compile(
    source_lo: u32, source_hi: u32, grant: u32, length: u32,
    profile_lo: u32, profile_hi: u32, profile_len: u32,
    entry_lo: u32, entry_hi: u32, entry_len: u32, flags: u32,
    work_lo: u32, work_hi: u32, room: u32, out_lo: u32, out_hi: u32, capacity: u32,
) -> i32 {
    let a = wide(source_lo, source_hi);
    let b = wide(profile_lo, profile_hi);
    let d = wide(entry_lo, entry_hi);
    let w = wide(work_lo, work_hi);
    let o = wide(out_lo, out_hi);
    if !valid(a, grant) || !valid(b, profile_len) || !valid(d, entry_len)
        || !valid(w, room) || !valid(o, capacity) || !apart(w, room, o, capacity)
        || !apart(a, grant, w, room) || !apart(a, grant, o, capacity)
        || !apart(b, profile_len, w, room) || !apart(b, profile_len, o, capacity)
        || !apart(d, entry_len, w, room) || !apart(d, entry_len, o, capacity)
    { return BAD_SPAN as i32; }
    let bytes = work_bytes(length);
    if bytes == 0 || entry_len > MAX_NAME || profile_len > MAX_NAME { return LIMIT as i32; }
    if grant < length { return NEED_INPUT as i32; }
    if room < bytes { return NEED_WORK as i32; }
    let c = Compiler(w as usize);
    let mut i = 0;
    while i < bytes {
        if c.get(i) != 0 { return DIRTY as i32; }
        i += 4;
    }
    c.put(END, bytes);
    c.put(SRC, source_lo);
    c.put(SRC + 4, source_hi);
    c.put(LEN, length);
    c.put(PROFILE, profile_lo);
    c.put(PROFILE + 4, profile_hi);
    c.put(PROFILE_LEN, profile_len);
    c.put(ENTRY, entry_lo);
    c.put(ENTRY + 4, entry_hi);
    c.put(ENTRY_LEN, entry_len);
    c.put(PACK, flags & 8);
    c.put(LOG, 256);
    c.put(PEN, 256);
    c.put(STOP, 4096 + 4 * length);
    c.put(FREE, c.get(STOP));
    c.put(STATUS, UNSUPPORTED);
    let ok = c.pipeline();
    let size = if (ok != 0 && c.get(STATUS) != LIMIT) || c.get(STATUS) == DONE {
        c.publish(ok)
    } else { 0 };
    let answer = if size == 0 { c.get(STATUS) as i32 }
    else if capacity < size { size as i32 }
    else {
        unsafe {
            copy_nonoverlapping(c.ptr(c.get(RESULT)) as *const u8, o as *mut u8, size as usize);
        }
        DONE as i32
    };
    unsafe { write_bytes(w as *mut u8, 0, bytes as usize); }
    answer
}
