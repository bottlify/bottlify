/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! numbering - a whole function's locals given numbers again by how often the code names them, those
//! it never does left out (`numberLocals` of `wasm/numbering.js`, where the reason is). The body
//! keeps the places and the count as it is written; the JavaScript reads the code for them.

use crate::arena::Arena;
use crate::body::{leb_length, number, Body, F64, I64, V128};

/// Numbers one byte holds: a local never leaves them, as its places in the code are one byte long.
const NEAR: usize = 128;

/// `kinds`: the types of the locals past the `params`; answers how many of them are left, theirs
/// first in it.
pub fn number_locals(arena: &mut Arena, params: usize, kinds: &mut [u8], body: &mut Body) -> usize {
    let mark = arena.aside_mark();
    let count = params + kinds.len();
    // The weights are read of it, and the new numbers after.
    let mut numbers = body.times;
    let mut was = arena.aside::<u8>(kinds.len());
    was.items_mut().copy_from_slice(kinds);
    // By weight, the heaviest first; of equal ones the first numbered.
    let mut order = arena.aside::<u32>(kinds.len());
    let mut kept = 0;
    for local in params..count {
        let weight = numbers[local] * match was[local - params] {
            V128 => 1,
            I64 | F64 => 2,
            _ => 4,
        };
        if weight == 0 {
            continue;
        }
        numbers[local] = weight;
        let mut at = kept;
        while at > 0 && numbers[order[at - 1]] < weight
            && (local < NEAR || order[at - 1] >= NEAR as u32) {
            order[at] = order[at - 1];
            at -= 1;
        }
        order[at] = local as u32;
        kept += 1;
    }
    (0..params).for_each(|local| numbers[local] = local as u32);
    for (k, &local) in order.part(0, kept).items().iter().enumerate() {
        numbers[local] = (params + k) as u32;
        kinds[k] = was[local as usize - params];
    }
    let mut code = body.bytes;
    body.named.each(body.size, |at| {
        let near = code[at];
        if near < 0x80 {
            code[at] = numbers[near] as u8;
            return;
        }
        // As long as it was, a shorter number padded: the places kept in the code stay true.
        let local = number(&code.items()[at..]);
        let last = leb_length(local) - 1;
        for k in 0..=last {
            let more = if k < last { 0x80 } else { 0 };
            code[at + k] = (numbers[local] >> (7 * k)) as u8 & 0x7f | more;
        }
    });
    arena.aside_to(mark);
    kept
}
