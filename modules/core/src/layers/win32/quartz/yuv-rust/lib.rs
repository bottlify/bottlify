/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A film's luma and colour differences made a bitmap of 32 bits, blue first, its top row first:
//! what GDI draws. ITU-R BT.601, whose black is 16 and white 235. A colour is of two pixels beside
//! one another, and in the planar kinds of the two below as well. `yuv.js` links it.

#![no_std]

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/// Luma's plane, then the red differences' and the blue's; the other way about; then pairs of
/// both; and pairs of pixels in one plane, luma first, or the differences.
const YV12: u32 = 0;
const I420: u32 = 1;
const NV12: u32 = 2;
const YUY2: u32 = 3;

/// A row's places: its luma's first and how far the next is, and the same of its differences, of
/// which each pair of pixels has one.
#[derive(Clone, Copy)]
struct Row {
    luma: *const u8,
    each: usize,
    blue: *const u8,
    red: *const u8,
    pair: usize,
}

#[inline(always)]
fn limited(value: i32) -> u32 {
    value.clamp(0, 255) as u32
}

/// A picture of even sides, its addresses in two halves each.
#[no_mangle]
pub extern "C" fn convert(kind: u32, from: u32, from_high: u32, to: u32, to_high: u32,
    width: u32, height: u32) {
    let source = ((from_high as u64) << 32 | from as u64) as usize as *const u8;
    let bitmap = ((to_high as u64) << 32 | to as u64) as usize as *mut u32;
    let (w, h) = (width as usize, height as usize);
    for y in 0..h {
        // SAFETY: the caller says both are whole.
        unsafe {
            let first = source.add(w * h);
            let second = source.add(w * h + w / 2 * (h / 2));
            let down = y / 2 * (w / 2);
            let row = match kind {
                YV12 => Row { luma: source.add(y * w), each: 1, blue: second.add(down),
                    red: first.add(down), pair: 1 },
                I420 => Row { luma: source.add(y * w), each: 1, blue: first.add(down),
                    red: second.add(down), pair: 1 },
                NV12 => Row { luma: source.add(y * w), each: 1, blue: first.add(down * 2),
                    red: first.add(down * 2 + 1), pair: 2 },
                YUY2 => Row { luma: source.add(y * w * 2), each: 2,
                    blue: source.add(y * w * 2 + 1), red: source.add(y * w * 2 + 3), pair: 4 },
                _ => Row { luma: source.add(y * w * 2 + 1), each: 2,
                    blue: source.add(y * w * 2), red: source.add(y * w * 2 + 2), pair: 4 },
            };
            line(row, bitmap.add(y * w), w / 2);
        }
    }
}

#[inline(always)]
unsafe fn line(row: Row, to: *mut u32, pairs: usize) {
    for n in 0..pairs {
        let d = *row.blue.add(n * row.pair) as i32 - 128;
        let e = *row.red.add(n * row.pair) as i32 - 128;
        // In parts of 65536, with a half to round by.
        let b = 132_201 * d + 32768;
        let g = -25_675 * d - 53_279 * e + 32768;
        let r = 104_597 * e + 32768;
        for side in 0..2 {
            let c = (*row.luma.add((n * 2 + side) * row.each) as i32 - 16) * 76_309;
            *to.add(n * 2 + side) = limited((c + b) >> 16) | limited((c + g) >> 16) << 8
                | limited((c + r) >> 16) << 16;
        }
    }
}
