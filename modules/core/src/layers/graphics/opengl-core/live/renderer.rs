/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! GL command processor of the opt-in worker. All offsets are words in a context's
//! own Cellar allocation. Guest pointers in the stream are addresses, never Rust pointers.
//! The sink consumes each packet synchronously and never retains a pointer across a call.
#![no_std]
#![allow(non_upper_case_globals, dead_code)]
include!("slots.rs");

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! { core::arch::wasm32::unreachable() }

extern "C" {
    fn emit(op: u32, packet: *const u32, words: u32, mode: u32) -> u32;
}

// Header, state of a draw, texture units, attributes, matrices, program registers.
const WIDTH: usize = 0;
const HEIGHT: usize = 1;
const UNIT: usize = 2;
const CLIENT: usize = 3;
const ARRAY: usize = 4;
const ELEMENT: usize = 5;
const MATRIX: usize = 6;
const FRONT: usize = 7;
const VP: usize = 8;
const FP: usize = 9;
const FLAGS: usize = 10;
const DEPTH: usize = 11;
const ZWRITE: usize = 12;
const MASK: usize = 13;
const SRC: usize = 14;
const DST: usize = 15;
const CULL: usize = 16;
const ALPHA: usize = 17;
const REF: usize = 18;
const BIAS: usize = 19;
const SLOPE: usize = 20;
const CLEARS: usize = 21;
const CLEARZ: usize = 22;
const UNIT_TEX: usize = 23;
const CLEAR: usize = 24;
const COLOR: usize = 28;
const VIEW: usize = 32;
const BOX: usize = 36;
const ST: usize = 40; // func, reference, read mask, write mask, fail, zfail, pass, spare
const MINZ: usize = 56;
const MAXZ: usize = 57;
const VERTEX_MASK: usize = 58;
const GENERIC_MASK: usize = 59;
const PROGRAM_V: usize = 60;
const PROGRAM_F: usize = 61;
const DRAWS: usize = 62;
const SWAPS: usize = 63;
const UNITS: usize = 64; // 8 units x 32
const ARRAYS: usize = 320; // 32 arrays x 8
const MV: usize = 576;
const PROJ: usize = 592;
const MVP: usize = 608;
const TEX: usize = 624;
const ENV: usize = 768; // 2 stages x 256 vec4
const LOCAL: usize = 2816; // 2 stages x 256 vec4
const RECT: usize = 4864;
const ATTR: usize = 4880;
const PIPE: usize = 5024;
const WORDS: usize = 262144;
type State = [u32; WORDS];

const Z: u32 = 1;
const BLEND: u32 = 2;
const CULLING: u32 = 4;
const STENCIL: u32 = 8;
const SCISSOR: u32 = 16;
const ALPHA_TEST: u32 = 32;
const TWO: u32 = 64;
const OFFSET: u32 = 128;
const VERT: u32 = 256;
const FRAG: u32 = 512;

fn identity(s: &mut State, at: usize) {
    for k in 0..16 { s[at+k] = if k % 5 == 0 { 1f32.to_bits() } else { 0 }; }
}
fn product(s: &mut State) {
    for j in 0..4 {
        for i in 0..4 {
            let mut v = 0f64;
            for k in 0..4 {
                v += f32::from_bits(s[PROJ+i+4*k]) as f64 * f32::from_bits(s[MV+4*j+k]) as f64;
            }
            s[MVP+4*j+i] = (v as f32).to_bits();
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn init(state: *mut State, w: u32, h: u32) {
    let s = &mut *state;
    s.fill(0);
    s[WIDTH] = w; s[HEIGHT] = h;
    s[SAMPLERS..].fill(1 | 4 | 8 | 16 | 32);
    s[MATRIX] = 0x1700;
    s[DEPTH] = 0x201; s[ZWRITE] = 1; s[MASK] = 15;
    s[SRC] = 1; s[CULL] = 0x405; s[ALPHA] = 0x207;
    s[CLEARZ] = 1f32.to_bits(); s[MAXZ] = 1f32.to_bits();
    s[COLOR..COLOR+4].fill(1f32.to_bits());
    for r in [VIEW, BOX] { s[r+2] = w; s[r+3] = h; }
    for i in [ST, ST+8] {
        s[i] = 0x207; s[i+2] = 255; s[i+3] = 255; s[i+4..i+7].fill(0x1e00);
    }
    for n in 0..11 { identity(s, MV+n*16); }
    for n in 0..8 {
        let t = UNITS+32*n;
        s[t+3] = 0x2100; s[t+4] = 0x2100; s[t+5] = 0x2100;
        s[t+6] = 1; s[t+7] = 1;
        s[t+8] = 0x1702; s[t+9] = 0x8578; s[t+10] = 0x8576;
        s[t+11] = 0x1702; s[t+12] = 0x8578; s[t+13] = 0x8576;
        s[t+14] = 0x300; s[t+15] = 0x300;
        s[t+16..t+20].fill(0x302);
    }
}

fn clipped(s: &mut State, from: usize, to: usize) {
    let w = s[0] as i32;
    let h = s[1] as i32;
    let x = s[from] as i32;
    let y = s[from+1] as i32;
    let right = x.saturating_add(s[from+2] as i32).max(0).min(w);
    let top = y.saturating_add(s[from+3] as i32).max(0).min(h);
    let left = x.max(0).min(w);
    s[to] = left as u32;
    s[to+1] = (h-top) as u32;
    s[to+2] = (right-left).max(0) as u32;
    s[to+3] = (top-y.max(0).min(h)).max(0) as u32;
}

fn scissors(s: &mut State) {
    if s[FLAGS] & SCISSOR != 0 { clipped(s, BOX, RECT+4); }
    else { s[RECT+4] = 0; s[RECT+5] = 0; s[RECT+6] = s[0]; s[RECT+7] = s[1]; }
}

fn array(s: &mut State, index: usize, size: u32, ty: u32, stride: u32, offset: u32, norm: u32) {
    let at = ARRAYS+index*8;
    s[at] = s[ARRAY]; s[at+1] = offset;
    s[at+2] = if stride != 0 { stride } else { size * if ty == 0x1406 { 4 } else { 1 } };
    s[at+3] = size; s[at+4] = ty; s[at+5] = norm;
}

fn toggle(s: &mut State, at: usize, mask: u32, on: bool) {
    if on { s[at] |= mask; } else { s[at] &= !mask; }
}

fn prepare(s: &mut State) {
    clipped(s, VIEW, RECT); scissors(s);
    let f = s[FLAGS];
    s[PROGRAM_V] = if f & VERT != 0 { s[VP] } else { 0 };
    s[PROGRAM_F] = if f & FRAG != 0 { s[FP] } else { 0 };
    let generic = if f & VERT != 0 { s[GENERIC_MASK] } else { 0 };
    let enabled = s[VERTEX_MASK] | generic;
    for i in 0..16 {
        let from = ARRAYS + 8*(i + if generic & (1<<i) != 0 { 16 } else { 0 });
        let at = ATTR+i*8;
        if enabled & (1<<i) == 0 { s[at+3] = 0; continue; }
        s.copy_within(from..from+6, at);
    }
    // A compact device key. Omit disabled state from it.
    s[PIPE] = s[MASK];
    s[PIPE+1] = if f & Z != 0 { s[DEPTH] } else { 0x207 };
    s[PIPE+2] = if f & Z != 0 { s[ZWRITE] } else { 0 };
    s[PIPE+3] = if f & CULLING != 0 { s[CULL] } else { 0 };
    s[PIPE+4] = if f & BLEND != 0 { s[SRC] | (s[DST]<<16) } else { 0 };
    s[PIPE+5] = if f & OFFSET != 0 { s[BIAS] } else { 0 };
    s[PIPE+6] = if f & OFFSET != 0 { s[SLOPE] } else { 0 };
    for side in 0..2 {
        let from = ST + if f & TWO != 0 { side*8 } else { 0 };
        let to = PIPE+8+side*8;
        if f & STENCIL == 0 { s[to..to+8].fill(0); }
        else { s.copy_within(from..from+8, to); }
    }
    s[DRAWS] += 1;
}

#[inline(always)]
fn f64arg(low: u32, high: u32) -> u32 {
    (f64::from_bits(low as u64 | ((high as u64)<<32)) as f32).to_bits()
}

// Per-context tables. A hash finds a candidate, a word comparison decides a hit.
// The last word of each pipeline is the translator's uniform/texture layout address.
const PIPELINES: usize = 8192; // 512 x 256 words
const GROUPS: usize = PIPELINES + 512 * 256; // 8192 x 10 words
const REVISIONS: usize = GROUPS + 8192 * 10; // 8192 texture names
const LIST: usize = REVISIONS + 8192; // 512 x 48 words
const SAMPLERS: usize = LIST + 512 * 48; // 8192 sampler descriptions
const N: usize = 5050;
const FIRST: usize = N + 1;
const PARAMS: usize = N + 2;
const INDICES: usize = N + 3;
const BATCH: usize = N + 4;
const SERIAL: usize = N + 5;
const KEY: usize = 5120;
const SAMPLED: usize = 5376;

#[no_mangle]
pub unsafe extern "C" fn targets(state: *mut State, uniforms: u32, indices: u32) {
    (*state)[PARAMS] = uniforms;
    (*state)[INDICES] = indices;
}

unsafe fn drain(s: &mut State) {
    if s[N] != 0 {
        emit(5, s.as_ptr().add(LIST), s[N], 0);
        s[N] = 0;
    }
}

fn hash(key: &[u32]) -> usize {
    let mut value = 2166136261u32;
    for &word in key {
        value = (value ^ word).wrapping_mul(16777619);
    }
    (value ^ (value >> 16)) as usize
}

// A shader recompiles only on a new layout, never for a new model matrix or VBO address.
unsafe fn pipeline(s: &mut State) -> Option<usize> {
    s[KEY] = s[PROGRAM_V];
    s[KEY+1] = s[PROGRAM_F];
    s[KEY+2] = s[FLAGS] & ALPHA_TEST;
    s[KEY+3] = s[HEIGHT];
    s.copy_within(PIPE..PIPE+24, KEY+4);
    s[KEY+4+9] = 0;
    s[KEY+4+17] = 0;
    let mut end = KEY+28;
    for i in 0..16 {
        let a = ATTR + i*8;
        if s[a+3] != 0 {
            s.copy_within(a+2..a+6,end);
        } else {
            s[end..end+4].fill(0);
        }
        end += 4;
    }
    if s[PROGRAM_F] == 0 {
        for unit in 0..8 {
            let at = UNITS+32*unit;
            let words = if s[at+2] == 0 { 1 } else { 18 };
            s.copy_within(at+2..at+2+words,end);
            end += words;
        }
    }
    let h = hash(&s[KEY..end]);
    for step in 0..512 {
        let id = (h + step) & 511;
        let base = PIPELINES + id*256;
        if s[base] == 0 {
            s[base] = (end-KEY) as u32;
            s.copy_within(KEY..end,base+1);
            s[base+255] = emit(13, s.as_ptr(), 0, id as u32);
            if s[base+255] == 0 { return None; }
            return Some(id);
        }
        if s[base] as usize == end-KEY && s[base+1..base+1+end-KEY] == s[KEY..end] {
            return Some(id);
        }
    }
    None
}

unsafe fn bindings(s: &mut State, pipeline: usize, layout: *const u32) -> Option<usize> {
    s[KEY] = pipeline as u32+1;
    for unit in 0..8 {
        let kind = *layout.add(unit) as usize;
        let id = if kind == 0 { 0 } else { s[UNITS+32*unit+kind-1] as usize };
        if id >= 8192 { return None; }
        s[SAMPLED+unit] = id as u32;
        s[KEY+1+unit] = s[REVISIONS+id];
    }
    let h = hash(&s[KEY..KEY+9]);
    for step in 0..8192 {
        let id = (h + step) & 8191;
        let base = GROUPS + id*10;
        if s[base] == 0 {
            s.copy_within(KEY..KEY+9,base);
            emit(14, s.as_ptr().add(SAMPLED), pipeline as u32, id as u32);
            return Some(id);
        }
        if s[base..base+9] == s[KEY..KEY+9] { return Some(id); }
    }
    drain(s);
    s[GROUPS..REVISIONS].fill(0);
    emit(15, s.as_ptr(), 0, 0);
    bindings(s,pipeline,layout)
}

unsafe fn draw(s: &mut State, p: &[u32], mode: u32) -> Option<()> {
    let count = p[1] as usize;
    if count == 0 { return Some(()); }
    if s[ELEMENT] != 0 || count > 2097152 || p.len() < 4 || mode > 3 { return None; }
    if s[INDICES] == 0 || s[PARAMS] == 0 { return None; }
    prepare(s);
    if s[FIRST] as usize + count > 2097152 || s[BATCH] >= 4096 {
        drain(s);
        emit(16, s.as_ptr(), 0, 0);
        s[FIRST] = 0;
        s[BATCH] = 0;
    }
    let first = s[FIRST] as usize;
    if mode == 0 || mode == 2 {
        if p.len()-4 < count { return None; }
        core::ptr::copy_nonoverlapping(p.as_ptr().add(4),
            (s[INDICES] as *mut u32).add(first), count);
    }
    if mode != 0 {
        emit(17, p.as_ptr(), first as u32, mode);
    }
    if s[RECT+2] == 0 || s[RECT+3] == 0 || s[RECT+6] == 0 || s[RECT+7] == 0 {
        return Some(());
    }
    let pipe = pipeline(s)?;
    let slots = s[PIPELINES+pipe*256+255] as *const u32;
    let group = bindings(s,pipe,slots.add(128*5))?;
    let at = LIST + 48*s[N] as usize;
    s[at] = pipe as u32;
    s[at+1] = group as u32;
    s[at+2] = s[BATCH]*2048;
    s[at+3] = first as u32;
    s[at+4] = count as u32;
    s[at+5] = s[PIPE+9];
    s.copy_within(MINZ..MAXZ+1,at+6);
    s.copy_within(RECT..RECT+8,at+8);
    let mut out = at+16;
    for i in 0..16 {
        let a = ATTR+i*8;
        if s[a+3] != 0 {
            s[out] = s[a];
            s[out+1] = s[a+1];
            out += 2;
        }
    }
    uniforms(s, slots, 128, (s[PARAMS]+s[at+2]) as *mut u32);
    s[N] += 1;
    s[BATCH] += 1;
    s[FIRST] += count as u32;
    if s[N] == 512 { drain(s); }
    Some(())
}

fn changed(s: &mut State) -> bool {
    let name = s[UNIT_TEX] as usize;
    if name >= 8192 { return false; }
    s[SERIAL] += 1;
    s[REVISIONS+name] = s[SERIAL];
    true
}


unsafe fn apply(s: &mut State, op: u32, p: &[u32], mode: u32) -> bool {
    // Check variable-size payloads before taking their slices.
    let minimum = match op {
        glViewport | glScissor | glColor4f | glClearColor | glDepthRange | glDrawElements
        | glBufferDataARB | glBufferSubDataARB | 1002 => 4,
        glColor3f => 3, glColor4fv => 5, glLoadMatrixf => 17, glVertexAttribPointerARB => 6,
        glProgramEnvParameter4fvARB | glProgramLocalParameter4fvARB | glTexEnvfv => 7,
        glCopyTexSubImage2D | 1001 | 1003 => 8, 1000 => 9, 1006 => 6,
        _ => 0,
    };
    if p.len() < minimum { return false; }
    let a = p.first().copied().unwrap_or(0);
    let b = p.get(1).copied().unwrap_or(0);
    let c = p.get(2).copied().unwrap_or(0);
    let d = p.get(3).copied().unwrap_or(0);
    let t = UNITS + (s[UNIT] as usize)*32;
    let unit = s[CLIENT] as usize + 8;
    macro_rules! send {
        ($code:expr) => {{
            drain(s);
            emit($code, p.as_ptr(), p.len() as u32, mode);
        }};
    }
    match op {
        glViewport | glScissor => {
            let at = if op == glViewport { VIEW } else { BOX };
            s[at..at+4].copy_from_slice(&p[..4]);
        }
        glEnable | glDisable => {
            let on = op == glEnable;
            match a {
                0xde1 => toggle(s,t+2,1,on),
                0x8513 => toggle(s,t+2,2,on),
                0xb71 => toggle(s,FLAGS,Z,on),
                0xbe2 => toggle(s,FLAGS,BLEND,on),
                0xb44 => toggle(s,FLAGS,CULLING,on),
                0xb90 => toggle(s,FLAGS,STENCIL,on),
                0xc11 => toggle(s,FLAGS,SCISSOR,on),
                0xbc0 => toggle(s,FLAGS,ALPHA_TEST,on),
                0x8910 => toggle(s,FLAGS,TWO,on),
                0x8037 => toggle(s,FLAGS,OFFSET,on),
                0x8620 => toggle(s,FLAGS,VERT,on),
                0x8804 => toggle(s,FLAGS,FRAG,on),
                0xb50 | 0xb24 if !on => (),
                _ => return false,
            }
        }
        glMatrixMode => s[MATRIX] = a,
        glLoadMatrixf | glLoadIdentity => {
            let at = match s[MATRIX] {
                0x1700 => MV, 0x1701 => PROJ,
                0x1702 => TEX + 16 * s[UNIT] as usize, _ => return false,
            };
            if op == glLoadIdentity { identity(s, at); }
            else { s[at..at+16].copy_from_slice(&p[1..17]); }
            if at == MV || at == PROJ { product(s); }
        }
        glColor3f | glColor4f | glColor4fv => {
            let i = (op == glColor4fv) as usize;
            s[COLOR..COLOR+3].copy_from_slice(&p[i..i+3]);
            s[COLOR+3] = if op == glColor3f { 1f32.to_bits() } else { p[i+3] };
        }
        glClearColor => s[CLEAR..CLEAR+4].copy_from_slice(&p[..4]),
        glClearStencil => s[CLEARS] = a & 255,
        glClearDepth => s[CLEARZ] = f64arg(a,b),
        glClear => { scissors(s); send!(1); }
        glColorMask => s[MASK] = (a & 1) | ((b & 1)<<1) | ((c & 1)<<2) | ((d & 1)<<3),
        glDepthMask => s[ZWRITE] = a & 1,
        glDepthFunc => s[DEPTH] = a,
        glDepthRange => { s[MINZ] = f64arg(a,b); s[MAXZ] = f64arg(c,d); }
        glCullFace => s[CULL] = a,
        glBlendFunc => { s[SRC] = a; s[DST] = b; }
        glPolygonOffset => { s[SLOPE] = a; s[BIAS] = b; }
        glAlphaFunc => { s[ALPHA] = a; s[REF] = b; }
        glActiveStencilFaceEXT => s[FRONT] = if a == 0x405 { 8 } else { 0 },
        glStencilMask | glStencilFunc | glStencilOp => {
            let i = ST + s[FRONT] as usize;
            if op == glStencilMask { s[i+3] = a & 255; }
            if op == glStencilFunc { s[i] = a; s[i+1] = a_ref(b); s[i+2] = c & 255; }
            if op == glStencilOp { s[i+4] = a; s[i+5] = b; s[i+6] = c; }
        }
        glActiveTextureARB | glClientActiveTextureARB if (0x84c0..0x84c8).contains(&a) => {
            s[if op == glActiveTextureARB { UNIT } else { CLIENT }] = a - 0x84c0;
        }
        glBindTexture => match a { 0xde1 => s[t] = b, 0x8513 => s[t+1] = b, _ => return false },
        glTexParameterf | glTexParameteri | 1004 => {
            s[UNIT_TEX] = s[t + (a == 0x8513) as usize];
            let id = s[UNIT_TEX] as usize;
            if id >= 8192 { return false; }
            let value = if op == glTexParameterf { f32::from_bits(c) as u32 } else { c };
            let old = s[SAMPLERS+id];
            let bit = |on: bool, mask: u32| if on { old | mask } else { old & !mask };
            let new = match b {
                0x2800 => bit(value == 0x2601, 1),
                0x2801 => (old & !14) | ((value & 1)<<1)
                    | if value >= 0x2700 { 4 | ((value & 2)<<2) } else { 0 },
                0x2802 => bit(value == 0x2901, 16),
                0x2803 => bit(value == 0x2901, 32),
                // Default bias and anisotropy, border colour with edge clamping.
                0x8501 if value == 0 => old,
                0x84fe if value == 1 => old,
                0x1004 => old,
                _ => return false,
            };
            if old != new {
                s[SAMPLERS+id] = new;
                if !changed(s) { return false; }
            }
        }
        glTexEnvi => {
            let k = match b {
                0x2200 => 3, 0x8571 => 4, 0x8572 => 5, 0x8573 => 6, 0xd1c => 7,
                0x8580..=0x8582 => 8+b-0x8580, 0x8588..=0x858a => 11+b-0x8588,
                0x8590..=0x8592 => 14+b-0x8590, 0x8598..=0x859a => 17+b-0x8598,
                _ => return false,
            };
            s[t+k as usize] = c;
        }
        glTexEnvfv if b == 0x2201 => s[t+20..t+24].copy_from_slice(&p[3..7]),
        glTexGenf if b == 0x2500 && (0x2000..=0x2003).contains(&a) => {
            s[t+24+(a-0x2000) as usize] = f32::from_bits(c) as u32;
        }
        glBindBufferARB => match a { 0x8892 => s[ARRAY] = b, 0x8893 => s[ELEMENT] = b,
            _ => return false },
        glBufferDataARB | glBufferSubDataARB => {
            s[UNIT_TEX] = if a == 0x8892 { s[ARRAY] } else { s[ELEMENT] };
            send!(if op == glBufferDataARB { 3 } else { 4 });
        }
        glBindProgramARB => s[if a == 0x8620 { VP } else { FP }] = b,
        glProgramEnvParameter4fvARB | glProgramLocalParameter4fvARB if b < 256 => {
            let at = if op == glProgramEnvParameter4fvARB { ENV } else { LOCAL }
                + (a == 0x8804) as usize * 1024 + b as usize * 4;
            s[at..at+4].copy_from_slice(&p[3..7]);
        }
        glVertexPointer => array(s,0,a,b,c,d,0),
        glColorPointer => array(s,3,a,b,c,d,1),
        glTexCoordPointer => array(s,unit,a,b,c,d,0),
        glNormalPointer => array(s,2,3,a,b,c,1),
        glVertexAttribPointerARB if a < 16 => array(s,16+a as usize,b,c,p[4],p[5],d),
        glEnableClientState | glDisableClientState => {
            let slot = match a { 0x8074 => 0, 0x8075 => 2, 0x8076 => 3, 0x8078 => unit,
                _ => return false };
            toggle(s,VERTEX_MASK,1 << slot,op == glEnableClientState);
        }
        glEnableVertexAttribArrayARB | glDisableVertexAttribArrayARB if a < 16 =>
            toggle(s,GENERIC_MASK,1 << a,op == glEnableVertexAttribArrayARB),
        glDrawElements if a == 4 && c == 0x1405 => {
            return draw(s,p,mode).is_some();
        }
        glCopyTexSubImage2D | 1003 => {
            s[UNIT_TEX] = s[t];
            if op == 1003 && !changed(s) { return false; }
            send!(if op == 1003 { 7 } else { 6 });
        }
        1000 | 1001 => {
            s[UNIT_TEX] = s[t + (a != 0xde1) as usize];
            if b == 0 && !changed(s) { return false; }
            send!(if op == 1000 { 8 } else { 9 });
        }
        1002 => { s[UNIT_TEX] = s[if a == 0x8620 { VP } else { FP }]; send!(10); }
        1005 => { s[SWAPS] += 1; send!(11); s[FIRST] = 0; s[BATCH] = 0; }
        1006 => { send!(12); s[FIRST] = 0; s[BATCH] = 0; }
        1007 => { s[WIDTH] = a; s[HEIGHT] = b; }
        glShadeModel if a == 0x1d01 => (),
        glPolygonMode if b == 0x1b02 => (),
        glReadBuffer | glDrawBuffer if a == 0x405 => (),
        _ => return false,
    }
    true
}

fn a_ref(b: u32) -> u32 { (b as i32).clamp(0,255) as u32 }

// A kept piece names indices by address. Its length on the wire excludes the
// copy that the original GL header still accounts for.
#[no_mangle]
pub unsafe extern "C" fn play(state: *mut State, data: *const u32, words: u32, mode: u32) -> i32 {
    let input = core::slice::from_raw_parts(data, words as usize);
    let mut at = 0;
    let mut calls = 0;
    while at < input.len() {
        if at+2 > input.len() { return -1; }
        let length = input[at+1] as usize;
        let next = if mode == 1 { input.len() } else { at+length/4 };
        if length < 8 || length & 3 != 0 || next > input.len() { return -1; }
        let op = input[at];
        if !apply(&mut *state,op,&input[at+2..next],mode) { return -(op as i32)-2; }
        at = next; calls += 1;
    }
    drain(&mut *state);
    calls
}

// S3TC level decompression for adapters without BC support, including the
// alpha palettes in BC2/BC3. The destination contains logical rows only.
fn rgb565(c: u32) -> u32 {
    let r = c >> 11;
    let g = c >> 5 & 63;
    let b = c & 31;
    (r << 3 | r >> 2) | ((g << 2 | g >> 4) << 8) | ((b << 3 | b >> 2) << 16)
}

fn mix(a: u32, b: u32, u: u32, v: u32) -> u32 {
    let mut c = 0;
    for z in [0,8,16] {
        c |= ((((a >> z) & 255)*u + ((b >> z) & 255)*v)/(u+v)) << z;
    }
    c
}

#[no_mangle]
pub unsafe extern "C" fn unpack(src: *const u8, pixels: *mut u32, w: usize, h: usize, fmt: u32) {
    let mut next = src;
    for y in (0..h).step_by(4) {
        for x in (0..w).step_by(4) {
            let extended = fmt >= 0x83f2;
            let alpha = if extended {
                let v = (next as *const u64).read_unaligned();
                next = next.add(8); v
            } else { 0 };
            let data = (next as *const u64).read_unaligned();
            next = next.add(8);
            let u = (data & 65535) as u32;
            let v = ((data >> 16) & 65535) as u32;
            let a = rgb565(u);
            let b = rgb565(v);
            let four = extended || u > v;
            let c = if four { mix(a,b,2,1) } else { mix(a,b,1,1) };
            let d = if four { mix(a,b,1,2) } else { 0 };
            let l = alpha as u32 & 255;
            let r = (alpha >> 8) as u32 & 255;
            for k in 0..16 {
                let i = x + k%4; let j = y + k/4;
                if i >= w || j >= h { continue; }
                let index = (data >> (32+2*k)) & 3;
                let rgb = match index { 0 => a, 1 => b, 2 => c, _ => d };
                let al = match fmt {
                    0x83f2 => ((alpha >> (k*4)) as u32 & 15)*17,
                    0x83f3 => match (alpha >> (16+k*3)) as u32 & 7 {
                        0 => l, 1 => r,
                        n if l > r => ((8-n)*l+(n-1)*r)/7,
                        6 => 0, 7 => 255, n => ((6-n)*l+(n-1)*r)/5,
                    },
                    0x83f1 if !four && index == 3 => 0,
                    _ => 255,
                };
                pixels.add(j*w+i).write(rgb | (al << 24));
            }
        }
    }
}

// One shader translator slot describes each vec4 a program reads. Copy registers,
// matrix rows and literal vectors into a single dynamic uniform allocation.
#[no_mangle]
pub unsafe extern "C" fn uniforms(state: *const State, slots: *const u32, count: usize,
                                 out: *mut u32) {
    let s = &*state;
    for i in 0..count {
        let from = slots.add(i*5);
        let source = *from as usize;
        for k in 0..4 {
            let value = if source == 0 { *from.add(1+k) }
                else { s[source + k * *from.add(1) as usize] };
            out.add(i*4+k).write(value);
        }
    }
}

// The unpack alignment of the demo is four. Never write into a guest loan.
#[no_mangle]
pub unsafe extern "C" fn rgba(src: *const u8, dst: *mut u32, w: usize, h: usize,
                              format: u32, internal: u32) {
    let n = if matches!(format, 0x80e0 | 0x1907) { 3 } else { 4 };
    let pitch = (w*n+3) & !3;
    let reverse = matches!(format, 0x80e0 | 0x80e1);
    for y in 0..h {
        for x in 0..w {
            let from = src.add(y*pitch+x*n);
            let red = *from.add(if reverse { 2 } else { 0 }) as u32;
            let green = *from.add(1) as u32;
            let blue = *from.add(if reverse { 0 } else { 2 }) as u32;
            let alpha = if n == 3 || matches!(internal, 0x8051 | 0x1907 | 0x83f0) {
                255
            } else { *from.add(3) as u32 };
            let pixel = if internal == 0x804b { red*0x01010101 }
                else { red | (green<<8) | (blue<<16) | (alpha<<24) };
            dst.add(y*w+x).write(pixel);
        }
    }
}
