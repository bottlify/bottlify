/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// Object IDs in command records are guest u32 tokens. Slot zero is the upload arena.
// The CPU mirror lives in pages beyond the module's static data. Never grow the
// memory with a live Lock view: growing would detach the ArrayBuffer under JS.
use super::{Checked, State, DEVICE, FULL, INVALID, UNSUPPORTED};
use core::arch::wasm32::{memory_grow, memory_size};
use core::ptr::{addr_of_mut, write_bytes};

#[link(wasm_import_module = "gpu")]
extern "C" {
    fn make_buffer(slot: usize, bytes: usize, index: u32);
    pub fn write_buffer(slot: usize, offset: usize, ptr: usize, bytes: usize);
    fn drop_buffer(slot: usize);
    fn read_buffer(
        id: u32,
        address: u32,
        offset: usize,
        size: usize,
        base: usize,
        length: usize,
        out: *mut usize,
    ) -> i32;
}

const SLOTS: usize = 4096;
const PAGE: usize = 65536;
const LIMIT: usize = 256 << 20;
const READONLY: u32 = 0x10;

#[derive(Clone, Copy, Default)]
pub struct Buffer {
    pub id: u32,
    address: u32,
    active: usize,
    sibling: usize,
    dynamic: bool,
    start: usize,
    pub length: usize,
    pub format: u32,
    pub fvf: u32,
    locks: u32,
    lo: usize,
    hi: usize,
    next: usize,
    queued: bool,
}
impl Buffer {
    fn upload(&mut self, slot: usize) {
        let offset = self.lo & !3;
        let size = self.hi.next_multiple_of(4) - offset;
        unsafe {
            write_buffer(slot, offset, self.start + offset, size);
        }
        self.hi = 0;
    }
    // The caller has checked the range and fetched the current storage.
    // Scan complete, possibly unaligned vectors. Never touch padding or
    // adjacent index data when reducing the scalar tail.
    #[target_feature(enable = "simd128")]
    pub unsafe fn bounds(&self, mut first: usize, end: usize) -> (u32, u32) {
        use core::arch::wasm32::*;
        let (mut lo, mut hi) = (u32::MAX, 0);
        if self.format == 1 && end - first >= 8 {
            let ptr = self.start as *const u16;
            let mut small = u16x8_splat(u16::MAX);
            let mut large = u16x8_splat(0);
            while end - first >= 8 {
                let v = v128_load(ptr.add(first).cast());
                small = u16x8_min(small, v);
                large = u16x8_max(large, v);
                first += 8;
            }
            let lows: [u16; 8] = core::mem::transmute(small);
            let highs: [u16; 8] = core::mem::transmute(large);
            for k in 0..8 {
                lo = lo.min(lows[k] as u32);
                hi = hi.max(highs[k] as u32);
            }
        }
        for k in first..end {
            let index = self.index(k);
            lo = lo.min(index);
            hi = hi.max(index);
        }
        (lo, hi)
    }
    pub fn index(&self, n: usize) -> u32 {
        // The caller has validated the end of the consumed index range.
        unsafe {
            if self.format == 1 {
                *((self.start as *const u16).add(n)) as u32
            } else {
                *((self.start as *const u32).add(n))
            }
        }
    }
}

// A command batch runs synchronously. A fully mirrored physical buffer
// needs one host check per batch, even when bindings or ranges change.
// Incomplete mirrors must still be checked for every requested interval.
pub struct ReadSet([u64; SLOTS / 64]);
impl ReadSet {
    pub const EMPTY: Self = Self([0; SLOTS / 64]);
}

pub struct Resources {
    entries: [Buffer; SLOTS + 1],
    locks: usize,
    base: usize,
    high: usize,
    last_len: usize,
    writes: [u16; SLOTS],
    count: usize,
}
impl Resources {
    pub fn read(
        &mut self,
        seen: &mut ReadSet,
        owner: usize,
        slot: usize,
        lo: usize,
        hi: usize,
    ) -> Checked<()> {
        let b = self.bound(slot)?;
        if lo >= hi || hi > b.length {
            return Err(INVALID);
        }
        let word = &mut seen.0[(slot - 1) / 64];
        let mask = 1u64 << ((slot - 1) & 63);
        if *word & mask != 0 {
            return Ok(());
        }
        let id = self.entries[owner].id;
        let mut range = [lo, hi];
        let result = if id == 0 {
            0
        } else {
            unsafe {
                read_buffer(
                    id,
                    b.address,
                    lo,
                    hi - lo,
                    b.start,
                    b.length,
                    range.as_mut_ptr(),
                )
            }
        };
        let [lo, hi] = range;
        if lo >= hi || hi > b.length || !matches!(result, 0..=3) {
            return Err(INVALID);
        }
        let b = &mut self.entries[slot];
        // Bit zero reports a dirty range. Bit one guarantees that the
        // whole mirror is current until the next command batch.
        if result & 2 != 0 {
            *word |= mask;
        }
        if result & 1 != 0 {
            b.lo = if b.hi == 0 { lo } else { b.lo.min(lo) };
            b.hi = b.hi.max(hi);
        }
        if b.hi != 0 && !b.queued {
            self.writes[self.count] = slot as u16;
            self.count += 1;
            b.queued = true;
        }
        Ok(())
    }
    // A rename changes slots. Only physical storage actually read by the
    // batch needs an upload. On rejection keep each dirty span for retry.
    pub fn flush(&mut self, submit: bool) {
        for &slot in &self.writes[..self.count] {
            let b = &mut self.entries[slot as usize];
            b.queued = false;
            if submit {
                b.upload(slot as usize);
            }
        }
        self.count = 0;
    }
    pub fn bind(&self, id: u32, index: bool) -> Checked<usize> {
        if id == 0 {
            return Ok(0);
        }
        let slot = self.lookup(id)?;
        if (self.entries[slot].format != 0) != index {
            return Err(INVALID);
        }
        Ok(slot)
    }
    pub fn bound(&self, slot: usize) -> Checked<Buffer> {
        let b = self.entries[slot];
        if b.length == 0 || b.locks != 0 {
            return Err(INVALID);
        }
        Ok(b)
    }
    pub fn lookup(&self, id: u32) -> Checked<usize> {
        if id != 0 {
            let mut slot = self.entries[0].next;
            while slot != 0 {
                let b = &self.entries[slot];
                if b.id == id {
                    return Ok(slot);
                }
                slot = b.next;
            }
        }
        Err(INVALID)
    }
    fn create(
        &mut self,
        id: u32,
        length: usize,
        usage: u32,
        pool: u32,
        format: u32,
    ) -> Checked<()> {
        if id == 0 || length == 0 || pool > 2 || usage & 3 != 0 || self.lookup(id).is_ok() {
            return Err(INVALID);
        }
        self.allocate(id, length, format, usage & 0x200 != 0)
            .map(|_| ())
    }
    fn allocate(&mut self, id: u32, length: usize, format: u32, dynamic: bool) -> Checked<usize> {
        if length > LIMIT {
            return Err(FULL);
        }
        let size = length.next_multiple_of(4);
        let slot = (1..=SLOTS)
            .find(|&i| self.entries[i].length == 0)
            .ok_or(FULL)?;
        let current = memory_size::<0>() * PAGE;
        if self.base == 0 {
            self.base = current;
        }
        // Sorted list of allocated spans. Freed neighbours coalesce implicitly.
        let mut start = self.base;
        let mut prev = 0;
        while self.entries[prev].next != 0 {
            let at = self.entries[prev].next;
            let b = &self.entries[at];
            if b.start - start >= size {
                break;
            }
            start = b.start + b.length.next_multiple_of(4);
            prev = at;
        }
        let end = start + size;
        if end > self.base + LIMIT {
            return Err(FULL);
        }
        if end > current {
            if self.locks != 0 {
                return Err(FULL);
            }
            // Some engines copy the entire private memory on every grow.
            // Round only the buffer arena, never the static module footprint.
            // Double small capacities, then add at most 31 spare 64 KiB pages.
            let used = (current - self.base) / PAGE;
            let need = (end - self.base).div_ceil(PAGE);
            let target = if need <= 32 {
                need.max(4).next_power_of_two()
            } else {
                need.next_multiple_of(32)
            }.min(LIMIT / PAGE);
            // Under memory pressure, preserve allocations that fit exactly.
            if memory_grow::<0>(target - used) == usize::MAX
                && (target == need || memory_grow::<0>(need - used) == usize::MAX)
            {
                return Err(FULL);
            }
        }
        // New pages are already zero. Clear only recycled bytes.
        if self.high > start {
            unsafe {
                write_bytes(start as *mut u8, 0, self.high.min(end) - start);
            }
        }
        self.high = self.high.max(end);
        if format != u32::MAX {
            unsafe { make_buffer(slot, size, (format != 0) as u32) }
        }
        self.entries[slot] = Buffer {
            id,
            active: slot,
            dynamic,
            length,
            start,
            format,
            next: self.entries[prev].next,
            ..Buffer::default()
        };
        self.entries[prev].next = slot;
        Ok(slot)
    }
    pub fn storage(&self, owner: usize, address: u32) -> Checked<usize> {
        if address == 0 {
            return Ok(self.entries[owner].active);
        }
        let mut slot = owner;
        while slot != 0 {
            let item = &self.entries[slot];
            if item.address == address {
                return Ok(slot);
            }
            slot = item.sibling;
        }
        Err(INVALID)
    }
    fn add_storage(&mut self, id: u32, address: u32, initial: bool) -> Checked<()> {
        let owner = self.lookup(id)?;
        let b = self.entries[owner];
        if address == 0 || self.storage(owner, address).is_ok() {
            return Err(INVALID);
        }
        if initial {
            if b.address != 0 {
                return Err(INVALID);
            }
            self.entries[owner].address = address;
        } else {
            if !b.dynamic {
                return Err(INVALID);
            }
            let slot = self.allocate(0, b.length, b.format, true)?;
            self.entries[slot].address = address;
            self.entries[slot].sibling = b.sibling;
            self.entries[owner].sibling = slot;
        }
        Ok(())
    }
    pub fn activate(&mut self, owner: usize, slot: usize) {
        self.entries[owner].active = slot;
    }
    fn lock(
        &mut self,
        id: u32,
        offset: usize,
        size: usize,
        flags: u32,
        address: u32,
    ) -> Checked<usize> {
        let slot = self.storage(self.lookup(id)?, address)?;
        let b = &mut self.entries[slot];
        if offset >= b.length || size > b.length - offset {
            return Err(INVALID);
        }
        let size = if size == 0 { b.length - offset } else { size };
        if flags & !(READONLY | 0x800 | 0x1000 | 0x2000) != 0 {
            return Err(UNSUPPORTED);
        }
        b.locks = b.locks.checked_add(1).ok_or(FULL)?;
        self.locks += 1;
        if flags & READONLY == 0 {
            b.lo = if b.hi == 0 { offset } else { b.lo.min(offset) };
            b.hi = b.hi.max(offset + size);
        }
        self.last_len = size;
        Ok(b.start + offset)
    }
    fn unlock(&mut self, id: u32, address: u32) -> Checked<()> {
        let slot = self.storage(self.lookup(id)?, address)?;
        let b = &mut self.entries[slot];
        b.locks = b.locks.checked_sub(1).ok_or(INVALID)?;
        self.locks -= 1;
        if b.locks == 0 && b.hi != 0 && !unsafe { super::READ_BUFFER } {
            b.upload(slot);
        }
        Ok(())
    }
    // State blocks and declaration constants share the free list with mirrored
    // buffers. They have no public buffer ID and need no matching GPU storage.
    fn private_slot(&self, kind: u32, key: u32) -> Option<usize> {
        let mut i = self.entries[0].next;
        while i != 0 {
            let b = &self.entries[i];
            if b.format == u32::MAX && b.fvf == key && b.address == kind {
                return Some(i);
            }
            i = b.next;
        }
        None
    }
    pub fn save(&mut self, kind: u32, key: u32, data: &[u32]) -> Checked<()> {
        let old = self.private_slot(kind, key);
        if !data.is_empty() {
            let i = self.allocate(0, data.len() * 4, u32::MAX, false)?;
            let b = &mut self.entries[i];
            b.fvf = key;
            b.address = kind;
            unsafe {
                core::ptr::copy_nonoverlapping(data.as_ptr(), b.start as *mut u32, data.len())
            }
        }
        if let Some(i) = old {
            self.free(i);
        }
        Ok(())
    }
    pub fn saved(&self, kind: u32, key: u32) -> Option<(*mut u32, usize)> {
        let b = &self.entries[self.private_slot(kind, key)?];
        Some((b.start as *mut u32, b.length / 4))
    }
    pub fn settle_blocks(&self, commit: bool) {
        let mut i = self.entries[0].next;
        while i != 0 {
            let b = &self.entries[i];
            if b.format == u32::MAX && b.address == 2 {
                let words = unsafe {
                    core::slice::from_raw_parts_mut(b.start as *mut u32, b.length / 4)
                };
                if words[0] != 0 {
                    if commit {
                        words.copy_within(1 + words.len() / 2.., 1);
                    }
                    words[0] = 0;
                }
            }
            i = b.next;
        }
    }
    fn free(&mut self, slot: usize) {
        let mut prev = 0;
        while self.entries[prev].next != slot {
            prev = self.entries[prev].next;
        }
        self.entries[prev].next = self.entries[slot].next;
        if self.entries[slot].format != u32::MAX {
            unsafe { drop_buffer(slot) }
        }
        self.entries[slot] = Buffer::default();
    }
    pub fn reset(&mut self) {
        while self.entries[0].next != 0 {
            self.free(self.entries[0].next);
        }
        self.locks = 0;
        self.count = 0;
    }
    // A device binding owns its own reference until a successful rebind.
    pub fn unbound(&mut self, slot: usize, new: &State) {
        if slot != 0
            && self.entries[slot].length != 0
            && self.entries[slot].id == 0
            && slot != new.vb
            && slot != new.ib
            && new.streams.iter().all(|s| s.0 != slot)
        {
            let mut slot = slot;
            while slot != 0 {
                let next = self.entries[slot].sibling;
                self.free(slot);
                slot = next;
            }
        }
    }
    fn release(&mut self, id: u32, state: &State) -> Checked<()> {
        let slot = self.lookup(id)?;
        let mut at = slot;
        while at != 0 {
            if self.entries[at].locks != 0 {
                return Err(INVALID);
            }
            at = self.entries[at].sibling;
        }
        self.entries[slot].id = 0;
        self.unbound(slot, state);
        Ok(())
    }
}

pub static mut BUFFERS: Resources = Resources {
    entries: [Buffer {
        id: 0,
        address: 0,
        active: 0,
        sibling: 0,
        dynamic: false,
        start: 0,
        length: 0,
        format: 0,
        fvf: 0,
        locks: 0,
        lo: 0,
        hi: 0,
        next: 0,
        queued: false,
    }; SLOTS + 1],
    locks: 0,
    base: 0,
    high: 0,
    last_len: 0,
    writes: [0; SLOTS],
    count: 0,
};
fn status(r: Checked<()>) -> i32 {
    r.err().unwrap_or(0)
}

#[no_mangle]
pub unsafe extern "C" fn create_vertex_buffer(
    id: u32,
    length: usize,
    usage: u32,
    fvf: u32,
    pool: u32,
) -> i32 {
    // Direct3D 7 takes the declaration from the buffer on every VB draw.
    let buffers = &mut *addr_of_mut!(BUFFERS);
    status(buffers.create(id, length, usage, pool, 0).and_then(|_| {
        let at = buffers.lookup(id)?;
        buffers.entries[at].fvf = fvf;
        Ok(())
    }))
}
#[no_mangle]
pub unsafe extern "C" fn create_index_buffer(
    id: u32,
    length: usize,
    usage: u32,
    format: u32,
    pool: u32,
) -> i32 {
    let kind = match format {
        101 => 1,
        102 => 2,
        _ => return UNSUPPORTED,
    };
    status((*addr_of_mut!(BUFFERS)).create(id, length, usage, pool, kind))
}
#[no_mangle]
pub unsafe extern "C" fn lock(
    id: u32,
    offset: usize,
    size: usize,
    flags: u32,
    address: u32,
) -> i32 {
    match (*addr_of_mut!(BUFFERS)).lock(id, offset, size, flags, address) {
        Ok(at) => at as i32,
        Err(e) => e,
    }
}
#[no_mangle]
pub unsafe extern "C" fn locked_size() -> usize {
    BUFFERS.last_len
}
#[no_mangle]
pub unsafe extern "C" fn unlock(id: u32, address: u32) -> i32 {
    status((*addr_of_mut!(BUFFERS)).unlock(id, address))
}
#[no_mangle]
pub unsafe extern "C" fn release_buffer(id: u32) -> i32 {
    let state = DEVICE;
    status((*addr_of_mut!(BUFFERS)).release(id, &state))
}

#[no_mangle]
pub unsafe extern "C" fn add_storage(id: u32, address: u32, initial: u32) -> i32 {
    status((*addr_of_mut!(BUFFERS)).add_storage(id, address, initial != 0))
}
