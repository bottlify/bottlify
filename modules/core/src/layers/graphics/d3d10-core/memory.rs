/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Shader Model 5's memory, read and written by the dword: views written through, a thread group's
//! shared memory, and buffers read by bytes or structures. The functions called here are declared
//! once the whole shader is known (`declare.rs`), so that memory an atomic touches is atomic
//! throughout.
use crate::dxbc::Stage;
use crate::ir::*;
use crate::shader::*;
use crate::sm4::{file, op::*, Instruction, Operand};
use crate::translate::{name_of, Memory, Translator};
use alloc::format;
use alloc::vec::Vec;

/// `sync`'s flags: a thread group's order, and its writes through views.
const SYNC_GROUP: u32 = 3;
const SYNC_VIEWS: u32 = 12;

/// Each atomic operation: its function, and what is said of it.
pub const ATOMICS: [(Func, &str); 10] = [
    (Func::AtomicAnd, "and"),
    (Func::AtomicOr, "or"),
    (Func::AtomicXor, "xor"),
    (Func::AtomicCompareExchange, "cmp_exch"),
    (Func::AtomicIadd, "iadd"),
    (Func::AtomicImax, "imax"),
    (Func::AtomicImin, "imin"),
    (Func::AtomicUmax, "umax"),
    (Func::AtomicUmin, "umin"),
    (Func::AtomicExchange, "exch"),
];

fn atomic_of(opcode: u32) -> usize {
    match opcode {
        ATOMIC_AND..=ATOMIC_UMIN => (opcode - ATOMIC_AND) as usize,
        IMM_ATOMIC_IADD => 4,
        IMM_ATOMIC_AND..=IMM_ATOMIC_XOR => (opcode - IMM_ATOMIC_AND) as usize,
        IMM_ATOMIC_EXCH => 9,
        IMM_ATOMIC_CMP_EXCH => 3,
        _ => (opcode - IMM_ATOMIC_IMAX) as usize + 5,
    }
}

impl<'a> Translator<'_, 'a> {
    fn memory(&self, operand: &Operand) -> Option<Memory> {
        let slot = operand.number()?;
        let shader = self.shader.borrow();
        match operand.file {
            file::UNORDERED_ACCESS_VIEW =>
                shader.uavs.iter().position(|one| one.slot == slot).map(Memory::Uav),
            file::THREAD_GROUP_SHARED_MEMORY =>
                shader.shared.iter().position(|one| one.slot == slot).map(Memory::Shared),
            file::RESOURCE => shader.textures.iter().position(|one| one.slot == slot)
                .filter(|&at| shader.textures[at].structure != Structure::Typed)
                .map(Memory::Texture),
            _ => None,
        }
    }
    fn view(&self, operand: &Operand) -> Option<(usize, Uav<'a>)> {
        match self.memory(operand)? {
            Memory::Uav(at) => Some((at, self.shader.borrow().uavs[at].clone())),
            _ => None,
        }
    }
    fn name(&self, memory: Memory) -> Id {
        let shader = self.shader.borrow();
        match memory {
            Memory::Uav(at) => self.ir.var(Var::Uav, shader.uavs[at].slot),
            Memory::Shared(at) => self.ir.var(Var::Shared, shader.shared[at].slot),
            Memory::Texture(at) => self.ir.var(Var::Texture, shader.textures[at].slot),
        }
    }
    fn stride(&self, memory: Memory) -> u32 {
        let shader = self.shader.borrow();
        match memory {
            Memory::Uav(at) => shader.uavs[at].stride,
            Memory::Shared(at) => shader.shared[at].stride,
            Memory::Texture(at) => shader.textures[at].stride,
        }
    }
    fn first(&self, operand: &Operand) -> Id {
        self.ir.lane(self.u(operand), 0)
    }

    /// The dword an access starts at: of a byte, or of a byte within a structure.
    fn word(&self, memory: Memory, first: Id, within: Option<Id>) -> Id {
        let ir = &self.ir;
        let name = self.held();
        let byte = within.map_or(first, |within| {
            let start = ir.binary(Binary::Multiply, first, ir.uint(self.stride(memory)));
            ir.binary(Binary::Add, start, within)
        });
        ir.emit(Statement::Let(name,
            ir.binary(Binary::Divide, ir.whole(byte), ir.uint(4))));
        name
    }
    fn past(&self, word: Id, by: u32) -> Id {
        if by == 0 { word } else { self.ir.binary(Binary::Add, word, self.ir.uint(by)) }
    }

    pub fn load_words(&self, instruction: &Instruction) {
        let ir = &self.ir;
        let structured = instruction.opcode == LD_STRUCTURED;
        let source = self.program.operand(instruction, if structured { 3 } else { 2 });
        let Some(memory) = self.memory(&source) else {
            self.unsupported(format!("{} from undeclared memory", name_of(instruction.opcode)));
            return;
        };
        if let Memory::Uav(at) = memory {
            self.shader.borrow_mut().uavs[at].loaded = true;
        }
        let first = self.first(&self.program.operand(instruction, 1));
        let within = structured.then(|| self.first(&self.program.operand(instruction, 2)));
        let word = self.word(memory, first, within);
        let words = [0, 1, 2, 3].map(|k| {
            ir.call(Func::Word, U1, &[self.name(memory), self.past(word, k)])
        });
        let dest = self.program.operand(instruction, 0);
        self.store(&dest, ir.swizzle(ir.make(U4, &words), source.order));
    }

    pub fn store_words(&self, instruction: &Instruction) {
        let ir = &self.ir;
        let structured = instruction.opcode == STORE_STRUCTURED;
        let dest = self.program.operand(instruction, 0);
        let Some(memory) = self.memory(&dest).filter(|one| !matches!(one, Memory::Texture(_)))
        else {
            self.unsupported(format!("{} into undeclared memory", name_of(instruction.opcode)));
            return;
        };
        let first = self.first(&self.program.operand(instruction, 1));
        let within = structured.then(|| self.first(&self.program.operand(instruction, 2)));
        let word = self.word(memory, first, within);
        let source = self.program.operand(instruction, if structured { 3 } else { 2 });
        let value = self.hold(self.u(&source));
        // The mask's components go to dwords one after another.
        for k in 0..dest.mask.count_ones() {
            ir.emit(Statement::Do(ir.call(Func::Put, U1,
                &[self.name(memory), self.past(word, k), ir.lane(value, k as u8)])));
        }
    }

    /// The address of a texel in a storage texture: its coordinate, then its layer.
    fn texel_at(&self, view: &Uav, address: Id) -> Option<Vec<Id>> {
        use dimension::*;
        let ir = &self.ir;
        let row = || ir.make(I2, &[ir.make(I1, &[ir.lane(address, 0)]), ir.int(0)]);
        let layer = |lane| ir.make(I1, &[ir.lane(address, lane)]);
        let flat = || ir.make(I2, &[ir.lanes(address, 2)]);
        Some(match view.dimension {
            TEXTURE1D => [row()].into(),
            TEXTURE2D => [flat()].into(),
            TEXTURE1DARRAY => [row(), layer(1)].into(),
            TEXTURE2DARRAY => [flat(), layer(2)].into(),
            TEXTURE3D => [ir.make(I3, &[ir.lanes(address, 3)])].into(),
            _ => return None,
        })
    }

    /// The place of a texel in a view held as words; past the view, one past them all.
    fn texel_word(&self, name: Id, view: &Uav, address: Id) -> Id {
        use dimension::*;
        let ir = &self.ir;
        let (x, zero) = (|| ir.lane(address, 0), ir.uint(0));
        let at = match view.dimension {
            TEXTURE1D => ir.make(U4, &[x(), zero, zero, zero]),
            TEXTURE1DARRAY => ir.make(U4, &[x(), zero, ir.lane(address, 1), zero]),
            TEXTURE2D => ir.make(U4, &[ir.lanes(address, 2), zero, zero]),
            _ => ir.make(U4, &[ir.lanes(address, 3), zero]),
        };
        ir.call(Func::Place, U1, &[name, at])
    }

    pub fn load_typed(&self, instruction: &Instruction) {
        let ir = &self.ir;
        let [dest, address, source] =
            core::array::from_fn(|at| self.program.operand(instruction, at));
        let Some((at, view)) = self.view(&source) else {
            self.unsupported("ld_uav_typed from an undeclared view");
            return;
        };
        self.shader.borrow_mut().uavs[at].loaded = true;
        let name = ir.var(Var::Uav, view.slot);
        let value = if view.dimension == dimension::BUFFER {
            ir.call(Func::Element, U4, &[name, self.first(&address)])
        } else if view.words {
            let word = self.texel_word(name, &view, self.u(&address));
            if view.packed.is_some() {
                ir.call(Func::Unpack, U4, &[name, word])
            } else {
                let (zero, one) = (ir.uint(0), ir.uint(1));
                ir.make(U4, &[ir.call(Func::Load, U1, &[name, word]), zero, zero, one])
            }
        } else {
            let format = view.format.filter(|format| format.starts_with("r32"));
            let (Some(at), Some(format)) = (self.texel_at(&view, self.u(&address)), format) else {
                self.unsupported("ld_uav_typed from a texture not of one 32-bit channel");
                return;
            };
            let mut args: Vec<Id> = [name].into();
            args.extend(at);
            let read = ir.call(Func::TextureLoad, F4, &args);
            ir.whole(if storage_base(format) == Base::Uint { read } else { ir.cast(U4, read) })
        };
        self.store(&dest, ir.swizzle(value, source.order));
    }

    pub fn store_typed(&self, instruction: &Instruction) {
        let ir = &self.ir;
        let [dest, address, source] =
            core::array::from_fn(|at| self.program.operand(instruction, at));
        let Some((_, view)) = self.view(&dest) else {
            self.unsupported("store_uav_typed into an undeclared view");
            return;
        };
        let name = ir.var(Var::Uav, view.slot);
        let call = if view.dimension == dimension::BUFFER {
            ir.call(Func::PutElement, U1, &[name, self.first(&address), self.u(&source)])
        } else if view.words {
            let word = self.texel_word(name, &view, self.u(&address));
            let value = self.u(&source);
            if view.packed.is_some() {
                ir.call(Func::Pack, U1, &[name, word, value])
            } else {
                ir.call(Func::Store, U1, &[name, word, ir.lane(value, 0)])
            }
        } else {
            let (Some(at), Some(format)) = (self.texel_at(&view, self.u(&address)), view.format)
            else {
                self.unsupported("store_uav_typed into a texture of a format with no storage");
                return;
            };
            let base = storage_base(format);
            let value = self.u(&source);
            let mut args: Vec<Id> = [name].into();
            args.extend(at);
            args.push(if base == Base::Uint { value } else { ir.cast(ty(base, 4), value) });
            ir.call(Func::TextureStore, U1, &args)
        };
        ir.emit(Statement::Do(call));
    }

    pub fn atomic(&self, instruction: &Instruction) {
        let ir = &self.ir;
        let opcode = instruction.opcode;
        let answered = opcode >= IMM_ATOMIC_IADD;
        let operand = |at: usize| self.program.operand(instruction, at + answered as usize);
        let (target, address) = (operand(0), operand(1));
        let Some(memory) = self.memory(&target) else {
            self.unsupported(format!("{} on undeclared memory", name_of(opcode)));
            return;
        };
        let which = atomic_of(opcode);
        let (func, said) = ATOMICS[which];
        let name = self.name(memory);
        let view = self.view(&target).map(|(_, view)| view);
        // A typed buffer's address is an element, which is a dword as its format is one channel of
        // 32 bits; a typed texture's is a texel.
        let word = match &view {
            Some(view) if view.words => self.texel_word(name, view, self.u(&address)),
            Some(view) if view.structure == Structure::Typed => self.first(&address),
            _ => {
                let structured = self.stride(memory) > 0;
                let within = structured.then(|| ir.lane(self.u(&address), 1));
                self.word(memory, self.first(&address), within)
            }
        };
        let exchanges = func == Func::AtomicCompareExchange;
        let compare = if exchanges { self.first(&operand(2)) } else { ir.uint(0) };
        let value = self.first(&operand(if exchanges { 3 } else { 2 }));
        let old = {
            let mut shader = self.shader.borrow_mut();
            let shader = &mut *shader;
            let declared = match memory {
                Memory::Uav(at) => {
                    let one = &mut shader.uavs[at];
                    Some((&mut one.atomic, &mut one.atomics))
                }
                Memory::Shared(at) => {
                    let one = &mut shader.shared[at];
                    Some((&mut one.atomic, &mut one.atomics))
                }
                Memory::Texture(_) => None,
            };
            declared.map(|(atomic, atomics)| {
                *atomic = true;
                if !atomics.contains(&(which as u8)) {
                    atomics.push(which as u8);
                }
            })
        };
        let old = if old.is_some() {
            ir.call(func, U1, &[name, word, value, compare])
        } else {
            self.unsupported(format!("an atomic {said} on a read-only resource"));
            ir.uint(0)
        };
        if answered {
            self.store(&self.program.operand(instruction, 0), ir.make(U4, &[old]));
        } else {
            ir.emit(Statement::Drop(old));
        }
    }

    /// An append or a consume. A declaration carries no flag for it, so any structured view counts
    /// by the counter hidden in it.
    pub fn count(&self, instruction: &Instruction) {
        let ir = &self.ir;
        let view = self.view(&self.program.operand(instruction, 1))
            .filter(|(_, view)| view.structure == Structure::Structured);
        let Some((at, view)) = view else {
            self.unsupported(format!("{} on a view with no counter", name_of(instruction.opcode)));
            return;
        };
        self.shader.borrow_mut().uavs[at].counted = true;
        let counter = ir.unary(Unary::Address, ir.var(Var::UavCount, view.slot));
        let one = ir.uint(1);
        let value = if instruction.opcode == IMM_ATOMIC_ALLOC {
            ir.call(Func::AtomicAdd, U1, &[counter, one])
        } else {
            ir.binary(Binary::Subtract, ir.call(Func::AtomicSubtract, U1, &[counter, one]), one)
        };
        self.store(&self.program.operand(instruction, 0), ir.make(U4, &[value]));
    }

    /// A pixel shader's own writes are in order already in WGSL.
    pub fn sync(&self, instruction: &Instruction) {
        if self.stage != Stage::Compute {
            return;
        }
        for (flags, func) in [(SYNC_VIEWS, Func::StorageBarrier),
            (SYNC_GROUP, Func::WorkgroupBarrier)]
        {
            if instruction.control & flags != 0 {
                self.ir.emit(Statement::Do(self.ir.call(func, U1, &[])));
            }
        }
    }

    /// A buffer's length, which the uniform of its view holds: in elements, or in bytes.
    pub fn buffer_size(&self, instruction: &Instruction) {
        let ir = &self.ir;
        let source = self.program.operand(instruction, 1);
        let dest = self.program.operand(instruction, 0);
        let lane = |var, slot, lane| ir.lane(ir.var(var, slot), lane);
        let typed = (source.file == file::RESOURCE).then(|| source.number()).flatten()
            .and_then(|slot| self.shader.borrow().textures.iter().find(|one| one.slot == slot)
                .filter(|one| one.structure == Structure::Typed
                    && one.dimension == dimension::BUFFER).map(|one| one.slot));
        if let Some(slot) = typed {
            self.store(&dest, ir.make(U4, &[lane(Var::TextureView, slot, 2)]));
            return;
        }
        let view = self.view(&source).map(|(_, view)| view);
        let memory = self.memory(&source)
            .filter(|_| view.as_ref().is_none_or(|one| one.dimension == dimension::BUFFER));
        let Some(memory) = memory else {
            self.unsupported("bufinfo on what is not a buffer");
            return;
        };
        let slot = self.program.number(&source);
        let var = match memory {
            Memory::Uav(_) => Var::UavView,
            Memory::Shared(_) => Var::SharedView,
            Memory::Texture(_) => Var::TextureView,
        };
        let count = lane(var, slot, 2);
        let count = if self.stride(memory) > 0 {
            ir.whole(count)
        } else if view.is_some_and(|one| one.structure == Structure::Typed) {
            count
        } else {
            ir.group(Binary::Multiply, count, lane(var, slot, 3))
        };
        self.store(&dest, ir.make(U4, &[count]));
    }
}
