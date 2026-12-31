/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

#![no_std]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]
#![allow(dead_code)] // The player also has resource and copy operations.
include!("codes.rs");

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as arch;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as arch;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! { arch::unreachable() }

const INVALID_ENUM: u32 = 0x500;
const INVALID_VALUE: u32 = 0x501;
const DEPTH: u32 = 1;
const STENCIL_TEST: u32 = 2;
const SCISSOR_TEST: u32 = 4;
const ALWAYS: u32 = 0x207;
const KEEP: u32 = 0x1e00;
const REPLACE: u32 = 0x1e01;

#[inline(always)]
fn error(s: &mut [u32; 256], code: u32) {
    if s[0] == 0 { s[0] = code; }
}

// The host owns the three disjoint, aligned, live Cellar ranges. No global
// memory, stack scratch or allocator. A rejected frame must not be submitted.
// Output length in words, -1 bad record, -2 out of space, -3 outside the probe.
#[no_mangle]
pub unsafe extern "C" fn lower(state: *mut [u32; 256], ring: *const u32, words: u32,
                              list: *mut u32, capacity: u32) -> i32 {
    let s = &mut *state;
    let mut at = 0u32;
    let mut out = 0u32;
    let mut open = false;
    let mut pipeline = u32::MAX;
    let mut reference = u32::MAX;
    let mut rect_dirty = true;
    macro_rules! put {
        ($($arg:expr),+) => {{
            $(
                if out >= capacity { return -2; }
                list.add(out as usize).write($arg);
                out += 1;
            )+
        }};
    }
    while at < words {
        if words - at < 2 { return -1; }
        let p = ring.add(at as usize);
        let op = *p;
        let size = *p.add(1);
        let n = match op {
            GL_ENABLE | GL_DISABLE | GL_CLEAR | GL_DEPTHFUNC => 3,
            GL_STENCILFUNC | GL_STENCILOP => 5,
            // Two words more: the run of the program's memory the record carries, none here.
            GL_DRAWARRAYS => 7,
            GL_SCISSOR | GL_VERTEXPOINTER => 6,
            GL_ACTIVETEXTUREARB => 3,
            GL_BINDBUFFERARB | GL_BINDTEXTURE => 4,
            GL_VERTEXATTRIBPOINTERARB => 8,
            _ => return -3,
        };
        if size != n * 4 || words - at < n { return -1; }
        at += n;
        let a = *p.add(2);
        match op {
            GL_ENABLE | GL_DISABLE => {
                let bit = match a {
                    0xb71 => DEPTH,
                    0xb90 => STENCIL_TEST,
                    0xc11 => SCISSOR_TEST,
                    u32::MAX => { error(s, INVALID_ENUM); continue; }
                    _ => return -3,
                };
                let old = s[1];
                s[1] = if op == GL_ENABLE { old | bit } else { old & !bit };
                rect_dirty |= (s[1] ^ old) & SCISSOR_TEST != 0;
            }
            GL_DEPTHFUNC => {
                if (0x200..=ALWAYS).contains(&a) { s[2] = a; }
                else { error(s, INVALID_ENUM); }
            }
            GL_STENCILFUNC => {
                if !(0x200..=ALWAYS).contains(&a) { error(s, INVALID_ENUM); continue; }
                if *p.add(4) & 255 != 255 { return -3; }
                s[3] = a;
                s[4] = (*p.add(3) as i32).clamp(0, 255) as u32;
            }
            GL_STENCILOP => {
                let pass = *p.add(4);
                if a != KEEP || *p.add(3) != KEEP || (pass != KEEP && pass != REPLACE) {
                    return -3;
                }
                s[5] = pass;
            }
            GL_SCISSOR => {
                if ((*p.add(4) | *p.add(5)) as i32) < 0 { error(s, INVALID_VALUE); continue; }
                s[6] = a;
                s[7] = *p.add(3);
                s[8] = *p.add(4);
                s[9] = *p.add(5);
                rect_dirty = true;
            }
            // The state-only replay accepts buffer-backed FLOAT arrays and
            // 2D/cube textures. Refuse draws after any such state transition:
            // the small shader has its own fixed layout and binding.
            GL_ACTIVETEXTUREARB => {
                if !(0x84c0..0x84d0).contains(&a) { return -3; }
                s[12] = a;
                s[15] = 1;
            }
            GL_BINDTEXTURE => {
                let target = match a { 0xde1 => 0, 0x8513 => 1, _ => return -3 };
                let unit = (s[12] & 15) as usize;
                s[32 + unit * 2 + target] = *p.add(3);
                s[15] = 1;
            }
            GL_BINDBUFFERARB => {
                match a {
                    0x8892 => s[13] = *p.add(3),
                    0x8893 => s[14] = *p.add(3),
                    _ => return -3,
                }
                s[15] = 1;
            }
            GL_VERTEXPOINTER | GL_VERTEXATTRIBPOINTERARB => {
                let generic = op == GL_VERTEXATTRIBPOINTERARB;
                let (base, size, ty, norm, stride, ptr) = if generic {
                    if a >= 16 { return -3; }
                    (64 + ((a & 15) as usize) * 8, *p.add(3), *p.add(4),
                     (*p.add(5) != 0) as u32, *p.add(6), *p.add(7))
                } else {
                    (16, a, *p.add(3), 0, *p.add(4), *p.add(5))
                };
                if ty != 0x1406 || !(2..=4).contains(&size) || (stride as i32) < 0 {
                    return -3;
                }
                s[base] = size;
                s[base+1] = ty;
                s[base+2] = stride;
                s[base+3] = ptr;
                s[base+4] = s[13];
                s[base+5] = norm;
                s[15] = 1;
            }
            GL_CLEAR => {
                // A full colour, depth and stencil clear opens this offscreen pass.
                if open || a != 0x4500 || s[1] & SCISSOR_TEST != 0 { return -3; }
                open = true;
                put!(BEGIN, 0, VERTEX, 0, 1, 0, GROUP, 0, 2);
            }
            GL_DRAWARRAYS => {
                let first = *p.add(3);
                let count = *p.add(4);
                if a != 4 { return -3; }
                if ((first | count) as i32) < 0 { error(s, INVALID_VALUE); continue; }
                if !open || s[15] != 0 { return -3; }
                if count == 0 { continue; }
                let depth = s[1] & DEPTH != 0;
                let stencil = s[1] & STENCIL_TEST != 0;
                // 0 is depth off, 1..8 the GL comparison functions. Bits 4..6
                // select the stencil test and bit 7 the pass operation.
                let key = 256 + if depth { s[2] - 0x1ff } else { 0 }
                    + (if stencil { s[3] - 0x200 } else { 7 } << 4)
                    + (if stencil && s[5] == REPLACE { 128 } else { 0 });
                if key != pipeline { put!(PIPELINE, key); pipeline = key; }
                if stencil && reference != s[4] { put!(STENCIL, s[4]); reference = s[4]; }
                if rect_dirty {
                    if s[1] & SCISSOR_TEST == 0 {
                        put!(SCISSOR, 0, 0, s[10], s[11]);
                    } else {
                        let x = s[6] as i32;
                        let y = s[7] as i32;
                        let w = s[10] as i32;
                        let h = s[11] as i32;
                        let right = x.saturating_add(s[8] as i32).max(0).min(w);
                        let top = y.saturating_add(s[9] as i32).max(0).min(h);
                        let left = x.max(0).min(w);
                        put!(SCISSOR, left as u32, (h-top) as u32, (right-left) as u32,
                             (top-y.max(0).min(h)) as u32);
                    }
                    rect_dirty = false;
                }
                put!(DRAW, count, first);
            }
            _ => return -3,
        }
    }
    if open { put!(END, SUBMIT); }
    out as i32
}
