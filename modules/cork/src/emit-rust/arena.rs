/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! arena - the one room a region's tables are taken from, and the tables.

use core::mem::{align_of, size_of};
use core::ops::{Index, IndexMut};

#[derive(Clone, Copy)]
pub struct Arena {
    at: *mut u8,
    pub bytes: usize,
    /// What is taken from the start, and where what is taken from the end begins (`aside`).
    used: usize,
    top: usize,
    /// What lies below stays as the rest is given back: the regions held (`hold` of `lib.rs`).
    floor: usize,
    /// And below that what stays for as long as the room is this one's (`helpers.rs`).
    base: usize,
    pub most: usize,
}

impl Arena {
    pub const fn new() -> Self {
        Arena { at: core::ptr::null_mut(), bytes: 0, used: 0, top: 0, floor: 0, base: 0, most: 0 }
    }

    /// The room, 16 bytes aligned.
    pub fn place(&mut self, at: *mut u8, bytes: usize) {
        *self = Arena { at, bytes, used: 0, top: bytes, floor: 0, base: 0, most: 0 };
    }

    pub fn clear(&mut self) {
        self.used = self.floor;
        self.top = self.bytes;
    }

    /// Keeps what is taken from the start below the rest, or `None` of it.
    pub fn keep(&mut self, all: bool) {
        self.floor = if all { self.used } else { self.base };
    }

    /// Keeps what is taken for good, or gives back all.
    pub fn found(&mut self, all: bool) {
        self.base = if all { self.used } else { 0 };
        self.keep(false);
        self.clear();
    }

    /// A table a walk works with, from the room's other end: given back by `aside_to` whatever
    /// of the walk's answers was taken meanwhile.
    pub fn aside<E: Copy>(&mut self, count: usize) -> T<E> {
        let at = match self.top.checked_sub(count * size_of::<E>()) {
            Some(at) if at & !15 >= self.used => at & !15,
            _ => crate::out_of_room(),
        };
        self.top = at;
        self.most = self.most.max(self.used + self.bytes - at);
        T { p: unsafe { self.at.add(at) as *mut E }, n: count as u32 }
    }

    pub fn aside_table<E: Copy>(&mut self, count: usize, value: E) -> T<E> {
        let mut table = self.aside(count);
        table.fill(value);
        table
    }

    pub fn aside_mark(&self) -> usize {
        self.top
    }

    pub fn aside_to(&mut self, mark: usize) {
        self.top = mark;
    }

    /// Where the next table goes, to take back to (`back_to`) all taken after.
    pub fn mark(&self) -> usize {
        self.used
    }

    /// Gives back what was taken since `mark`: nothing may read it after.
    pub fn back_to(&mut self, mark: usize) {
        self.used = mark;
    }

    /// Gives back what a list, the last thing taken, did not fill.
    pub fn trim<E: Copy>(&mut self, list: &mut Vek<E>) {
        list.t = list.t.part(0, list.n);
        self.used = list.t.p as usize + list.n * size_of::<E>() - self.at as usize;
    }

    /// The items again at the end of what is taken, from where they lie past it.
    pub fn settle<E: Copy>(&mut self, from: T<E>) -> T<E> {
        let to = self.room(from.len());
        unsafe { core::ptr::copy(from.p, to.p, from.len()) };
        to
    }

    /// A table whose items hold whatever lay there.
    pub fn room<E: Copy>(&mut self, count: usize) -> T<E> {
        // A word's at least: where it lies is told by one (`told`).
        let align = align_of::<E>().max(4);
        let at = (self.used + align - 1) & !(align - 1);
        let end = at + count * size_of::<E>();
        if end > self.top {
            crate::out_of_room();
        }
        self.used = end;
        self.most = self.most.max(end + self.bytes - self.top);
        T { p: unsafe { self.at.add(at) as *mut E }, n: count as u32 }
    }

    pub fn table<E: Copy>(&mut self, count: usize, value: E) -> T<E> {
        let mut table = self.room(count);
        table.fill(value);
        table
    }

    /// A list of `most` items, or of as many as there is room for.
    pub fn list_within<E: Copy>(&mut self, most: usize) -> Vek<E> {
        let free = (self.top - self.used).saturating_sub(align_of::<E>());
        self.list(most.min(free / size_of::<E>()))
    }

    pub fn list<E: Copy>(&mut self, most: usize) -> Vek<E> {
        Vek { t: self.room(most), n: 0 }
    }
}

/// What a table is indexed by: any of the integers its places are counted in.
pub trait Place: Copy {
    fn at(self) -> usize;
}
impl Place for u8 {
    #[inline(always)]
    fn at(self) -> usize {
        self as usize
    }
}
impl Place for i32 {
    #[inline(always)]
    fn at(self) -> usize {
        self as u32 as usize
    }
}
impl Place for u32 {
    #[inline(always)]
    fn at(self) -> usize {
        self as usize
    }
}
impl Place for usize {
    #[inline(always)]
    fn at(self) -> usize {
        self
    }
}

/// A place in the memory as JavaScript and this tell it each other: by the word of 32 bits that is
/// there, so that one word names any place, of a memory of 64-bit addresses (16 GiB at most) too.
pub fn told<E>(p: *const E) -> u32 {
    debug_assert!(p as usize & 3 == 0);
    (p as usize >> 2) as u32
}

/// And back.
pub fn place<E>(word: u32) -> *mut E {
    ((word as usize) << 2) as *mut E
}

/// A table of the arena: a place and a length, copied as a number is. Two copies are the same
/// table; the region that took it is the only one that reads it, on one thread.
pub struct T<E> {
    p: *mut E,
    n: u32,
}
impl<E> Clone for T<E> {
    fn clone(&self) -> Self {
        *self
    }
}
impl<E> Copy for T<E> {}

impl<E: Copy> T<E> {
    pub const fn none() -> Self {
        T { p: core::ptr::dangling_mut(), n: 0 }
    }

    pub fn over(p: *mut E, n: usize) -> Self {
        T { p, n: n as u32 }
    }

    #[inline(always)]
    pub fn len(&self) -> usize {
        self.n as usize
    }

    pub fn fill(&mut self, value: E) {
        self.items_mut().fill(value);
    }

    #[inline(always)]
    pub fn items(&self) -> &[E] {
        unsafe { core::slice::from_raw_parts(self.p, self.n as usize) }
    }

    #[inline(always)]
    pub fn items_mut(&mut self) -> &mut [E] {
        unsafe { core::slice::from_raw_parts_mut(self.p, self.n as usize) }
    }

    /// The `count` items from `from`, as a table of their own.
    pub fn part(&self, from: usize, count: usize) -> Self {
        assert!(from + count <= self.len());
        T { p: unsafe { self.p.add(from) }, n: count as u32 }
    }

    /// Writes `from`'s items from `at` on; the two may lie over each other.
    pub fn put(&mut self, at: usize, from: T<E>) {
        assert!(at + from.len() <= self.len());
        unsafe { core::ptr::copy(from.p, self.p.add(at), from.len()) };
    }

    /// Where it lies, as JavaScript is told it (`told`).
    pub fn address(&self) -> u32 {
        told(self.p)
    }

    /// Whether another begins in it.
    pub fn holds<F>(&self, other: T<F>) -> bool {
        self.items().as_ptr_range().contains(&(other.p as *const E))
    }

    /// The same bytes as `count` of another kind, aligned as those are.
    pub fn of<F: Copy>(&self, count: usize) -> T<F> {
        assert!(count * size_of::<F>() <= self.len() * size_of::<E>());
        T { p: self.p as *mut F, n: count as u32 }
    }
}

impl<E: Copy, I: Place> Index<I> for T<E> {
    type Output = E;
    #[inline(always)]
    #[track_caller]
    fn index(&self, at: I) -> &E {
        &self.items()[at.at()]
    }
}
impl<E: Copy, I: Place> IndexMut<I> for T<E> {
    #[inline(always)]
    #[track_caller]
    fn index_mut(&mut self, at: I) -> &mut E {
        &mut self.items_mut()[at.at()]
    }
}

/// A list of at most so many items, in a table of the arena.
pub struct Vek<E> {
    pub t: T<E>,
    pub n: usize,
}
impl<E> Clone for Vek<E> {
    fn clone(&self) -> Self {
        *self
    }
}
impl<E> Copy for Vek<E> {}

impl<E: Copy> Vek<E> {
    pub const fn none() -> Self {
        Vek { t: T::none(), n: 0 }
    }

    #[inline(always)]
    #[track_caller]
    pub fn push(&mut self, item: E) -> usize {
        if self.n == self.t.len() {
            crate::out_of_room();
        }
        self.t[self.n] = item;
        self.n += 1;
        self.n - 1
    }

    pub fn items(&self) -> &[E] {
        &self.t.items()[..self.n]
    }
}

impl<E: Copy, I: Place> Index<I> for Vek<E> {
    type Output = E;
    #[inline(always)]
    #[track_caller]
    fn index(&self, at: I) -> &E {
        &self.t[at]
    }
}
impl<E: Copy, I: Place> IndexMut<I> for Vek<E> {
    #[inline(always)]
    #[track_caller]
    fn index_mut(&mut self, at: I) -> &mut E {
        &mut self.t[at]
    }
}
