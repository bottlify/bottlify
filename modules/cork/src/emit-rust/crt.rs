/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! crt - a call to a C runtime function the dictionary knows, made as the operation it is
//! (`emit/crt.js`). What it cannot do here it does not start: the block leaves before the call,
//! nothing written, and the function's own body does it.

use crate::body::{op, Access, EMPTY, LOAD, LOAD_8U, LOAD_F64, LOAD_I64, STORE_F64};
use crate::decode::{Ins, Operand, DS, LONG, MEM, NONE};
use crate::memory::{STORE_FLAGS, THROUGH};
use crate::region::{exit, lazy, local, name, Emitter, Refused, MADE};
use crate::tables::{does, ROUTINES};

/// The most bytes one operation copies, fills or reads.
const LIMIT: i32 = 16 << 20;
/// The budget's unit, in bytes, as a shift.
const UNIT_SHIFT: i32 = 4;
const EAX: i8 = 0;
const ECX: i8 = 1;
const EDX: i8 = 2;
const EBX: i8 = 3;
const ESP: i8 = 4;
/// The registers long mode's arguments come in.
const ARGUMENTS: [i8; 3] = [ECX, EDX, 8];
/// The thread block's word for how far down its stack reaches.
const STACK_LIMIT: i32 = 0x10;

mod f64s {
    pub const EQ: u8 = 0x61;
    pub const LT: u8 = 0x63;
    pub const GT: u8 = 0x64;
    pub const LE: u8 = 0x65;
    pub const GE: u8 = 0x66;
    pub const ABS: u8 = 0x99;
    pub const MUL: u8 = 0xa2;
}

type Push<'a> = &'a dyn Fn(&mut Emitter);

impl Emitter<'_> {
    /// A call made as the runtime's routine, whose operands lie below 4 GiB.
    pub fn routine(&mut self, one: &Ins) {
        self.below_four(|e| e.routine_below(one));
    }

    fn routine_below(&mut self, one: &Ins) {
        let call = one.routine();
        let what = ROUTINES[call.kind as usize].does;
        let whole = matches!(what, does::MEMMOVE | does::MEMSET | does::STRLEN | does::MEMCMP
            | does::STRCMP | does::MEMCHR | does::STRCHR | does::GSCOOKIE64 | does::CHKSTK64);
        // Code past 4 GiB has words no address of 32 bits is of.
        if self.is_long() && (!whole || self.cfg.code_block != 0) {
            return self.refuse(Refused::NoLowering);
        }
        if call.slot != 0 {
            // Through an import's slot: another function written there since is called.
            self.slot_word(call.slot, call.lead as i32);
            if self.is_long() {
                self.b.long(call.target as i64).op(op::NE_64);
            } else {
                self.b.i32(call.target as i32).op(op::NE);
            }
            self.leave_call_if(one);
        }
        match what {
            does::MEMMOVE | does::MEMSET => self.copy_or_fill(one, what),
            does::STRLEN => {
                self.b.i32(0).set(local::ADDR);
                self.argument(0, local::T0);
                self.walk(&[local::T0], None, &|e| {
                    e.byte_at(local::T0);
                    e.b.op(op::EQZ).br_if(1);
                });
                self.leave_call_unless(one);
                self.charge_bytes();
                self.b.get(local::T2);
                self.answer();
            }
            does::SQRT => {
                self.b.i32(0).i32(-1);
                self.stack_double(0);
                // False for a NaN.
                self.b.f64(0.0).op(f64s::GE).op(op::SELECT).set(local::ADDR);
                self.leave_call_unless(one);
            }
            does::FLOOR | does::CEIL => {
                self.b.i32(0).i32(-1);
                self.stack_double(0);
                self.b.op(f64s::ABS).f64(f64::INFINITY).op(f64s::LT).op(op::SELECT)
                    .set(local::ADDR);
                self.leave_call_unless(one);
            }
            does::GSCOOKIE => {
                let value = self.register(ECX);
                self.test_global(call.word, &|e| { e.b.get(value).op(op::EQ); });
                self.leave_call_unless(one);
            }
            does::GSCOOKIE64 => {
                let value = self.register(ECX);
                self.test_global(call.word, &|e| {
                    e.b.get(value).op(op::EQ_64);
                    e.b.get(value).i64(48).op(op::SHR_U_64).op(op::EQZ_64).op(op::AND);
                });
                self.leave_call_unless(one);
                // It tests the high sixteen bits turned down, and returns so.
                self.b.get(value).i64(16).op(op::ROTL_64).set(value);
            }
            does::CHKSTK64 => self.check_stack_limit(one),
            does::FTOL2SSE => {
                self.test_global(call.word, &|e| { e.b.i32(0).op(op::NE); });
                self.leave_call_unless(one);
            }
            does::MEMCMP | does::STRCMP => self.compare_bytes(one, what == does::MEMCMP),
            does::MEMCHR | does::STRCHR => self.find_byte(one, what == does::MEMCHR),
            does::ALLSHL | does::ALLSHR | does::AULLSHR => self.shift_quadword(what),
            does::CHKSTK => self.check_stack_open(one),
            _ if (what as usize) < does::LIBM => {
                self.test_math(what);
                if ROUTINES[call.kind as usize].precise {
                    // Left to the function under single precision.
                    self.b.get(local::ADDR).i32(-1).get(local::X87_CONTROL).i32(0x200)
                        .op(op::AND).op(op::SELECT).set(local::ADDR);
                }
                self.leave_call_unless(one);
                self.host_result(what);
            }
            _ => self.quadwords(one, what),
        }
    }

    // --- The ways out, the arguments, the answer.

    /// Leaves before the call, nothing written, where the address local is -1.
    fn leave_call_unless(&mut self, one: &Ins) {
        self.b.get(local::ADDR).i32(-1).op(op::EQ);
        self.leave_call_if(one);
    }

    /// Pushes the word of an import's slot, read as the call itself reads it: one whose page is away,
    /// closed or past the run leaves as any access does, and is counted as one.
    fn slot_word(&mut self, slot: u32, lead: i32) {
        let (size, way) = if self.is_long() { (8, DS | LONG) } else { (4, DS) };
        let slot = Operand { kind: MEM, size, way, value: slot, ..NONE };
        // As `leave_call_if`: none of what was formed before it ran.
        self.block_retired -= lead;
        self.prepare(&slot, THROUGH);
        self.read_op(&slot);
        // The arguments' own accesses are of other frames.
        self.armed = -1;
        self.block_retired += lead;
    }

    /// The same where the value on the stack is not zero. What was formed before it for the call
    /// is the call's too: none of it ran where the call is left to run.
    fn leave_call_if(&mut self, one: &Ins) {
        let lead = one.routine().lead as i32;
        self.open_guard(name::ANY);
        self.block_retired -= lead;
        self.exit_before(exit::UNTRANSLATED, MADE);
        self.block_retired += lead;
        self.close();
    }

    fn give_up(&mut self) {
        self.b.when(EMPTY).i32(-1).set(local::ADDR).end();
    }

    /// An access of the guest's word.
    fn word(&self) -> Access {
        if self.is_long() { LOAD_I64 } else { LOAD }
    }

    /// The low half of an argument whose rest says nothing: an int, a character.
    fn low_argument(&mut self, index: u32, to: u32) {
        if self.is_long() {
            self.push_register(ARGUMENTS[index as usize]);
            self.b.set(to);
        } else {
            self.argument(index, to);
        }
    }

    /// The stack's, or a register's: one past 4 GiB leaves the call as it was.
    fn argument(&mut self, index: u32, to: u32) {
        if self.is_long() {
            let whole = self.register(ARGUMENTS[index as usize]);
            self.b.get(whole).op(op::WRAP).set(to).get(whole).i64(32).op(op::SHR_U_64).op(op::WRAP);
            self.give_up();
            return;
        }
        let esp = self.register(ESP);
        self.b.get(esp);
        self.load_guest(LOAD, self.cfg.ram_base + 4 * index);
        self.b.set(to);
    }

    /// The third argument, a size, within the limit.
    fn size_argument(&mut self, one: &Ins) -> u32 {
        let size = self.lazy(lazy::CRT_SIZE);
        self.argument(2, size);
        self.b.get(size).i32(LIMIT).op(op::GT_U);
        self.give_up();
        self.leave_call_unless(one);
        size
    }

    fn answer(&mut self) {
        let eax = self.register(EAX);
        if self.is_long() {
            self.b.op(op::EXTEND_U);
        }
        self.b.set(eax);
    }

    /// Takes a unit for every 16 bytes of T2 off the budget, a begun one whole.
    fn charge_bytes(&mut self) {
        self.b.get(local::BUDGET).get(local::T2).i32((1 << UNIT_SHIFT) - 1).op(op::ADD)
            .i32(UNIT_SHIFT).op(op::SHR_U).op(op::SUB).set(local::BUDGET);
    }

    // --- Spans of memory.

    /// Takes the frame of the address in a local, and pushes whether it is away or the address's
    /// page closed.
    fn closed_at(&mut self, pointer: u32) {
        self.b.get(pointer).i32(12).op(op::SHR_U);
        self.page_flags_apart(LOAD_8U);
        self.b.i32(self.cfg.shut).op(op::AND);
        self.take_frame(pointer);
        self.b.op(op::OR);
    }

    fn byte_at(&mut self, pointer: u32) {
        self.arm_pointer(pointer);
        self.b.get(pointer);
        self.load_guest(LOAD_8U, self.cfg.ram_base);
        self.armed = -1;
    }

    /// The bytes at the pointers one after another, T2 counting them: `each` looks at one and
    /// branches out (1) where they end, as `size` of them do. Each page is tested as they reach
    /// it.
    fn walk(&mut self, pointers: &[u32], size: Option<u32>, each: Push) {
        self.b.i32(0).set(local::T2).block(EMPTY).loops();
        if let Some(size) = size {
            self.b.get(local::T2).get(size).op(op::EQ).br_if(1);
        }
        self.b.get(local::T2).op(op::EQZ);
        for &pointer in pointers {
            self.b.get(pointer).i32(0xfff).op(op::AND).op(op::EQZ).op(op::OR);
        }
        self.b.when(EMPTY).get(local::T2).i32(LIMIT).op(op::GE_U);
        for &pointer in pointers {
            self.closed_at(pointer);
            self.b.op(op::OR);
        }
        self.b.when(EMPTY).i32(-1).set(local::ADDR).br(3).end().end();
        each(self);
        for &pointer in pointers {
            self.b.get(pointer).i32(1).op(op::ADD).set(pointer);
        }
        self.b.get(local::T2).i32(1).op(op::ADD).set(local::T2).br(0).end().end();
    }

    /// Tests every page of T2 bytes from a pointer for closed ones; `collect`: their flags are
    /// gathered. A span of none is plain.
    fn span_open(&mut self, pointer: u32, collect: bool) {
        self.b.get(local::ADDR).i32(-1).op(op::NE).get(local::T2).i32(0).op(op::NE).op(op::AND)
            .when(EMPTY);
        // Not past 4 GiB: the bytes but one within what is left above the pointer.
        self.b.get(local::T2).i32(1).op(op::SUB).i32(-1).get(pointer).op(op::SUB).op(op::GT_U)
            .when(EMPTY).i32(-1).set(local::ADDR).otherwise();
        self.b.get(pointer).i32(12).op(op::SHR_U).set(local::ADDR).block(EMPTY).loops();
        if collect {
            self.b.get(local::ADDR);
            self.page_flags_apart(LOAD_8U);
            self.b.get(local::PFLAGS).op(op::OR).set(local::PFLAGS);
        }
        self.b.get(local::ADDR);
        self.page_flags_apart(LOAD_8U);
        self.b.i32(self.cfg.shut).op(op::AND).when(EMPTY).i32(-1).set(local::ADDR).br(2).end();
        self.b.get(local::ADDR).get(pointer).get(local::T2).op(op::ADD).i32(1).op(op::SUB)
            .i32(12).op(op::SHR_U).op(op::EQ).br_if(1);
        self.b.get(local::ADDR).i32(1).op(op::ADD).set(local::ADDR).br(0)
            .end().end().end().end();
    }

    /// Gives up unless the frames T2 bytes lie in are one after another in the RAM.
    fn span_whole(&mut self, pointer: u32) {
        self.b.get(local::T2).when(EMPTY);
        self.take_frames(pointer, local::T2);
        self.give_up();
        self.b.end();
    }

    fn copy_or_fill(&mut self, one: &Ins, what: u8) {
        let (to, from) = (local::T0, local::T1);
        self.b.i32(0).set(local::ADDR);
        self.argument(0, to);
        if what == does::MEMSET {
            self.low_argument(1, from);
        } else {
            self.argument(1, from);
        }
        self.argument(2, local::T2);
        self.b.get(local::T2).i32(LIMIT).op(op::GT_U);
        self.give_up();
        if what != does::MEMSET {
            self.span_open(from, false);
            self.span_whole(from);
        }
        self.span_whole(to);
        self.b.i32(0).set(local::PFLAGS);
        self.span_open(to, true);
        // Pages of the destination with code or a watch: tested to the granule.
        self.b.get(local::ADDR).i32(-1).op(op::NE).get(local::PFLAGS).i32(STORE_FLAGS)
            .op(op::AND).i32(0).op(op::NE).op(op::AND).when(EMPTY);
        // The helper takes a space's addresses whole: these lie below 4 GiB.
        let space = self.cfg.space_bits > 32;
        self.b.get(to);
        if space {
            self.b.op(op::EXTEND_U);
        }
        self.b.get(to).get(local::T2).op(op::ADD).i32(1).op(op::SUB);
        if space {
            self.b.op(op::EXTEND_U);
        }
        self.b.call(self.cfg.span_hit);
        self.give_up();
        self.b.end();
        self.leave_call_unless(one);
        self.charge_bytes();
        // Of no bytes the host's own operation still traps on a pointer past the memory.
        self.b.get(local::T2).when(EMPTY).get(to);
        self.placed_in(to);
        if what == does::MEMSET {
            self.b.get(local::T1).get(local::T2).fill_bytes();
        } else {
            self.b.get(from);
            self.placed_in(from);
            self.b.get(local::T2).copy_bytes();
        }
        self.b.end().get(to);
        self.answer();
    }

    /// The bytes at two pointers up to the first that differ: -1, 0 or 1 by their order.
    fn compare_bytes(&mut self, one: &Ins, sized: bool) {
        let (a, c) = (local::T0, local::T1);
        self.b.i32(0).set(local::ADDR);
        self.argument(0, a);
        self.argument(1, c);
        let size = sized.then(|| self.size_argument(one));
        self.b.i32(0).set(local::PFLAGS);
        self.walk(&[a, c], size, &|e| {
            e.byte_at(a);
            e.b.tee(local::COUNT);
            e.byte_at(c);
            e.b.op(op::SUB).tee(local::PFLAGS).br_if(1);
            if !sized {
                e.b.get(local::COUNT).op(op::EQZ).br_if(1);
            }
        });
        self.leave_call_unless(one);
        self.charge_bytes();
        self.b.get(local::PFLAGS).i32(0).op(op::GT_S).get(local::PFLAGS).i32(0).op(op::LT_S)
            .op(op::SUB);
        self.answer();
    }

    /// The first byte that is the argument's low one: its address, or 0.
    fn find_byte(&mut self, one: &Ins, sized: bool) {
        let at = local::T0;
        self.b.i32(0).set(local::ADDR);
        self.argument(0, at);
        self.low_argument(1, local::T1);
        self.b.get(local::T1).i32(0xff).op(op::AND).set(local::T1);
        let size = sized.then(|| self.size_argument(one));
        self.b.i32(0).set(local::PFLAGS);
        self.walk(&[at], size, &|e| {
            e.byte_at(at);
            e.b.tee(local::COUNT).get(local::T1).op(op::EQ).tee(local::PFLAGS).br_if(1);
            if !sized {
                e.b.get(local::COUNT).op(op::EQZ).br_if(1);
            }
        });
        self.leave_call_unless(one);
        self.charge_bytes();
        self.b.get(at).i32(0).get(local::PFLAGS).op(op::SELECT).set(at).get(at);
        self.answer();
    }

    /// The address local 0 where the word the runtime set at `address` lies in an open page, its
    /// frame not away, and passes `test`; else -1.
    fn test_global(&mut self, address: u32, test: Push) {
        self.b.i32(-1).set(local::ADDR);
        let end = if self.cfg.flat { self.cfg.ram_size } else { 1 << 32 };
        let bytes = self.cfg.width.slot;
        if address as u64 + bytes as u64 > end || address & 0xfff > 4096 - bytes {
            return;
        }
        self.b.i32(address as i32).set(local::T0);
        self.test_word(test);
    }

    /// The same of the word at the address in T0; the address local is as it was where it fails.
    fn test_word(&mut self, test: Push) {
        self.closed_at(local::T0);
        self.b.op(op::EQZ).when(EMPTY);
        self.arm_pointer(local::T0);
        self.b.get(local::T0);
        self.load_guest(self.word(), self.cfg.ram_base);
        self.armed = -1;
        test(self);
        self.b.when(EMPTY).i32(0).set(local::ADDR).end().end();
    }

    // --- The compiler's helpers of quadwords and the stack.

    fn push_quadword(&mut self, offset: u32) {
        let esp = self.register(ESP);
        self.b.get(esp);
        self.load_guest(LOAD_I64, self.cfg.ram_base + offset);
    }

    /// Two registers from the quadword on the stack.
    fn split_quadword(&mut self, held: u32, low: i8, high: i8) {
        let (low, high) = (self.register(low), self.register(high));
        self.b.tee(held).op(op::WRAP).set(low);
        self.b.get(held).i64(32).op(op::SHR_U_64).op(op::WRAP).set(high);
    }

    /// Arithmetic on the two operands on the stack, which it pops: edx:eax, and the remainder a
    /// divide leaves in ebx:ecx.
    fn quadwords(&mut self, one: &Ins, what: u8) {
        let (opcode, remainder) = match what {
            does::ALLMUL => (op::MUL_64, 0),
            does::ALLDIV => (op::DIV_S_64, 0),
            does::AULLDIV => (op::DIV_U_64, 0),
            does::ALLREM => (op::REM_S_64, 0),
            does::AULLREM => (op::REM_U_64, 0),
            does::AULLDVRM => (op::DIV_U_64, op::REM_U_64),
            // One the dictionary has gained since is the JavaScript's.
            _ => return self.nope(crate::Why::Helper, one.eip),
        };
        self.b.i32(0).set(local::ADDR);
        if what != does::ALLMUL {
            self.push_quadword(8);
            self.b.op(op::EQZ_64);
            if opcode == op::DIV_S_64 {
                // The least by -1, whose quotient the host traps on.
                self.push_quadword(0);
                self.b.long(i64::MIN).op(op::EQ_64);
                self.push_quadword(8);
                self.b.i64(-1).op(op::EQ_64).op(op::AND).op(op::OR);
            }
            self.give_up();
            self.leave_call_unless(one);
        }
        if remainder != 0 {
            self.push_quadword(0);
            self.push_quadword(8);
            self.b.op(remainder);
            self.split_quadword(local::T64B, ECX, EBX);
        }
        self.push_quadword(0);
        self.push_quadword(8);
        self.b.op(opcode);
        self.split_quadword(local::T64, EAX, EDX);
        self.add_stack(16);
    }

    /// edx:eax shifted by the whole of cl, 64 and past it all out.
    fn shift_quadword(&mut self, what: u8) {
        let [eax, ecx, edx] = [EAX, ECX, EDX].map(|r| self.register(r));
        self.b.get(edx).op(op::EXTEND_U).i64(32).op(op::SHL_64).get(eax).op(op::EXTEND_U)
            .op(op::OR_64).set(local::T64);
        self.b.get(ecx).i32(0xff).op(op::AND).set(local::T0);
        self.b.get(local::T64).get(local::T0).i32(63).get(local::T0).i32(63).op(op::LT_U)
            .op(op::SELECT).op(op::EXTEND_U);
        self.b.op(match what {
            does::ALLSHL => op::SHL_64,
            does::ALLSHR => op::SHR_S_64,
            _ => op::SHR_U_64,
        });
        if what != does::ALLSHR {
            self.b.i64(0).get(local::T0).i32(64).op(op::LT_U).op(op::SELECT);
        }
        self.split_quadword(local::T64, EAX, EDX);
        // A count from 32 to 63 the helper leaves in cl as cl & 31.
        self.b.get(local::T0).i32(32).op(op::SUB).i32(32).op(op::LT_U).when(EMPTY)
            .get(ecx).i32(!0xe0).op(op::AND).set(ecx).end();
    }

    /// The stack moved down by eax where it is open the whole way; eax is then the call's return
    /// address, as the helper leaves it.
    fn check_stack_open(&mut self, one: &Ins) {
        let (eax, esp) = (self.register(EAX), self.register(ESP));
        self.b.get(esp).get(eax).op(op::SUB).set(local::T0).get(eax).set(local::T2);
        self.b.i32(0).set(local::ADDR).get(eax).get(esp).op(op::GT_U);
        self.give_up();
        self.span_open(local::T0, false);
        self.leave_call_unless(one);
        self.b.get(local::T0).set(esp).i32(one.next() as i32).set(eax);
    }

    /// Long mode's: nothing to do where the stack rax bytes down is the thread's already, not below
    /// the limit its block has.
    fn check_stack_limit(&mut self, one: &Ins) {
        let (rax, rsp) = (self.register(EAX), self.register(ESP));
        self.b.i32(-1).set(local::ADDR);
        // The limit's place: below 4 GiB, on one page.
        let block = self.cfg.state + self.cfg.at().gs_base;
        self.push_state().at(LOAD_I64, block);
        self.b.i64(STACK_LIMIT).op(op::ADD_64).tee(local::T64).i64(32).op(op::SHR_U_64)
            .op(op::EQZ_64).get(local::T64).op(op::WRAP).tee(local::T0).i32(4095).op(op::AND)
            .i32(4096 - 8).op(op::LE_U).op(op::AND).when(EMPTY);
        self.test_word(&|e| {
            e.b.set(local::T64).i64(0).get(rsp).get(rax).op(op::SUB_64);
            e.b.get(rax).get(rsp).op(op::GT_U_64).op(op::SELECT).get(local::T64).op(op::GE_U_64);
        });
        self.b.end();
        self.leave_call_unless(one);
    }

    // --- The transcendentals.

    fn stack_double(&mut self, offset: u32) {
        let esp = self.register(ESP);
        self.b.get(esp);
        self.load_guest(LOAD_F64, self.cfg.ram_base + offset);
    }

    fn saved_double(&mut self, below: i32, to: u32) {
        let esp = self.register(ESP);
        self.b.get(esp).i32(below).op(op::SUB);
        self.load_guest(LOAD_F64, self.cfg.ram_base);
        self.b.set(to);
    }

    /// Pushes whether D0's magnitude is under a bound.
    fn within(&mut self, bound: f64) {
        self.b.get(local::D0).op(f64s::ABS).f64(bound).op(f64s::LT);
    }

    /// The argument tested where the host's function answers as the runtime's would: the address
    /// local -1 out of its domain, or where the function reports through errno.
    fn test_math(&mut self, what: u8) {
        let (x, y) = (local::D0, local::D1);
        self.saved_double(8, x);
        self.b.i32(0).i32(-1);
        match what {
            does::CISIN | does::CICOS | does::CITAN => self.within((1u64 << 63) as f64),
            does::CIATAN => {
                self.within((1u64 << 50) as f64);
                self.b.get(x).op(f64s::ABS).f64(1.0 / (1 << 20) as f64).op(f64s::GT)
                    .get(x).f64(0.0).op(f64s::EQ).op(op::OR).op(op::AND);
            }
            does::CIASIN | does::CIACOS => {
                self.b.get(x).op(f64s::ABS).f64(1.0).op(f64s::LE);
            }
            does::CILOG | does::CILOG10 => {
                self.b.get(x).f64(0.0).op(f64s::GT);
                self.within(f64::INFINITY);
                self.b.op(op::AND);
            }
            does::CIEXP => {
                self.b.get(x).f64(-708.0).op(f64s::GT).get(x).f64(709.0).op(f64s::LT)
                    .op(op::AND);
            }
            _ => {
                // The base in ST1, the power in ST0; the result well inside a double's range.
                self.saved_double(16, y);
                self.b.get(y).f64(0.0).op(f64s::GT).get(y).op(f64s::ABS).f64(f64::INFINITY)
                    .op(f64s::LT).op(op::AND);
                self.within(f64::INFINITY);
                self.b.op(op::AND).get(x).get(y).call(self.cfg.math[crate::x87::math::LOG2])
                    .op(f64s::MUL).op(f64s::ABS).f64(1000.0).op(f64s::LT).op(op::AND);
            }
        }
        self.b.op(op::SELECT).set(local::ADDR);
    }

    /// The host's function's answer where the body loads it from.
    fn host_result(&mut self, what: u8) {
        let esp = self.register(ESP);
        self.b.get(esp).i32(8).op(op::SUB).i32(what as i32).get(local::D0);
        if what == does::CIPOW {
            self.b.get(local::D1);
        } else {
            self.b.f64(0.0);
        }
        self.b.call(self.cfg.libm);
        self.store_guest(STORE_F64, self.cfg.ram_base);
    }
}
