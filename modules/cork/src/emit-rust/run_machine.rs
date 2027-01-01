/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! run_machine - where the interpreter finds the program: its memory by the frame table, its
//! pages' flags, its state block, and what the host is told of how a run ended.
//!
//! One text for 32-bit code and long mode (`long`), whose register is a `W`; the width is the
//! build's, as an instance runs one program.

use crate::run_record::Records;
use core::ptr::{addr_of, addr_of_mut, read_unaligned, write_unaligned};
use core::sync::atomic::{AtomicU16, AtomicU32, AtomicU64, AtomicU8, Ordering::SeqCst};

/// A register, and an address of the program's.
#[cfg(not(long))]
pub type W = u32;
#[cfg(long)]
pub type W = u64;
pub const WIDE: bool = cfg!(long);
pub const WORD: u32 = if WIDE { 8 } else { 4 };

/// A frame's entry: a delta of the whole address in a memory64, of its low half else.
#[cfg(target_arch = "wasm64")]
type Entry = u64;
#[cfg(not(target_arch = "wasm64"))]
type Entry = u32;

pub const CF: u32 = 1;
pub const PF: u32 = 1 << 2;
pub const AF: u32 = 1 << 4;
pub const ZF: u32 = 1 << 6;
pub const SF: u32 = 1 << 7;
pub const TF: u32 = 1 << 8;
pub const DF: u32 = 1 << 10;
pub const OF: u32 = 1 << 11;
pub const ARITH: u32 = CF | PF | AF | ZF | SF | OF;

use crate::places::page;
pub const INACCESSIBLE: u32 = page::INACCESSIBLE as u32;
pub const HAS_CODE: u32 = page::HAS_CODE as u32;
pub const WATCH: u32 = page::WATCH as u32;
pub const CLOSED: u32 = page::CLOSED as u32;
pub const NO_EXECUTE: u32 = page::NO_EXECUTE as u32;
const WRITTEN: u32 = page::WRITTEN as u32;
/// A frame whose bytes are not where its entry points.
const AWAY: Entry = (crate::places::frame::OUT | crate::places::frame::TRIMMED) as Entry;

/// How a run ended (`WasmExit` of `interp-wasm.js`).
pub const BUDGET: u32 = 1;
pub const UNSUPPORTED: u32 = 2;
pub const HALT: u32 = 3;
pub const FAULT: u32 = 4;
pub const TRAP: u32 = 5;
pub const CODE_WRITE: u32 = 6;
pub const HOT: u32 = 7;
pub const TRANSLATED: u32 = 8;
pub const STEP: u32 = 9;

/// The selectors the flat segments carry, and what a program may read of the system's tables.
pub const CODE_SELECTOR: u32 = crate::tables::SELECTORS[1];

#[link(wasm_import_module = "env")]
extern "C" {
    /// Brings a frame back, the code's frame staying where it lies: 0 where it cannot.
    fn bring(frame: u32, code: u32) -> u32;
    /// Puts the count at `tsc`, told what is left of the budget.
    pub fn rdtsc(budget: u32);
    /// Answers the leaf and subleaf the registers hold, into them where they lie.
    pub fn cpuid();
    pub fn random() -> u32;
    #[link_name = "portIn"]
    pub fn port_in(port: u32, size: u32) -> u32;
    #[link_name = "portOut"]
    pub fn port_out(port: u32, size: u32, value: u32);
}

/// Places in the memory, as the host tells them, and what an instance knows of its run.
pub struct Machine {
    pub ram: *mut u8,
    frames: *const Entry,
    page_flags: *mut u8,
    code_ranges: *const u8,
    pub regs: *mut W,
    pub eip: *mut W,
    pub eflags: *mut u32,
    pub fs_base: *const W,
    pub gs_base: *const W,
    /// The entry hash, and how far an address's hash is shifted to a slot of it.
    pub hash: *const u8,
    pub hash_shift: u32,
    /// The hash of the block below 4 GiB, null where the code's own is it.
    pub low_hash: *const u8,
    pub hot_counts: *mut u8,
    pub hot_mask: u32,
    pub hot_threshold: u32,
    /// One jump in so many is counted, a power of two less one, and the jumps so far.
    pub hot_between: u32,
    pub jumps: u32,
    /// The ring of recent starts, its next index past it and the instructions `enter` retired.
    pub starts: *mut u32,
    pub trap_port: u32,
    pub park: u32,
    pub counter: *mut u32,
    pub work: *mut u32,
    pub tsc: *const f64,
    /// The process's lock word, null on one processor.
    lock_word: *mut u32,
    /// Threads run on more than one executor: a locked store lands only where memory still holds
    /// what was read.
    pub atomic: bool,
    /// The bytes of the space, and the 4 GiB block the program's code lies in.
    pub space: u64,
    pub code_base: u64,
    /// The x87's registers and its words, the XMM registers and MXCSR.
    pub float: Float,
    /// The marks of the registers that are exact beside their doubles, null for none.
    pub exact_marks: *mut u8,
    /// Where there is no place for them, for a run's length.
    pub own_marks: u8,
    /// The flags word, for an instruction that reads or writes it outside the loop.
    pub flags: u32,
    pub records: Records,
    /// The record to be written next.
    pub next_record: u32,
    pub read_again: u32,
    // What a run tells.
    pub retired: u32,
    pub worked: u32,
    /// Of it, the instruction's that runs.
    pub worked_now: u32,
    pub exit_value: u32,
    pub exit_high: u32,
    pub exit_size: u32,
    pub fault_at: u64,
    pub fault_kind: u32,
    pub shadowed: bool,
    pub stepping: bool,
    /// The code whose instruction runs, for a frame brought back meanwhile.
    pub fetched_from: W,
    /// A store that met translated code, `NOWHERE` for none, and its size.
    pub code_write: W,
    pub code_write_size: u32,
}

#[derive(Clone, Copy)]
pub struct Float {
    pub registers: *mut u8,
    pub top: *mut u8,
    pub empty: *mut u8,
    pub control: *mut u16,
    pub status: *mut u16,
    pub xmm: *mut u8,
    pub mxcsr: *mut u32,
}

pub const NOWHERE: W = W::MAX;
pub const READS: bool = false;
pub const WRITES: bool = true;

static mut MACHINE: Machine = Machine {
    ram: core::ptr::null_mut(), frames: core::ptr::null(), page_flags: core::ptr::null_mut(),
    code_ranges: core::ptr::null(), regs: core::ptr::null_mut(), eip: core::ptr::null_mut(),
    eflags: core::ptr::null_mut(), fs_base: core::ptr::null(), gs_base: core::ptr::null(),
    hash: core::ptr::null(), hash_shift: 0, low_hash: core::ptr::null(),
    hot_counts: core::ptr::null_mut(), hot_mask: 0, hot_threshold: 0, hot_between: 0, jumps: 0,
    starts: core::ptr::null_mut(), trap_port: 0, park: 0, counter: core::ptr::null_mut(),
    work: core::ptr::null_mut(), tsc: core::ptr::null(), lock_word: core::ptr::null_mut(),
    atomic: false, space: 1 << 32, code_base: 0, float: Float {
        registers: core::ptr::null_mut(), top: core::ptr::null_mut(),
        empty: core::ptr::null_mut(), control: core::ptr::null_mut(),
        status: core::ptr::null_mut(), xmm: core::ptr::null_mut(), mxcsr: core::ptr::null_mut(),
    },
    exact_marks: core::ptr::null_mut(), own_marks: 0, flags: 0, records: Records::NONE, next_record: 0,
    read_again: 0,
    retired: 0, worked: 0, worked_now: 0, exit_value: 0, exit_high: 0, exit_size: 0, fault_at: 0, fault_kind: 0,
    shadowed: false, stepping: false, fetched_from: 0, code_write: NOWHERE, code_write_size: 0,
};

/// The instance's. A thread runs one instance, so nobody else has it.
#[inline(always)]
pub fn machine() -> &'static mut Machine {
    unsafe { &mut *addr_of_mut!(MACHINE) }
}

impl Machine {
    /// The entry of a frame another thread put out since the access's check.
    #[cold]
    #[inline(never)]
    unsafe fn brought_back(&self, a: W) -> Entry {
        let frame = (a >> 16) as usize;
        while bring(frame as u32, (self.fetched_from >> 16) as u32) != 0 {
            let entry = *self.frames.add(frame);
            if entry & AWAY == 0 {
                return entry;
            }
        }
        *self.frames.add(frame)
    }

    /// Where `a` lies in the memory, by one look at its entry: put out between the check and a
    /// look of the access's own, a frame's store went to the null frame and was lost.
    #[inline(always)]
    pub unsafe fn at(&self, a: W) -> *mut u8 {
        let mut entry = *self.frames.add((a >> 16) as usize);
        if entry & AWAY != 0 {
            entry = self.brought_back(a);
        }
        self.ram.wrapping_add((a as Entry).wrapping_add(entry & !0xffff) as usize)
    }

    /// Whether `size` bytes from `a` run past its frame's end: they go a byte at a time.
    #[inline(always)]
    pub fn across(a: W, size: u32) -> bool {
        a as u32 & 0xffff > 0x10000 - size
    }

    #[inline(always)]
    pub unsafe fn load8(&self, a: W) -> u32 {
        *self.at(a) as u32
    }

    #[inline(always)]
    pub unsafe fn load16(&self, a: W) -> u32 {
        if Self::across(a, 2) { return self.gathered(a, 2) as u32; }
        read_unaligned(self.at(a) as *const u16) as u32
    }

    #[inline(always)]
    pub unsafe fn load32(&self, a: W) -> u32 {
        if Self::across(a, 4) { return self.gathered(a, 4) as u32; }
        read_unaligned(self.at(a) as *const u32)
    }

    #[inline(always)]
    pub unsafe fn load64(&self, a: W) -> u64 {
        if Self::across(a, 8) { return self.gathered(a, 8); }
        read_unaligned(self.at(a) as *const u64)
    }

    #[cold]
    #[inline(never)]
    unsafe fn gathered(&self, a: W, size: u32) -> u64 {
        (0..size).fold(0, |v, k| v | (self.load8(a.wrapping_add(k as W)) as u64) << (8 * k))
    }

    #[cold]
    #[inline(never)]
    unsafe fn scattered(&self, a: W, size: u32, v: u64) {
        for k in 0..size {
            *self.at(a.wrapping_add(k as W)) = (v >> (8 * k)) as u8;
        }
    }

    #[inline(always)]
    pub unsafe fn store8(&self, a: W, v: u32) {
        *self.at(a) = v as u8;
    }

    #[inline(always)]
    pub unsafe fn store16(&self, a: W, v: u32) {
        if Self::across(a, 2) { return self.scattered(a, 2, v as u64); }
        write_unaligned(self.at(a) as *mut u16, v as u16);
    }

    #[inline(always)]
    pub unsafe fn store32(&self, a: W, v: u32) {
        if Self::across(a, 4) { return self.scattered(a, 4, v as u64); }
        write_unaligned(self.at(a) as *mut u32, v);
    }

    #[inline(always)]
    pub unsafe fn store64(&self, a: W, v: u64) {
        if Self::across(a, 8) { return self.scattered(a, 8, v); }
        write_unaligned(self.at(a) as *mut u64, v);
    }

    /// `size` bytes at `a`, up to a register's.
    #[inline(always)]
    pub unsafe fn load(&self, a: W, size: u32) -> W {
        match size {
            1 => self.load8(a) as W,
            2 => self.load16(a) as W,
            #[cfg(long)]
            8 => self.load64(a),
            _ => self.load32(a) as W,
        }
    }

    #[inline(always)]
    pub unsafe fn store(&self, a: W, size: u32, v: W) {
        match size {
            1 => self.store8(a, v as u32),
            2 => self.store16(a, v as u32),
            #[cfg(long)]
            8 => self.store64(a, v),
            _ => self.store32(a, v as u32),
        }
    }

    /// Page `a`'s flags, its frame away counted as closed: the access leaves for the host, which
    /// faults the frame in.
    #[inline(always)]
    pub unsafe fn flags_at(&self, a: W) -> u32 {
        *self.page_flags.add((a >> 12) as usize) as u32
            | if *self.frames.add((a >> 16) as usize) & AWAY != 0 { INACCESSIBLE } else { 0 }
    }

    /// The same of the page alone.
    #[inline(always)]
    pub unsafe fn flags_only(&self, a: W) -> u32 {
        *self.page_flags.add((a >> 12) as usize) as u32
    }

    /// Whether an access of `size` bytes at `a`, within the window, touches a page with any of
    /// `flags`: which.
    #[inline(always)]
    pub unsafe fn touches(&self, a: W, size: u32, flags: u32) -> u32 {
        let mut met = self.flags_at(a);
        if a as u32 & 0xfff > 0x1000 - size {
            met |= self.flags_at(a.wrapping_add(size as W - 1));
        }
        met & flags
    }

    /// Whether an access runs past what the program may address: 4 GiB wraps, a space ends.
    #[inline(always)]
    pub fn beyond(&self, a: W, size: u32) -> bool {
        WIDE && a as u64 > self.space - size as u64
    }

    /// The access a fault is for: its lowest byte that cannot be reached, and whether it writes.
    #[cold]
    #[inline(never)]
    pub unsafe fn cannot_reach(&mut self, a: W, size: u32, writes: bool) {
        let end = a as u64 + size as u64;
        let mut at = a as u64;
        self.fault_kind = if writes { 2 } else { 1 };
        while at < end && !(WIDE && at >= self.space) && self.flags_at(at as W) & INACCESSIBLE == 0 {
            at = (at | 0xfff) + 1;
        }
        self.fault_at = at;
    }

    /// Whether `size` bytes at `a` can be read, `writes` of ones to be written back; what a fault
    /// is for told where not.
    #[inline(always)]
    pub unsafe fn readable(&mut self, a: W, size: u32, writes: bool) -> bool {
        if self.beyond(a, size) || self.touches(a, size, INACCESSIBLE) != 0 {
            self.cannot_reach(a, size, writes);
            return false;
        }
        true
    }

    /// Whether the byte lies in a page's translated code.
    #[inline(always)]
    pub unsafe fn code_hit(&self, a: W) -> bool {
        let page = (a >> 12) as usize;
        if *self.page_flags.add(page) as u32 & HAS_CODE == 0 {
            return false;
        }
        let granule = (a as u32 & 0xfff) >> crate::places::page_code::GRANULE_SHIFT;
        let range = self.code_ranges.add(page * 2);
        granule >= *range as u32 && granule < *range.add(1) as u32
    }

    /// A watched page a store reaches is written from now on, marked before the store as
    /// translated code marks it (`markWritten` in runtime/pages.js): false where the debug write
    /// trace holds the page in both states, whose stores are the host's.
    #[cold]
    #[inline(never)]
    unsafe fn mark_written(&self, a: W, size: u32) -> bool {
        let last = a.wrapping_add(size as W - 1) >> 12;
        let mut page = a >> 12;
        while page <= last {
            let flags = &*(self.page_flags.add(page as usize) as *const AtomicU8);
            let mut now = flags.load(SeqCst);
            while now as u32 & (WATCH | WRITTEN) == WATCH {
                let marked = now & !(WATCH as u8) | WRITTEN as u8;
                match flags.compare_exchange(now, marked, SeqCst, SeqCst) {
                    Ok(_) => now = marked,
                    Err(held) => now = held,
                }
            }
            if now as u32 & (WATCH | WRITTEN) == WATCH | WRITTEN {
                return false;
            }
            page += 1;
        }
        true
    }

    /// A store's test of its pages: 0 where it may go on, translated code met noted, else how the
    /// run leaves.
    #[inline(always)]
    pub unsafe fn writable(&mut self, a: W, size: u32) -> u32 {
        if !self.beyond(a, size) && self.touches(a, size, INACCESSIBLE | HAS_CODE | WATCH) == 0 {
            return 0;
        }
        self.writable_marked(a, size)
    }

    #[cold]
    #[inline(never)]
    unsafe fn writable_marked(&mut self, a: W, size: u32) -> u32 {
        if !self.readable(a, size, WRITES) {
            return self.fault(13);
        }
        if self.touches(a, size, WATCH) != 0 && !self.mark_written(a, size) {
            return UNSUPPORTED;
        }
        if self.code_hit(a) || self.code_hit(a.wrapping_add(size as W - 1)) {
            self.code_write = a;
            self.code_write_size = size;
        }
        0
    }

    #[inline(always)]
    pub fn fault(&mut self, vector: u32) -> u32 {
        self.exit_value = vector;
        FAULT
    }

    // The registers. A byte's register past the fourth is the high byte of one of the first
    // four, which the decoder has told apart (`HIGH`).

    #[inline(always)]
    pub unsafe fn reg(&self, k: u32) -> W {
        *self.regs.add(k as usize)
    }

    #[inline(always)]
    pub unsafe fn set_reg(&self, k: u32, v: W) {
        *self.regs.add(k as usize) = v;
    }

    /// `k`: the register's number, and `HIGH` for a high byte.
    #[inline(always)]
    pub unsafe fn reg_of(&self, k: u32, size: u32) -> W {
        match size {
            1 => *self.byte(k) as W,
            2 => *(self.regs.add(k as usize) as *const u16) as W,
            #[cfg(long)]
            8 => self.reg(k),
            _ => self.reg(k) as u32 as W,
        }
    }

    /// A dword written clears the high half; a word and a byte leave the rest.
    #[inline(always)]
    pub unsafe fn set_reg_of(&self, k: u32, size: u32, v: W) {
        match size {
            1 => *self.byte(k) = v as u8,
            2 => *(self.regs.add(k as usize) as *mut u16) = v as u16,
            #[cfg(long)]
            8 => self.set_reg(k, v),
            _ => self.set_reg(k, v as u32 as W),
        }
    }

    #[inline(always)]
    unsafe fn byte(&self, k: u32) -> *mut u8 {
        (self.regs.add((k & 15) as usize) as *mut u8).add((k >> 4) as usize)
    }

    // What no other executor may come between.

    unsafe fn hold_lock(&self) {
        if self.atomic && !self.lock_word.is_null() {
            let word = &*(self.lock_word as *const AtomicU32);
            while word.compare_exchange(0, 1, SeqCst, SeqCst).is_err() {}
        }
    }

    unsafe fn let_lock(&self) {
        if self.atomic && !self.lock_word.is_null() {
            (*(self.lock_word as *const AtomicU32)).store(0, SeqCst);
        }
    }

    /// A quadword at `a` made `v` as one step if it is `old`: what it was.
    pub unsafe fn swap_quad(&self, a: W, old: u64, v: u64) -> u64 {
        let at = self.at(a);
        if at as usize & 7 == 0 {
            return match (*(at as *const AtomicU64)).compare_exchange(old, v, SeqCst, SeqCst) {
                Ok(held) | Err(held) => held,
            };
        }
        self.hold_lock();
        let held = self.load64(a);
        if held == old {
            self.store64(a, v);
        }
        self.let_lock();
        held
    }

    /// `v` stored at `a` as one step if memory still holds `old`: whether it did.
    #[inline(never)]
    pub unsafe fn swapped(&self, a: W, size: u32, old: W, v: W) -> bool {
        if a as u32 & (size - 1) != 0 {
            return self.swapped_off(a, size, old as u64, v as u64);
        }
        let at = self.at(a);
        macro_rules! swap { ($atomic:ty, $of:ty) => {
            (*(at as *const $atomic)).compare_exchange(old as $of, v as $of, SeqCst, SeqCst).is_ok()
        }; }
        match size {
            1 => swap!(AtomicU8, u8),
            2 => swap!(AtomicU16, u16),
            4 => swap!(AtomicU32, u32),
            _ => swap!(AtomicU64, u64),
        }
    }

    /// The same off its alignment: by a swap of the quadword it lies in, or across two with the
    /// lock word held.
    unsafe fn swapped_off(&self, a: W, size: u32, old: u64, v: u64) -> bool {
        let off = a as u32 & 7;
        let shift = off * 8;
        if off + size > 8 {
            if size == 8 {
                return self.swap_quad(a, old, v) == old;
            }
            self.hold_lock();
            let same = self.load(a, size) as u64 == old;
            if same {
                self.store(a, size, v as W);
            }
            self.let_lock();
            return same;
        }
        let quad = &*(self.at(a).sub(off as usize) as *const AtomicU64);
        let mask = ((1u64 << (size * 8)) - 1) << shift;
        let held = quad.load(SeqCst);
        held & mask == old << shift && quad.compare_exchange(held,
            held & !mask | v << shift & mask, SeqCst, SeqCst).is_ok()
    }

    /// Sixteen bytes at `a` swapped with the lock word held, as no atomic of wasm's spans them.
    #[cfg(long)]
    pub unsafe fn swap_wide(&self, a: W, old: [u64; 2], v: [u64; 2]) -> [u64; 2] {
        self.hold_lock();
        let held = [self.load64(a), self.load64(a + 8)];
        if held == old {
            self.store64(a, v[0]);
            self.store64(a + 8, v[1]);
        }
        self.let_lock();
        held
    }

    /// The hash that has the entries of an address's block, null where none has.
    #[inline(always)]
    pub fn hash_of(&self, a: W) -> *const u8 {
        if !WIDE || (a as u64).wrapping_sub(self.code_base) >> 32 == 0 {
            self.hash
        } else if (a as u64) >> 32 == 0 {
            self.low_hash
        } else {
            core::ptr::null()
        }
    }
}

pub const HIGH: u32 = 16;

/// The masks and the signs of a value by its size's index: 1, 2, 4 and 8 bytes.
#[inline(always)]
pub fn mask_of(si: u32) -> W {
    if si == WORD.trailing_zeros() { W::MAX } else { (1 << (8 << si)) - 1 }
}

#[inline(always)]
pub fn sign_of(si: u32) -> W {
    1 << ((8 << si) - 1)
}

/// The flags of a result: zero, its sign, and the parity of its low byte.
#[inline(always)]
pub fn result_flags(r: W, si: u32) -> u32 {
    (if r == 0 { ZF } else { 0 }) | (if r & sign_of(si) != 0 { SF } else { 0 })
        | (if (r as u32 & 0xff).count_ones() & 1 == 0 { PF } else { 0 })
}

/// Whether a condition holds of the flags word.
#[inline(always)]
pub fn holds(cc: u32, f: u32) -> bool {
    let less = (f & SF != 0) != (f & OF != 0);
    (match cc >> 1 {
        0 => f & OF != 0,
        1 => f & CF != 0,
        2 => f & ZF != 0,
        3 => f & (CF | ZF) != 0,
        4 => f & SF != 0,
        5 => f & PF != 0,
        6 => less,
        _ => less || f & ZF != 0,
    }) != (cc & 1 != 0)
}

/// The last writer of the arithmetic flags, which are made when somebody reads them: its kind
/// above its size's index, 0 for none, the result, the operands and the carry in.
#[derive(Clone, Copy)]
pub struct Lazy {
    pub kind: u32,
    pub r: W,
    pub a: W,
    pub b: W,
    pub carry: bool,
}

pub const NO_LAZY: Lazy = Lazy { kind: 0, r: 0, a: 0, b: 0, carry: false };
pub const ADDED: u32 = 1 << 2;
pub const SUBTRACTED: u32 = 2 << 2;
pub const LOGIC: u32 = 3 << 2;
pub const INCREMENTED: u32 = 4 << 2;
pub const DECREMENTED: u32 = 5 << 2;

impl Lazy {
    /// The flags word with these in it. The result and the operands are of their size.
    #[inline(always)]
    pub fn folded(&self, fl: u32) -> u32 {
        if self.kind == 0 { fl } else { self.fold(fl) }
    }

    #[inline(never)]
    pub fn fold(&self, fl: u32) -> u32 {
        let si = self.kind & 3;
        let sign = sign_of(si);
        let (r, a, b) = (self.r, self.a, self.b);
        let over = |v: W| if v & sign != 0 { OF } else { 0 };
        let aux = (a ^ b ^ r) as u32 & AF;
        let made = match self.kind & !3 {
            ADDED => (r < a || self.carry && r == a) as u32 | over((a ^ r) & (b ^ r)) | aux,
            SUBTRACTED => (a < b || self.carry && a == b) as u32 | over((a ^ b) & (a ^ r)) | aux,
            INCREMENTED => fl & CF | over((a ^ r) & (1 ^ r)) | aux,
            DECREMENTED => fl & CF | over((a ^ 1) & (a ^ r)) | aux,
            _ => 0,
        };
        fl & !ARITH | made | result_flags(r, si)
    }

    /// Whether a condition holds, the common ones without a fold.
    #[inline(always)]
    pub fn holds(&mut self, cc: u32, fl: &mut u32) -> bool {
        let test = cc >> 1;
        if test == 2 && self.kind != 0 {
            return (self.r == 0) != (cc & 1 != 0);
        }
        if self.kind & !3 == SUBTRACTED && !self.carry && matches!(test, 1 | 3 | 6 | 7) {
            // The signs moved to the top, where they order as a word's.
            let up = W::BITS - (8 << (self.kind & 3));
            let (a, b) = (self.a << up, self.b << up);
            return (match test {
                1 => a < b,
                3 => a <= b,
                6 => (a ^ sign_of(WORD.trailing_zeros())) < (b ^ sign_of(WORD.trailing_zeros())),
                _ => (a ^ sign_of(WORD.trailing_zeros())) <= (b ^ sign_of(WORD.trailing_zeros())),
            }) != (cc & 1 != 0);
        }
        *fl = self.folded(*fl);
        self.kind = 0;
        holds(cc, *fl)
    }
}

/// The host's word for a place: a pointer, 8 bytes of a memory64.
pub type Place = usize;

#[no_mangle]
pub unsafe extern "C" fn configure(ram: Place, page_flags: Place, code_ranges: Place, hash: Place,
    hash_shift: u32, regs: Place, eip: Place, eflags: Place, fs_base: Place, area: Place,
    hot_slots: u32, threshold: u32, port: u32, park: u32, frames: Place) {
    let m = machine();
    m.ram = ram as _;
    m.page_flags = page_flags as _;
    m.code_ranges = code_ranges as _;
    m.hash = hash as _;
    m.hash_shift = hash_shift;
    m.regs = regs as _;
    m.eip = eip as _;
    m.eflags = eflags as _;
    m.fs_base = fs_base as _;
    m.hot_counts = area as _;
    m.hot_mask = hot_slots - 1;
    // A count is a byte, and its last power of two 128: past it one jump stands for several.
    let every = threshold.div_ceil(128).next_power_of_two();
    m.hot_threshold = threshold / every;
    m.hot_between = every - 1;
    m.starts = (area + hot_slots as usize) as _;
    m.trap_port = port;
    m.park = park;
    m.frames = frames as _;
}

/// Where the records of instructions lie, a power of two of them (`Records::lying`).
#[no_mangle]
pub unsafe extern "C" fn configureRecords(at: Place, count: u32) {
    machine().records = Records::lying(at as _, count);
    machine().next_record = 0;
}

/// How many instructions were read again, their records another's by then: of a loop longer than
/// the ring of them.
#[no_mangle]
pub unsafe extern "C" fn readAgain() -> u32 {
    machine().read_again
}

#[no_mangle]
pub unsafe extern "C" fn configureFloat(registers: Place, top: Place, empty: Place, control: Place,
    status: Place, xmm: Place, mxcsr: Place) {
    machine().float = Float { registers: registers as _, top: top as _, empty: empty as _,
        control: control as _, status: status as _, xmm: xmm as _, mxcsr: mxcsr as _ };
}

#[no_mangle]
pub unsafe extern "C" fn configureExact(at: Place) {
    machine().exact_marks = if at == 0 { addr_of_mut!(MACHINE.own_marks) } else { at as _ };
}

#[no_mangle]
pub unsafe extern "C" fn configureLong(gs_base: Place) {
    machine().gs_base = gs_base as _;
}

#[no_mangle]
pub unsafe extern "C" fn configureSpace(pages: u32, code_block: u32) {
    machine().space = (pages as u64) << 12;
    machine().code_base = (code_block as u64) << 32;
}

#[no_mangle]
pub unsafe extern "C" fn configureLowHash(at: Place) {
    machine().low_hash = at as _;
}

#[no_mangle]
pub unsafe extern "C" fn configureEntry(counter: Place, work: Place) {
    machine().counter = counter as _;
    machine().work = work as _;
}

#[no_mangle]
pub unsafe extern "C" fn configureShared(tsc: Place, lock: Place) {
    machine().tsc = tsc as _;
    machine().lock_word = lock as _;
}

#[no_mangle]
pub unsafe extern "C" fn configureAtomic(on: u32) {
    machine().atomic = on != 0;
}

macro_rules! told { ($($name:ident: $field:ident as $of:ty $(>> $shift:literal)?;)*) => { $(
    #[no_mangle]
    pub unsafe extern "C" fn $name() -> u32 {
        (((*addr_of!(MACHINE)).$field as $of) $(>> $shift)?) as u32
    }
)* }; }

told! {
    retired: retired as u32;
    exitValue: exit_value as u32;
    exitHigh: exit_high as u32;
    exitSize: exit_size as u32;
    shadowed: shadowed as u32;
    faultKind: fault_kind as u32;
    faultLow: fault_at as u64;
    faultHigh: fault_at as u64 >> 32;
}
