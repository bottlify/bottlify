/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! roster - the locals of a function past its parameters, in the order its code asks for them, and
//! among them what a value is parked in while the address under it is made. The emitter and the
//! body it writes hold one, as either may ask.

use crate::arena::{Arena, Vek, T};
use crate::body::{F32, F64, I32, I64, V128};

/// By type, a scratch and the one of a value under it.
pub const SCRATCHES: usize = 10;

#[derive(Clone, Copy)]
pub struct Roster {
    /// One list, wherever the copies of this lie.
    kinds: T<Vek<u8>>,
    scratch: T<i32>,
    first: u32,
}

impl Roster {
    pub const NONE: Roster = Roster { kinds: T::none(), scratch: T::none(), first: 0 };

    /// `first`: the function's parameters; `most`: the locals it may come to.
    pub fn new(arena: &mut Arena, first: u32, most: usize) -> Self {
        let list = arena.list(most);
        Roster { kinds: arena.table(1, list), scratch: arena.table(SCRATCHES, -1), first }
    }

    pub fn push(&mut self, kind: u8) -> u32 {
        self.kinds[0].push(kind) as u32 + self.first
    }

    pub fn set(&mut self, local: u32, kind: u8) {
        self.kinds[0][(local - self.first) as usize] = kind;
    }

    pub fn kinds(&self) -> Vek<u8> {
        self.kinds[0]
    }

    /// Where a value of a type is parked: `under` another of the type or not.
    pub fn scratch(&mut self, kind: u8, under: bool) -> u32 {
        let at = under as usize + 2 * match kind {
            I32 => 0,
            I64 => 1,
            F32 => 2,
            F64 => 3,
            V128 => 4,
            _ => unreachable!(),
        };
        if self.scratch[at] < 0 {
            self.scratch[at] = self.push(kind) as i32;
        }
        self.scratch[at] as u32
    }
}
