/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What is kept of each name a program gives its objects. A name is any number of 32 bits
//! (OpenGL 2.1, section 2.9): the first ones, which glGen* answers, lie in a table as they are, and
//! those past it in one that grows, so their number is the memory's to say.
use super::*;
use core::ops::{Index, IndexMut};

pub const NEAR: usize = 8192;
/// 256 names are the core's own from here on, for its scratch stores (`device.mjs` SCRATCH): far
/// from the first and from the last, which a program gives as -1.
pub const OWN: usize = 0xd5c0_5a00;
pub fn own(name: usize) -> bool { name.wrapping_sub(OWN) < 256 }

pub trait Kept: Copy + PartialEq + 'static {
    /// What is kept of a name nothing was said of.
    const NONE: &'static Self;
}

impl Kept for u32 {
    const NONE: &'static Self = &0;
}

#[derive(Clone, Copy)]
struct Far<T> {
    name: u32, // 0 for none: that one is near
    kept: T,
}

pub struct Named<T: Kept> {
    near: [T; NEAR],
    // By the name's hash and on from there, half of them empty at the least.
    far: *mut Far<T>,
    places: usize,
    used: usize,
    lost: T, // written where there is no memory, and read by nobody
}

impl<T: Kept> Named<T> {
    fn place(&self, name: usize) -> usize {
        let mut at = (name as u32).wrapping_mul(0x9e37_79b1) as usize >> 7 & (self.places - 1);
        loop {
            let found = unsafe { (*self.far.add(at)).name };
            if found == 0 || found == name as u32 { return at; }
            at = (at + 1) & (self.places - 1);
        }
    }

    fn find(&self, name: usize) -> Option<*mut Far<T>> {
        if self.places == 0 { return None; }
        let one = unsafe { self.far.add(self.place(name)) };
        unsafe { (*one).name != 0 }.then_some(one)
    }

    /// Room for a name, false where the memory has none.
    pub unsafe fn keep(&mut self, name: usize) -> bool {
        if name < NEAR || self.find(name).is_some() { return true; }
        if 2 * (self.used + 1) > self.places && !self.grow() { return false; }
        *self.far.add(self.place(name)) = Far { name: name as u32, kept: *T::NONE };
        self.used += 1;
        true
    }

    // To twice what is kept, without the names nothing is kept of any more.
    unsafe fn grow(&mut self) -> bool {
        let live = (0..self.places).filter(|&at| self.holds(at)).count();
        let places = (4 * (live + 1)).next_power_of_two().max(1024);
        let bytes = places * core::mem::size_of::<Far<T>>();
        let to = emit(38, core::ptr::null(), (bytes as u32 + 7) & !7, 0);
        if to == 0 { return false; }
        (to as *mut u8).write_bytes(0, bytes);
        let old = (self.far, self.places);
        (self.far, self.places, self.used) = (to as *mut Far<T>, places, live);
        for at in 0..old.1 {
            let one = *old.0.add(at);
            if one.name != 0 && one.kept != *T::NONE { *self.far.add(self.place(one.name as usize)) = one; }
        }
        if old.1 != 0 { emit(39, core::ptr::null(), old.0 as u32, 0); }
        true
    }

    unsafe fn holds(&self, at: usize) -> bool {
        let one = self.far.add(at);
        (*one).name != 0 && (*one).kept != *T::NONE
    }

    // Out of the way of the near ones.
    #[cold]
    #[inline(never)]
    fn past(&self, name: usize) -> &T {
        self.find(name).map_or(T::NONE, |one| unsafe { &(*one).kept })
    }

    #[cold]
    #[inline(never)]
    fn past_mut(&mut self, name: usize) -> &mut T {
        if !unsafe { self.keep(name) } {
            glsl::lose("what is kept of a buffer: there is no memory for it");
            self.lost = *T::NONE;
            return &mut self.lost;
        }
        unsafe { &mut (*self.far.add(self.place(name))).kept }
    }

    /// How many places the names past the first have, and the name in one, 0 for none.
    pub fn places(&self) -> usize { self.places }
    pub unsafe fn name_at(&self, at: usize) -> usize { (*self.far.add(at)).name as usize }

    pub unsafe fn close(&mut self) {
        if self.places != 0 { emit(39, core::ptr::null(), self.far as u32, 0); }
        (self.places, self.used) = (0, 0);
    }
}

impl<T: Kept> Index<usize> for Named<T> {
    type Output = T;
    #[inline]
    fn index(&self, name: usize) -> &T {
        if name < NEAR { &self.near[name] } else { self.past(name) }
    }
}

impl<T: Kept> IndexMut<usize> for Named<T> {
    #[inline]
    fn index_mut(&mut self, name: usize) -> &mut T {
        if name < NEAR { &mut self.near[name] } else { self.past_mut(name) }
    }
}
