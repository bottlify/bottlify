/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Shader Model 4 and 5 into a body (`ir.rs`).
//!
//! Every register is four words of bits, and each instruction reads them as the type it is defined
//! over: a program keeps a comparison's result where it kept a float. The words are unsigned, as a
//! float register may lose a NaN's bits. What is not known here makes the shader untranslatable
//! and is said by name: a likeness would draw a wrong picture that nothing reports.
use crate::dxbc::{Container, Stage};
use crate::ir::*;
use crate::library::helper;
use crate::shader::*;
use crate::sm4::{self, file, op, Instruction, Operand, Place, Program, ABSOLUTE, NEGATED};
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use core::cell::{Cell, RefCell};

/// The registers of one kind a program may have; one that says more is refused, not written out.
const MOST_REGISTERS: u32 = 4096;

/// The program reads past its end, or an instruction lacks what it cannot do without.
pub struct Damaged;

/// An opcode as it is spoken of.
pub fn name_of(opcode: u32) -> String {
    op::name(opcode).map_or_else(|| format!("opcode_{opcode}"), |name| name.to_ascii_lowercase())
}

/// Registers a program indexes into (`dcl_index_range`).
#[derive(Clone, Copy)]
pub(crate) struct Range {
    pub file: u32,
    pub first: u32,
    pub count: u32,
}

/// A switch being written. Cases with nothing between them share a body, so one is opened only as
/// its first statement comes, with every label gathered by then.
#[derive(Default)]
pub(crate) struct Switch {
    labels: Vec<Id>,
    open: bool,
    other: bool,
}

/// Where a return goes: out of the program, or, from a subroutine written in place, out of a loop
/// of one pass with a flag set, carried out of every loop and switch inside it.
#[derive(Clone, Copy)]
pub(crate) enum Frame {
    Main,
    Inner(Option<Id>),
}

/// A subroutine's name: a label, or a function's body.
pub(crate) type Name = (bool, i64);

pub(crate) struct Pointer {
    number: u32,
    slot: u32,
    size: u32,
    tables: Vec<u32>,
}

/// A texture's coordinate, sized to it, and its layer.
pub(crate) struct Shaped {
    pub at: Id,
    pub layer: Option<Id>,
    pub width: u8,
    /// A one-dimensional texture, kept as one of two a row high.
    pub row: bool,
    pub offset: Option<Id>,
}

/// Memory read and written by the dword, by its place in the shader's list.
#[derive(Clone, Copy)]
pub(crate) enum Memory {
    Uav(usize),
    Shared(usize),
    Texture(usize),
}

pub struct Translator<'s, 'a> {
    pub(crate) program: &'s Program,
    pub(crate) options: &'s Options<'a>,
    pub(crate) stage: Stage,
    pub(crate) shader: RefCell<Shader<'a>>,
    pub(crate) ir: Ir,
    pub(crate) next: Cell<u32>,
    pub(crate) depth: Cell<i32>,
    pub(crate) ranges: RefCell<Vec<Range>>,
    pub(crate) switches: RefCell<Vec<Switch>>,
    pub(crate) routines: Vec<(Name, (usize, usize))>,
    pub(crate) calling: RefCell<Vec<Name>>,
    pub(crate) tables: RefCell<Vec<(u32, Vec<u32>)>>,
    pub(crate) pointers: RefCell<Vec<Pointer>>,
    pub(crate) slots: Cell<u32>,
    pub(crate) atomic_views: Vec<u32>,
    /// The numbers written in the instruction that have a name, by what they are.
    pub(crate) written: RefCell<Vec<(Written, Id)>>,
}
/// A constant of the program's: the words themselves, or a row of its own constants.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Written {
    Word(u32),
    Words([u32; 4]),
    Row(u32),
}

fn written(operand: &Operand) -> Option<Written> {
    match (operand.file, operand.immediate(), operand.places()) {
        (file::IMMEDIATE32, &[word], _) => Some(Written::Word(word)),
        (file::IMMEDIATE32, &[x, y, z, w], _) => Some(Written::Words([x, y, z, w])),
        (file::IMMEDIATE_CONSTANT_BUFFER, _, [Place { value, relative: None }]) =>
            Some(Written::Row(*value)),
        _ => None,
    }
}

/// Translates a container's program, or the tokens of one phase of it.
pub fn translate<'a>(container: &Container<'a>, tokens: &[u32], options: &Options<'a>)
    -> Result<Shader<'a>, Damaged>
{
    let program = sm4::decode(tokens);
    let code = &program.code;
    let first = code.iter().position(|one| one.opcode == op::LABEL).unwrap_or(code.len());
    let mut routines: Vec<(Name, (usize, usize))> = Vec::new();
    for (at, one) in code.iter().enumerate().skip(first) {
        if one.opcode == op::LABEL {
            let named = program.operands_of(one).first();
            let body = named.is_some_and(|named| named.file == file::FUNCTION_BODY);
            let number = named.and_then(Operand::number).map_or(-1, i64::from);
            routines.push(((body, number), (at + 1, at + 1)));
        } else if let Some((_, range)) = routines.last_mut() {
            range.1 = at + 1;
        }
    }
    // WebGPU has no atomics on a storage texture: one an atomic touches is held as its texels'
    // words, and every access to it goes through them.
    let atomic_views = code.iter()
        .filter(|one| (op::ATOMIC_AND..=op::IMM_ATOMIC_UMIN).contains(&one.opcode)
            && !matches!(one.opcode, op::IMM_ATOMIC_ALLOC | op::IMM_ATOMIC_CONSUME))
        .filter_map(|one| {
            program.operands_of(one).get((one.opcode >= op::IMM_ATOMIC_IADD) as usize)
        })
        .filter(|operand| operand.file == file::UNORDERED_ACCESS_VIEW)
        .filter_map(Operand::number)
        .collect();
    let mut shader = Shader::empty();
    shader.inputs = container.inputs.clone();
    shader.outputs = container.outputs.clone();
    let translator = Translator {
        program: &program,
        options,
        stage: container.stage,
        shader: RefCell::new(shader),
        ir: Ir::default(),
        next: Cell::new(0),
        depth: Cell::new(1),
        ranges: RefCell::default(),
        switches: RefCell::default(),
        routines,
        calling: RefCell::default(),
        tables: RefCell::default(),
        pointers: RefCell::default(),
        slots: Cell::new(0),
        atomic_views,
        written: RefCell::default(),
    };
    translator.block((0, first), Frame::Main);
    let Translator { shader, ir, depth, .. } = translator;
    // What is opened and not closed is not a program either.
    if program.damaged.get() || depth.get() != 1 {
        return Err(Damaged);
    }
    let mut shader = shader.into_inner();
    shader.ir = ir;
    let registers = [shader.temps, shader.input_registers, shader.output_registers];
    if registers.iter().any(|&count| count > MOST_REGISTERS) {
        return Err(Damaged);
    }
    Ok(shader)
}

/// The flow of a program: its blocks, subroutines and switches.
impl<'a> Translator<'_, 'a> {
    pub fn unsupported(&self, what: impl Into<String>) {
        self.shader.borrow_mut().unsupported.push(what.into());
    }

    /// A helper (`library.rs`) the body is about to call, after those it calls.
    pub fn need(&self, name: &'static str) {
        if self.shader.borrow().helpers.contains(&name) {
            return;
        }
        helper(name).needs.iter().for_each(|other| self.need(other));
        self.shader.borrow_mut().helpers.push(name);
    }

    fn numbered(&self, var: Var) -> Id {
        let number = self.next.get();
        self.next.set(number + 1);
        self.ir.var(var, number)
    }
    /// A name for a value the translation holds.
    pub fn held(&self) -> Id {
        self.numbered(Var::Held)
    }
    /// A value made once, by its name.
    pub fn hold(&self, value: Id) -> Id {
        let name = self.held();
        self.ir.emit(Statement::Let(name, value));
        name
    }

    /// A statement that opens a block, or one that closes it.
    pub fn open(&self, statement: Statement) {
        self.ir.emit(statement);
        self.depth.set(self.depth.get() + 1);
    }
    pub fn close(&self) {
        self.depth.set(self.depth.get() - 1);
        if self.depth.get() < 1 {
            self.program.damaged.set(true);
        } else {
            self.ir.emit(Statement::End);
        }
    }

    pub fn block(&self, range: (usize, usize), frame: Frame) {
        for instruction in &self.program.code[range.0..range.1] {
            self.instruction(instruction, frame);
        }
    }

    /// A call, by writing the subroutine where the call is: the shader models forbid recursion, so
    /// every graph of calls unrolls, and the body works on the caller's registers as it does in
    /// the hardware.
    pub fn call(&self, name: Name) {
        // Of two of one name the later is called.
        let Some(&(_, (from, mut to))) = self.routines.iter().rev().find(|one| one.0 == name)
        else {
            let (body, number) = name;
            self.unsupported(format!("a call to {}{number}, which the program does not have",
                if body { "fb" } else { "l" }));
            return;
        };
        if self.calling.borrow().contains(&name) {
            self.unsupported("a recursive call");
            return;
        }
        self.calling.borrow_mut().push(name);
        let code = &self.program.code;
        if to > from && code[to - 1].opcode == op::RET {
            to -= 1;
        }
        if code[from..to].iter().any(|one| matches!(one.opcode, op::RET | op::RETC)) {
            let returned = self.numbered(Var::Returned);
            self.ir.emit(Statement::Var(returned, self.ir.node(Node::False)));
            self.open(Statement::Loop);
            self.block((from, to), Frame::Inner(Some(returned)));
            self.ir.emit(Statement::Break);
            self.close();
        } else {
            self.block((from, to), Frame::Inner(None));
        }
        self.calling.borrow_mut().pop();
    }

    /// After a loop or a switch closes: a return inside it left it and went no further.
    pub fn carry_return(&self, frame: Frame) {
        if let Frame::Inner(Some(returned)) = frame {
            self.ir.emit(Statement::BreakIf(returned));
        }
    }

    pub fn leave(&self, frame: Frame) {
        match frame {
            Frame::Main => self.ir.emit(Statement::Return),
            Frame::Inner(Some(returned)) => {
                self.ir.emit(Statement::Assign(returned, self.ir.node(Node::True)));
                self.ir.emit(Statement::Break);
            }
            // A subroutine that returns has a flag to say it with.
            Frame::Inner(None) => self.program.damaged.set(true),
        }
    }

    /// The test of a conditional form: its first lane, zero or not as the instruction says.
    pub fn test(&self, instruction: &Instruction) -> Id {
        let value = self.ir.lane(self.u(&self.program.operand(instruction, 0)), 0);
        let op = if instruction.non_zero { Binary::NotEqual } else { Binary::Equal };
        self.ir.binary(op, value, self.ir.uint(0))
    }

    pub fn open_case(&self) {
        let mut switches = self.switches.borrow_mut();
        let Some(current) = switches.last_mut().filter(|current| !current.labels.is_empty())
        else {
            return;
        };
        let first = self.ir.list(&current.labels);
        self.open(Statement::Case(first, current.labels.len() as u32));
        current.labels.clear();
        current.open = true;
    }

    fn close_case(&self) {
        let mut switches = self.switches.borrow_mut();
        if let Some(current) = switches.last_mut().filter(|current| current.open) {
            self.close();
            current.open = false;
        }
    }

    pub fn begin_switch(&self, value: Id) {
        self.open(Statement::Switch(value));
        self.switches.borrow_mut().push(Switch::default());
    }

    pub fn label(&self, instruction: &Instruction) {
        if self.switches.borrow().is_empty() {
            self.unsupported(format!("{} outside a switch", name_of(instruction.opcode)));
            return;
        }
        self.close_case();
        let other = instruction.opcode == op::DEFAULT;
        let label = if other {
            self.ir.node(Node::Default)
        } else {
            let value = self.program.operand(instruction, 0);
            self.ir.uint(value.immediate().first().copied().unwrap_or(0))
        };
        if let Some(current) = self.switches.borrow_mut().last_mut() {
            current.labels.push(label);
            current.other |= other;
        }
    }

    pub fn end_switch(&self, frame: Frame) {
        if self.switches.borrow().is_empty() {
            self.unsupported("endswitch outside a switch");
            return;
        }
        // The last labels, with no body of their own, do nothing.
        self.open_case();
        self.close_case();
        if self.switches.borrow_mut().pop().is_some_and(|current| !current.other) {
            self.ir.emit(Statement::NoOther);
        }
        self.close();
        self.carry_return(frame);
    }

    /// A class's functions, one for each place it is called at.
    pub fn declare_table(&self, instruction: &Instruction) {
        let extra = self.program.extra_of(instruction);
        let (number, count) = (self.program.extra(instruction, 0),
            self.program.extra(instruction, 1) as usize);
        let bodies = extra.iter().skip(2).take(count).copied().collect();
        self.tables.borrow_mut().push((number, bodies));
    }

    /// An interface pointer, or an array of them: the tables of the classes it may hold. Slots
    /// follow the pointers as they are declared, one for each of an array.
    pub fn declare_pointer(&self, instruction: &Instruction) {
        let shape = self.program.extra(instruction, 2);
        let size = (shape >> 16).max(1);
        self.pointers.borrow_mut().push(Pointer {
            number: self.program.extra(instruction, 0),
            slot: self.slots.get(),
            size,
            tables: self.program.extra_of(instruction).iter().skip(3)
                .take((shape & 0xffff) as usize).copied().collect(),
        });
        self.slots.set(self.slots.get() + size);
    }

    /// The call of one of a pointer's elements: the body the instance bound there has for it.
    fn call_instance(&self, number: u32, element: u32, site: u32) {
        let (slot, tables) = {
            let pointers = self.pointers.borrow();
            let Some(pointer) = pointers.iter().rev().find(|one| one.number == number) else {
                return;
            };
            (pointer.slot + element, pointer.tables.clone())
        };
        let instances = self.options.instances.as_deref().unwrap_or(&[]);
        let Some(instance) = instances.get(slot as usize).copied().flatten() else {
            let mut shader = self.shader.borrow_mut();
            if !shader.unbound.contains(&slot) {
                shader.unbound.push(slot);
            }
            return;
        };
        let body = self.tables.borrow().iter().rev().find(|one| one.0 == instance.table)
            .filter(|_| tables.contains(&instance.table))
            .map(|(_, bodies)| bodies.get(site as usize).map_or(-1, |&body| i64::from(body)));
        match body {
            Some(body) => self.call((true, body)),
            None => self.unsupported(format!("class instance table {} at slot {slot}, which its \
                interface does not take", instance.table)),
        }
    }

    /// `fcall`: a switch over the elements where which one is computed.
    pub fn interface_call(&self, instruction: &Instruction) {
        let pointer = self.program.operand(instruction, 0);
        let number = pointer.number();
        let size = self.pointers.borrow().iter().rev()
            .find(|one| Some(one.number) == number).map(|one| one.size);
        let (Some(number), Some(size)) = (number, size) else {
            self.unsupported("an interface call through an undeclared pointer");
            return;
        };
        if self.options.instances.is_none() {
            self.unsupported("an interface call, with no class instances given");
            return;
        }
        let element = pointer.places().get(1).copied().unwrap_or_default();
        if element.relative.is_none() {
            self.call_instance(number, element.value, instruction.site);
            return;
        }
        self.open(Statement::Switch(self.place(&pointer, 1)));
        for element in 0..size {
            let first = self.ir.list(&[self.ir.uint(element)]);
            self.open(Statement::Case(first, 1));
            self.call_instance(number, element, instruction.site);
            self.close();
        }
        self.ir.emit(Statement::NoOther);
        self.close();
    }

    /// `this[#]`, as four words: the data of the instance bound there.
    pub fn this(&self, operand: &Operand) -> Id {
        let ir = &self.ir;
        let Some(instances) = &self.options.instances else {
            self.unsupported("a this pointer, with no class instances given");
            return ir.make(U4, &[ir.uint(0)]);
        };
        let words = |slot: u32| {
            let data = instances.get(slot as usize).copied().flatten().map_or([0; 4], |i| i.data);
            ir.make(U4, &data.map(|word| ir.uint(word)))
        };
        if operand.places().first().is_none_or(|place| place.relative.is_none()) {
            return words(operand.number().unwrap_or(0));
        }
        let count = instances.len().max(1) as u32;
        let all: Vec<Id> = (0..count).map(words).collect();
        let at = ir.call(Func::Min, U1, &[self.place(operand, 0), ir.uint(count - 1)]);
        ir.index(ir.call(Func::MakeArray, U4, &all), at)
    }
}

/// How an operand is read and a result written.
impl<'a> Translator<'_, 'a> {
    /// A register's number, a computed part added to it.
    pub fn place(&self, operand: &Operand, at: usize) -> Id {
        let place = operand.places().get(at).copied().unwrap_or_default();
        match place.relative {
            None => self.ir.uint(place.value),
            Some(_) => self.offset(operand, at, 0),
        }
    }
    /// The same, counted from `first`.
    fn offset(&self, operand: &Operand, at: usize, first: u32) -> Id {
        let place = operand.places()[at];
        let Some(relative) = place.relative.map(|at| self.program.operands[at as usize]) else {
            return self.ir.uint(place.value - first);
        };
        let lanes = self.bits(&relative);
        let value = self.ir.lane(lanes, relative.order & 3);
        if place.value == first {
            return value;
        }
        self.ir.group(Binary::Add, self.ir.uint(place.value - first), value)
    }

    fn range_of(&self, file: u32, register: u32) -> Option<Range> {
        self.ranges.borrow().iter().copied().find(|range| {
            range.file == file && register >= range.first
                && register - range.first < range.count
        })
    }

    /// The four words an operand names, and whether they may be taken in another order.
    fn register(&self, operand: &Operand) -> (Id, bool) {
        let ir = &self.ir;
        let two = |var: Var| {
            ir.index(ir.index(ir.one(var), self.place(operand, 0)), self.place(operand, 1))
        };
        let wide = |var: Var| ir.make(U4, &[ir.one(var)]);
        let number = || self.program.number(operand);
        let places = operand.places();
        let name = match operand.file {
            file::TEMP => ir.var(Var::Temp, number()),
            file::INPUT if self.stage == Stage::Geometry && places.len() > 1 =>
                two(Var::GeometryInputs),
            file::INPUT if self.stage == Stage::Hull && places.len() > 1 => two(Var::HullInputs),
            file::INPUT => {
                let first = number();
                if places.first().is_some_and(|place| place.relative.is_some()) {
                    if let Some(range) = self.range_of(file::INPUT, first) {
                        let at = self.offset(operand, 0, range.first);
                        return (ir.index(ir.var(Var::InputRange, range.first), at), true);
                    }
                    self.unsupported("an input register indexed outside a declared range");
                }
                ir.var(Var::Input, first)
            }
            file::OUTPUT if self.stage == Stage::Hull =>
                ir.index(ir.one(self.options.outputs), self.place(operand, 0)),
            file::OUTPUT => ir.var(Var::Output, number()),
            file::INPUT_CONTROL_POINT => two(Var::HullInputs),
            file::OUTPUT_CONTROL_POINT => two(Var::HullPoints),
            file::INPUT_PATCH_CONSTANT =>
                ir.index(ir.one(Var::HullConstants), self.place(operand, 0)),
            file::OUTPUT_CONTROL_POINT_ID => wide(Var::HullPoint),
            file::INPUT_FORK_INSTANCE_ID | file::INPUT_JOIN_INSTANCE_ID => wide(Var::HullInstance),
            file::INPUT_PRIMITIVE_ID
                if matches!(self.stage, Stage::Hull | Stage::Geometry | Stage::Domain) =>
                wide(Var::PrimitiveId),
            file::INPUT_DOMAIN_POINT => ir.one(Var::DomainPoint),
            file::INPUT_COVERAGE_MASK => {
                self.shader.borrow_mut().reads_mask = true;
                wide(Var::Coverage)
            }
            file::INPUT_GS_INSTANCE_ID => wide(Var::GeometryInstance),
            file::INDEXABLE_TEMP =>
                ir.index(ir.var(Var::IndexableTemp, number()), self.place(operand, 1)),
            file::THIS_POINTER => self.this(operand),
            file::CONSTANT_BUFFER => {
                let slot = number();
                if places.get(1).is_some_and(|place| place.relative.is_some()) {
                    let mut shader = self.shader.borrow_mut();
                    if let Some(one) = shader.buffers.iter_mut().find(|one| one.slot == slot) {
                        one.indexed = true;
                    }
                }
                ir.index(ir.var(Var::ConstantBuffer, slot), self.place(operand, 1))
            }
            file::IMMEDIATE_CONSTANT_BUFFER =>
                ir.index(ir.one(Var::Immediates), self.place(operand, 0)),
            file::INPUT_THREAD_ID => ir.one(Var::Thread),
            file::INPUT_THREAD_GROUP_ID => ir.one(Var::Group),
            file::INPUT_THREAD_ID_IN_GROUP => ir.one(Var::Local),
            file::INPUT_THREAD_ID_IN_GROUP_FLATTENED => wide(Var::Flat),
            file::IMMEDIATE32 | file::IMMEDIATE64 => {
                let mut words: Vec<Id> =
                    operand.immediate().iter().map(|&word| ir.uint(word)).collect();
                // One double is both halves.
                if operand.file == file::IMMEDIATE64 && words.len() == 2 {
                    words.extend_from_within(..);
                }
                return (ir.make(U4, &words), false);
            }
            other => {
                self.unsupported(format!("operand type {other}"));
                return (ir.make(U4, &[ir.uint(0)]), false);
            }
        };
        (name, true)
    }

    /// The bits an operand names in the order it reads them, before any type is put on them.
    pub fn bits(&self, operand: &Operand) -> Id {
        let named = written(operand).and_then(|of| {
            self.written.borrow().iter().find(|one| one.0 == of).map(|one| one.1)
        });
        let (register, ordered) = match named {
            Some(name) => (name, operand.file == file::IMMEDIATE_CONSTANT_BUFFER),
            None => self.register(operand),
        };
        if ordered { self.ir.swizzle(register, operand.order) } else { register }
    }

    /// Names the numbers written in an instruction that reckons, where two of its sources or more
    /// are such, or all, or a divisor of nought: WGSL works those out as it reads the module, and
    /// refuses the whole of it for an overflow. What has a name is no constant to it.
    pub fn name_written(&self, instruction: &Instruction) {
        self.written.borrow_mut().clear();
        let results = if matches!(instruction.opcode, op::SINCOS | op::IMUL | op::UMUL | op::UDIV
            | op::UADDC | op::USUBB) { 2 } else { 1 };
        let sources = self.program.operands_of(instruction).get(results..).unwrap_or(&[]);
        let constants = sources.iter().filter(|one| written(one).is_some()).count();
        let by_nought = matches!(instruction.opcode, op::DIV | op::UDIV)
            && sources.get(1).is_some_and(|one| one.file == file::IMMEDIATE32
                && one.immediate().iter().any(|word| word << 1 == 0));
        if constants == 0 || !(constants > 1 || constants == sources.len() || by_nought) {
            return;
        }
        for one in sources {
            let Some(of) = written(one) else { continue };
            if self.written.borrow().iter().any(|other| other.0 == of) {
                continue;
            }
            let name = self.hold(self.register(one).0);
            self.written.borrow_mut().push((of, name));
        }
    }

    /// Whether a constant has a lane that is infinity or no number, read as floats.
    fn past_numbers(&self, operand: &Operand) -> bool {
        let past = |words: &[u32]| words.iter().any(|word| word & 0x7f80_0000 == 0x7f80_0000);
        match (operand.file, operand.places()) {
            (file::IMMEDIATE32, _) => past(operand.immediate()),
            (file::IMMEDIATE_CONSTANT_BUFFER, [Place { value, relative: None }]) =>
                self.shader.borrow().immediates.get(*value as usize).is_some_and(|row| past(row)),
            _ => false,
        }
    }
    /// An operand read as a type, its modifier applied.
    fn read(&self, operand: &Operand, ty: Ty) -> Id {
        let ir = &self.ir;
        let mut value = self.bits(operand);
        if ty.base != Base::Uint {
            // A constant that is infinity or no number is an error to WGSL as a float of its own.
            if ty.base == Base::Float && self.written.borrow().is_empty()
                && self.past_numbers(operand)
            {
                value = self.hold(value);
            }
            value = ir.cast(ty, value);
        }
        if operand.modifier & ABSOLUTE != 0 {
            value = ir.call(Func::Abs, ty, &[value]);
        }
        if operand.modifier & NEGATED == 0 {
            value
        } else if ty.base == Base::Uint {
            // WGSL negates no unsigned value.
            ir.group(Binary::Subtract, ir.make(U4, &[ir.uint(0)]), value)
        } else {
            ir.whole(ir.unary(Unary::Negate, value))
        }
    }
    pub fn f(&self, operand: &Operand) -> Id {
        self.read(operand, F4)
    }
    pub fn i(&self, operand: &Operand) -> Id {
        self.read(operand, I4)
    }
    pub fn u(&self, operand: &Operand) -> Id {
        self.read(operand, U4)
    }
    /// The first lanes of a float read.
    pub fn floats(&self, operand: &Operand, count: u8) -> Id {
        self.ir.lanes(self.f(operand), count)
    }
    /// A source a move copies: its bits, or the float it is with its modifier.
    pub fn moved(&self, operand: &Operand) -> Id {
        if operand.modifier == 0 { self.u(operand) } else { self.of_float(self.f(operand), false) }
    }

    pub fn of_float(&self, value: Id, saturate: bool) -> Id {
        let ir = &self.ir;
        ir.cast(U4, if saturate {
            ir.call(Func::Clamp, F4, &[value, ir.make(F4, &[ir.float(0.0)]),
                ir.make(F4, &[ir.float(1.0)])])
        } else {
            value
        })
    }
    /// All ones or all zeros in each lane.
    pub fn of_bool(&self, test: Id) -> Id {
        let ir = &self.ir;
        ir.call(Func::Select, U4, &[ir.make(U4, &[ir.uint(0)]), ir.make(U4, &[ir.bits(u32::MAX)]),
            test])
    }

    /// Writes four words through a mask. They are made once, before any is written: a swap reads
    /// what it is about to overwrite.
    pub fn store(&self, dest: &Operand, value: Id) {
        let ir = &self.ir;
        match dest.file {
            file::NULL => return,
            file::OUTPUT_DEPTH | file::OUTPUT_DEPTH_GREATER_EQUAL
            | file::OUTPUT_DEPTH_LESS_EQUAL => {
                self.shader.borrow_mut().writes_depth = true;
                let depth = ir.cast(F1, ir.lane(ir.whole(value), 0));
                ir.emit(Statement::Assign(ir.one(Var::Depth), depth));
                return;
            }
            file::OUTPUT_COVERAGE_MASK => {
                self.shader.borrow_mut().writes_mask = true;
                let mask = ir.lane(ir.whole(value), 0);
                ir.emit(Statement::Assign(ir.one(Var::Mask), mask));
                return;
            }
            _ => (),
        }
        if dest.file == file::OUTPUT && self.stage != Stage::Hull
            && dest.places().first().is_some_and(|place| place.relative.is_some())
        {
            if let Some(range) = self.range_of(file::OUTPUT, self.program.number(dest)) {
                self.store_ranged(dest, range, value);
                return;
            }
        }
        let (target, _) = self.register(dest);
        if dest.file == file::OUTPUT {
            let mut shader = self.shader.borrow_mut();
            shader.output_registers =
                shader.output_registers.max(self.program.number(dest).saturating_add(1));
        }
        if dest.mask == 0xf {
            ir.emit(Statement::Assign(target, value));
            return;
        }
        let held = self.hold(value);
        for lane in (0..4).filter(|lane| dest.mask >> lane & 1 != 0) {
            ir.emit(Statement::Assign(ir.lane(target, lane), ir.lane(held, lane)));
        }
    }

    /// The outputs are named one by one: each of a range indexed into is a case of its own.
    fn store_ranged(&self, dest: &Operand, range: Range, value: Id) {
        let held = self.hold(value);
        self.open(Statement::Switch(self.offset(dest, 0, range.first)));
        for place in 0..range.count {
            let first = self.ir.list(&[self.ir.uint(place)]);
            self.open(Statement::Case(first, 1));
            self.store(&dest.at(range.first + place), held);
            self.close();
        }
        self.ir.emit(Statement::NoOther);
        self.close();
    }

    /// Two results, both made before either is written: a division may replace what it divides.
    pub fn store_pair(&self, instruction: &Instruction, high: Id, low: Id) {
        let first = self.program.operand(instruction, 0);
        let second = self.program.operand(instruction, 1);
        let low = if first.file == file::NULL || second.file == file::NULL {
            low
        } else {
            self.hold(low)
        };
        self.store(&first, high);
        self.store(&second, low);
    }

    pub fn declare_range(&self, instruction: &Instruction) {
        let dest = self.program.operand(instruction, 0);
        let count = self.program.extra_of(instruction).first().copied().unwrap_or(0);
        let places = dest.places().len();
        // A hull shader's outputs and a geometry shader's vertices are arrays as they are.
        if self.stage == Stage::Hull
            || (self.stage == Stage::Geometry && dest.file == file::INPUT && places > 1)
        {
            return;
        }
        if places != 1 || !matches!(dest.file, file::INPUT | file::OUTPUT) {
            self.unsupported(name_of(instruction.opcode));
            return;
        }
        let first = self.program.number(&dest);
        if count > MOST_REGISTERS {
            self.program.damaged.set(true);
            return;
        }
        self.ranges.borrow_mut().push(Range { file: dest.file, first, count });
        let end = first.saturating_add(count);
        let mut shader = self.shader.borrow_mut();
        if dest.file == file::OUTPUT {
            shader.output_registers = shader.output_registers.max(end);
            return;
        }
        shader.input_registers = shader.input_registers.max(end);
        let all: Vec<Id> = (first..end.min(first + 255))
            .map(|register| self.ir.var(Var::Input, register)).collect();
        self.ir.emit(Statement::Var(self.ir.var(Var::InputRange, first),
            self.ir.call(Func::MakeArray, U4, &all)));
    }
}
