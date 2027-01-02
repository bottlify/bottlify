/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A SPIR-V module read (the specification's section 2.3): its instructions in order, with what
//! names and decorates them by the id it is of. What an instruction means is not looked at.
use super::prelude::*;
use alloc::collections::BTreeMap;

/// One instruction: its result type and id, 0 where it has none, and the words past those.
#[derive(Clone)]
pub struct Instruction {
    pub op: u32,
    pub ty: u32,
    pub id: u32,
    pub operands: Vec<u32>,
}

/// Its label, and its instructions past that, the last of them its terminator.
pub struct Block {
    pub label: u32,
    pub body: Vec<Instruction>,
}

pub struct Function {
    pub id: u32,
    pub ty: u32,
    pub params: Vec<Instruction>,
    pub blocks: Vec<Block>,
}

pub struct EntryPoint {
    pub model: u32,
    pub id: u32,
    pub name: String,
    pub interface: Vec<u32>,
}

#[derive(Default)]
pub struct Module {
    pub capabilities: Vec<u32>,
    pub extensions: Vec<String>,
    pub imports: Vec<(u32, String)>,
    pub entries: Vec<EntryPoint>,
    /// An entry point's modes, each with its operands.
    pub modes: Vec<(u32, u32, Vec<u32>)>,
    /// By an id and a decoration.
    pub decorations: BTreeMap<(u32, u32), Vec<u32>>,
    /// By a structure, a member and a decoration.
    pub members: BTreeMap<(u32, u32, u32), Vec<u32>>,
    /// Every type, constant and variable of the module, and their ids in order.
    pub globals: BTreeMap<u32, Instruction>,
    pub order: Vec<u32>,
    pub functions: Vec<Function>,
}

const MAGIC: u32 = 0x0723_0203;

/// Whether an opcode has a result, and whether that has a type (section 3.32).
fn has(op: u32) -> (bool, bool) {
    let result = !matches!(op, 0 | 2..=6 | 8 | 10 | 14..=17 | 56 | 62 | 63 | 71 | 72 | 74 | 75 | 99 | 218..=221
        | 224 | 225 | 228 | 246 | 247 | 249..=255 | 317 | 330..=332 | 4416);
    (result, result && !matches!(op, 7 | 11 | 19..=33 | 73 | 248))
}

/// The text at the front of some words, and how many it takes.
fn literal(words: &[u32]) -> (String, usize) {
    let bytes: Vec<u8> = words.iter().flat_map(|word| word.to_le_bytes())
        .take_while(|&byte| byte != 0).collect();
    (String::from_utf8_lossy(&bytes).into_owned(), bytes.len() / 4 + 1)
}

/// None for what is not a module whole.
pub fn read(words: &[u32]) -> Option<Module> {
    let swapped = *words.first()? != MAGIC;
    if words.len() < 5 || swapped && words[0] != MAGIC.swap_bytes() {
        return None;
    }
    let word = |at: usize| if swapped { words[at].swap_bytes() } else { words[at] };
    let mut module = Module::default();
    let mut function: Option<Function> = None;
    let mut at = 5;
    while at < words.len() {
        let first = word(at);
        let (op, end) = (first & 0xffff, at + (first >> 16) as usize);
        if end == at || end > words.len() {
            return None;
        }
        let mut all: Vec<u32> = (at + 1..end).map(word).collect();
        at = end;
        let (result, typed) = has(op);
        let mut next = |there: bool| if there && !all.is_empty() { all.remove(0) } else { 0 };
        let (ty, id) = (next(typed), next(result));
        let one = Instruction { op, ty, id, operands: all };
        if !module.global(&one)? {
            match op {
                54 => {
                    if function.is_some() {
                        return None;
                    }
                    function = Some(Function { id, ty, params: Vec::new(), blocks: Vec::new() });
                }
                55 => function.as_mut()?.params.push(one),
                56 => module.functions.push(function.take()?),
                248 => function.as_mut()?.blocks.push(Block { label: id, body: Vec::new() }),
                _ => match &mut function {
                    Some(function) => function.blocks.last_mut()?.body.push(one),
                    None => {
                        module.globals.insert(id, one);
                        module.order.push(id);
                    }
                },
            }
        }
    }
    function.is_none().then_some(module)
}

impl Module {
    /// Keeps what an instruction says of the module or of an id; false for one of another kind.
    fn global(&mut self, one: &Instruction) -> Option<bool> {
        let o = &*one.operands;
        let rest = |from: usize| o.get(from..).unwrap_or_default().to_vec();
        match one.op {
            // Of debugging, and the memory model.
            0 | 2..=8 | 14 | 317 | 330 => (),
            17 => self.capabilities.push(*o.first()?),
            10 => self.extensions.push(literal(o).0),
            11 => self.imports.push((one.id, literal(o).0)),
            15 => {
                let (name, n) = literal(o.get(2..)?);
                self.entries.push(EntryPoint { model: o[0], id: o[1], name, interface: rest(2 + n) });
            }
            16 | 331 => self.modes.push((*o.first()?, *o.get(1)?, rest(2))),
            71 | 332 => {
                self.decorations.insert((*o.first()?, *o.get(1)?), rest(2));
            }
            72 => {
                self.members.insert((*o.first()?, *o.get(1)?, *o.get(2)?), rest(3));
            }
            // A group's decorations were given to its id before it.
            73 => (),
            74 => for &target in o.get(1..)? {
                for (kind, values) in self.decorations_of(*o.first()?) {
                    self.decorations.insert((target, kind), values);
                }
            },
            75 => for pair in o.get(1..)?.chunks_exact(2) {
                for (kind, values) in self.decorations_of(*o.first()?) {
                    self.members.insert((pair[0], pair[1], kind), values);
                }
            },
            _ => return Some(false),
        }
        Some(true)
    }

    fn decorations_of(&self, id: u32) -> Vec<(u32, Vec<u32>)> {
        self.decorations.range((id, 0)..=(id, u32::MAX)).map(|(key, one)| (key.1, one.clone()))
            .collect()
    }

    /// Whether a specialization constant has that number (section 3.20).
    pub fn specializes(&self, number: u32) -> bool {
        self.order.iter().any(|id| {
            self.globals.get(id).is_some_and(|one| matches!(one.op, 48..=50))
                && self.decorations.get(&(*id, 1)).is_some_and(|one| one.first() == Some(&number))
        })
    }
}
