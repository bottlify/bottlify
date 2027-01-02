/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What the core holds, by kind: counted over what there is as a report asks, and not as it runs.
use crate::device::Device;
use crate::objects::Object;
use alloc::vec::Vec;

/// The kinds in the order `drawing.mjs` names them (`HELD`).
pub const KINDS: usize = 8;

/// A list's bytes, the room past its end too.
pub fn room<T>(list: &Vec<T>) -> usize {
    list.capacity() * core::mem::size_of::<T>()
}

impl Device {
    /// Bytes of its own memory: programs, constants, objects beside those, what the frames are told
    /// in, their uniforms, what comes back, and what one call is taken by; and last the GPU's, of
    /// buffers that rest till they are used again.
    pub fn held(&self) -> [usize; KINDS] {
        let mut all = [0; KINDS];
        all[2] = room(&self.objects);
        for one in &self.objects {
            match &one.object {
                Object::Program(program) => all[0] += program.bytes.len(),
                Object::Buffer(buffer) => all[1] += room(&buffer.kept),
                Object::Layout(layout) => all[2] += room(&layout.elements),
                Object::Target(_, rest) => all[2] += room(rest),
                _ => (),
            }
        }
        let (told, uniforms, rested) = self.frame.held();
        let (returned, readable) = self.returns.held();
        (all[3], all[4], all[5]) = (told, uniforms, returned);
        all[6] = room(&self.taken);
        all[7] = rested + readable;
        all
    }
}
