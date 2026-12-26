//! Trial: a step by kept records, 32-bit code, against interp-wasm.c.
use crate::decode::{self, Decoded, Ins, IMM, MEM, REG, REL};
use crate::tables::*;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Record { tag: u32, what: u8, length: u8, size: u8, scale: u8, d: u8, s: u8, base: u8,
    index: u8, disp: u32, code: [u32; 3], imm: u32 }

struct Places { ram: u32, flags: u32, ranges: u32, hash: u32, shift: u32, regs: u32, eip: u32,
    eflags: u32, area: u32, mask: u32, threshold: u32, park: u32, frames: u32, table: u32, slots: u32 }
static mut P: Places = Places { ram: 0, flags: 0, ranges: 0, hash: 0, shift: 0, regs: 0, eip: 0,
    eflags: 0, area: 0, mask: 0, threshold: 0, park: 0, frames: 0, table: 0, slots: 0 };
static mut RETIRED: u32 = 0;
static mut MISSED: u32 = 0;
static mut EXIT: u32 = 0;

const CF: u32 = 1; const PF: u32 = 4; const AF: u32 = 16; const ZF: u32 = 64; const SF: u32 = 128;
const OF: u32 = 0x800; const ARITH: u32 = CF | PF | AF | ZF | SF | OF;
const INACCESSIBLE: u32 = 1; const HAS_CODE: u32 = 2; const WATCH: u32 = 4;
const NO_EXECUTE: u32 = 16; const AWAY: u32 = 0x18;
const L_ADD: u32 = 1; const L_SUB: u32 = 3; const L_LOGIC: u32 = 5; const L_INC: u32 = 6;
const L_DEC: u32 = 7;
const BUDGET: u32 = 1; const UNSUPPORTED: u32 = 2; const HALT: u32 = 3; const FAULT: u32 = 4;
const CODE_WRITE: u32 = 6; const HOT: u32 = 7; const ENTRY: u32 = 8;

#[inline(always)] unsafe fn r32(at: u32) -> u32 { core::ptr::read_unaligned(at as usize as *const u32) }
#[inline(always)] unsafe fn w32(at: u32, v: u32) { core::ptr::write_unaligned(at as usize as *mut u32, v) }
#[inline(always)] unsafe fn r64(at: u32) -> u64 { core::ptr::read_unaligned(at as usize as *const u64) }
#[inline(always)] unsafe fn r8(at: u32) -> u32 { *(at as usize as *const u8) as u32 }
#[inline(always)] unsafe fn place(a: u32) -> u32 {
    let e = r32(P.frames + (a >> 16) * 4);
    if e & AWAY != 0 { crate::arch::unreachable() }
    P.ram.wrapping_add(a.wrapping_add(e & !0xffff))
}
#[inline(always)] unsafe fn flags_at(a: u32) -> u32 {
    r8(P.flags + (a >> 12)) | if r32(P.frames + (a >> 16) * 4) & AWAY != 0 { 1 } else { 0 }
}
#[inline(always)] unsafe fn touches(a: u32, of: u32) -> u32 {
    let mut f = flags_at(a);
    if a & 0xfff > 0xffc { f |= flags_at(a.wrapping_add(3)); }
    f & of
}
#[cold] #[inline(never)] unsafe fn across_read(a: u32) -> u32 {
    (0..4).fold(0, |v, k| v | r8(place(a.wrapping_add(k))) << (8 * k))
}
#[cold] #[inline(never)] unsafe fn across_write(a: u32, v: u32) {
    for k in 0..4 { *(place(a.wrapping_add(k)) as usize as *mut u8) = (v >> (8 * k)) as u8; }
}
#[inline(always)] unsafe fn load(a: u32) -> u32 { if a & 0xffff > 0xfffc { across_read(a) } else { r32(place(a)) } }
#[inline(always)] unsafe fn store(a: u32, v: u32) { if a & 0xffff > 0xfffc { across_write(a, v) } else { w32(place(a), v) } }
#[inline(always)] unsafe fn reg(k: u8) -> u32 { r32(P.regs + k as u32 * 4) }
#[inline(always)] unsafe fn set(k: u8, v: u32) { w32(P.regs + k as u32 * 4, v) }
unsafe fn code_hit(a: u32) -> bool {
    if r8(P.flags + (a >> 12)) & HAS_CODE == 0 { return false; }
    let g = (a & 0xfff) >> 5; let at = P.ranges + (a >> 12) * 2;
    g >= r8(at) && g < r8(at + 1)
}
fn result(r: u32) -> u32 {
    (if r == 0 { ZF } else { 0 }) | (if r >> 31 != 0 { SF } else { 0 })
        | (if (r & 255).count_ones() & 1 == 0 { PF } else { 0 })
}
const MASKS: [u32; 3] = [0xff, 0xffff, u32::MAX];
#[inline(never)] fn fold(fl: u32, lk: u32, r: u32, a: u32, b: u32) -> u32 {
    // Narrower than a word: moved up, where the carries and the signs fall as a word's do.
    if lk & 3 != 2 && lk != 0 { return fold_narrow(fl, lk, r, a, b); }
    let lk = lk >> 2;
    let aux = (a ^ b ^ r) & 16;
    let f = match lk {
        0 => return fl,
        L_ADD => (r < a) as u32 | (((a ^ r) & (b ^ r)) >> 31) * OF | aux,
        L_SUB => (a < b) as u32 | (((a ^ b) & (a ^ r)) >> 31) * OF | aux,
        L_INC => fl & CF | (((a ^ r) & (1 ^ r)) >> 31) * OF | aux,
        L_DEC => fl & CF | (((a ^ 1) & (a ^ r)) >> 31) * OF | aux,
        _ => 0,
    };
    fl & !ARITH | f | result(r)
}
#[inline(never)] fn fold_narrow(fl: u32, lk: u32, r: u32, a: u32, b: u32) -> u32 {
    let m = MASKS[(lk & 3) as usize]; let (r, a, b) = (r & m, a & m, b & m); let sign = (m >> 1) + 1;
    let aux = (a ^ b ^ r) & 16; let over = |x: u32| if x & sign != 0 { OF } else { 0 };
    let f = match lk >> 2 {
        L_ADD => (a + b > m) as u32 | over((a ^ r) & (b ^ r)) | aux,
        L_SUB => (a < b) as u32 | over((a ^ b) & (a ^ r)) | aux,
        L_INC => fl & CF | over((a ^ r) & (1 ^ r)) | aux,
        L_DEC => fl & CF | over((a ^ 1) & (a ^ r)) | aux,
        _ => 0,
    };
    fl & !ARITH | f | result(r) & (PF | ZF) | if r & sign != 0 { SF } else { 0 }
}
#[inline(always)] unsafe fn touches_n(a: u32, size: u32, of: u32) -> u32 {
    let mut f = flags_at(a);
    if a & 0xfff > 0x1000 - size { f |= flags_at(a.wrapping_add(size - 1)); }
    f & of
}
#[inline(always)] unsafe fn load_n(a: u32, size: u8) -> u32 {
    match size { 1 => r8(place(a)), 4 => load(a),
        _ => if a & 0xffff == 0xffff { r8(place(a)) | r8(place(a.wrapping_add(1))) << 8 }
            else { core::ptr::read_unaligned(place(a) as usize as *const u16) as u32 } }
}
#[inline(always)] unsafe fn store_n(a: u32, size: u8, v: u32) {
    match size { 1 => *(place(a) as usize as *mut u8) = v as u8, 4 => store(a, v),
        _ => if a & 0xffff == 0xffff { store_n(a, 1, v); store_n(a.wrapping_add(1), 1, v >> 8) }
            else { core::ptr::write_unaligned(place(a) as usize as *mut u16, v as u16) } }
}
/// A byte's register past the fourth is the high byte of one of the first four.
#[inline(always)] unsafe fn reg_n(k: u8, size: u8) -> u32 {
    match size { 4 => reg(k), 2 => reg(k) & 0xffff, _ => r8(P.regs + (k as u32 & 3) * 4 + (k as u32 >> 2)) }
}
#[inline(always)] unsafe fn set_n(k: u8, size: u8, v: u32) {
    match size { 4 => set(k, v), 2 => *((P.regs + k as u32 * 4) as usize as *mut u16) = v as u16,
        _ => *((P.regs + (k as u32 & 3) * 4 + (k as u32 >> 2)) as usize as *mut u8) = v as u8 }
}
fn holds(cc: u32, f: u32) -> bool {
    let s = (f & SF != 0) != (f & OF != 0);
    (match cc >> 1 { 0 => f & OF != 0, 1 => f & CF != 0, 2 => f & ZF != 0, 3 => f & (CF | ZF) != 0,
        4 => f & SF != 0, 5 => f & PF != 0, 6 => s, _ => s || f & ZF != 0 }) != (cc & 1 != 0)
}

// Handlers: an operation of six by its operands' shape, then the rest.
const OPS: u8 = 6;
const RR: u8 = 0; const RM: u8 = OPS; const MR: u8 = 12; const RI: u8 = 18; const MI: u8 = 24;
const MOV_RR: u8 = 30; const MOV_RM: u8 = 31; const MOV_MR: u8 = 32; const MOV_RI: u8 = 33;
const MOV_MI: u8 = 34; const LEA_: u8 = 35; const INC_: u8 = 36; const DEC_: u8 = 37;
const PUSH_R: u8 = 38; const POP_R: u8 = 39; const SHL_I: u8 = 40; const TEST_RR: u8 = 41;
const JCC_: u8 = 42; const JMP_: u8 = 43; const HLT_: u8 = 44;
const ALU_G: u8 = 45; const MOV_G: u8 = 46; const TEST_G: u8 = 47; const SHIFT_G: u8 = 48;
const IMUL_: u8 = 49; const MOVZX_: u8 = 50; const MOVSX_: u8 = 51; const SET_: u8 = 52;
const CMOV_: u8 = 53; const UNARY_: u8 = 54; const RET_: u8 = 55; const CALL_: u8 = 56;
const CALL_G: u8 = 57; const JMP_G: u8 = 58; const PUSH_G: u8 = 59; const LEAVE_: u8 = 60;
const CDQ_: u8 = 61; const NOP_: u8 = 62; const SHR_I: u8 = 63; const NONE_: u8 = 64;
// `scale`'s bits past the scale: where the source and the destination are, and which operation.
const FROM_MEM: u8 = 4; const FROM_IMM: u8 = 8; const TO_MEM: u8 = 16;
const KEPT_BYTES: u32 = 12;

fn alu(op: u16) -> Option<u8> {
    Some(match op { ADD => 0, OR => 1, AND => 2, SUB => 3, XOR => 4, CMP => 5, _ => return None })
}
#[inline(never)]
unsafe fn record_of(eip: u32, code: u32, into: &mut Record) -> bool {
    let read = &mut |at: u32| r8(code + at.wrapping_sub(eip)) as u8;
    let Decoded::One(one) = decode::decode(read, eip) else { return false };
    let one: Ins = one;
    let ops = one.operands();
    let (a, b) = (one.ops[0], one.ops[1]);
    let mut out = Record { tag: eip.wrapping_add(1), what: NONE_, length: one.length, size: one.size,
        scale: 0, d: a.reg as u8 & 7 | (a.high as u8) << 2, s: b.reg as u8 & 7 | (b.high as u8) << 2, base: 255, index: 255, disp: 0,
        code: [r32(code), r32(code + 4), r32(code + 8)], imm: 0 };
    for o in ops {
        if o.kind == MEM {
            if o.segmented() || o.short() { return false; }
            out.base = o.base as u8; out.index = o.index as u8; out.disp = o.value;
            out.scale |= o.scale.trailing_zeros() as u8;
        }
        if o.kind == IMM { out.imm = o.value; }
        if o.kind == REL { out.disp = o.value; }
    }
    if one.lock || one.rep || one.length as u32 > KEPT_BYTES { return false; }
    let shape = |x: u8, y: u8| a.kind == x && b.kind == y && a.size == 4;
    if a.kind == MEM { out.scale |= TO_MEM; }
    if b.kind == MEM { out.scale |= FROM_MEM; }
    if b.kind == IMM { out.scale |= FROM_IMM; }
    out.size = a.size;
    let plain = (a.kind == REG || a.kind == MEM) && (b.kind == REG || b.kind == MEM || b.kind == IMM);
    out.what = match one.op {
        op if alu(op).is_some() => {
            let k = alu(op).unwrap_or(0);
            if shape(REG, REG) { RR + k } else if shape(REG, MEM) { RM + k }
                else if shape(MEM, REG) { MR + k } else if shape(REG, IMM) { RI + k }
                else if shape(MEM, IMM) { MI + k } else if plain { out.scale |= k << 5; ALU_G }
                else { return false }
        }
        MOV => if shape(REG, REG) { MOV_RR } else if shape(REG, MEM) { MOV_RM }
            else if shape(MEM, REG) { MOV_MR } else if shape(REG, IMM) { MOV_RI }
            else if shape(MEM, IMM) { MOV_MI } else if plain { MOV_G } else { return false },
        LEA if a.size == 4 => LEA_,
        INC if a.kind == REG && a.size == 4 => INC_,
        DEC if a.kind == REG && a.size == 4 => DEC_,
        PUSH if a.kind == REG && a.size == 4 => PUSH_R,
        POP if a.kind == REG && a.size == 4 => POP_R,
        SHL if shape(REG, IMM) || a.kind == REG && a.size == 4 && b.kind == IMM => SHL_I,
        TEST if shape(REG, REG) => TEST_RR,
        TEST if plain => TEST_G,
        SHR if a.kind == REG && a.size == 4 && b.kind == IMM => SHR_I,
        SHL | SHR | SAR | SAL if plain => { out.scale |= (match one.op { SHR => 1, SAR => 2, _ => 0 }) << 5; SHIFT_G }
        IMUL if ops.len() == 3 && a.size == 4 => { if b.kind == REG { out.s = b.reg as u8; } out.scale &= !FROM_IMM; IMUL_ }
        IMUL if ops.len() == 2 && a.size == 4 => { out.imm = 0; out.scale |= TO_MEM; IMUL_ }
        MOVZX if a.size == 4 => { out.size = b.size; MOVZX_ }
        MOVSX if a.size == 4 => { out.size = b.size; MOVSX_ }
        SETCC => { out.s = one.cc; SET_ }
        CMOVCC if a.size == 4 => { out.imm = one.cc as u32; CMOV_ }
        NOT | NEG | INC | DEC | MUL if a.kind == REG || a.kind == MEM => {
            out.scale |= (match one.op { NOT => 0, NEG => 1, INC => 2, DEC => 3, _ => 4 }) << 5; UNARY_ }
        RET if one.size == 4 => RET_,
        CALL if a.kind == REL && one.size == 4 => CALL_,
        CALL if a.size == 4 => CALL_G,
        JMP if a.kind != REL && a.size == 4 => JMP_G,
        PUSH if a.size == 4 && (a.kind == MEM || a.kind == IMM) => { if a.kind == IMM { out.scale |= FROM_IMM; } PUSH_G }
        LEAVE if one.size == 4 => LEAVE_,
        CDQ if one.size == 4 => CDQ_,
        NOP => NOP_,
        JCC => { out.s = one.cc; JCC_ }
        JMP if a.kind == REL => JMP_,
        HLT => HLT_,
        _ => return false,
    };
    *into = out;
    true
}

#[no_mangle]
pub unsafe extern "C" fn configure(ram: u32, flags: u32, ranges: u32, hash: u32, shift: u32, regs: u32,
    eip: u32, eflags: u32, _fs: u32, area: u32, hot: u32, threshold: u32, _port: u32, park: u32,
    frames: u32, table: u32, slots: u32) {
    P = Places { ram, flags, ranges, hash, shift, regs, eip, eflags, area, mask: hot - 1, threshold,
        park, frames, table, slots: slots - 1 };
}
#[no_mangle] pub unsafe extern "C" fn retired() -> u32 { RETIRED }
#[no_mangle] pub unsafe extern "C" fn missed() -> u32 { MISSED }
#[no_mangle] pub unsafe extern "C" fn exit_value() -> u32 { EXIT }

#[no_mangle]
pub unsafe extern "C" fn run(budget: u32) -> u32 {
    let mut eip = r32(P.eip);
    let mut fl = r32(P.eflags);
    let (mut lk, mut lr, mut la, mut lb) = (0u32, 0u32, 0u32, 0u32);
    let mut n = 0u32;
    let why;
    'run: loop {
        if n >= budget { why = BUDGET; break; }
        if flags_at(eip) & (INACCESSIBLE | NO_EXECUTE) != 0 { why = FAULT; break; }
        if eip & 0xfff > 0xff0 { why = UNSUPPORTED; break; }
        let code = place(eip);
        let r = (P.table + ((eip ^ eip >> 14) & P.slots) * 32) as usize as *mut Record;
        let k = &*r;
        let held = (r as usize as u32) + 16;
        let same = k.tag == eip.wrapping_add(1) && if k.length <= 8 {
            (r64(code) ^ r64(held)) << (64 - 8 * k.length as u32 & 63) == 0
        } else {
            r64(code) == r64(held) && (r32(code + 8) ^ r32(held + 8)) << (96 - 8 * k.length as u32 & 31) == 0
        };
        if !same {
            MISSED += 1;
            if !record_of(eip, code, &mut *r) { (*r).tag = 0; why = UNSUPPORTED; break; }
        }
        macro_rules! ea { () => {{
            let mut a = k.disp;
            if k.base < 8 { a = a.wrapping_add(reg(k.base)); }
            if k.index < 8 { a = a.wrapping_add(reg(k.index) << (k.scale & 3)); }
            a
        }}; }
        macro_rules! readable { ($a:expr) => { if touches($a, INACCESSIBLE) != 0 { why = FAULT; break 'run; } }; }
        let mut wrote = u32::MAX;
        macro_rules! writable { ($a:expr) => {
            let f = touches($a, INACCESSIBLE | HAS_CODE | WATCH);
            if f != 0 {
                if f & INACCESSIBLE != 0 { why = FAULT; break 'run; }
                if f & WATCH != 0 { why = UNSUPPORTED; break 'run; }
                if code_hit($a) || code_hit($a.wrapping_add(3)) { wrote = $a; }
            }
        }; }
        macro_rules! record { ($k:expr, $r:expr, $a:expr, $b:expr) => { lk = $k << 2 | 2; lr = $r; la = $a; lb = $b; }; }
        macro_rules! compute { ($op:expr, $a:expr, $b:expr) => {{
            let (r, kind) = match $op {
                0 => ($a.wrapping_add($b), L_ADD), 1 => ($a | $b, L_LOGIC), 2 => ($a & $b, L_LOGIC),
                4 => ($a ^ $b, L_LOGIC), _ => ($a.wrapping_sub($b), L_SUB) };
            record!(kind, r, $a, $b);
            r
        }}; }
        macro_rules! rr { ($op:expr) => {{ let (a, b) = (reg(k.d), reg(k.s)); let r = compute!($op, a, b);
            if $op != 5 { set(k.d, r); } }}; }
        macro_rules! ri { ($op:expr) => {{ let (a, b) = (reg(k.d), k.imm); let r = compute!($op, a, b);
            if $op != 5 { set(k.d, r); } }}; }
        macro_rules! rm { ($op:expr) => {{ let at = ea!(); readable!(at); let (a, b) = (reg(k.d), load(at));
            let r = compute!($op, a, b); if $op != 5 { set(k.d, r); } }}; }
        macro_rules! mx { ($op:expr, $b:expr) => {{ let at = ea!(); readable!(at); let (a, b) = (load(at), $b);
            if $op != 5 { writable!(at); }
            let r = compute!($op, a, b); if $op != 5 { store(at, r); } }}; }
        macro_rules! truth { ($cc:expr) => {{ let cc: u32 = $cc; if cc >> 1 == 2 && lk != 0 { (lr & MASKS[(lk & 3) as usize] == 0) != (cc & 1 != 0) }
                    else if lk == L_SUB << 2 | 2 && matches!(cc >> 1, 1 | 3 | 6 | 7) {
                        (match cc >> 1 { 1 => la < lb, 3 => la <= lb, 6 => (la as i32) < lb as i32,
                            _ => la as i32 <= lb as i32 }) != (cc & 1 != 0)
                    } else { fl = fold(fl, lk, lr, la, lb); lk = 0; holds(cc, fl) } }}; }
        macro_rules! readable_n { ($a:expr, $n:expr) => { if touches_n($a, $n as u32, INACCESSIBLE) != 0 { why = FAULT; break 'run; } }; }
        macro_rules! writable_n { ($a:expr, $n:expr) => {
            let f = touches_n($a, $n as u32, INACCESSIBLE | HAS_CODE | WATCH);
            if f != 0 {
                if f & INACCESSIBLE != 0 { why = FAULT; break 'run; }
                if f & WATCH != 0 { why = UNSUPPORTED; break 'run; }
                if code_hit($a) || code_hit($a.wrapping_add($n as u32 - 1)) { wrote = $a; }
            }
        }; }
        macro_rules! source { ($n:expr) => {
            if k.scale & FROM_MEM != 0 { let at = ea!(); readable_n!(at, $n); load_n(at, $n) }
                else if k.scale & FROM_IMM != 0 { k.imm } else { reg_n(k.s, $n) }
        }; }
        // The place of the destination and what it holds; and put back.
        macro_rules! target { ($n:expr) => {
            if k.scale & TO_MEM != 0 { let at = ea!(); readable_n!(at, $n); (at, load_n(at, $n)) }
                else { (0, reg_n(k.d, $n)) }
        }; }
        macro_rules! put { ($at:expr, $n:expr, $v:expr) => {
            if k.scale & TO_MEM != 0 { writable_n!($at, $n); store_n($at, $n, $v); } else { set_n(k.d, $n, $v); }
        }; }
        macro_rules! push { ($v:expr) => {{ let v = $v; let at = reg(4).wrapping_sub(4); writable!(at); store(at, v); set(4, at); }}; }
        let mut to = 0u32; let mut jumped = false;
        match k.what {
            0 => rr!(0), 1 => rr!(1), 2 => rr!(2), 3 => rr!(3), 4 => rr!(4), 5 => rr!(5),
            6 => rm!(0), 7 => rm!(1), 8 => rm!(2), 9 => rm!(3), 10 => rm!(4), 11 => rm!(5),
            12 => mx!(0, reg(k.s)), 13 => mx!(1, reg(k.s)), 14 => mx!(2, reg(k.s)), 15 => mx!(3, reg(k.s)),
            16 => mx!(4, reg(k.s)), 17 => mx!(5, reg(k.s)),
            18 => ri!(0), 19 => ri!(1), 20 => ri!(2), 21 => ri!(3), 22 => ri!(4), 23 => ri!(5),
            24 => mx!(0, k.imm), 25 => mx!(1, k.imm), 26 => mx!(2, k.imm), 27 => mx!(3, k.imm),
            28 => mx!(4, k.imm), 29 => mx!(5, k.imm),
            MOV_RR => set(k.d, reg(k.s)),
            MOV_RM => { let at = ea!(); readable!(at); set(k.d, load(at)); }
            MOV_MR => { let at = ea!(); writable!(at); store(at, reg(k.s)); }
            MOV_RI => set(k.d, k.imm),
            MOV_MI => { let at = ea!(); writable!(at); store(at, k.imm); }
            LEA_ => set(k.d, ea!()),
            INC_ => { let a = reg(k.d); let r = a.wrapping_add(1); fl = fold(fl, lk, lr, la, lb); set(k.d, r); record!(L_INC, r, a, 1); }
            DEC_ => { let a = reg(k.d); let r = a.wrapping_sub(1); fl = fold(fl, lk, lr, la, lb); set(k.d, r); record!(L_DEC, r, a, 1); }
            PUSH_R => { let v = reg(k.d); let at = reg(4).wrapping_sub(4); writable!(at); store(at, v); set(4, at); }
            POP_R => { let at = reg(4); readable!(at); let v = load(at); set(4, at.wrapping_add(4)); set(k.d, v); }
            SHL_I => {
                let c = k.imm & 31;
                if c != 0 {
                    let a = reg(k.d); let r = a << c;
                    fl = fold(fl, lk, lr, la, lb); lk = 0;
                    let carry = a >> (32 - c) & 1;
                    fl = fl & !ARITH | carry | result(r) | (if c == 1 && (r >> 31) != carry { OF } else { 0 });
                    set(k.d, r);
                }
            }
            TEST_RR => { let r = reg(k.d) & reg(k.s); record!(L_LOGIC, r, 0, 0); }
            JCC_ => {
                let h = truth!(k.s as u32);
                if h { to = k.disp; jumped = true; }
            }
            JMP_ => { to = k.disp; jumped = true; }
            ALU_G => {
                let z = k.size; let si = if z == 4 { 2 } else { z as u32 - 1 }; let m = MASKS[si as usize];
                let b = source!(z) & m; let (at, a) = target!(z);
                let (v, kind) = match k.scale >> 5 {
                    0 => (a.wrapping_add(b), L_ADD), 1 => (a | b, L_LOGIC), 2 => (a & b, L_LOGIC),
                    4 => (a ^ b, L_LOGIC), _ => (a.wrapping_sub(b), L_SUB) };
                if k.scale >> 5 != 5 { put!(at, z, v & m); }
                lk = kind << 2 | si; lr = v & m; la = a; lb = b;
            }
            MOV_G => { let z = k.size; let v = source!(z); let at = if k.scale & TO_MEM != 0 { ea!() } else { 0 }; put!(at, z, v); }
            TEST_G => {
                let z = k.size; let b = source!(z); let (_, a) = target!(z);
                lk = L_LOGIC << 2 | if z == 4 { 2 } else { z as u32 - 1 }; lr = a & b; la = 0; lb = 0;
            }
            SHR_I => {
                let c = k.imm & 31;
                if c != 0 {
                    let a = reg(k.d); let r = a >> c;
                    lk = 0;
                    fl = fl & !ARITH | a >> (c - 1) & 1 | result(r) | if a >> 31 != 0 { OF } else { 0 };
                    set(k.d, r);
                }
            }
            SHIFT_G => {
                let z = k.size; let bits = z as u32 * 8; let m = MASKS[if z == 4 { 2 } else { z as usize - 1 }];
                let c = (if k.scale & FROM_IMM != 0 { k.imm } else { reg(1) }) & 31;
                let (at, a) = target!(z);
                if c != 0 {
                    let sign = (m >> 1) + 1;
                    let (r, carry, over) = match k.scale >> 5 {
                        0 => { let r = if c < bits { a << c & m } else { 0 }; let y = if c <= bits { a >> (bits - c) & 1 } else { 0 };
                            (r, y, (r & sign != 0) as u32 ^ y) }
                        1 => (if c < bits { a >> c } else { 0 }, if c <= bits { a >> (c - 1) & 1 } else { 0 }, (a & sign != 0) as u32),
                        _ => { let v = (a << (32 - bits)) as i32 >> (32 - bits); let last = v >> (bits - 1);
                            ((if c < bits { v >> c } else { last }) as u32 & m, (if c <= bits { v >> (c - 1) } else { last }) as u32 & 1, 0) }
                    };
                    put!(at, z, r);
                    lk = 0;
                    fl = fl & !ARITH | carry | over * OF | result(r) & (ZF | PF) | if r & sign != 0 { SF } else { 0 };
                }
            }
            IMUL_ => {
                let a = if k.scale & FROM_MEM != 0 { let at = ea!(); readable!(at); load(at) } else { reg(k.s) };
                let b = if k.scale & TO_MEM != 0 { reg(k.d) } else { k.imm };
                let p = a as i32 as i64 * b as i32 as i64;
                fl = fold(fl, lk, lr, la, lb); lk = 0;
                set(k.d, p as u32);
                fl = fl & !(CF | OF) | if p != p as i32 as i64 { CF | OF } else { 0 };
            }
            MOVZX_ => { let v = source!(k.size); set(k.d, v); }
            MOVSX_ => { let v = source!(k.size); set(k.d, if k.size == 1 { v as i8 as i32 as u32 } else { v as i16 as i32 as u32 }); }
            SET_ => { let h = truth!(k.s as u32); let at = if k.scale & TO_MEM != 0 { ea!() } else { 0 }; put!(at, 1, h as u32); }
            CMOV_ => { let v = source!(4); if truth!(k.imm) { set(k.d, v); } }
            UNARY_ => {
                let z = k.size; let si = if z == 4 { 2 } else { z as u32 - 1 }; let m = MASKS[si as usize];
                let (at, a) = target!(z);
                match k.scale >> 5 {
                    0 => { put!(at, z, !a & m); }
                    1 => { let v = 0u32.wrapping_sub(a) & m; put!(at, z, v); lk = L_SUB << 2 | si; lr = v; la = 0; lb = a; }
                    2 => { let v = a.wrapping_add(1) & m; put!(at, z, v); fl = fold(fl, lk, lr, la, lb); lk = L_INC << 2 | si; lr = v; la = a; lb = 1; }
                    3 => { let v = a.wrapping_sub(1) & m; put!(at, z, v); fl = fold(fl, lk, lr, la, lb); lk = L_DEC << 2 | si; lr = v; la = a; lb = 1; }
                    _ => {
                        if z != 4 { why = UNSUPPORTED; break; }
                        let p = reg(0) as u64 * a as u64;
                        fl = fold(fl, lk, lr, la, lb); lk = 0;
                        set(0, p as u32); set(2, (p >> 32) as u32);
                        fl = fl & !(CF | OF) | if p >> 32 != 0 { CF | OF } else { 0 };
                    }
                }
            }
            RET_ => { let at = reg(4); readable!(at); to = load(at); set(4, at.wrapping_add(4).wrapping_add(k.imm)); jumped = true; }
            CALL_ => { push!(eip.wrapping_add(k.length as u32)); to = k.disp; jumped = true; }
            CALL_G => { let v = target!(4).1; push!(eip.wrapping_add(k.length as u32)); to = v; jumped = true; }
            JMP_G => { to = target!(4).1; jumped = true; }
            PUSH_G => { let v = if k.scale & FROM_IMM != 0 { k.imm } else { target!(4).1 }; push!(v); }
            LEAVE_ => { let at = reg(5); readable!(at); let v = load(at); set(4, at.wrapping_add(4)); set(5, v); }
            CDQ_ => set(2, (reg(0) as i32 >> 31) as u32),
            NOP_ => {}
            HLT_ => { n += 1; eip = eip.wrapping_add(1); why = HALT; break; }
            _ => { why = UNSUPPORTED; break; }
        }
        n += 1;
        if jumped {
            eip = to;
            if to.wrapping_sub(P.park) > 2 {
                let ring = P.area + P.mask + 1;
                let at = r32(ring + 1024);
                w32(ring + (at & 255) * 4, to);
                w32(ring + 1024, at.wrapping_add(1));
            }
            let count = (P.area + (to >> 2 & P.mask)) as usize as *mut u8;
            let mut c = *count as u32;
            if c < 255 { c += 1; *count = c as u8; }
            if c >= P.threshold && c & (c - 1) == 0 { EXIT = c; why = HOT; break; }
            let mut slot = (to >> 13).wrapping_mul(0x9e3779b1) >> P.shift & !1023 | to.wrapping_mul(0x9e3779b1) >> 22;
            let mut looks = 0;
            loop {
                let key = r32(P.hash + slot * 12);
                if key == 0 { break; }
                if key == to { why = ENTRY; break 'run; }
                looks += 1;
                slot = slot + (if looks < 16 { 1 } else { 1025 }) & (1 << (32 - P.shift)) - 1;
            }
        } else {
            eip = eip.wrapping_add(k.length as u32);
        }
        if wrote != u32::MAX { EXIT = wrote; why = CODE_WRITE; break; }
    }
    w32(P.eip, eip);
    w32(P.eflags, fold(fl, lk, lr, la, lb));
    RETIRED = n;
    why
}
