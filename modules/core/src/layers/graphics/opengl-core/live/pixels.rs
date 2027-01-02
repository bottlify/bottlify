/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Pixel addresses name bytes in a bound store, including byte zero. Client
//! pointers are resolved only when the corresponding binding is absent.
//! The GPU read is asynchronous. Keep the original layout across mapAsync.
use super::*;

pub(crate) const PACK: usize = PLAN + 13;
pub(crate) const UNPACK: usize = PLAN + 14;

// GL_MAP_COLOR through GL_DEPTH_BIAS include both zoom factors. Keep
// doubles for glPixelTransferi (the guest adapter also calls Transferf).
pub(crate) const MODE: usize = queries::END;
const ACTIVE: usize = MODE + 32;
pub(crate) const MODE_WORDS: usize = ACTIVE + 1 - MODE;
const SCALES: [u32; 4] = [0xd14, 0xd18, 0xd1a, 0xd1c];

// JS reports each distinct divergence once per context, outside GL_PIXEL_MODE_BIT.
const UNAPPLIED_TRANSFER: u32 = 1;
const SKIPPED_COPY: u32 = 2;
const SKIPPED_DRAW: u32 = 4; // one bit per format, starting at GL_COLOR_INDEX

fn first_report(s: &mut State, bit: u32) -> bool {
    let first = s[PIXEL_REPORTS] & bit == 0;
    s[PIXEL_REPORTS] |= bit;
    first
}

pub(crate) fn value(s: &State, key: u32) -> f64 {
    matrix::double(&s[MODE..], (key - 0xd10) as usize)
}

fn set(s: &mut State, key: u32, v: f64) {
    let at = MODE + 2 * (key - 0xd10) as usize;
    s[at] = v.to_bits() as u32;
    s[at + 1] = (v.to_bits() >> 32) as u32;
}

pub(crate) fn init_mode(s: &mut State) {
    for key in [0xd14, 0xd16, 0xd17, 0xd18, 0xd1a, 0xd1c, 0xd1e] {
        set(s, key, 1.);
    }
}

// The reference exposes bounded getters but no ARB_imaging targets.
// Getters execute immediately, even during display-list compilation.
#[no_mangle]
pub extern "C" fn get_imaging_table(s: &mut State) {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
    } else {
        fail(s, 0x500);
    }
}

#[no_mangle]
pub unsafe extern "C" fn pixel_zoom(s: &mut State, x: f64, y: f64) {
    let [[a, b], [c, d]] = [x, y].map(listed::halves);
    if listed::keep_words(s, Listed::PixelZoom, &[a, b, c, d]) { return; }
    if s[immediate::ACTIVE] != 0 || s[read_state::CORE] != 0 {
        fail(s, 0x502);
        return;
    }
    set(s, 0xd16, x);
    set(s, 0xd17, y);
}

#[no_mangle]
pub unsafe extern "C" fn pixel_transfer(s: &mut State, key: u32, v: f64) -> bool {
    let [low, high] = listed::halves(v);
    if listed::keep_words(s, Listed::PixelTransfer, &[key, low, high]) { return false; }
    if s[immediate::ACTIVE] != 0 || s[read_state::CORE] != 0 {
        fail(s, 0x502);
        return false;
    }
    let kept = match key {
        0xd10 | 0xd11 => (v != 0.) as u8 as f64,
        0xd12 | 0xd13 if v.abs() < 4503599627370496. => v as i64 as f64,
        0xd12..=0xd15 | 0xd18..=0xd1f => v,
        _ => {
            fail(s, 0x500);
            return false;
        }
    };
    set(s, key, kept);
    // Keep identity uploads on the zero-copy path without scanning every channel.
    s[ACTIVE] = (value(s, 0xd10) != 0. || SCALES.iter().any(|&k|
        value(s, k) != 1. || value(s, k + 1) != 0.)) as u32;
    let unapplied = match key {
        0xd11..=0xd13 | 0xd1f => kept != 0., // map stencil, index shift/offset, depth bias
        0xd1e => kept != 1., // depth scale
        _ => false,
    };
    unapplied && first_report(s, UNAPPLIED_TRANSFER)
}

// Capture the transfer when issuing the read, before the GPU map completes.
// Like context-legacy.js, only RGBA byte storage takes the colour transfer.
#[derive(Clone, Copy)]
pub(crate) struct Colour([[u8; 256]; 4]);

impl Colour {
    pub(crate) unsafe fn capture(s: &State, internal: u32) -> Option<Self> {
        if s[ACTIVE] == 0
            || SIZED_LEVELS.binary_search_by_key(&internal, |row| row[0] as u32).is_ok()
        {
            return None;
        }
        let mapping = value(s, 0xd10) != 0.;
        Some(Self(core::array::from_fn(|channel| {
            let key = SCALES[channel];
            let (scale, bias) = (value(s, key), value(s, key + 1));
            let map = if mapping && s[PLAN] != 0 {
                // Only R_TO_R through A_TO_A participate in RGBA transfer.
                Some(&(*(s[PLAN] as *const Encoder)).pixels.maps[6 + channel])
            } else {
                None
            };
            core::array::from_fn(|byte| {
                let mut v = (byte as f64 / 255. * scale + bias).clamp(0., 1.);
                if let Some(map) = map {
                    if v.is_nan() {
                        return 0;
                    }
                    let index = read_state::rounded(v * (map.len - 1) as f64);
                    v = map.entries[index as usize];
                }
                read_state::rounded(v * 255.) as u8
            })
        })))
    }
}

const MAP_LIMIT: usize = 256;

// These tables belong to the context, outside the PIXEL_MODE attribute stack.
// Preserve doubles so normalized uint entries round-trip through the getters.
struct PixelMap {
    len: usize,
    entries: [f64; MAP_LIMIT],
}

#[no_mangle]
pub unsafe extern "C" fn pixel_map(
    s: &mut State, key: u32, count: usize, address: u32, ty: u32,
) {
    let index = key.wrapping_sub(0xc70) as usize;
    let id = s[UNPACK] as usize;
    if s[read_state::CORE] != 0 {
        fail(s, 0x502);
        return;
    }
    let Some(e) = access(s) else { return };
    if index >= e.pixels.maps.len() {
        fail(s, 0x500);
        return;
    }
    if !(1..=MAP_LIMIT).contains(&count) {
        fail(s, 0x501);
        return;
    }
    // A replay supplies already converted doubles in WASM memory.
    let width = match ty {
        0x1403 => 2,
        0x140a => 8,
        _ => 4,
    };
    let bytes = (count * width) as u32;
    let mut scratch = [0u8; MAP_LIMIT * 4];
    let src = if ty == 0x140a {
        address
    } else if id != 0 {
        if !valid(e, id, address, bytes, 1) {
            fail(s, 0x502);
            return;
        }
        mapped::refresh(s, id);
        read_current(s, id, address, bytes)
    } else {
        if address == 0 {
            return;
        }
        read_guest(s[FAR], address, bytes, scratch.as_mut_ptr() as u32);
        scratch.as_ptr() as u32
    };
    if src == 0 {
        return;
    }
    // I_TO_I through I_TO_A take power-of-two sizes. Only I_TO_I and
    // S_TO_S keep raw indices rather than normalized colour values.
    if index < 6 && !count.is_power_of_two() {
        fail(s, 0x501);
        return;
    }
    let divisor = match ty {
        0x1403 if index >= 2 => u16::MAX as f64,
        0x1405 if index >= 2 => u32::MAX as f64,
        _ => 1.,
    };
    let mut entries = [0f64; MAP_LIMIT];
    for (i, entry) in entries[..count].iter_mut().enumerate() {
        let p = (src as *const u8).add(i * width);
        let v = match ty {
            0x140a => p.cast::<f64>().read_unaligned(),
            0x1406 => p.cast::<f32>().read_unaligned() as f64,
            0x1403 => p.cast::<u16>().read_unaligned() as f64 / divisor,
            _ => p.cast::<u32>().read_unaligned() as f64 / divisor,
        };
        // Math.max(0, -0) produces positive zero.
        *entry = if index < 2 { v } else { v.clamp(0., 1.) + 0. };
    }
    if listed::keep(s, Listed::PixelMap, &[key, count as u32], entries.as_ptr().cast(), 8 * count) { return; }
    let map = &mut (*(s[PLAN] as *mut Encoder)).pixels.maps[index];
    map.len = count;
    map.entries[..count].copy_from_slice(&entries[..count]);
}

#[no_mangle]
pub unsafe extern "C" fn get_pixel_map(
    s: &mut State, key: u32, address: u32, ty: u32, limit: u32,
) {
    let index = key.wrapping_sub(0xc70) as usize;
    let id = s[PACK] as usize;
    if s[read_state::CORE] != 0 {
        fail(s, 0x502);
        return;
    }
    let Some(e) = access(s) else { return };
    let Some(map) = e.pixels.maps.get(index) else {
        fail(s, 0x500);
        return;
    };
    let width = if ty == 0x1403 { 2 } else { 4 };
    let bytes = map.len * width;
    if bytes as u32 > limit || (id != 0 && !valid(e, id, address, bytes as u32, 1)) {
        fail(s, 0x502);
        return;
    }
    let mut scratch = [0u8; MAP_LIMIT * 4];
    for (dst, &v) in scratch[..bytes].chunks_exact_mut(width).zip(&map.entries) {
        let bits = match ty {
            0x1406 => (v as f32).to_bits(),
            0x1403 if index < 2 => v as u16 as u32,
            0x1403 => read_state::rounded(v * u16::MAX as f64) as u32,
            _ if index < 2 => (v % 4294967296.) as i64 as u32,
            _ => read_state::rounded(v * u32::MAX as f64) as u32,
        };
        dst.copy_from_slice(&bits.to_le_bytes()[..width]);
    }
    if id != 0 {
        write_query(s, id, address, &scratch[..bytes]);
    } else if address != 0 {
        write_guest(s[FAR], address, bytes as u32, scratch.as_ptr() as u32);
    }
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Rows {
    pub first: u32,
    pub stride: u32,
    pub bytes: u32,
    pub swap: bool,
}

#[derive(Clone, Copy, Default)]
struct Read {
    id: usize,
    offset: u32,
    origin: u32,
    guest: bool,
    offscreen: bool,
    format: u32,
    ty: u32,
    rows: Rows,
    width: u32,
    height: u32,
    left: u32,
    bottom: u32,
    cols: u32,
    lines: u32,
    pitch: u32,
    raw: u32,
    layers: u32,
    image_stride: u32,
    blocks: bool,
    layout: ReadLayout,
    colour: Option<Colour>,
    opaque: bool, // no alpha: one
    kept: u32, // what its texels lie as (`texels.rs`), zero as four bytes
}

pub(crate) struct Transfers {
    maps: [PixelMap; 10],
    settings: [u32; 16],
    pending: Read,
}
impl Transfers {
    pub(crate) fn init(&mut self) {
        for map in &mut self.maps {
            map.len = 1;
        }
        self.settings[5] = 4;
        self.settings[13] = 4;
    }
    pub(super) fn invalidate(&mut self, id: usize) {
        if self.pending.id == id {
            self.pending.id = usize::MAX;
        }
    }
}

fn index(key: u32) -> Option<usize> {
    Some(match key {
        0xd00..=0xd05 => key - 0xd00,
        0x806b..=0x806c => key - 0x806b + 6,
        0xcf0..=0xcf5 => key - 0xcf0 + 8,
        0x806d..=0x806e => key - 0x806d + 14,
        _ => return None,
    } as usize)
}

pub(crate) unsafe fn client_settings(s: &State, saved: &mut [u32; 16], restore: bool) {
    let settings = &mut (*(s[PLAN] as *mut Encoder)).pixels.settings;
    if restore {
        *settings = *saved;
    } else {
        *saved = *settings;
    }
}

pub(crate) unsafe fn query(s: &State, key: u32) -> Option<i32> {
    if key == 0xd34 {
        return Some(MAP_LIMIT as i32);
    }
    if (0xcb0..=0xcb9).contains(&key) && s[PLAN] != 0 {
        let maps = &(*(s[PLAN] as *const Encoder)).pixels.maps;
        return Some(maps[(key - 0xcb0) as usize].len as i32);
    }
    let i = index(key)?;
    if s[PLAN] == 0 {
        return None;
    }
    Some((*(s[PLAN] as *const Encoder)).pixels.settings[i] as i32)
}

// As the block of the guest's routines has it (`seam/block.js` GL_BOUND).
pub(crate) unsafe fn unpacking(s: &State) -> [u32; 3] {
    if s[PLAN] == 0 { return [4, 0, 0]; }
    let all = (*(s[PLAN] as *const Encoder)).pixels.settings;
    let p = &all[8..];
    let other = s[UNPACK] | p[0] | p[1] | p[3] | p[4];
    [p[5], p[2], (other != 0) as u32]
}

#[no_mangle]
pub unsafe extern "C" fn pixel_store(s: &mut State, key: u32, value: i32) {
    let Some(e) = access(s) else {
        return;
    };
    let Some(i) = index(key) else {
        fail(s, 0x500);
        return;
    };
    e.pixels.settings[i] = match i % 8 {
        0 | 1 => (value != 0) as u32,
        5 if !matches!(value, 1 | 2 | 4 | 8) => {
            fail(s, 0x501);
            return;
        }
        _ if value < 0 => {
            fail(s, 0x501);
            return;
        }
        _ => value as u32,
    };
}

// No padding follows the last row. Check every product before adding an
// address, even for requests whose skips are larger than the backing store.
fn layout(e: &Encoder, pack: bool, w: u32, h: u32, pixel: u32) -> Option<Rows> {
    let p = &e.pixels.settings[if pack { 0 } else { 8 }..];
    let align = p[5].max(1);
    let groups = if p[2] == 0 { w } else { p[2] };
    let stride = groups.checked_mul(pixel)?.checked_add(align - 1)? & !(align - 1);
    let first = p[3]
        .checked_mul(stride)?
        .checked_add(p[4].checked_mul(pixel)?)?;
    let bytes = first
        .checked_add((h - 1).checked_mul(stride)?)?
        .checked_add(w.checked_mul(pixel)?)?;
    Some(Rows {
        first,
        stride,
        bytes,
        swap: p[0] != 0,
    })
}

// RGBA8UI and RGBA8 share four raw bytes. Only this exact integer
// transfer can use the RGBA byte path without normalization or widening.
pub(crate) fn rgba_bytes(internal: u32, format: u32, ty: u32) -> u32 {
    if (internal, format, ty) == (0x8d7c, 0x8d99, 0x1401) { 0x1908 } else { format }
}

/// The colour's format of one of whole numbers, and whether it was.
pub(crate) fn colour_of(format: u32) -> (u32, bool) {
    match format {
        0x8d94..=0x8d96 => (0x1903 + (format - 0x8d94), true),
        0x8228 => (0x8227, true),
        0x8d98 => (0x1907, true),
        0x8d99 => (0x1908, true),
        0x8d9a => (0x80e0, true),
        0x8d9b => (0x80e1, true),
        _ => (format, false),
    }
}

pub(crate) fn components(format: u32) -> Option<&'static [usize]> {
    Some(match format {
        0x1908 => &[0, 1, 2, 3],
        0x80e1 => &[2, 1, 0, 3],
        0x1907 => &[0, 1, 2],
        0x80e0 => &[2, 1, 0],
        0x1903 | 0x1909 => &[0],
        0x8227 => &[0, 1],
        0x190a => &[0, 3],
        0x1904 => &[1],
        0x1905 => &[2],
        0x1906 => &[3],
        _ => return None,
    })
}

fn scalar_width(ty: u32) -> Option<u32> {
    match ty {
        0x1400 | 0x1401 => Some(1),
        0x1402 | 0x1403 => Some(2),
        0x1404..=0x1406 => Some(4),
        _ => None,
    }
}

// Texture transfers additionally accept half floats. The legacy scalar
// table still determines which framebuffer reads can be measured.
pub(crate) fn texture_width(ty: u32) -> Option<u32> {
    if ty == 0x140b { Some(2) } else { scalar_width(ty) }
}

fn valid(e: &Encoder, id: usize, start: u32, len: u32, alignment: u32) -> bool {
    !named::own(id)
        && start % alignment == 0
        && start
            .checked_add(len)
            .is_some_and(|end| end <= e.logical[id])
        && !mapped::barred(&e.stores[id], mapped::PIXELS)
}

pub(crate) fn texel_layout(fmt: u32, ty: u32) -> Result<(u32, u32), u32> {
    let count = if fmt == 0x8049 {
        1
    } else {
        components(fmt).ok_or(0x500u32)?.len() as u32
    };
    let (pixel, unit) = if let Some(size) = texture_width(ty) {
        (size * count, size)
    } else if let Some((size, parts)) = clear_buffer::fields(ty) {
        if parts.len() as u32 != count || fmt == 0x80e0 {
            return Err(0x502);
        }
        (size as u32, size as u32)
    } else {
        return Err(0x500);
    };
    Ok((pixel, unit))
}

/// The error of a format and a type: of either that is none, and of a packed type with other parts.
pub(crate) fn texel_error(fmt: u32, ty: u32) -> Result<(), u32> {
    // A depth's words are of no colour.
    if matches!(ty, 0x84fa | 0x8dad) { return Err(0x502); }
    texel_layout(colour_of(fmt).0, ty).map(|_| ())
}

// `texel_layout` of a depth's, which no colour is read from.
fn depth_texel(fmt: u32, ty: u32) -> Option<(u32, u32)> {
    match (fmt, ty) {
        (0x84f9, 0x84fa) => Some((4, 4)),
        (0x84f9, 0x8dad) => Some((8, 4)),
        (0x1902, _) => texture_width(ty).map(|size| (size, size)),
        _ => None,
    }
}

/// A texel's bytes and its parts', a depth's or a colour's.
pub(crate) fn given_texel(fmt: u32, ty: u32) -> Result<(u32, u32), u32> {
    depth_texel(fmt, ty).map_or_else(|| texel_layout(colour_of(fmt).0, ty), Ok)
}

#[no_mangle]
pub extern "C" fn clear_pixel_size(fmt: u32, ty: u32) -> u32 {
    texel_layout(fmt, ty).map_or(0, |(size, _)| size)
}

pub(crate) unsafe fn unpack(
    s: &mut State,
    w: u32,
    h: u32,
    fmt: u32,
    ty: u32,
    offset: u32,
    compressed: Option<u32>,
    line: bool,
) -> Result<(u32, Rows), u32> {
    let e = &*(s[PLAN] as *const Encoder);
    let (rows, align) = if let Some(bytes) = compressed {
        (
            Rows {
                first: 0,
                stride: 0,
                bytes,
                swap: false,
            },
            1,
        )
    } else {
        let (pixel, unit) = depth_texel(fmt, ty)
            .map_or_else(|| texel_layout(colour_of(fmt).0, ty), Ok)?;
        let mut rows = layout(e, false, w, h, pixel).ok_or(0x502u32)?;
        // JS readNewLayout applies UNPACK_SKIP_IMAGES even to a 2D
        // image for half, packed float and RG. Include it in PBO bounds.
        let skip = e.pixels.settings[14];
        if (matches!(ty, 0x140b | 0x8c3b | 0x8c3e) || fmt == 0x8227) && skip != 0 {
            let height = e.pixels.settings[15];
            let prefix = rows.stride.checked_mul(if height == 0 { h } else { height })
                .and_then(|bytes| bytes.checked_mul(skip)).ok_or(0x502u32)?;
            rows.bytes = rows.bytes.checked_add(prefix).ok_or(0x502u32)?;
            rows.first += prefix;
        }
        (rows, unit)
    };
    resolve_upload(s, offset, rows, align, line)
}

// Validate the entire box before allocating or modifying any layer.
pub(crate) unsafe fn volume_upload(
    s: &mut State, w: u32, h: u32, d: u32, flat: bool, fmt: u32, ty: u32, offset: u32,
) -> Result<(u32, Rows, u32), u32> {
    let (pixel, align) = given_texel(fmt, ty)?;
    if offset != 0 && s[framebuffer::IMAGE_HERE] != 0 {
        // A list's, kept with no room between its rows.
        let stride = w * pixel;
        let lines = if flat { d } else { h };
        let rows = Rows { stride, bytes: stride * lines, swap: s[framebuffer::IMAGE_HERE] == 2, ..Rows::default() };
        return Ok((offset, rows, if flat { stride } else { stride * h }));
    }
    if offset == 0 || w == 0 || h == 0 || d == 0 {
        return Ok((0, Rows::default(), 0));
    }
    let e = &*(s[PLAN] as *const Encoder);
    if flat {
        // Layers that are the rows of one image, which has no images to skip.
        let rows = layout(e, false, w, d, pixel).ok_or(0x502u32)?;
        let (source, rows) = resolve_upload(s, offset, rows, align, true)?;
        return Ok((source, rows, rows.stride));
    }
    let rows = layout(e, false, w, h, pixel).ok_or(0x502u32)?;
    let height = e.pixels.settings[15];
    let skip = e.pixels.settings[14];
    let stride = rows.stride.checked_mul(if height == 0 { h } else { height }).ok_or(0x502u32)?;
    let mut span = rows;
    span.bytes = stride.checked_mul(skip + d - 1)
        .and_then(|n| rows.bytes.checked_add(n)).ok_or(0x502u32)?;
    span.first += stride * skip;
    let (source, _) = resolve_upload(s, offset, span, align, true)?;
    Ok((source, rows, stride))
}

impl Rows {
    /// What a row of so many texels takes, with no room after it.
    pub(crate) fn bytes_of(&self, w: u32, format: u32, ty: u32) -> u32 {
        given_texel(format, ty).map_or(0, |(pixel, _)| pixel * w)
    }
}

unsafe fn resolve_upload(s: &mut State, offset: u32, rows: Rows, align: u32, line: bool)
    -> Result<(u32, Rows), u32> {
    let e = &*(s[PLAN] as *const Encoder);
    let id = s[UNPACK] as usize;
    if id == 0 {
        if offset == 0 {
            return Ok((0, rows));
        }
        offset.checked_add(rows.bytes - 1).ok_or(0x502u32)?;
        return Ok((offset + rows.first, rows));
    }
    // JS readPixels checks for a null pointer before resolving the PBO.
    // imageRows refuses a truncated span without raising a GL error.
    if line && (offset == 0 || (!named::own(id) && rows.bytes > e.logical[id].saturating_sub(offset))) {
        return Ok((0, rows));
    }
    if !valid(e, id, offset, rows.bytes, align) {
        return Err(0x502);
    }
    if e.stores[id].map != 0 {
        mapped::refresh(s, id);
    }
    let ptr = read_current(s, id, offset, rows.bytes);
    if ptr == 0 {
        return Err(0x505);
    }
    Ok((ptr + rows.first, rows))
}

pub(crate) unsafe fn word(p: *const u8, size: usize, swap: bool) -> u32 {
    match size {
        1 => *p as u32,
        2 => {
            let v = (p as *const u16).read_unaligned();
            (if swap { v.swap_bytes() } else { v }) as u32
        }
        _ => {
            let v = (p as *const u32).read_unaligned();
            if swap {
                v.swap_bytes()
            } else {
                v
            }
        }
    }
}

fn byte(v: u32, ty: u32) -> u8 {
    match ty {
        0x1401 => v as u8,
        0x1400 => (2 * (v as i8 as i32) + 1).max(0) as u8,
        _ => (scalar(v, ty) * 255. + 0.5) as u8,
    }
}

// A component as a number, by its type (OpenGL 2.1, table 2.9).
fn scalar(v: u32, ty: u32) -> f64 {
    match ty {
        0x1400 => (2. * (v as i8 as f64) + 1.) / 255.,
        0x1401 => v as f64 / 255.,
        0x1402 => (2. * (v as i16 as f64) + 1.) / 65535.,
        0x1403 => v as f64 / 65535.,
        0x1404 => (2. * (v as i32 as f64) + 1.) / 4294967295.,
        0x1405 => v as f64 / 4294967295.,
        0x140b => clear_buffer::scalar(v, ty, false),
        _ => f32::from_bits(v) as f64,
    }
}

// A depth's texels as numbers from nought to one, or its stencils, a byte each.
#[no_mangle]
pub unsafe extern "C" fn unpack_depth(
    src: *const u8, dst: *mut f32, w: usize, h: usize, internal: u32, ty: u32, pitch: usize,
    swap: bool, stencils: bool,
) {
    let size = texture_width(ty).unwrap_or(0) as usize;
    for y in 0..h {
        for x in 0..w {
            let at = y * w + x;
            let row = src.add(y * pitch);
            let depth = match ty {
                _ if stencils => {
                    let at_word = if ty == 0x84fa { x * 4 } else { x * 8 + 4 };
                    *(dst as *mut u8).add(at) = word(row.add(at_word), 4, swap) as u8;
                    continue;
                }
                0x84fa => (word(row.add(x * 4), 4, swap) >> 8) as f64 / 16777215.,
                0x8dad => f32::from_bits(word(row.add(x * 8), 4, swap)) as f64,
                _ => scalar(word(row.add(x * size), size, swap), ty),
            };
            // `max` takes nought of what is no number.
            let depth = depth.max(0.).min(1.);
            *dst.add(at) = if internal == 0x81a5 {
                ((depth * 65535. + 0.5) as u32) as f64 / 65535.
            } else {
                depth
            } as f32;
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn unpack_colour(
    src: *const u8,
    dst: *mut u32,
    w: usize,
    h: usize,
    format: u32,
    internal: u32,
    ty: u32,
    pitch: usize,
    swap: bool,
    colour: *const Colour,
) {
    let tables = colour.as_ref().map(|c| &c.0);
    let slots = components(format).unwrap_or(&[0]);
    let size = texture_width(ty).unwrap_or(0) as usize;
    let packed = clear_buffer::fields(ty);
    for y in 0..h {
        let mut p = src.add(y * pitch);
        for x in 0..w {
            let mut c = [0, 0, 0, 255];
            if let Some((bytes, fields)) = packed {
                let v = word(p, bytes, swap);
                for (i, &(shift, bits)) in fields.iter().enumerate() {
                    let mask = (1 << bits) - 1;
                    let field = (v >> shift) & mask;
                    c[slots[i]] = if matches!(ty, 0x8c3b | 0x8c3e) {
                        (clear_buffer::packed_float(v, ty, field, bits) * 255. + 0.5) as u8
                    } else {
                        ((field * 255 + mask / 2) / mask) as u8
                    };
                }
                p = p.add(bytes);
            } else {
                for &k in slots {
                    c[k] = byte(word(p, size, swap), ty);
                    p = p.add(size);
                }
            }
            if matches!(format, 0x1909 | 0x190a | 0x8049) {
                c[1] = c[0];
                c[2] = c[0];
                if format == 0x8049 {
                    c[3] = c[0];
                }
            }
            if let Some(tables) = &tables {
                for k in 0..4 {
                    c[k] = tables[k][c[k] as usize];
                }
            }
            match internal {
                0x8229 => c = [c[0], 0, 0, 255],
                0x822b => c = [c[0], c[1], 0, 255],
                0x8051 | 0x1907 | 0x83f0 | 3 => c[3] = 255,
                0x8049..=0x804d => c = [c[0]; 4],
                0x1909 | 0x803f..=0x8042 | 1 => c = [c[0], c[0], c[0], 255],
                0x190a | 0x8043..=0x8048 | 2 => c = [c[0], c[0], c[0], c[3]],
                0x1906 | 0x803b..=0x803e => c = [0, 0, 0, c[3]],
                _ => (),
            }
            dst.add(y * w + x).write(u32::from_le_bytes(c));
        }
    }
}

// Keep the selected transfer across the asynchronous device read. Integer
// clients receive the stored component, normalized clients a fraction of 255.
#[derive(Clone, Copy, Default)]
struct ReadLayout {
    packed: Option<Packed>,
    integer: bool,
    legacy: bool,
    flat: bool, // layers that are one image's rows
    grey: u32, // the base format, where that is one whose grey is read as red alone
}

impl ReadLayout {
    fn texture(
        internal: u32, legacy_read: bool, format: u32, ty: u32,
    ) -> Result<(u32, Self), u32> {
        let sized = SIZED_LEVELS.binary_search_by_key(&internal, |row| row[0] as u32).ok();
        // Only the old packImage path ignores byte swapping and image skips.
        // Unsized RG and HALF_FLOAT go through transferState(true) in JS.
        let legacy = legacy_read && sized.is_none() && format != 0x8227
            && matches!(ty, 0x1400..=0x1406 | 0x8032..=0x8036 | 0x8363..=0x8368);
        let colour = match format {
            0x8d94..=0x8d96 => 0x1903 + (format - 0x8d94),
            0x8228 => 0x8227,
            0x8d98 => 0x1907,
            0x8d99 => 0x1908,
            0x8d9a => 0x80e0,
            0x8d9b => 0x80e1,
            0x1901 | 0x1902 | 0x84f9 => return Err(0x502),
            _ => format,
        };
        let slots = components(colour).ok_or(0x500u32)?;
        let packed = if texture_width(ty).is_some() {
            None
        } else {
            // Depth/stencil words cannot read a colour level.
            if matches!(ty, 0x84fa | 0x8dad) {
                return Err(0x502);
            }
            let (bytes, fields) = clear_buffer::fields(ty).ok_or(0x500u32)?;
            if colour == 0x80e0 || slots.len() != fields.len() {
                return Err(0x502);
            }
            Some(Packed { bytes: bytes as u32, fields })
        };
        let integer = format != colour;
        let stored_integer = sized.is_some_and(|i| matches!(SIZED_LEVELS[i][8], 0x1404 | 0x1405));
        if integer != stored_integer {
            return Err(0x502);
        }
        if integer && matches!(ty, 0x1406 | 0x140b | 0x8c3b | 0x8c3e) {
            return Err(0x502);
        }
        let grey = match internal {
            1 | 2 | 0x1909 | 0x190a | 0x803f..=0x8048 | 0x8c44..=0x8c47 => 0x1909,
            0x8049..=0x804d => 0x8049,
            _ => 0,
        };
        Ok((colour, Self { packed, integer, legacy, flat: false, grey }))
    }

    // What a channel of a texture's is read as whatever it holds (4.6 compatibility, table 8.23).
    fn fixed(self, channel: usize) -> Option<bool> {
        match (self.grey, channel) {
            (0, _) | (_, 0) | (0x1909, 3) => None,
            (_, channel) => Some(channel == 3),
        }
    }

    unsafe fn texel(self, from: *const u8, x: usize, kept: u32, opaque: bool) -> [f64; 4] {
        let c = texels::fetch(from, x, kept);
        core::array::from_fn(|k| match self.fixed(k) {
            Some(one) => one as u32 as f64,
            None => if opaque && k == 3 { 1. } else { c[k] },
        })
    }

    unsafe fn byte(self, from: *const u8, x: usize, channel: usize, opaque: bool) -> u8 {
        match self.fixed(channel) {
            Some(one) => if one { 255 } else { 0 },
            None => if opaque && channel == 3 { 255 } else { *from.add(4 * x + channel) },
        }
    }
}

#[derive(Clone, Copy)]
struct Packed {
    bytes: u32,
    fields: &'static [(u32, u32)],
}

impl Packed {
    // The same of channels that are not eight bits.
    fn word_fine(
        self, ty: u32, rgba: [f64; 4], slots: &[usize], integer: bool, swap: bool,
    ) -> u32 {
        let mut word = 0;
        if ty == 0x8c3e {
            word = texels::shared_exponent(rgba);
        } else {
            for (&channel, &(low, bits)) in slots.iter().zip(self.fields) {
                let most = ((1u64 << bits) - 1) as f64;
                word |= if ty == 0x8c3b { texels::small_float(rgba[channel], bits) }
                    else if integer { rgba[channel].clamp(0., most) as u32 }
                    else { (rgba[channel].clamp(0., 1.) * most + 0.5) as u32 } << low;
            }
        }
        if swap { word.swap_bytes() >> (32 - 8 * self.bytes) } else { word }
    }
    fn word(self, ty: u32, rgba: [u8; 4], slots: &[usize], integer: bool) -> u32 {
        // For a nonzero byte c, c/255 is normal even in an unsigned
        // 10-bit float. Its unbiased exponent is -shift(c). Division
        // by 255 cannot tie, so integer rounding is exact.
        let shift = |c: u32| if c == 255 { 0 } else { 8 - c.ilog2() };
        let mut word = 0;
        let mut shared = 0;
        if ty == 0x8c3e {
            let largest = rgba[0].max(rgba[1]).max(rgba[2]);
            if largest == 0 {
                return 0;
            }
            shared = shift(largest as u32);
            word = (16 - shared) << 27;
        }
        for (&channel, &(low, bits)) in slots.iter().zip(self.fields) {
            let c = rgba[channel] as u32;
            let max = (1 << bits) - 1;
            let field = match ty {
                0x8c3b if c == 0 => 0,
                0x8c3b => {
                    let n = shift(c);
                    let mantissa = bits - 5;
                    ((14 - n) << mantissa) + (((c << (n + mantissa)) + 127) / 255)
                }
                0x8c3e => ((c << (shared + 8)) + 127) / 255,
                _ if integer => c.min(max),
                _ => (c * max + 127) / 255,
            };
            word |= field << low;
        }
        word
    }
}

// texture.js rowLayout measures more types than glReadPixels can write.
// In particular, glReadnPixels checks a matching packed word against the
// caller's limit before glReadPixels rejects that type.
fn measured_pixel(format: u32, ty: u32) -> Option<u32> {
    let count = match format {
        0x1902 | 0x8049 => 1,
        0x8227 => return None,
        _ => components(format)?.len(),
    };
    if let Some(unit) = scalar_width(ty) {
        return Some(unit * count as u32);
    }
    // The legacy table omits reversed 2/3/3 and packed floating point.
    if !matches!(ty, 0x8032..=0x8036 | 0x8363..=0x8368) {
        return None;
    }
    let (bytes, fields) = clear_buffer::fields(ty)?;
    (fields.len() == count).then_some(bytes as u32)
}

fn exceeds_limit(e: &Encoder, w: u32, h: u32, format: u32, ty: u32, size: u32) -> bool {
    if (size as i32) < 0 {
        return true;
    }
    let Some(pixel) = measured_pixel(format, ty) else {
        return false;
    };
    // A single unskipped row never uses the stride, even if ROW_LENGTH
    // would overflow a 32-bit address.
    let pack = &e.pixels.settings;
    if h == 1 && pack[3] == 0 {
        return pack[4] + w > size / pixel;
    }
    layout(e, true, w, h, pixel).is_none_or(|rows| rows.bytes > size)
}

pub(crate) unsafe fn read(s: &mut State, p: &[u32]) -> bool {
    prepare(s, p, None, 1, ReadLayout::default(), Colour::capture(s, 0x1908))
}

// The same transfer owns the in-flight map and the original pack state for
// drawable and texture reads. A nonzero source uses texture row order.
unsafe fn prepare(
    s: &mut State,
    p: &[u32],
    image: Option<(u32, u32, u32)>,
    layers: u32,
    transfer: ReadLayout,
    colour: Option<Colour>,
) -> bool {
    if s[PLAN] == 0 {
        return false;
    }
    let (x, y, w, h, format, ty) = (
        p[0] as i32 as i64,
        p[1] as i32 as i64,
        p[2],
        p[3],
        p[4],
        p[5],
    );
    if (w as i32) < 0 || (h as i32) < 0 {
        return fail(s, 0x501);
    }
    let e = &*(s[PLAN] as *const Encoder);
    let readable = matches!(ty, 0x1401 | 0x1403 | 0x1405 | 0x1406)
        || (image.is_some() && texture_width(ty).is_some());
    // Writable colour reads check the limit against their actual rows below.
    // Mode 2 is the direct guest's unbounded glReadPixels.
    if image.is_none() && (!readable || components(format).is_none())
        && w != 0 && h != 0 && p.get(8) != Some(&2)
        && p.get(7).is_some_and(|&size| exceeds_limit(e, w, h, format, ty, size))
    {
        return fail(s, 0x502);
    }
    if format == 0x1900 {
        return fail(s, 0x502);
    }
    let bits = |s: &State, key| image.is_some() || unsafe { framebuffer::query(s, key) } != 0;
    if matches!(format, 0x1901 | 0x84f9) {
        if !bits(s, 0xd57) { return fail(s, 0x502); }
        // Right, and not done: no error of the program's.
        glsl::lose("a stencil is not read back");
        return true;
    }
    // A depth is read as the one number it is.
    let deep = format == 0x1902;
    if deep && !bits(s, 0xd56) {
        return fail(s, 0x502);
    }
    let format = if deep { 0x1903 } else { format };
    let Some(slots) = components(format) else {
        return fail(s, 0x500);
    };
    if !readable && transfer.packed.is_none() {
        return fail(s, 0x500);
    }
    if w == 0 || h == 0 {
        return true;
    }
    if e.pixels.pending.width != 0 {
        return fail(s, 0x502);
    }
    let (unit, pixel) = if let Some(pack) = transfer.packed {
        (pack.bytes, pack.bytes)
    } else {
        let unit = texture_width(ty).unwrap();
        (unit, unit * slots.len() as u32)
    };
    let Some(mut rows) = layout(e, true, w, h, pixel) else {
        return fail(s, 0x502);
    };
    let mut image_stride = 0;
    if transfer.legacy {
        rows.swap = false;
    }
    // Even a single named 2D layer must count PACK_SKIP_IMAGES against
    // bufSize, before any GPU work or writes into the guest.
    if layers > 1 || (image.is_some() && !transfer.legacy && !transfer.flat && e.pixels.settings[6] != 0) {
        let (height, skip) = if transfer.flat { (1, 0) } else { (e.pixels.settings[7], e.pixels.settings[6]) };
        let Some(stride) = rows
            .stride
            .checked_mul(if height == 0 { h } else { height })
        else {
            return fail(s, 0x502);
        };
        let Some(bytes) = stride
            .checked_mul(skip + layers - 1)
            .and_then(|n| rows.bytes.checked_add(n))
        else {
            return fail(s, 0x502);
        };
        rows.first += stride * skip;
        rows.bytes = bytes;
        image_stride = stride;
    }
    if let Some(&size) = p.get(7) {
        if (size as i32) < 0 || size < rows.bytes {
            return fail(s, 0x502);
        }
    }
    let id = s[PACK] as usize;
    let offset = p.get(6).copied().unwrap_or(0);
    if id != 0 && !valid(e, id, offset, rows.bytes, unit) {
        return fail(s, 0x502);
    }
    let guest = id == 0 && matches!(p.get(8), Some(1 | 2));
    if guest && (offset == 0 || offset.checked_add(rows.bytes - 1).is_none()) {
        if offset == 0 {
            return true;
        }
        return fail(s, 0x502);
    }
    let window = |s: &mut State| if deep { framebuffer::depth_source(s) } else { framebuffer::source(s) };
    let Some((width, height, mut src)) = image.or_else(|| window(s)) else {
        return true;
    };
    let x0 = x.clamp(0, width as i64);
    let y0 = y.clamp(0, height as i64);
    let x1 = (x + w as i64).clamp(0, width as i64);
    let y1 = (y + h as i64).clamp(0, height as i64);
    let (cols, lines) = ((x1 - x0) as u32, (y1 - y0) as u32);
    let (left, bottom) = (
        (x0 - x).clamp(0, w as i64) as u32,
        (y0 - y).clamp(0, h as i64) as u32,
    );
    let kept = if deep { encoder::NUMBERS } else { framebuffer::kept_in(s, src) };
    let kept = if texels::four_bytes(kept) { 0 } else { kept };
    let Some(pitch) = cols
        .checked_mul(texels::bytes(kept))
        .and_then(|v| v.checked_add(255))
        .map(|v| v & !255)
    else {
        return fail(s, 0x505);
    };
    let Some(raw) = pitch.checked_mul(lines).and_then(|n| n.checked_mul(layers)) else {
        return fail(s, 0x505);
    };
    let result = if id == 0 { rows.bytes } else { 0 };
    if raw.checked_add(result).is_none_or(|sum| sum > 0x7fff_fffc) {
        return fail(s, 0x505);
    }
    drain(s);
    let (mut across, mut down) = (x0 as u32, y0 as u32);
    if deep && cols * lines != 0 {
        // WebGPU gives no bytes of a depth: it is drawn into an image of numbers, which are read.
        encoder::numbers_of_depth(s, src, [width, height], [across, down, cols, lines]);
        (src, across, down) = (encoder::GIVEN, 0, 0);
    }
    (*(s[PLAN] as *mut Encoder)).pixels.pending = Read {
        id,
        offset,
        origin: s[FAR],
        guest,
        offscreen: src != 0,
        format,
        ty,
        rows,
        width: w,
        height: h,
        left,
        bottom,
        cols,
        lines,
        pitch,
        raw,
        layers,
        image_stride,
        blocks: false,
        layout: transfer,
        colour,
        opaque: framebuffer::opaque(s, src),
        kept,
    };
    emit(
        12,
        [
            across,
            if src == 0 { height - y1 as u32 } else { down },
            cols,
            lines,
            pitch,
            raw,
            result,
            guest as u32,
        ]
        .as_ptr(),
        8,
        src,
    );
    if src == encoder::GIVEN { emit(50, core::ptr::null(), src, 0); }
    s[BATCH] = 0;
    true
}

#[no_mangle]
pub unsafe extern "C" fn cancel_pixels(e: &mut Encoder) {
    let read = core::mem::take(&mut e.pixels.pending);
    e.leave(read.id);
}

#[no_mangle]
pub unsafe extern "C" fn finish_pixels(s: &mut State, src: *const u8, available: u32) -> bool {
    let plan = s[PLAN] as *mut Encoder;
    let r = core::mem::take(&mut (*plan).pixels.pending);
    if r.width == 0 || available < r.raw {
        return false;
    }
    let (step, slots, row_bytes) = if r.blocks {
        (1, &[][..], r.rows.stride)
    } else if let Some(pack) = r.layout.packed {
        (pack.bytes, components(r.format).unwrap(), r.width * pack.bytes)
    } else {
        let step = texture_width(r.ty).unwrap();
        let slots = components(r.format).unwrap();
        (step, slots, r.width * slots.len() as u32 * step)
    };
    let dst = if r.id == 0 {
        if available - r.raw < r.rows.bytes {
            return false;
        }
        let out = src.add(r.raw as usize) as *mut u8;
        core::ptr::write_bytes(out, 0, r.rows.bytes as usize);
        out
    } else {
        if !valid(&*plan, r.id, r.offset, r.rows.bytes, step) {
            fail(s, 0x502);
            return false;
        }
        mapped::refresh(s, r.id);
        before_update(s, r.id);
        let end = (r.offset + r.rows.bytes + 3) & !3;
        let Some(at) = materialize(&mut *plan, r.id, end, u32::MAX) else {
            fail(s, 0x505);
            return false;
        };
        (at + r.offset) as *mut u8
    };
    // The maps are of eight bits alone.
    let tables = r.colour.as_ref().filter(|_| r.kept == 0).map(|c| &c.0);
    for layer in 0..r.layers {
        for row in 0..r.height {
            let start = r.rows.first + layer * r.image_stride + row * r.rows.stride;
            let to = dst.add(start as usize);
            if r.blocks {
                if r.raw == 0 {
                    core::ptr::write_bytes(to, 0, row_bytes as usize);
                } else {
                    let from = src.add(((layer * r.height + row) * r.pitch) as usize);
                    core::ptr::copy_nonoverlapping(from, to, row_bytes as usize);
                }
                continue;
            }
            if let Some(pack) = r.layout.packed {
                // Texture levels are in bounds and already in row order.
                let from = src.add(((layer * r.height + row) * r.pitch) as usize);
                for x in 0..r.width as usize {
                    if r.kept != 0 {
                        let rgba = r.layout.texel(from, x, r.kept, r.opaque);
                        let word = pack.word_fine(r.ty, rgba, slots, r.layout.integer, r.rows.swap);
                        core::ptr::copy_nonoverlapping(
                            word.to_le_bytes().as_ptr(), to.add(x * step as usize), step as usize);
                        continue;
                    }
                    let rgba = core::array::from_fn(|channel| {
                        let byte = r.layout.byte(from, x, channel, r.opaque);
                        tables.map_or(byte, |t| t[channel][byte as usize])
                    });
                    let mut word = pack.word(r.ty, rgba, slots, r.layout.integer);
                    if r.rows.swap {
                        word = word.swap_bytes() >> (32 - 8 * step);
                    }
                    core::ptr::copy_nonoverlapping(
                        word.to_le_bytes().as_ptr(), to.add(x * step as usize), step as usize,
                    );
                }
                continue;
            }
            let active = row >= r.bottom && row - r.bottom < r.lines;
            if tables.is_none() && (!active || r.cols != r.width) {
                core::ptr::write_bytes(to, 0, row_bytes as usize);
            }
            if tables.is_some() || (active && r.cols != 0) {
                let from = if active {
                    let y = row - r.bottom;
                    let y = if r.offscreen { y } else { r.lines - 1 - y };
                    src.add(((layer * r.lines + y) * r.pitch) as usize)
                } else {
                    src
                };
                // Clipped pixels start at zero and still take the bias.
                let (first, count) = if tables.is_some() { (0, r.width) } else { (r.left, r.cols) };
                let mut out = to.add((first * step * slots.len() as u32) as usize);
                if tables.is_none() && r.format == 0x1908 && r.ty == 0x1401 && r.kept == 0 && !r.opaque
                    && r.layout.grey == 0
                {
                    core::ptr::copy_nonoverlapping(from, out, r.cols as usize * 4);
                } else {
                    for col in first..first + count {
                        let x = col.wrapping_sub(r.left);
                        if r.kept != 0 {
                            let inside = active && x < r.cols;
                            let rgba = if inside { r.layout.texel(from, x as usize, r.kept, r.opaque) }
                                else { [0.; 4] };
                            for &channel in slots {
                                let v = texels::as_type(rgba[channel], r.ty, r.layout.integer);
                                let v = if r.rows.swap { v.swap_bytes() >> (32 - 8 * step) } else { v };
                                core::ptr::copy_nonoverlapping(v.to_le_bytes().as_ptr(), out, step as usize);
                                out = out.add(step as usize);
                            }
                            continue;
                        }
                        for &channel in slots {
                            let byte = if active && x < r.cols {
                                r.layout.byte(from, x as usize, channel, r.opaque)
                            } else {
                                0
                            };
                            let c = tables.as_ref().map_or(byte, |t| t[channel][byte as usize]) as u32;
                            let v = match r.ty {
                                0x1400 if r.layout.integer => c.min(127),
                                _ if r.layout.integer => c,
                                // For c in 0..=255, round(c * (2^(n-1)-1) / 255)
                                // equals the unsigned n-bit expansion shifted right one bit.
                                0x1400 => c >> 1,
                                0x1401 => c,
                                0x1402 => (c * 257) >> 1,
                                0x1403 => c * 257,
                                0x1404 => (c * 0x01010101) >> 1,
                                0x1405 => c * 0x01010101,
                                0x140b => clear_buffer::half(c as f32 / 255.),
                                _ => (c as f32 / 255.).to_bits(),
                            };
                            let value = if r.rows.swap {
                                v.swap_bytes() >> (32 - 8 * step)
                            } else {
                                v
                            };
                            core::ptr::copy_nonoverlapping(
                                value.to_le_bytes().as_ptr(),
                                out,
                                step as usize,
                            );
                            out = out.add(step as usize);
                        }
                    }
                }
            }
            if r.id != 0 && row_bytes != r.rows.stride {
                mapped::mirror_write(
                    &(&*plan).stores[r.id],
                    r.offset + start,
                    r.offset + start + row_bytes,
                );
            }
        }
    }
    if r.guest {
        write_guest(r.origin, r.offset, r.rows.bytes, dst as u32);
    }
    if r.id != 0 {
        let first = r.offset + r.rows.first;
        let end = r.offset + r.rows.bytes;
        if row_bytes == r.rows.stride {
            mapped::mirror_write(&(&*plan).stores[r.id], first, end);
        }
        dirty(&mut *plan, r.id as u32, first & !3, (end + 3) & !3);
    }
    true
}

// Bitmap transfers count pixels in bits. Preserve both ends of a partial
// byte, even when adjacent rows overlap. The pack size includes all skips.
fn bitmap(p: &[u32]) -> Option<Rows> {
    let align = p[5].max(1);
    let groups = if p[2] == 0 { 32 } else { p[2] };
    let stride = (groups.div_ceil(8) + align - 1) & !(align - 1);
    let first = p[3].checked_mul(stride)?.checked_add(p[4] / 8)?;
    let bytes = first
        .checked_add(stride.checked_mul(31)?)?
        .checked_add(4 + u32::from(p[4] & 7 != 0))?;
    Some(Rows {
        first,
        stride,
        bytes,
        swap: false,
    })
}
fn set_row(s: &mut State, y: usize, bits: u32) {
    let dst = polygon::PATTERN + 2 * y;
    s[dst] = ((bits & 65535) as f32).to_bits();
    s[dst + 1] = ((bits >> 16) as f32).to_bits();
}

#[no_mangle]
pub unsafe extern "C" fn stipple_words(s: &mut State, words: *const u32) {
    if listed::keep(s, Listed::Stipple, &[], words.cast(), 128) { return; }
    if access(s).is_some() {
        for y in 0..32 {
            set_row(s, y, *words.add(y));
        }
    }
}
#[no_mangle]
pub unsafe extern "C" fn stipple(s: &mut State, address: u32, pack: bool, size: u32) {
    let id = s[if pack { PACK } else { UNPACK }] as usize;
    let Some(e) = access(s) else {
        return;
    };
    let p = &e.pixels.settings[if pack { 0 } else { 8 }..];
    let lsb = p[1] != 0;
    let skip = p[4] & 7;
    let Some(rows) = bitmap(p) else {
        fail(s, 0x502);
        return;
    };
    if (pack && rows.bytes > size)
        || address.checked_add(rows.bytes - 1).is_none()
        || (id != 0 && !valid(e, id, address, rows.bytes, 1))
    {
        fail(s, 0x502);
        return;
    }
    let base = if id == 0 {
        if address == 0 {
            return;
        }
        address
    } else {
        mapped::refresh(s, id);
        if pack {
            before_update(s, id);
        }
        let ptr = read_current(s, id, address, rows.bytes);
        if ptr == 0 {
            return;
        }
        ptr
    };
    let mut tmp = [0u8; 128];
    let scratch = tmp.as_mut_ptr() as u32;
    let width = if skip == 0 { 4 } else { 5 };
    let tight = id == 0 && width == 4 && rows.stride == 4;
    let first = base + rows.first;
    if tight && !pack {
        read_guest(s[FAR], first, 128, scratch);
    }
    let mut pattern = [0; 32];
    for y in 0..32 {
        let start = rows.first + y as u32 * rows.stride;
        let at = base + start;
        let bytes = if id != 0 {
            at as *mut u8
        } else if tight {
            tmp.as_mut_ptr().add(4 * y)
        } else {
            if !pack || skip != 0 {
                read_guest(s[FAR], at, width, scratch);
            }
            tmp.as_mut_ptr()
        };
        let src = polygon::PATTERN + 2 * y;
        let mut bits = if pack {
            f32::from_bits(s[src]) as u32 | ((f32::from_bits(s[src + 1]) as u32) << 16)
        } else {
            0
        };
        for x in 0..32 {
            let bit = skip + x;
            let byte = &mut *bytes.add((bit / 8) as usize);
            let mask = if lsb {
                1 << (bit & 7)
            } else {
                128 >> (bit & 7)
            };
            if pack {
                *byte = (*byte & !mask) | if bits & (1 << x) != 0 { mask } else { 0 };
            } else if *byte & mask != 0 {
                bits |= 1 << x;
            }
        }
        if !pack {
            pattern[y] = bits;
        } else if id != 0 {
            let e = &*(s[PLAN] as *const Encoder);
            mapped::mirror_write(&e.stores[id], address + start, address + start + width);
        } else if !tight {
            write_guest(s[FAR], at, width, scratch);
        }
    }
    if pack && tight {
        write_guest(s[FAR], first, 128, scratch);
    }
    if pack && id != 0 {
        dirty(
            &mut *(s[PLAN] as *mut Encoder),
            id as u32,
            (address + rows.first) & !3,
            (address + rows.bytes + 3) & !3,
        );
    }
    if !pack { stipple_words(s, pattern.as_ptr()); }
}

// Bound face (0), named level (1), or named box (2). The copy extent
// is in physical texels, but both buffer pitches count rows of blocks.
#[no_mangle]
pub unsafe extern "C" fn read_blocks(
    s: &mut State, kind: u32, object: u32, level: u32, limit: i32, offset: u32,
    x: u32, y: u32, z: u32, width: u32, height: u32, depth: u32,
) {
    if !texture::checked(s) {
        return;
    }
    let (id, first, layers) = if kind == 0 {
        let unit = unit_at(s[UNIT] as usize);
        match object {
            0x8c1a | 0x9009 => (texture::volume_id(s, object).unwrap(), 0, 1),
            0xde1 | 0x84f5 => (texture::flat(s, object).unwrap(), 0, 1),
            0x8515..=0x851a => (s[unit + 1] as usize, object - 0x8515, 1),
            _ => {
                fail(s, 0x502);
                return;
            }
        }
    } else {
        let Some(id) = texture::live(s, object) else {
            fail(s, if kind == 1 { 0x502 } else { 0x501 });
            return;
        };
        if level >= 14 {
            fail(s, 0x501);
            return;
        }
        (id, 0, if texture::cube(s, id) { 6 } else { 1 })
    };
    let array = texture::layered(s, id);
    let (cols, rows, layers, internal) = if array {
        texture::volume_level(s, id, level).into()
    } else {
        let (w, h, fmt) = encoder::image_level(s, id, first as usize, level);
        (w, h, layers, fmt)
    };
    let block = if array { texture::block_bytes(internal) } else {
        match internal { 0x83f0..=0x83f1 => 8, 0x83f2..=0x83f3 => 16, _ => 0 }
    };
    if block == 0 {
        fail(s, 0x502);
        return;
    }
    let (w, h, d) = if kind == 2 { (width, height, depth) } else { (cols, rows, layers) };
    if w > cols || h > rows || d > layers || x > cols - w || y > rows - h || z > layers - d
        || (x | y) & 3 != 0 || (w & 3 != 0 && x + w != cols) || (h & 3 != 0 && y + h != rows)
    {
        fail(s, 0x501);
        return;
    }
    let stride = w.div_ceil(4) * block;
    let lines = h.div_ceil(4);
    let Some(bytes) = (stride * lines).checked_mul(d) else { fail(s, 0x502); return; };
    let face = first + z;
    let e = &*(s[PLAN] as *const Encoder);
    let pack = s[PACK] as usize;
    if bytes > i32::MAX as u32 || limit < bytes as i32 || e.pixels.pending.width != 0
        || (pack != 0 && !valid(e, pack, offset, bytes, 1))
        || (!array && (face..face + d).any(|f|
            encoder::image_level(s, id, f as usize, level) != (cols, rows, internal)))
    {
        fail(s, 0x502);
        return;
    }
    if array {
        if bytes != 0 {
            texture::read_array_blocks(s, id, level, [x, y, z], [w, h, d], bytes, pack, offset);
        }
        return;
    }
    // A decoded allocation no longer holds the original blocks. The
    // legacy call refuses it, named reads return a zero-filled box.
    let native = encoder::image_storage(s, id) != 0;
    if !native && kind == 0 {
        fail(s, 0x502);
        return;
    }
    if bytes == 0 {
        return;
    }
    let pitch = (stride + 255) & !255;
    let raw = if native { pitch * lines * d } else { 0 };
    let result = if pack == 0 { bytes } else { 0 };
    let key = id as u32 | (1 << 19) | level << 20 | face << 24;
    drain(s);
    (*(s[PLAN] as *mut Encoder)).pixels.pending = Read {
        id: pack, offset, blocks: true, width: w, height: lines, pitch, raw,
        rows: Rows { stride, bytes, ..Rows::default() },
        layers: d, image_stride: stride * lines, ..Read::default()
    };
    emit(12, [x, y, w.next_multiple_of(4), lines * 4, pitch, raw, result, 0, lines].as_ptr(), 9, key);
    s[BATCH] = 0;
}

// kind 0/1 reads the active target (legacy/robust), 2 reads the whole
// named level and 3 a box. A cube's faces are consecutive layers.
#[no_mangle]
pub unsafe extern "C" fn read_texture(
    s: &mut State,
    kind: u32,
    object: u32,
    level: u32,
    format: u32,
    ty: u32,
    size: u32,
    x: u32,
    y: u32,
    z: u32,
    width: u32,
    height: u32,
    depth: u32,
    offset: u32,
) {
    if !texture::checked(s) {
        return;
    }
    if kind > 3 {
        fail(s, 0x502);
        return;
    }
    let (id, face, cube) = if kind < 2 {
        let unit = unit_at(s[UNIT] as usize);
        match object {
            0x806f | 0x8c18 | 0x8c1a | 0x9009 => (texture::volume_id(s, object).unwrap(), 0, false),
            0xde0 => (texture::bound_line(s), 0, false),
            0xde1 | 0x84f5 => (texture::flat(s, object).unwrap(), 0, false),
            0x8515..=0x851a => (s[unit + 1] as usize, object - 0x8515, false),
            _ => {
                fail(s, 0x500);
                return;
            }
        }
    } else {
        let Some(id) = texture::live(s, object) else {
            fail(s, if kind == 2 { 0x502 } else { 0x501 });
            return;
        };
        (id, if kind == 3 { z } else { 0 }, texture::cube(s, id))
    };
    if kind == 1 && (id == 0 || id >= texture::CUBE) {
        return;
    }
    if level >= 14 {
        fail(s, 0x501);
        return;
    }
    let volume = texture::layered(s, id);
    let [cols, rows, layers, internal] = if volume {
        texture::volume_level(s, id, level)
    } else {
        let (w, h, fmt) = encoder::image_level(s, id, if kind < 2 { face as usize } else { 0 }, level);
        [w, h, if cube { 6 } else { 1 }, fmt]
    };
    if cols == 0 {
        if kind == 0 {
            fail(s, 0x501);
        }
        return;
    }
    // Named and robust reads share getTextureSubImage's storage path.
    // Validate the client format before the box, even for an empty box.
    let legacy_read = kind == 0 && !volume;
    if texture::depth_format(internal) && (format == 0x84f9 || (format == 0x1902 && layers != 1)) {
        // Right, and not done: no error of the program's.
        glsl::lose("a depth image's stencil, or its layers together, are not read back");
        return;
    }
    let flat = texture::rows(s, id);
    let (y, z, height, depth) = if flat { (z, y, depth, height) } else { (y, z, height, depth) };
    let deep = texture::depth_format(internal);
    let (format, mut transfer) = match ReadLayout::texture(internal, legacy_read, format, ty) {
        Ok(layout) => layout,
        Err(_) if deep && format == 0x1902 && texture_width(ty).is_some() && layers == 1 =>
            (format, ReadLayout::default()),
        Err(code) => {
            fail(s, code);
            return;
        }
    };
    transfer.flat = flat;
    let (w, h, d) = if kind == 3 {
        (width, height, depth)
    } else {
        (cols, rows, layers)
    };
    if w > cols || h > rows || d > layers || x > cols - w || y > rows - h || z > layers - d {
        fail(s, 0x501);
        return;
    }
    if d == 0 || w == 0 || h == 0 {
        return;
    }
    if !deep && ((!volume && !encoder::colour_storage(s, id))
        || (volume && texture::block_bytes(internal) != 0)) {
        fail(s, 0x502);
        return;
    }
    // Bit 19 distinguishes the default 2D texture (slot zero) from the
    // window surface, which has key zero in the existing transfer command.
    let key = if volume {
        texture::volume_key(id, level) | (z << 20)
    } else {
        let (gpu, level) = texture::physical(s, id, level);
        gpu | (1 << 19) | (level << 20) | (face << 24)
    };
    prepare(
        s,
        &[x, y, w, h, format, ty, offset, size],
        Some((cols, rows, key)),
        d,
        transfer,
        // JS packs named and robust reads directly from storage.
        if legacy_read { Colour::capture(s, internal) } else { None },
    );
}

// Named clears read one tightly packed texel, independent of all pixel-store
// state and any bound unpack buffer. Send the converted color to the same
// queue-write path as texture updates, including its reusable upload storage.
#[no_mangle]
pub unsafe extern "C" fn clear_texture(
    s: &mut State,
    name: u32,
    level: u32,
    format: u32,
    ty: u32,
    data: *const u8,
    boxed: bool,
    x: u32,
    y: u32,
    z: u32,
    width: u32,
    height: u32,
    depth: u32,
) {
    if !texture::checked(s) {
        return;
    }
    let Some(id) = texture::live(s, name) else {
        fail(s, 0x502);
        return;
    };
    if level >= 14 {
        fail(s, 0x501);
        return;
    }
    let (cols, rows, internal) = encoder::image_level(s, id, 0, level);
    if cols == 0
        || !encoder::colour_storage(s, id)
        || matches!(internal,0x83f0..=0x83f3 | 0x8c4c..=0x8c4f | 0x8dbb..=0x8dbe | 0x8e8c..=0x8e8f | 0x9270..=0x9279)
    {
        fail(s, 0x502);
        return;
    }
    if let Err(code) = encoder::given_for(internal, format, ty) {
        fail(s, code);
        return;
    }
    let faces = if texture::cube(s, id) { 6 } else { 1 };
    let (w, h, d) = if boxed {
        (width, height, depth)
    } else {
        (cols, rows, faces)
    };
    if ((w | h | d) as i32) < 0 {
        fail(s, 0x501);
        return;
    }
    if w > cols || h > rows || d > faces || x > cols - w || y > rows - h || z > faces - d {
        fail(s, 0x502);
        return;
    }
    if w == 0 || h == 0 || d == 0 {
        return;
    }
    if (z..z + d)
        .any(|face| encoder::image_level(s, id, face as usize, level) != (cols, rows, internal))
    {
        fail(s, 0x502);
        return;
    }
    // One texel as the image keeps them, for the device to repeat; with none given, of zeros.
    let mut texel = [0u32; 4];
    let to = texel.as_mut_ptr() as *mut u8;
    let kept = texels::stored(internal);
    let zeros = [0u8; 16];
    let (data, format, ty) = if !data.is_null() { (data, format, ty) }
        else if texels::whole_numbers(kept) { (zeros.as_ptr(), 0x8d99, 0x1401) }
        else { (zeros.as_ptr(), 0x1908, 0x1401) };
    if kept == 0 {
        let format = rgba_bytes(internal, format, ty);
        unpack_colour(data, texel.as_mut_ptr(), 1, 1, format, internal, ty, 0, false, core::ptr::null());
    } else {
        texels::unpack_texels(data, to, 1, 1, format, internal, ty, 0, false, kept);
    }
    let step = texels::bytes(kept);
    let (gpu, level) = texture::physical(s, id, level);
    drain(s);
    for face in z..z + d {
        let words = [gpu, level, face, w, h, w * step, 0, w * h * step, 3, internal, format, x, y, 0,
            step, texel[0], texel[1], texel[2], texel[3]];
        emit(41, words.as_ptr(), 0, 0);
    }
}

#[no_mangle]
pub unsafe extern "C" fn fill_texels(dst: *mut u8, count: usize, step: usize, a: u32, b: u32, c: u32, d: u32) {
    let texel = [a, b, c, d];
    for to in core::slice::from_raw_parts_mut(dst, count * step).chunks_exact_mut(step) {
        core::ptr::copy_nonoverlapping(texel.as_ptr() as *const u8, to.as_mut_ptr(), step);
    }
}

// Each instance carries the two opposite clip-space corners and a byte colour.
// Clamp before truncating so that negative coordinates clip to zero and the
// remaining endpoints round down exactly as in context-pixels.js.
fn edge(origin: f64, zoom: f64, index: usize, extent: u32) -> u32 {
    ((origin + index as f64 * zoom) as u32).min(extent)
}

fn passes(func: u32, alpha: u8, reference: u8) -> bool {
    match func {
        0x200 => false,
        0x201 => alpha < reference,
        0x202 => alpha == reference,
        0x203 => alpha <= reference,
        0x204 => alpha > reference,
        0x205 => alpha != reference,
        0x206 => alpha >= reference,
        _ => true,
    }
}

#[no_mangle]
pub unsafe extern "C" fn draw_pixels(
    s: &mut State, w: i32, h: i32, format: u32, address: *const u8, bytes: usize,
) -> u32 {
    if listed::keep(s, Listed::DrawPixels, &[w as u32, h as u32, format, bytes as u32], address, bytes) {
        return 1;
    }
    if !raster::pixel_args(s, w, h) {
        return 1;
    }
    if matches!(format, 0x1900..=0x1902) {
        return 1 + first_report(s, SKIPPED_DRAW << (format - 0x1900)) as u32;
    }
    if w == 0 || h == 0 || bytes == 0 || s[raster::BITS] & raster::VALID == 0 || queries::skip(s) {
        return 1;
    }
    render_pixels(s, w as usize, h as usize, address, bytes) as u32
}

unsafe fn render_pixels(s: &mut State, w: usize, h: usize, address: *const u8, bytes: usize) -> bool {
    if w.checked_mul(h).and_then(|n| n.checked_mul(4)) != Some(bytes) {
        return fail(s, 0x501);
    }
    let (zx, zy) = (value(s, 0xd16), value(s, 0xd17));
    if zx == 0. || zy == 0. || !framebuffer::ready(s) || !framebuffer::has(s, 7) || encoder::modelled(s) {
        return true;
    }
    let rx = matrix::double(&s[raster::POSITION..], 0);
    let ry = matrix::double(&s[raster::POSITION..], 1);
    let (fw, fh) = (s[framebuffer::W], s[framebuffer::H]);
    raster::pixel_plan(s);
    if s[PIPE + 4] == u32::MAX || s[PIPE + 15] == u32::MAX {
        return false;
    }
    if s[RECT + 6] == 0 || s[RECT + 7] == 0 {
        return true;
    }
    let x = |v: u32| (2. * v as f32 / fw as f32 - 1.).to_bits();
    let flip = if framebuffer::offscreen(s) { -1. } else { 1. };
    let y = |v: u32| ((2. * v as f32 / fh as f32 - 1.) * flip).to_bits();
    let transfer = Colour::capture(s, 0x1908);
    let test = if s[FLAGS] & ALPHA_TEST != 0 { s[ALPHA] } else { 0x207 };
    let reference = read_state::rounded(f32::from_bits(s[REF]) as f64 * 255.) as u8;
    let image = core::slice::from_raw_parts(address, bytes);
    const CHUNK: usize = 65536;
    const STRIDE: u32 = 20;
    for (chunk, data) in image.chunks(CHUNK * 4).enumerate() {
        let size = data.len() as u32 / 4 * STRIDE;
        let Some((start, dst)) = pixel_space(s, size) else { return false };
        let mut count = 0;
        for (i, rgba) in data.chunks_exact(4).enumerate() {
            let at = chunk * CHUNK + i;
            let (col, row) = (at % w, at / w);
            let x0 = edge(rx, zx, col, fw);
            let x1 = edge(rx, zx, col + 1, fw);
            let y0 = edge(ry, zy, row, fh);
            let y1 = edge(ry, zy, row + 1, fh);
            if x0 == x1 || y0 == y1 {
                continue;
            }
            let mut c = [rgba[0], rgba[1], rgba[2], rgba[3]];
            if let Some(tables) = &transfer {
                for k in 0..4 {
                    c[k] = tables.0[k][c[k] as usize];
                }
            }
            if !passes(test, c[3], reference) {
                continue;
            }
            let rect = [x(x0), y(y0), x(x1), y(y1), u32::from_le_bytes(c)];
            ((dst + count * STRIDE) as *mut [u32; 5]).write(rect);
            count += 1;
        }
        if count == 0 {
            continue;
        }
        immediate::publish(s, start + count * STRIDE);
        s[ATTR..ATTR + 8].copy_from_slice(&[immediate::NAME, start, STRIDE, 4, 0x1406, 0, 0, 0]);
        s[ATTR + 8..ATTR + 16].copy_from_slice(&[immediate::NAME, start + 16, STRIDE, 4, 0x1401, 1, 0, 16]);
        if queue_pixels(s, count).is_none() {
            return false;
        }
    }
    if s[DEFER] == 0 {
        drain(s);
    }
    true
}

unsafe fn pixel_space(s: &mut State, size: u32) -> Option<(u32, u32)> {
    immediate::rewind(s);
    immediate::space(s, size)
}

unsafe fn queue_pixels(s: &mut State, count: u32) -> Option<()> {
    // Fixed layout, no program, texture units or client arrays.
    s[KEY] = if s[FLAGS] & fog::ON != 0 { s[fog::MODE] } else { 0 };
    s[KEY + 1] = framebuffer::key(s);
    s.copy_within(PIPE..PIPE + 24, KEY + 2);
    // Stencil references are part of each draw packet.
    s[KEY + 2 + 9] = 0;
    s[KEY + 2 + 17] = 0;
    let pipe = pipelines::find(s, KEY + 26)?;
    if lost(s, pipe) { return Some(()); }
    reserve(s, 0)?;
    queue_draw(s, pipe, false, 0, count, NON_INDEXED)
}

// Invert the same floored edges as draw_pixels. A binary search per visible
// coordinate also bounds the work for tiny zooms and huge offscreen boxes.
struct CopyAxis {
    origin: f64,
    zoom: f64,
    count: usize,
    extent: u32,
    start: u32,
    end: u32,
}

impl CopyAxis {
    fn new(origin: f64, zoom: f64, count: usize, extent: u32) -> Self {
        let a = edge(origin, zoom, 0, extent);
        let b = edge(origin, zoom, count, extent);
        Self { origin, zoom, count, extent, start: a.min(b), end: a.max(b) }
    }

    fn map(&self, out: &mut [u32], offset: i64, size: u32, flip_src: bool, flip_dst: bool) {
        for (i, dst) in out.iter_mut().enumerate() {
            let at = if flip_dst { self.end - 1 - i as u32 } else { self.start + i as u32 };
            let (mut lo, mut hi) = (0, self.count);
            while hi - lo > 1 {
                let mid = (lo + hi) / 2;
                if (edge(self.origin, self.zoom, mid, self.extent) <= at) == (self.zoom > 0.) {
                    lo = mid;
                } else {
                    hi = mid;
                }
            }
            let pos = offset + lo as i64;
            *dst = if pos < 0 || pos >= size as i64 {
                u32::MAX // readRows supplies transparent black outside the frame.
            } else if flip_src {
                size - 1 - pos as u32
            } else {
                pos as u32
            };
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn copy_pixels(
    s: &mut State, x: i32, y: i32, w: i32, h: i32, kind: u32,
) -> u32 {
    if listed::keep_words(s, Listed::CopyPixels, &[x as u32, y as u32, w as u32, h as u32, kind]) { return 1; }
    if !raster::pixel_args(s, w, h) {
        return 1;
    }
    match kind {
        0x1800 => (),
        0x1801 | 0x1802 => return 1 + first_report(s, SKIPPED_COPY) as u32,
        _ => { fail(s, 0x500); return 1; }
    }
    if w == 0 || h == 0 || s[raster::BITS] & raster::VALID == 0 || queries::skip(s) {
        return 1;
    }
    let Some((sw, sh, source)) = framebuffer::source(s) else { return 1 };
    if !framebuffer::ready(s) || !framebuffer::has(s, 7) || encoder::modelled(s) {
        return 1;
    }
    let (fw, fh) = (s[framebuffer::W], s[framebuffer::H]);
    let axis = |k, n, extent| CopyAxis::new(matrix::double(&s[raster::POSITION..], k),
        value(s, 0xd16 + k as u32), n, extent);
    let dx = axis(0, w as usize, fw);
    let dy = axis(1, h as usize, fh);
    if dx.start == dx.end || dy.start == dy.end {
        return 1;
    }
    raster::pixel_plan(s);
    if s[PIPE + 4] == u32::MAX || s[PIPE + 15] == u32::MAX {
        return 0;
    }
    if s[RECT + 6] == 0 || s[RECT + 7] == 0 {
        return 1;
    }
    // A copy must see all earlier draws, including those in a deferred list.
    drain(s);
    s[PIPE + 7] |= raster::COPY_PIXELS;
    let off = framebuffer::offscreen(s);
    let cx = |v: u32| 2. * v as f32 / fw as f32 - 1.;
    let cy = |v: u32| (2. * v as f32 / fh as f32 - 1.) * if off { -1. } else { 1. };
    let Some((start, dst)) = pixel_space(s, 16) else { return 0 };
    (dst as *mut [f32; 4]).write([cx(dx.start), cy(dy.start), cx(dx.end), cy(dy.end)]);
    immediate::publish(s, start + 16);
    s[ATTR..ATTR + 8].copy_from_slice(&[immediate::NAME, start, 16, 4, 0x1406, 0, 0, 0]);

    // Snapshot only the in-bounds portion. The shader receives the destination
    // origin, four byte lookup tables and the source index along each axis.
    let clip = |v: i32, n: i32, limit: u32| {
        let low = (v as i64).clamp(0, limit as i64) as u32;
        (low, (v as i64 + n as i64).clamp(0, limit as i64) as u32 - low)
    };
    let (left, cols) = clip(x, w, sw);
    let (bottom, rows) = clip(y, h, sh);
    let top = if source == 0 { sh - bottom - rows } else { bottom };
    let width = dx.end - dx.start;
    let words = 3 + 1024 + width + dy.end - dy.start;
    let ptr = emit(38, core::ptr::null(), words * 4, 0);
    if ptr == 0 {
        fail(s, 0x505);
        return 1;
    }
    if queue_pixels(s, 1).is_none() {
        emit(39, core::ptr::null(), ptr, 0);
        return 0;
    }
    let data = core::slice::from_raw_parts_mut(ptr as *mut u32, words as usize);
    data[..3].copy_from_slice(&[dx.start, if off { dy.start } else { fh - dy.end }, width]);
    let transfer = Colour::capture(s, 0x1908);
    let test = if s[FLAGS] & ALPHA_TEST != 0 { s[ALPHA] } else { 0x207 };
    let reference = read_state::rounded(f32::from_bits(s[REF]) as f64 * 255.) as u8;
    for (i, entry) in data[3..1027].iter_mut().enumerate() {
        let byte = transfer.as_ref().map_or(i as u8, |t| t.0[i / 256][i % 256]);
        *entry = if i >= 768 && !passes(test, byte, reference) { 256 } else { byte as u32 };
    }
    let (xs, ys) = data[1027..].split_at_mut(width as usize);
    dx.map(xs, x as i64 - left as i64, cols, false, false);
    dy.map(ys, y as i64 - bottom as i64, rows, source == 0, !off);
    emit(61, [left, top, cols, rows, ptr, words].as_ptr(), 6, source);
    emit(39, core::ptr::null(), ptr, 0);
    drain(s);
    1
}
