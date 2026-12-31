/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// Read-only capture diagnostics, isolated from the render device. Resolve object
// references in wire order and update only the two shader bindings and float
// files. Other recognised slots are counted, never played or marked as drawn.
use super::*;
use stages::Stages;

#[derive(Clone, Copy)]
#[repr(C)]
struct Audit {
    counts: [u32; 256],
    pairs: u32,
    draws: u32,
    vs_registers: u32,
    ps_registers: u32,
    vs_changed: u32,
    ps_changed: u32,
    vs_limit: u32,
    ps_limit: u32,
    vs_switches: u32,
    ps_switches: u32,
    stages: Stages,
}
const EMPTY: Audit = Audit {
    counts: [0; 256],
    pairs: 0,
    draws: 0,
    vs_registers: 0,
    ps_registers: 0,
    vs_changed: 0,
    ps_changed: 0,
    vs_limit: 0,
    ps_limit: 0,
    vs_switches: 0,
    ps_switches: 0,
    stages: Stages::NEW,
};
static mut DATA: Audit = EMPTY;

impl Audit {
    fn parse(&mut self, mut words: &[u32], mut ids: &[u32]) -> Checked<i32> {
        let mut calls = 0;
        while !words.is_empty() {
            let slot = words[0];
            let bytes = *words.get(1).ok_or(INVALID)? as usize;
            if bytes < 8 || bytes % 4 != 0 || bytes / 4 > words.len() {
                return Err(INVALID);
            }
            let args = &words[2..bytes / 4];
            words = &words[bytes / 4..];
            let &(min, refs) = AUDIT_SHAPE.get(slot as usize).ok_or(UNSUPPORTED)?;
            if min == 255 {
                return Err(UNSUPPORTED);
            }
            if args.len() < min as usize || ids.len() < refs as usize {
                return Err(INVALID);
            }
            let (objects, rest) = ids.split_at(refs as usize);
            ids = rest;
            match slot {
                SETVERTEXSHADER | SETPIXELSHADER => {
                    if args.len() != 1 {
                        return Err(INVALID);
                    }
                    let id = objects[0];
                    if slot == SETVERTEXSHADER {
                        self.vs_switches += (self.stages.vs.id != id) as u32;
                        self.stages.vs.bind(id, 0, 0, false);
                    } else {
                        self.ps_switches += (self.stages.ps.id != id) as u32;
                        self.stages.ps.bind(id, 0, 0, false);
                    }
                }
                SETVERTEXSHADERCONSTANTF => {
                    self.vs_changed += self.stages.vs.write(args)? as u32;
                    self.vs_registers += args[2];
                    self.vs_limit = self.vs_limit.max(args[0] + args[2]);
                }
                SETPIXELSHADERCONSTANTF => {
                    self.ps_changed += self.stages.ps.write(args)? as u32;
                    self.ps_registers += args[2];
                    self.ps_limit = self.ps_limit.max(args[0] + args[2]);
                }
                DRAWPRIMITIVE | DRAWINDEXEDPRIMITIVE | DRAWPRIMITIVEUP | DRAWINDEXEDPRIMITIVEUP => {
                    self.draws += 1;
                    self.pairs += (self.stages.vs.id != 0 && self.stages.ps.id != 0) as u32;
                }
                _ => {}
            }
            self.counts[slot as usize] += 1;
            calls += 1;
        }
        if !ids.is_empty() {
            return Err(INVALID);
        }
        Ok(calls)
    }
}

#[no_mangle]
pub unsafe extern "C" fn audit_reset() {
    DATA = EMPTY;
}
#[no_mangle]
pub unsafe extern "C" fn audit_reset_device() {
    DATA.stages = Stages::NEW;
}
#[no_mangle]
pub extern "C" fn audit_counts() -> *const u32 {
    addr_of!(DATA).cast()
}
#[no_mangle]
pub unsafe extern "C" fn audit(bytes: usize, count: usize) -> i32 {
    if bytes > capacity() || bytes % 4 != 0 || count > MAX_IDS {
        return INVALID;
    }
    let mut next = DATA;
    let words = &(&*addr_of!(WORD_ARENA))[..bytes / 4];
    let ids = &(&*addr_of!(IDS))[..count];
    match next.parse(words, ids) {
        Ok(n) => {
            DATA = next;
            n
        }
        Err(e) => e,
    }
}
