/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Which bytes of a buffer the draws not sent yet read. A write on the queue goes ahead of them all,
//! so one over bytes they read has them sent first; a program that fills a buffer at rising offsets
//! between its draws writes past all they read, and sends nothing. A buffer is looked at so once it
//! was written under draws: of any other a bit says that it is read, and no index is looked at.
use super::*;

const NAMES: usize = 16;
const SPANS: usize = 32;

pub struct Watched {
    names: [u32; NAMES],
    used: [u32; NAMES],
    last: u32,
    spans: [[[u32; 2]; SPANS]; NAMES],
}

impl Watched {
    fn place(&self, name: u32) -> Option<usize> {
        if self.last == 0 { return None; }
        self.names.iter().position(|&one| one == name)
    }

    fn watch(&mut self, name: u32) {
        if self.place(name).is_some() { return; }
        let at = self.last as usize % NAMES;
        self.last = self.last.wrapping_add(1).max(1);
        self.names[at] = name;
        self.used[at] = 0;
    }

    /// Its store is another from now on, which no draw has read.
    pub fn renew(&mut self, name: u32) {
        if let Some(at) = self.place(name) { self.used[at] = 0; }
    }

    fn note(&mut self, at: usize, start: u32, end: u32) {
        let used = self.used[at] as usize;
        let spans = &mut self.spans[at];
        if used != 0 {
            let last = &mut spans[used - 1];
            // With no room for another the last one covers what lies between.
            if used == SPANS || (start <= last[1] && end >= last[0]) {
                *last = [last[0].min(start), last[1].max(end)];
                return;
            }
        }
        spans[used] = [start, end];
        self.used[at] += 1;
    }

    fn reads(&self, at: usize, start: u32, end: u32) -> bool {
        self.spans[at][..self.used[at] as usize].iter().any(|one| one[0] < end && start < one[1])
    }
}

unsafe fn element_name(s: &State, source: u32) -> usize {
    (*(s[buffer::PLAN] as *const encoder::Encoder)).element_name(source) as usize
}

/// The least and the greatest index of a draw, none where they are not here to be looked at.
unsafe fn bounds(s: &State, source: u32, first: u32, count: u32) -> Option<(u32, u32)> {
    if count == 0 { return None; }
    if source == NON_INDEXED { return Some((first, first.checked_add(count - 1)?)); }
    let around = |low: u32, high: u32, index: u32| (low.min(index), high.max(index));
    if source == 0 {
        let at = (s[INDICES] as *const u32).add(first as usize);
        return Some(core::slice::from_raw_parts(at, count as usize).iter()
            .fold((u32::MAX, 0), |(low, high), &index| around(low, high, index)));
    }
    let width = if source & SHORT_INDEX != 0 { 2 } else { 4 };
    let at = buffer::held(s, element_name(s, source), first.checked_mul(width)?,
        count.checked_mul(width)?)?;
    Some((0..count as usize).fold((u32::MAX, 0), |(low, high), k| around(low, high,
        if width == 2 { *(at as *const u16).add(k) as u32 } else { *(at as *const u32).add(k) })))
}

/// The buffers a draw about to be queued reads, and of those watched which bytes.
pub unsafe fn draw(s: &mut State, source: u32, first: u32, count: u32) {
    let e = s[buffer::PLAN] as *mut encoder::Encoder;
    let watching = !e.is_null() && (*e).reads.last != 0;
    // Else its vertices are not its indices' alone: instances, a base of the device's, points.
    let plain = s[PIPE+7] & (8 | raster::THROUGH | raster::THROUGH_TESSELLATED) == 0
        && s[instances::MASK] | s[instances::NATIVE] == 0 && buffer::recalled(s).is_none();
    let mut looked: Option<Option<(u32, u32)>> = None;
    if source != 0 && source != NON_INDEXED {
        let name = element_name(s, source) as u32;
        if watching {
            let width = if source & SHORT_INDEX != 0 { 2 } else { 4 };
            let start = first.saturating_mul(width);
            read(s, e, name, start, start.saturating_add(count.saturating_mul(width)));
        }
        mark_buffer(s, name);
    }
    for i in 0..16 {
        let a = ATTR+i*8;
        if s[a+3] == 0 || s[a+6] != i as u32 { continue; }
        let name = s[a];
        if watching && (*e).reads.place(name).is_some() {
            let stride = s[a+2];
            let range = if plain && stride != 0 {
                *looked.get_or_insert_with(|| bounds(s, source, first, count))
            } else { None };
            let [start, end] = range.map_or([0, u32::MAX], |(low, high)| {
                // The others of its stream lie within a stride of it (`pipeline_for_draw`).
                let bytes = stride.max(client::span(s[a+3], s[a+4]));
                [s[a+1].saturating_add(low.saturating_mul(stride)),
                    s[a+1].saturating_add(high.saturating_mul(stride)).saturating_add(bytes)]
            });
            read(s, e, name, start, end);
        }
        mark_buffer(s, name);
    }
}

unsafe fn read(s: &State, e: *mut encoder::Encoder, name: u32, start: u32, end: u32) {
    let Some(at) = (*e).reads.place(name) else { return };
    if !queued(s, name as usize) && !encoder::buffer_in_use(&*e, name as usize) {
        // All that read it was sent.
        (*e).reads.used[at] = 0;
    }
    (*e).reads.note(at, start, end);
}

fn queued(s: &State, id: usize) -> bool {
    read_by_queued(s, id)
}

/// Bytes of a buffer are about to be written on the queue: the draws that read them go first.
pub unsafe fn before_write(s: &mut State, id: usize, start: u32, end: u32) {
    let e = s[buffer::PLAN] as *mut encoder::Encoder;
    if !queued(s, id) && !encoder::buffer_in_use(&*e, id) { return; }
    if let Some(at) = (*e).reads.place(id as u32) {
        // By words, as they are sent.
        if !buffer::only_on_device(s, id)
            && !(*e).reads.reads(at, start & !3, end.saturating_add(3) & !3)
        {
            return;
        }
    }
    drain(s);
    if encoder::buffer_in_use(&*e, id) { emit(45, core::ptr::null(), 0, 0); }
    (*e).reads.watch(id as u32);
}
