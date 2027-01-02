/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What the core tells its host. Each departure is told once: a draw that makes it again crosses
//! for nothing.
use alloc::collections::BTreeSet;

#[link(wasm_import_module = "host")]
extern "C" {
    fn say(what: u32, text: *const u8, bytes: u32);
}

const DIVERGED: u32 = 0;
const LOST: u32 = 1;
const CANNOT: u32 = 2;
const LACKS: u32 = 3;

/// What was told, by a hash of its text.
#[derive(Default)]
pub struct Said(BTreeSet<u64>);

impl Said {
    /// Done otherwise than asked.
    pub fn diverge(&mut self, text: &str) {
        let hash = text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash: u64, byte| {
            (hash ^ byte as u64).wrapping_mul(0x100_0000_01b3)
        });
        if self.0.insert(hash) {
            tell(DIVERGED, text);
        }
    }
    /// Not done at all. Every one is told: they are counted.
    pub fn lose(&mut self, text: &str) {
        tell(LOST, text);
    }
}

/// What the core has no part for (`README.md`): the call is left out, and told each time.
pub fn lacks(what: &str) {
    tell(LACKS, what);
}
/// A mistake of the core's own, which stops it.
pub fn cannot(what: &str) -> ! {
    tell(CANNOT, what);
    core::arch::wasm32::unreachable()
}

fn tell(what: u32, text: &str) {
    unsafe { say(what, text.as_ptr(), text.len() as u32) };
}
