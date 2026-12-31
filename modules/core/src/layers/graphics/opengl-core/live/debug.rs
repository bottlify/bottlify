/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! KHR_debug. The worker keeps messages as five words followed by padded
//! Latin-1 bytes. Only callback deliveries and log reads leave the context.
use super::*;

const ANY: u32 = 0x1100;
const PUSH: u32 = 0x8269;
const POP: u32 = 0x826a;
const LOW: u32 = 0x9148;
const NOTICE: u32 = 0x826b;
const HEADER: usize = 5;
pub(super) const DEPTH: usize = eval::END;
const CALLBACK: usize = DEPTH + 1;
pub(super) const COUNT: usize = CALLBACK + 4;

// Each store has a pointer, capacity and used length (in words). Reuse
// high-water storage across frames. Ordinary pushes fit in the context.
#[derive(Clone, Copy)]
struct Store(usize);
const GROUPS: Store = Store(COUNT + 1);
const RULES: Store = Store(GROUPS.0 + 3);
const LOG: Store = Store(RULES.0 + 3);
const LABELS: Store = Store(LOG.0 + 3);
const INLINE: usize = LABELS.0 + 3;
// Larger groups spill into the growable store after reserving the surface grid.
const _: () = assert!(INLINE + 118 <= lists::BASE);

impl Store {
    fn len(self, s: &State) -> usize { s[self.0 + 2] as usize }
    fn truncate(self, s: &mut State, n: usize) { s[self.0 + 2] = n as u32; }
    fn data(self, s: &mut State) -> &mut [u32] {
        let n = self.len(s);
        if s[self.0] == 0 { return &mut s[INLINE..INLINE + n]; }
        unsafe { core::slice::from_raw_parts_mut(s[self.0] as *mut u32, n) }
    }
    fn append(self, s: &mut State, n: usize) -> Option<&mut [u32]> {
        let start = self.len(s);
        if n > (1 << 24) - start {
            fail(s, 0x505);
            return None;
        }
        let end = start + n;
        let inline = self.0 == GROUPS.0 && end <= lists::BASE - INLINE;
        if !inline && end > s[self.0 + 1] as usize {
            let mut cap = end.next_power_of_two().max(64);
            // The final few full-size records barely cross 64 KiB.
            if self.0 == LOG.0 || self.0 == GROUPS.0 {
                cap = cap.min(64 * (HEADER + 256 + 2));
            }
            unsafe {
                let ptr = emit(38, core::ptr::null(), (cap * 4) as u32, 0);
                if ptr == 0 { fail(s, 0x505); return None; }
                core::ptr::copy_nonoverlapping(self.data(s).as_ptr(), ptr as *mut u32, start);
                if s[self.0] != 0 { emit(39, core::ptr::null(), s[self.0], 0); }
                s[self.0] = ptr;
                s[self.0 + 1] = cap as u32;
            }
        }
        self.truncate(s, end);
        Some(&mut self.data(s)[start..])
    }
    fn remove(self, s: &mut State, start: usize, n: usize) {
        let end = self.len(s) - n;
        self.data(s).copy_within(start + n.., start);
        self.truncate(s, end);
    }
}

#[no_mangle]
pub unsafe extern "C" fn release_debug(s: &mut State) {
    for store in [GROUPS, RULES, LOG, LABELS] {
        if s[store.0] != 0 { emit(39, core::ptr::null(), s[store.0], 0); }
        s[store.0..store.0 + 3].fill(0);
    }
}

fn enter(s: &mut State) -> bool {
    if s[immediate::ACTIVE] == 0 { return true; }
    fail(s, 0x502);
    false
}

fn kind_ok(kind: u32) -> bool { matches!(kind, 0x824c..=0x8251 | 0x8268..=0x826a) }

fn severity_ok(v: u32) -> bool { matches!(v, 0x9146..=0x9148 | NOTICE) }

#[no_mangle]
pub extern "C" fn debug_callback(s: &mut State, entry: f64, param: f64) {
    if enter(s) {
        for (i, v) in [(CALLBACK, entry), (CALLBACK + 2, param)] {
            let bits = v.to_bits();
            s[i] = bits as u32;
            s[i + 1] = (bits >> 32) as u32;
        }
    }
}

#[no_mangle]
pub extern "C" fn debug_pointer(s: &State, user: bool) -> f64 {
    let i = CALLBACK + 2 * user as usize;
    f64::from_bits(s[i] as u64 | (s[i + 1] as u64) << 32)
}

#[no_mangle]
pub unsafe extern "C" fn debug_control(
    s: &mut State, source: u32, kind: u32, severity: u32, ids: *const u32, n: usize, on: bool,
) {
    if !enter(s) { return; }
    if !matches!(source, ANY | 0x8246..=0x824b)
        || kind != ANY && !kind_ok(kind)
        || severity != ANY && !severity_ok(severity) {
        fail(s, 0x500);
        return;
    }
    if n != 0 && (source == ANY || kind == ANY || severity != ANY) {
        fail(s, 0x502);
        return;
    }
    // Trailing sizes allow newest-first matching without copying inherited rules.
    if let Some(rule) = RULES.append(s, n + 5) {
        rule[..4].copy_from_slice(&[source, kind, severity, on as u32]);
        rule[4..4 + n].copy_from_slice(core::slice::from_raw_parts(ids, n));
        rule[4 + n] = (n + 5) as u32;
    }
}

fn enabled(s: &mut State, msg: &[u32]) -> bool {
    if raster::capability(s, 0x92e0) != Some(true) { return false; }
    let rules = RULES.data(s);
    let mut end = rules.len();
    while end > 0 {
        let start = end - rules[end - 1] as usize;
        let r = &rules[start..end - 1];
        if (r[0] == ANY || r[0] == msg[0])
            && (r[1] == ANY || r[1] == msg[1])
            && (r[2] == ANY || r[2] == msg[3])
            && (r.len() == 4 || r[4..].contains(&msg[2])) {
            return r[3] != 0;
        }
        end = start;
    }
    msg[3] != LOW
}

fn deliver(s: &mut State, msg: &[u32]) -> bool {
    if !enabled(s, msg) { return false; }
    if debug_pointer(s, false) != 0. { return true; }
    if s[COUNT] < 64 {
        if let Some(slot) = LOG.append(s, msg.len()) {
            slot.copy_from_slice(msg);
            s[COUNT] += 1;
        }
    }
    false
}

fn size(n: usize) -> usize { HEADER + n.div_ceil(4) }

// A mark that rode the ring, its text copied after its arguments: as long as
// told, or to its terminator. None has a callback, so nothing is delivered.
pub(super) unsafe fn command(s: &mut State, op: u32, p: &[u32]) -> bool {
    let mut msg = [0u32; HEADER + 256];
    if op == glPopDebugGroup {
        pop_debug_group(s, msg.as_mut_ptr());
        return true;
    }
    let (args, told) = if op == glDebugMessageInsert { (6, 4) } else { (4, 2) };
    if p.len() < args { return false; }
    let text = core::slice::from_raw_parts(p[args..].as_ptr().cast::<u8>(), (p.len() - args) * 4);
    let n = if (p[told] as i32) < 0 {
        text.iter().position(|&letter| letter == 0).unwrap_or(text.len())
    } else {
        text.len().min(p[told] as usize)
    };
    if op == glObjectLabel {
        set_debug_label(s, p[0], p[1], text.as_ptr(), n);
        return true;
    }
    let held = n.min(1024);
    core::ptr::copy_nonoverlapping(text.as_ptr(), msg[HEADER..].as_mut_ptr().cast(), held);
    if op == glPushDebugGroup {
        push_debug_group(s, p[0], p[1], n, msg.as_mut_ptr());
    } else {
        debug_message(s, p[0], p[1], p[2], p[3], n, msg.as_mut_ptr());
    }
    true
}

#[no_mangle]
pub unsafe extern "C" fn push_debug_group(
    s: &mut State, source: u32, id: u32, n: usize, p: *mut u32,
) -> bool {
    message(s, source, PUSH, id, NOTICE, n, p, true)
}

#[no_mangle]
pub unsafe extern "C" fn debug_message(
    s: &mut State, source: u32, kind: u32, id: u32, severity: u32, n: usize, p: *mut u32,
) -> bool {
    message(s, source, kind, id, severity, n, p, false)
}

unsafe fn message(
    s: &mut State, source: u32, kind: u32, id: u32, severity: u32, n: usize, p: *mut u32, push: bool,
) -> bool {
    if !enter(s) { return false; }
    if !matches!(source, 0x8249 | 0x824a) || !kind_ok(kind) || !severity_ok(severity) {
        fail(s, 0x500);
        return false;
    }
    if n >= 1024 { fail(s, 0x501); return false; }
    let msg = core::slice::from_raw_parts_mut(p, size(n));
    msg[..HEADER].copy_from_slice(&[source, kind, id, severity, n as u32]);
    if push {
        if s[DEPTH] >= 63 { fail(s, 0x503); return false; }
        let rules = RULES.len(s);
        let Some(group) = GROUPS.append(s, msg.len() + 2) else { return false; };
        group[..msg.len()].copy_from_slice(msg);
        group[msg.len()] = rules as u32;
        group[msg.len() + 1] = msg.len() as u32;
        s[DEPTH] += 1;
    }
    deliver(s, msg)
}

#[no_mangle]
pub unsafe extern "C" fn pop_debug_group(s: &mut State, p: *mut u32) -> bool {
    if !enter(s) { return false; }
    if s[DEPTH] == 0 { fail(s, 0x504); return false; }
    let groups = GROUPS.data(s);
    let end = groups.len() - 2;
    let rules = groups[end] as usize;
    let n = groups[end + 1] as usize;
    let msg = core::slice::from_raw_parts_mut(p, n);
    msg.copy_from_slice(&groups[end - n..end]);
    msg[1] = POP;
    GROUPS.truncate(s, end - n);
    RULES.truncate(s, rules);
    s[DEPTH] -= 1;
    deliver(s, msg)
}

pub fn next_length(s: &mut State) -> u32 {
    if s[COUNT] == 0 { 0 } else { LOG.data(s)[4] + 1 }
}

#[no_mangle]
pub extern "C" fn debug_log_bytes(s: &State) -> usize {
    LOG.len(s) * 4
}

#[no_mangle]
pub unsafe extern "C" fn debug_log(s: &mut State, count: u32, mut room: i32, p: *mut u32) -> i32 {
    if !enter(s) { return -1; }
    if room < 0 { fail(s, 0x501); return -1; }
    let limit = count.min(s[COUNT]);
    let log = LOG.data(s);
    let mut words = 0;
    let mut taken = 0;
    while taken < limit {
        let n = log[words + 4];
        if n + 1 > room as u32 { break; }
        room -= n as i32 + 1;
        words += size(n as usize);
        taken += 1;
    }
    if taken != 0 {
        core::ptr::copy_nonoverlapping(log.as_ptr(), p, words);
        LOG.remove(s, 0, words);
        s[COUNT] -= taken;
    }
    taken as i32
}

// Buffer, texture and framebuffer deletion releases the label. The other
// identifiers keep the reference implementation's per-name lifetime.
unsafe fn valid(s: &mut State, kind: u32, name: u32, writing: bool) -> bool {
    if !enter(s) { return false; }
    let found = match kind {
        0x82e0 => buffer::is_buffer(s, name as usize) != 0,
        0x1702 => texture::is_texture(s, name),
        0x8d40 | 0x8d41 => framebuffer::is_target(s, kind == 0x8d41, name),
        0x82e1 | 0x82e2 => glsl::glsl_is(s, name, kind == 0x82e2),
        0x8074 => vao::is_vao(s, name as usize) != 0,
        0x82e3 => queries::is_query(s, name),
        0x82e6 => sampler::is_sampler(s, name as usize),
        0x9116 => sync::is_sync(s, name),
        0x82e4 => false,
        0x8e22 => buffer::is_feedback(s, name as usize),
        _ if writing => {
            fail(s, 0x500);
            return false;
        }
        _ => false,
    };
    if !found { fail(s, 0x501); }
    found
}

fn label(labels: &[u32], kind: u32, name: u32) -> Option<usize> {
    let mut i = 0;
    while i < labels.len() {
        if labels[i] == kind && labels[i + 1] == name {
            return Some(i);
        }
        i += 3 + (labels[i + 2] as usize).div_ceil(4);
    }
    None
}

pub(super) fn forget(s: &mut State, kind: u32, name: u32) {
    let labels = LABELS.data(s);
    if let Some(i) = label(labels, kind, name) {
        let words = 3 + (labels[i + 2] as usize).div_ceil(4);
        LABELS.remove(s, i, words);
    }
}

#[no_mangle]
pub unsafe extern "C" fn set_debug_label(
    s: &mut State, kind: u32, name: u32, p: *const u8, n: usize,
) {
    if !valid(s, kind, name, true) { return; }
    if n >= 256 {
        fail(s, 0x501);
        return;
    }
    forget(s, kind, name);
    if n != 0 {
        if let Some(slot) = LABELS.append(s, 3 + n.div_ceil(4)) {
            slot[..3].copy_from_slice(&[kind, name, n as u32]);
            core::ptr::copy_nonoverlapping(p, slot[3..].as_mut_ptr().cast(), n);
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn get_debug_label(
    s: &mut State, kind: u32, name: u32, p: *mut u8,
) -> i32 {
    if !valid(s, kind, name, false) { return -1; }
    let labels = LABELS.data(s);
    let Some(i) = label(labels, kind, name) else { return 0; };
    let n = labels[i + 2];
    core::ptr::copy_nonoverlapping(labels[i + 3..].as_ptr().cast(), p, n as usize);
    n as i32
}
