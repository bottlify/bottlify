/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Framebuffers and renderbuffers, a group's (`shared.rs`). GPU keys carry a physical image
//! slot, mip and cube layer. They survive reuse of the public object name.
use super::*;
use alloc::{boxed::Box, vec, vec::Vec};

pub(super) const PTR: usize = texture::END;
const DRAW: usize = PTR + 1;
const READ: usize = PTR + 2;
const RB: usize = PTR + 3;
const DIRTY: usize = PTR + 4;
pub const W: usize = PTR + 5;
pub const H: usize = PTR + 6;
const WINDOW: usize = PTR + 7;
const WINDOW_READ: usize = WINDOW + 4;
/// What is drawn into: 1 colours, 2 a depth, 4 a stencil.
pub const BITS: usize = WINDOW_READ + 1;
const DOUBLE: usize = BITS + 1;
const DEPTH_BITS: usize = DOUBLE + 1;
const READ_W: usize = DEPTH_BITS + 1;
const READ_H: usize = READ_W + 1;
/// A renderbuffer's number has sixteen bits of a framebuffer's word of what is attached.
const MOST_RENDERS: usize = 1 << 16;
const RENDER: u32 = 0x10000;
const LAYERED: u32 = 1 << 18;
const ARRAY: u32 = 1 << 19;
const COLOR: u32 = 0x8ce0;
const COMPLETE: u32 = 0x8cd5;
const MISSING: u32 = 0x8cd7;
const UNSUPPORTED: u32 = 0x8cdd;

// Slot zero is the default target. Only allocate the table for contexts
// that actually request objects.
#[derive(Clone, Copy, Default)]
struct Frame {
    name: u32,
    live: bool,
    deleted: bool,
    points: [u32; 6],
    draw: [u32; 4],
    read: u32,
    defaults: [u32; 5],
}
impl Frame {
    fn new(name: u32, live: bool) -> Self {
        Self {
            name,
            live,
            deleted: false,
            points: [0; 6],
            draw: [COLOR, 0, 0, 0],
            read: COLOR,
            defaults: [0; 5],
        }
    }
}
#[derive(Clone, Copy, Default)]
struct Render {
    name: u32,
    live: bool,
    deleted: bool,
    w: u32,
    h: u32,
    format: u32,
    samples: u32,
}
impl Render {
    fn new(name: u32, live: bool) -> Self {
        Self {
            name,
            live,
            format: 0x1908,
            ..Self::default()
        }
    }
}
/// Of names the program chose too, so each is looked for by its name.
struct Table {
    frames: Vec<Frame>,
    renders: Vec<Render>,
}
pub fn init(s: &mut State) {
    s[W] = s[WIDTH];
    s[H] = s[HEIGHT];
    drawable(s, true, 24);
    s[BITS] = 7;
    s[OUTPUTS] = 1;
}
#[no_mangle]
pub extern "C" fn drawable(s: &mut State, double: bool, depth: u32) {
    s[DOUBLE] = double as u32;
    s[DEPTH_BITS] = depth;
    s[WINDOW] = 0x404 + s[DOUBLE];
    s[WINDOW_READ] = 0x404 + s[DOUBLE];
}
#[no_mangle]
pub extern "C" fn read_drawable_size(s: &mut State, width: u32, height: u32) {
    s[READ_W] = width;
    s[READ_H] = height;
}
pub fn double(s: &State) -> u32 { s[DOUBLE] }
/// Whether the window's front buffer is read, and not the one drawn into.
#[no_mangle]
pub extern "C" fn reads_front(s: &State) -> bool {
    s[DOUBLE] != 0 && matches!(s[WINDOW_READ], 0x400 | 0x404 | 0x406 | 0x408)
}
pub fn offscreen(s: &State) -> bool {
    s[DRAW] != 0
}
pub fn has(s: &State, b: u32) -> bool {
    s[BITS] & b != 0
}
pub fn key(s: &State) -> u32 {
    s[H] | (s[OUTPUTS] << 21) | (s[BITS] << 16) | ((offscreen(s) as u32) << 20) | (s[SLOTS] << 24)
}
fn check(s: &mut State) -> bool {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return false;
    }
    true
}
unsafe fn ensure(s: &mut State) {
    if s[PTR] == 0 {
        // The first of each is the window's.
        let table = Table { frames: vec![Frame::default()], renders: vec![Render::default()] };
        s[PTR] = Box::into_raw(Box::new(table)) as u32;
        shared::tell(s);
    }
}
#[no_mangle]
pub unsafe extern "C" fn release_framebuffers(s: &mut State) {
    if s[PTR] != 0 {
        drop(Box::from_raw(s[PTR] as *mut Table));
        s[PTR] = 0;
    }
}
unsafe fn table(s: &State) -> &Table {
    &*(s[PTR] as *const Table)
}
unsafe fn edit(s: &mut State) -> &mut Table {
    &mut *(s[PTR] as *mut Table)
}
fn binding(t: u32) -> Option<usize> {
    match t {
        0x8d40 | 0x8ca9 => Some(DRAW),
        0x8ca8 => Some(READ),
        _ => None,
    }
}
fn point(p: u32) -> Option<usize> {
    match p {
        COLOR..=0x8ce3 => Some((p - COLOR) as usize),
        0x8d00 | 0x821a => Some(4),
        0x8d20 => Some(5),
        _ => None,
    }
}
pub(super) fn kind(format: u32) -> u32 {
    match format {
        0x1908 | 0x1907 | 0x8058 | 0x8051 | 0x8056 | 0x8057 | 0x8d62 | 0x8059 | 0x805b | 0x8054 => {
            1
        }
        0x1902 | 0x81a5..=0x81a7 | 0x8cac => 2,
        0x8d46..=0x8d49 => 4,
        0x84f9 | 0x88f0 | 0x8cad => 6,
        _ if texels::stored(format) != 0 && texels::drawn(texels::stored(format)) => 1,
        _ => 0,
    }
}
fn find(tab: &Table, rb: bool, n: u32) -> usize {
    if n == 0 {
        return 0;
    }
    let matches = |i: usize| {
        if rb {
            let r = &tab.renders[i];
            r.name == n && !r.deleted
        } else {
            tab.frames[i].name == n && !tab.frames[i].deleted
        }
    };
    let held = if rb { tab.renders.len() } else { tab.frames.len() };
    // Those glGen* answered lie by their names.
    if (n as usize) < held && matches(n as usize) {
        return n as usize;
    }
    (1..held).find(|&j| matches(j)).unwrap_or(0)
}
/// Its place, 0 where there is none.
fn add(tab: &mut Table, rb: bool, n: u32, live: bool) -> usize {
    let held = if rb { tab.renders.len() } else { tab.frames.len() };
    let free = |i: usize| if rb { tab.renders[i].name == 0 } else { tab.frames[i].name == 0 };
    let i = if (n as usize) < held && free(n as usize) { n as usize }
        else if n as usize == held { held }
        else { (1..held).find(|&j| free(j)).unwrap_or(held) };
    if rb {
        if i == MOST_RENDERS { glsl::refuse("renderbuffers past 65535 at once"); return 0; }
        if i == held { tab.renders.push(Render::default()); }
        tab.renders[i] = Render::new(n, live)
    } else {
        if i == held { tab.frames.push(Frame::default()); }
        tab.frames[i] = Frame::new(n, live)
    }
    i
}
#[no_mangle]
pub unsafe extern "C" fn gen_targets(
    s: &mut State,
    rb: bool,
    create: bool,
    count: i32,
    out: *mut u32,
) -> bool {
    if !check(s) || count == 0 {
        return false;
    }
    if count < 0 {
        fail(s, 0x501);
        return false;
    }
    // The words for them (`bridge.mjs` MOST_NAMES).
    if count > 1 << 20 {
        fail(s, 0x505);
        return false;
    }
    ensure(s);
    texture::mark_group_used(s);
    let tab = edit(s);
    let mut n = 1;
    for j in 0..count as usize {
        while find(tab, rb, n) != 0 {
            n += 1;
        }
        if add(tab, rb, n, create) == 0 {
            fail(s, 0x505);
            return false;
        }
        *out.add(j) = n;
        n += 1;
    }
    true
}
#[no_mangle]
pub unsafe extern "C" fn is_target(s: &mut State, rb: bool, n: u32) -> bool {
    if !check(s) || s[PTR] == 0 {
        return false;
    }
    let t = table(s);
    let i = find(t, rb, n);
    if rb {
        t.renders[i].live
    } else {
        t.frames[i].live
    }
}
/// An image is another from now on: whoever draws into one asks anew where its target is.
pub unsafe fn invalidate(s: &mut State) {
    if offscreen(s) {
        drain(s);
        s[DIRTY] = 1;
    }
    texture::for_each_member(s, |member| member[DIRTY] |= offscreen(member) as u32);
}
/// The same, of who draws into this framebuffer.
unsafe fn changed(s: &mut State, i: usize) {
    if s[DRAW] == i as u32 {
        drain(s);
        s[DIRTY] = 1;
    }
    texture::for_each_member(s, |member| member[DIRTY] |= (member[DRAW] == i as u32) as u32);
}
#[no_mangle]
pub unsafe extern "C" fn bind_target(s: &mut State, rb: bool, target: u32, n: u32, ext: bool) {
    if !check(s) {
        return;
    }
    let at = if rb {
        if target != 0x8d41 {
            fail(s, 0x500);
            return;
        }
        RB
    } else if let Some(b) = binding(target) {
        b
    } else {
        fail(s, 0x500);
        return;
    };
    let mut id = 0;
    if n != 0 {
        ensure(s);
        texture::mark_group_used(s);
        let tab = edit(s);
        id = find(tab, rb, n);
        if id == 0 {
            if !ext {
                fail(s, 0x502);
                return;
            }
            id = add(tab, rb, n, true);
            if id == 0 {
                fail(s, 0x505);
                return;
            }
        } else if rb {
            tab.renders[id].live = true
        } else {
            tab.frames[id].live = true
        }
    }
    if at == DRAW && s[at] != id as u32 {
        drain(s);
        s[DIRTY] = 1;
    }
    let mut old = [core::mem::replace(&mut s[at], id as u32), 0];
    if target == 0x8d40 {
        old[1] = core::mem::replace(&mut s[READ], id as u32);
    }
    for old in old { let_go(s, rb, old as usize); }
    if !rb && s[READ] == 0 {
        s[WINDOW_READ] = 0x404 + s[DOUBLE]
    }
}

pub(super) unsafe fn attached(s: &State, image: u32) -> bool {
    s[PTR] != 0 && table(s)
        .frames
        .iter()
        .any(|f| f.live && f.points.iter().any(|&a| a & 0x1ffff == image))
}
unsafe fn release_render(s: &mut State, i: usize) {
    if table(s).renders[i].w != 0 {
        emit(54, core::ptr::null(), RENDER | i as u32, 0);
    }
    edit(s).renders[i] = Render::default();
}
/// One deleted goes once no context has it bound, nor a framebuffer as its image.
unsafe fn let_go(s: &mut State, rb: bool, i: usize) {
    if i == 0 || s[PTR] == 0 { return; }
    if rb {
        if table(s).renders[i].deleted && !attached(s, RENDER | i as u32) && !shared::held(s, &[RB], i) {
            release_render(s, i);
        }
    } else if table(s).frames[i].deleted && !shared::held(s, &[DRAW, READ], i) {
        for image in core::mem::take(&mut edit(s).frames[i]).points {
            collect(s, image);
        }
    }
}
pub(super) unsafe fn let_all_go(s: &mut State) {
    let [draw, read, render] = [DRAW, READ, RB].map(|at| core::mem::take(&mut s[at]) as usize);
    for i in [draw, read] { let_go(s, false, i); }
    let_go(s, true, render);
}
unsafe fn collect(s: &mut State, attachment: u32) {
    let id = (attachment & 0xffff) as usize;
    if id == 0 {
        return;
    }
    if attachment & RENDER != 0 {
        let_go(s, true, id);
    } else if texture::orphan(s, id) && !attached(s, id as u32) {
        texture::release(s, id);
    }
}
// Deletion only detaches from currently bound framebuffers. An unbound
// framebuffer retains the old allocation until its last reference is gone.
pub unsafe fn detach(s: &mut State, image: u32) -> bool {
    if s[PTR] == 0 {
        return false;
    }
    for slot in [DRAW, READ] {
        let i = s[slot] as usize;
        if i != 0
            && table(s).frames[i]
                .points
                .iter()
                .any(|a| a & 0x1ffff == image)
        {
            changed(s, i);
            for a in &mut edit(s).frames[i].points {
                if *a & 0x1ffff == image {
                    *a = 0
                }
            }
        }
    }
    attached(s, image)
}
#[no_mangle]
pub unsafe extern "C" fn delete_targets(s: &mut State, rb: bool, ids: *const u32, count: usize) {
    if !check(s) || s[PTR] == 0 {
        return;
    }
    for j in 0..count {
        let i = find(table(s), rb, *ids.add(j));
        if i == 0 {
            continue;
        }
        if rb {
            if s[RB] == i as u32 {
                s[RB] = 0
            }
            detach(s, RENDER | i as u32);
            edit(s).renders[i].deleted = true;
            let_go(s, true, i);
        } else {
            debug::forget(s, 0x8d40, *ids.add(j));
            if s[DRAW] == i as u32 {
                invalidate(s);
                s[DRAW] = 0;
            }
            if s[READ] == i as u32 {
                s[READ] = 0;
                s[WINDOW_READ] = 0x404 + s[DOUBLE];
            }
            edit(s).frames[i].deleted = true;
            let_go(s, false, i);
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn render_storage(
    s: &mut State,
    target: u32,
    samples: u32,
    format: u32,
    w: u32,
    h: u32,
) {
    if !check(s) {
        return;
    }
    let k = kind(format);
    if target != 0x8d41 || k == 0 {
        fail(s, 0x500);
        return;
    }
    if w > 8192 || h > 8192 || samples > 4 {
        fail(s, 0x501);
        return;
    }
    let i = s[RB] as usize;
    if i == 0 {
        fail(s, 0x502);
        return;
    }
    invalidate(s);
    let rb = &mut edit(s).renders[i];
    rb.w = w;
    rb.h = h;
    rb.format = format;
    rb.samples = samples;
    // The JS renderer also resolves multisampled storage at one sample.
    let kept = if k == 1 { texels::stored(format) } else { texels::DEPTH };
    emit(53, [w, h, texels::named(kept)].as_ptr(), RENDER | i as u32, 0);
}
#[no_mangle]
pub unsafe extern "C" fn attach_image(
    s: &mut State,
    target: u32,
    point_id: u32,
    ty: u32,
    name: u32,
    level: u32,
    rb: bool,
) {
    if !check(s) {
        return;
    }
    let (Some(b), Some(p)) = (binding(target), point(point_id)) else {
        fail(s, 0x500);
        return;
    };
    if rb && ty != 0x8d41 && name != 0 {
        fail(s, 0x500);
        return;
    }
    let i = s[b] as usize;
    if i == 0 {
        fail(s, 0x502);
        return;
    }
    let image = if name == 0 {
        0
    } else if rb {
        let id = find(table(s), true, name);
        if !table(s).renders[id].live {
            fail(s, 0x502);
            return;
        }
        RENDER | id as u32
    } else {
        let Some(id) = texture::live(s, name) else {
            fail(s, 0x502);
            return;
        };
        let cube = matches!(ty, 0x8513 | 0x8515..=0x851a);
        if !cube && !matches!(ty, 0xde0 | 0xde1 | 0x84f5 | 0x9100) {
            fail(s, if ty == 0x806f { 0x502 } else { 0x500 });
            return;
        }
        if texture::is_buffer(s, id)
            || (texture::layered(s, id) && texture::slot(s, id) != texture::MS_SLOT)
            || cube != texture::cube(s, id)
            || (!cube && ty != if texture::rectangle(s, id) { 0x84f5 }
                else if texture::slot(s, id) == texture::MS_SLOT { 0x9100 } else { 0xde1 })
        {
            fail(s, 0x502);
            return;
        }
        if level > 13 {
            fail(s, 0x501);
            return;
        }
        // One of samples has one level, and lies as an array of one layer.
        if ty == 0x9100 {
            if level != 0 { fail(s, 0x501); return; }
            id as u32 | ARRAY
        } else { id as u32 | (level << 20) | (ty.saturating_sub(0x8515) << 24) }
    };
    set_attachment(s, i, p, point_id, image);
}

unsafe fn set_attachment(s: &mut State, i: usize, p: usize, point_id: u32, image: u32) {
    changed(s, i);
    if image != 0 && image & (RENDER | ARRAY) == 0 { encoder::draw_into(s, (image & 0xffff) as usize); }
    let end = if point_id == 0x821a { 5 } else { p };
    for j in p..=end {
        let old = core::mem::replace(&mut edit(s).frames[i].points[j], image);
        collect(s, old);
    }
}

// Frame records retain the GL slot, mip and layer for queries and deletion.
// Device array levels are independent textures with the slice above bit 19.
fn device_image(a: u32) -> u32 {
    if a & ARRAY != 0 {
        texture::volume_key((a & 0xffff) as usize, (a >> 20) & 15) | ((a >> 24) << 20)
    } else {
        a & !LAYERED
    }
}

unsafe fn array_level(s: &State, a: u32) -> [u32; 4] {
    texture::volume_level(s, (a & 0xffff) as usize, (a >> 20) & 15)
}

/// What the device keeps an image in, by the key it is addressed by; the window is eight bits.
pub unsafe fn kept_in(s: &State, key: u32) -> u32 {
    let id = (key & 0x3fff) as usize;
    if key == 0 { return 0; }
    if key & 0xfffff == encoder::GIVEN { return encoder::NUMBERS; }
    if key & (1 << 18) != 0 { return texels::stored(texture::volume_level(s, id, key >> 14 & 15)[3]); }
    if key & (1 << 17) != 0 { return texels::stored(texture::line_of(s, key & 0x1ffff)); }
    if key & RENDER != 0 { return texels::stored(table(s).renders[id].format); }
    encoder::image_storage(s, id)
}

/// What numbers a colour of the pass takes (`texels::numbers`).
pub fn numbers(s: &State, k: usize) -> u32 {
    texels::numbers(s[FORMATS] >> (6 * k) & 63)
}

/// Whether any takes whole ones, which only a program of GLSL gives.
pub fn takes_whole(s: &State) -> bool {
    (0..s[OUTPUTS] as usize).any(|k| numbers(s, k) != texels::FLOATS)
}

/// The format an image was asked for in, by the same key; 0 for the window's.
unsafe fn asked(s: &State, key: u32) -> u32 {
    let id = (key & 0x3fff) as usize;
    if key == 0 || key & 0xfffff == encoder::GIVEN { 0 }
    else if key & (1 << 18) != 0 { texture::volume_level(s, id, key >> 14 & 15)[3] }
    else if key & (1 << 17) != 0 { texture::line_of(s, key & 0x1ffff) }
    else if key & RENDER != 0 { table(s).renders[id].format }
    else { encoder::image_level(s, id, 0, key >> 20 & 15).2 }
}

/// Whether an image's colours have no alpha; the window's are as they are.
pub unsafe fn opaque(s: &State, key: u32) -> bool {
    texels::opaque(asked(s, key))
}

/// Whether the fragments' colours are held from nought to one before fog and the alpha test: where
/// every target is of fixed point (GL_CLAMP_FRAGMENT_COLOR of GL_FIXED_ONLY, 4.6 section 14.2.9.1).
pub fn clamps(s: &State) -> bool {
    s[FORMATS] & FLOATING == 0
}
/// Of `FORMATS`, past its four colours: one is of floats.
const FLOATING: u32 = 1 << 24;

/// Whether a copy writes an alpha of one.
pub unsafe fn solid(s: &State, src: u32, dst: u32) -> bool {
    opaque(s, src) || opaque(s, dst)
}

/// Whether a colour of the pass has no alpha.
pub fn opaque_target(s: &State, k: usize) -> bool {
    offscreen(s) && unsafe { opaque(s, s[ATTACHED + k]) }
}

unsafe fn shape(s: &State, a: u32) -> (u32, u32, u32) {
    let id = (a & 0xffff) as usize;
    if a & RENDER != 0 {
        let r = &table(s).renders[id];
        return (r.w, r.h, kind(r.format));
    }
    if a & ARRAY != 0 {
        let [w, h, _, fmt] = array_level(s, a);
        if texture::block_bytes(fmt) != 0 || matches!(fmt, 0x83f0..=0x83f3) {
            return (0, 0, 0);
        }
        return (w, h, if texture::depth_or_stencil(fmt) { kind(fmt) } else { 1 });
    }
    encoder::attachment(s, id, (a >> 20) & 15, a >> 24)
}
// JS completeness checks the level, not the slice. Skip accesses to a
// missing slice without constructing an invalid WebGPU view.
unsafe fn missing_slice(s: &State, a: u32) -> bool {
    a & ARRAY != 0 && a >> 24 >= array_level(s, a)[2]
}

unsafe fn status(s: &State, f: &Frame) -> Result<(u32, u32), u32> {
    let mut size = None;
    let mut differ = false;
    let mut layered = false;
    let mut single = false;
    for (p, &a) in f.points.iter().enumerate() {
        if a == 0 {
            continue;
        }
        layered |= a & LAYERED != 0;
        single |= a & LAYERED == 0;
        let (w, h, k) = shape(s, a);
        if w == 0 || h == 0 || k & (if p < 4 { 1 } else { 1 << (p - 3) }) == 0 {
            return Err(0x8cd6);
        }
        differ |= *size.get_or_insert((w, h)) != (w, h);
    }
    let Some(size) = size else {
        return if f.defaults[0] > 0 && f.defaults[1] > 0 {
            Ok((f.defaults[0], f.defaults[1]))
        } else {
            Err(MISSING)
        };
    };
    for &a in &f.draw {
        if a != 0 && f.points[(a - COLOR) as usize] == 0 {
            return Err(0x8cdb);
        }
    }
    if f.read != 0
        && f.points[(f.read - COLOR) as usize] == 0
        && f.points[..4].iter().any(|a| *a != 0)
    {
        return Err(0x8cdc);
    }
    if layered && single {
        return Err(0x8da8);
    }
    if differ || (f.points[4] != 0 && f.points[5] != 0 && f.points[4] != f.points[5]) {
        return Err(UNSUPPORTED);
    }
    Ok(size)
}
#[no_mangle]
pub unsafe extern "C" fn framebuffer_status(s: &mut State, target: u32) -> u32 {
    if !check(s) {
        return 0;
    }
    let Some(at) = binding(target) else {
        fail(s, 0x500);
        return 0;
    };
    if s[at] == 0 {
        return COMPLETE;
    }
    status(s, &table(s).frames[s[at] as usize])
        .err()
        .unwrap_or(COMPLETE)
}
// WebGPU attachments are compacted by ready(). Keep the original draw
// buffer index of each so GL_NONE holes don't shift masks or blend enables.
pub const SLOTS: usize = PIPE + 24;

// Pipeline key and device ABI: four mask nibbles, then one blend bit per target.
pub fn color_plan(s: &State) -> u32 {
    let masks = raster::masks(s);
    let blends = raster::blends(s);
    let mut plan = 0;
    for k in 0..s[OUTPUTS] {
        let i = (s[SLOTS] >> (2 * k)) & 3;
        plan |= ((masks >> (4 * i)) & 15) << (4 * k);
        let blends = (blends >> i) & 1 & texels::blended(s[FORMATS] >> (6 * k) & 63) as u32;
        plan |= blends << (16 + k);
    }
    plan
}

// Resolve the target once per binding or attachment change. Never leave a
// deferred list using a target that has since been replaced.
pub unsafe fn ready(s: &mut State) -> bool {
    if s[DIRTY] == 0 {
        return true;
    }
    // What waits was for the target before, where another context changed it.
    drain(s);
    let mut colors = [0; 4];
    let mut slots = 0;
    let mut count = 0;
    let (w, h, z, bits) = if offscreen(s) {
        let f = &table(s).frames[s[DRAW] as usize];
        let Ok((w, h)) = status(s, f) else {
            fail(s, 0x506);
            return false;
        };
        for (i, &slot) in f.draw.iter().enumerate() {
            if slot != 0 {
                let image = f.points[(slot - COLOR) as usize];
                if missing_slice(s, image) {
                    return false;
                }
                let a = device_image(image);
                if a != 0 && !colors[..count].contains(&a) {
                    slots |= (i as u32) << (2 * count);
                    colors[count] = a;
                    count += 1;
                }
            }
        }
        let z = device_image(f.points[4].max(f.points[5]));
        let bits = (count != 0) as u32
            | (((f.points[4] != 0) as u32) << 1)
            | (((f.points[5] != 0) as u32) << 2);
        (w, h, z, bits)
    } else {
        count = (s[WINDOW] != 0) as usize;
        (s[WIDTH], s[HEIGHT], 0, 6 | count as u32)
    };
    s[SLOTS] = slots;
    s[OUTPUTS] = count as u32;
    s[W] = w;
    s[H] = h;
    s[BITS] = bits;
    s[DIRTY] = 0;
    s[ATTACHED..ATTACHED + 4].copy_from_slice(&colors);
    s[ATTACHED + 4] = z;
    s[FORMATS] = 0;
    let mut names = texels::drawn_as(0);
    for (k, &image) in colors[..count].iter().enumerate() {
        if offscreen(s) {
            let kept = kept_in(s, image);
            s[FORMATS] |= kept << (6 * k) | if texels::floats(asked(s, image)) { FLOATING } else { 0 };
            names = if k == 0 { texels::drawn_as(kept) } else { names | texels::drawn_as(kept) << (6 * k) };
        }
    }
    s[READS] = 0;
    emit(
        51,
        [colors[0], z, w, h, colors[1], colors[2], colors[3], names].as_ptr(),
        bits | (count as u32) << 3,
        offscreen(s) as u32,
    );
    true
}

/// The layers every layered image of the draw framebuffer has, 0 where it has no such image.
pub unsafe fn layers(s: &State) -> u32 {
    if !offscreen(s) { return 0; }
    table(s).frames[s[DRAW] as usize].points.iter().filter(|&a| a & LAYERED != 0)
        .map(|&a| image_layers(s, a)).min().unwrap_or(0)
}

unsafe fn image_layers(s: &State, a: u32) -> u32 {
    if a & LAYERED == 0 { 1 } else if a & ARRAY != 0 { array_level(s, a)[2] } else { 6 }
}

/// What is drawn goes into one layer of each from now on; the first is how `ready` has them.
pub unsafe fn select_layer(s: &mut State, layer: u32) {
    alone(s);
    let [colors @ .., z] = [0, 1, 2, 3, 4].map(|k| s[ATTACHED + k]);
    // A face is above the level, an array's layer above its key (`device_image`).
    let at = |image: u32| match image {
        0 => 0,
        _ => image | layer << if image & 1 << 18 != 0 { 20 } else { 24 },
    };
    let names = (0..s[OUTPUTS]).fold(0, |all, k| {
        all | texels::drawn_as(s[FORMATS] >> (6 * k) & 63) << (6 * k)
    });
    emit(
        51,
        [at(colors[0]), at(z), s[W], s[H], at(colors[1]), at(colors[2]), at(colors[3]), names]
            .as_ptr(),
        s[BITS] | s[OUTPUTS] << 3,
        1,
    );
}

pub unsafe fn source(s: &mut State) -> Option<(u32, u32, u32)> {
    if s[READ] == 0 {
        if s[WINDOW_READ] == 0 {
            fail(s, 0x502);
            return None;
        }
        // Zero follows the draw DC. Only the default read framebuffer can
        // use the separate WGL drawable, including its clipping and Y origin.
        if s[READ_W] != 0 {
            return Some((s[READ_W], s[READ_H], 0));
        }
        return Some((s[WIDTH], s[HEIGHT], 0));
    }
    let f = &table(s).frames[s[READ] as usize];
    let Ok((w, h)) = status(s, f) else {
        fail(s, 0x506);
        return None;
    };
    if f.read == 0 || f.points[(f.read - COLOR) as usize] == 0 {
        fail(s, 0x502);
        return None;
    }
    let image = f.points[(f.read - COLOR) as usize];
    (!missing_slice(s, image)).then(|| (w, h, device_image(image)))
}
// The depth a copy reads, as `source` has the colour.
pub unsafe fn depth_source(s: &mut State) -> Option<(u32, u32, u32)> {
    if s[READ] == 0 {
        if s[DEPTH_BITS] == 0 {
            fail(s, 0x502);
            return None;
        }
        return Some(if s[READ_W] != 0 { (s[READ_W], s[READ_H], 0) } else { (s[WIDTH], s[HEIGHT], 0) });
    }
    let f = &table(s).frames[s[READ] as usize];
    let Ok((w, h)) = status(s, f) else {
        fail(s, 0x506);
        return None;
    };
    let image = f.points[4];
    if image == 0 {
        fail(s, 0x502);
        return None;
    }
    (!missing_slice(s, image)).then(|| (w, h, device_image(image)))
}
pub unsafe fn buffers(s: &mut State, v: &[u32], read: bool, many: bool) -> bool {
    if v.len() > 4 {
        return fail(s, 0x501);
    }
    let id = s[if read { READ } else { DRAW }] as usize;
    let mut invalid = false;
    for (i, &a) in v.iter().enumerate() {
        if a == 0 {
            continue;
        }
        invalid |= v[..i].contains(&a);
        if id != 0 {
            if !(COLOR..=0x8ce3).contains(&a) {
                if read || matches!(a, 0x404 | 0x405) {
                    invalid = true
                } else {
                    return fail(s, 0x500);
                }
            }
        } else {
            if !matches!(a, 0x400..=0x403 | 0x409) && (many || !matches!(a, 0x404..=0x408)) {
                return fail(s, 0x500);
            }
            invalid |= (s[DOUBLE] == 0 && matches!(a, 0x402 | 0x405))
                || matches!(a, 0x401 | 0x403 | 0x407 | 0x409);
        }
    }
    if invalid {
        return fail(s, 0x502);
    }
    restore_buffers(s, v, read);
    true
}

// WGL copies the saved selection without validating a glDrawBuffers call
// against the destination (which may not have a drawable at all yet).
pub(super) unsafe fn restore_buffers(s: &mut State, v: &[u32], read: bool) {
    let id = s[if read { READ } else { DRAW }] as usize;
    if read {
        if id == 0 {
            s[WINDOW_READ] = v[0]
        } else {
            changed(s, id);
            edit(s).frames[id].read = v[0];
        }
    } else {
        let mut values = [0; 4];
        values[..v.len()].copy_from_slice(v);
        if id == 0 {
            if (s[WINDOW] == 0) != (values[0] == 0) {
                drain(s);
                s[DIRTY] = 1;
            }
            s[WINDOW..WINDOW + 4].copy_from_slice(&values);
        } else {
            invalidate(s);
            edit(s).frames[id].draw = values;
        }
    }
}
#[no_mangle]
pub unsafe extern "C" fn draw_buffers(s: &mut State, addr: *const u32, n: usize) {
    if listed::keep(s, Listed::DrawBuffers, &[], addr.cast(), 4 * n) { return; }
    if !check(s) {
        return;
    }
    if n > 4 {
        fail(s, 0x501);
        return;
    }
    buffers(s, core::slice::from_raw_parts(addr, n), false, true);
}

unsafe fn selected(s: &State, id: usize, key: u32) -> u32 {
    if key == 0xc02 {
        return if id == 0 {
            s[WINDOW_READ]
        } else {
            table(s).frames[id].read
        };
    }
    let j = if key == 0xc01 {
        0
    } else {
        (key - 0x8825) as usize
    };
    if id == 0 {
        s[WINDOW + j]
    } else {
        table(s).frames[id].draw[j]
    }
}
pub unsafe fn query(s: &State, key: u32) -> u32 {
    match key {
        0x8ca6 | 0x8caa | 0x8ca7 => {
            let i = s[match key {
                0x8ca6 => DRAW,
                0x8caa => READ,
                _ => RB,
            }] as usize;
            if i == 0 {
                0
            } else if key == 0x8ca7 {
                table(s).renders[i].name
            } else {
                table(s).frames[i].name
            }
        }
        0xc32 => s[DOUBLE],
        0xc33 | 0xd57 => 0,
        0xd52..=0xd55 => 8,
        0xd56 => s[DEPTH_BITS],
        0x8824 | 0x8cdf | 0x8d57 => 4,
        0x84e8 => 8192,
        _ => selected(s, s[if key == 0xc02 { READ } else { DRAW }] as usize, key),
    }
}
fn reply(s: &mut State, v: u32) -> usize {
    let bits = (v as f64).to_bits();
    s[read_state::RESULT] = bits as u32;
    s[read_state::RESULT + 1] = (bits >> 32) as u32;
    1
}
fn err(s: &mut State, code: u32) -> usize {
    fail(s, code);
    0
}
#[no_mangle]
pub unsafe extern "C" fn render_query(s: &mut State, target: u32, key: u32) -> usize {
    if !check(s) {
        return 0;
    }
    if target != 0x8d41 {
        return err(s, 0x500);
    }
    if s[RB] == 0 {
        return err(s, 0x502);
    }
    let r = table(s).renders[s[RB] as usize];
    let bits = if r.w > 0 { kind(r.format) } else { 0 };
    let value = match key {
        0x8d42 => r.w,
        0x8d43 => r.h,
        0x8d44 => r.format,
        0x8cab => r.samples,
        0x8d50..=0x8d53 => {
            if bits == 1 {
                8
            } else {
                0
            }
        }
        0x8d54 => {
            if bits & 2 != 0 {
                24
            } else {
                0
            }
        }
        0x8d55 => {
            if bits & 4 != 0 {
                8
            } else {
                0
            }
        }
        _ => return err(s, 0x500),
    };
    reply(s, value)
}
#[no_mangle]
pub unsafe extern "C" fn attachment_query(s: &mut State, target: u32, p: u32, key: u32) -> usize {
    if !check(s) {
        return 0;
    }
    let Some(at) = binding(target) else {
        return err(s, 0x500);
    };
    let i = s[at] as usize;
    let (ty, name, bits, a) = if i == 0 {
        let bits = match p {
            0x400 => 1,
            0x402 => s[DOUBLE],
            0x401 | 0x403 => 0,
            0x1801 => {
                if s[DEPTH_BITS] > 0 {
                    2
                } else {
                    0
                }
            }
            0x1802 => 0,
            _ => return err(s, 0x500),
        };
        (if bits != 0 { 0x8218 } else { 0 }, 0, bits, 0)
    } else {
        let Some(j) = point(p) else {
            return err(s, 0x500);
        };
        let a = table(s).frames[i].points[j];
        if a == 0 {
            (0, 0, 0, 0)
        } else {
            let id = (a & 0xffff) as usize;
            let (w, h, k) = shape(s, a);
            let bits = if w == 0 || h == 0 { 0 } else { k };
            if a & RENDER != 0 {
                (0x8d41, table(s).renders[id].name, bits, a)
            } else {
                (0x1702, texture::name(s, id as u32), bits, a)
            }
        }
    };
    let value = match key {
        0x8cd0 => ty,
        0x8cd1 if i != 0 || ty == 0 => name,
        _ if ty == 0 => return err(s, if i == 0 { 0x502 } else { 0x500 }),
        0x8cd2 if ty == 0x1702 => (a >> 20) & 15,
        0x8cd3 if ty == 0x1702 => {
            if texture::cube(s, (a & 0xffff) as usize) {
                0x8515 + (a >> 24)
            } else {
                0
            }
        }
        0x8cd4 if ty == 0x1702 && a & ARRAY != 0 => a >> 24,
        0x8cd4 if ty == 0x1702 => 0,
        0x8da7 if ty == 0x1702 => (a & LAYERED != 0) as u32,
        0x8212..=0x8215 => {
            if bits == 1 {
                8
            } else {
                0
            }
        }
        0x8216 if i == 0 && bits == 2 => s[DEPTH_BITS],
        0x8216 => {
            if bits & 2 != 0 {
                24
            } else {
                0
            }
        }
        0x8217 => {
            if bits & 4 != 0 {
                8
            } else {
                0
            }
        }
        0x8211 => {
            if i == 0 && bits == 4 {
                0x1405
            } else {
                0x8c17
            }
        }
        0x8210 => 0x2601,
        _ => return err(s, 0x500),
    };
    reply(s, value)
}

#[no_mangle]
pub unsafe extern "C" fn frame_parameter(
    s: &mut State,
    target: u32,
    mode: u32,
    key: u32,
    value: u32,
    set: bool,
) -> usize {
    if !check(s) {
        return 0;
    }
    let id = if mode == 0 {
        let Some(at) = binding(target) else {
            return err(s, 0x500);
        };
        s[at] as usize
    } else if target == 0 {
        0
    } else {
        if s[PTR] == 0 {
            return err(s, 0x502);
        }
        let i = find(table(s), false, target);
        if i == 0 || (!table(s).frames[i].live && mode != 2) {
            return err(s, 0x502);
        }
        if mode == 2 {
            edit(s).frames[i].live = true;
        }
        i
    };
    if mode == 2 {
        if !matches!(key, 0xc01 | 0xc02 | 0x8825..=0x8828) {
            return err(s, 0x500);
        }
        return reply(s, selected(s, id, key));
    }
    if (0x9310..=0x9314).contains(&key) {
        if id == 0 {
            return err(s, 0x502);
        }
        let k = (key - 0x9310) as usize;
        if set {
            if k != 4 && value > [8192, 8192, 256, 4, 1][k] {
                return err(s, 0x501);
            }
            changed(s, id);
            edit(s).frames[id].defaults[k] = if k == 4 { (value != 0) as u32 } else { value };
            return 0;
        }
        return reply(s, table(s).frames[id].defaults[k]);
    }
    if set {
        return err(s, 0x500);
    }
    let v = match key {
        0xc32 => (id == 0) as u32 * s[DOUBLE],
        0xc33 | 0x80a8 | 0x80a9 => 0,
        0x8b9b => 0x1908,
        0x8b9a => 0x1401,
        _ => return err(s, 0x500),
    };
    reply(s, v)
}

// Named operations save the binding by slot, so a deleted or reused name
// never changes which object is restored. The adapter restores in finally.
#[no_mangle]
pub unsafe extern "C" fn named_frame_target(s: &mut State, target: u32, n: u32) -> i32 {
    if !check(s) {
        return -1;
    }
    let rb = target == 0x8d41;
    let slot = if rb {
        RB
    } else if target == 0x8ca8 {
        READ
    } else {
        DRAW
    };
    let i = if n == 0 {
        0
    } else if s[PTR] != 0 {
        find(table(s), rb, n)
    } else {
        0
    };
    if (i == 0 && (rb || n != 0))
        || (i != 0
            && if rb {
                !table(s).renders[i].live
            } else {
                !table(s).frames[i].live
            })
    {
        fail(s, 0x502);
        return -1;
    }
    let old = s[slot];
    restore_target(s, target, i as u32);
    old as i32
}
#[no_mangle]
pub unsafe extern "C" fn restore_target(s: &mut State, target: u32, i: u32) {
    let slot = match target {
        0x8d41 => RB,
        0x8ca8 => READ,
        _ => DRAW,
    };
    if slot == DRAW && s[slot] != i {
        drain(s);
        s[DIRTY] = 1;
    }
    s[slot] = i;
}
#[no_mangle]
pub unsafe extern "C" fn attach_level(
    s: &mut State,
    target: u32,
    at: u32,
    name: u32,
    level: u32,
    layer: i32,
    whole: bool,
    named: bool,
) {
    if !check(s) {
        return;
    }
    let object = if name == 0 { None } else { texture::live(s, name) };
    let array = object.is_some_and(|id| texture::array(s, id));
    // The bound layer call checks array limits before the binding and point.
    if !whole && array && (level > 13 || !(0..256).contains(&layer)) {
        fail(s, 0x501);
        return;
    }
    let Some(b) = binding(target) else {
        fail(s, 0x500);
        return;
    };
    let i = s[b] as usize;
    if i == 0 && whole {
        fail(s, 0x502);
        return;
    }
    let Some(p) = point(at) else {
        fail(s, 0x500);
        return;
    };
    if i == 0 || (name != 0 && object.is_none()) {
        fail(s, 0x502);
        return;
    }
    let Some(id) = object else {
        set_attachment(s, i, p, at, 0);
        return;
    };
    let cube = texture::cube(s, id);
    // Only the named layer entry point accepts ordinary cube faces.
    let allowed = if whole {
        array || (!texture::is_buffer(s, id) && !texture::layered(s, id))
    } else {
        array || (named && cube)
    };
    if !allowed {
        fail(s, 0x502);
        return;
    }
    if level > 13 || (cube && !(0..6).contains(&layer)) {
        fail(s, 0x501);
        return;
    }
    let mut image = id as u32 | (level << 20) | ((layer as u32) << 24);
    if array {
        image |= ARRAY;
    }
    if whole && (array || cube) {
        image |= LAYERED;
    }
    set_attachment(s, i, p, at, image);
}
#[no_mangle]
pub unsafe extern "C" fn invalidate_attachments(
    s: &mut State,
    n: u32,
    count: i32,
    addr: *const u32,
    len: usize,
    w: i32,
    h: i32,
) {
    if !check(s) {
        return;
    }
    if n != 0 && !is_target(s, false, n) {
        fail(s, 0x502);
        return;
    }
    if count < 0 || w < 0 || h < 0 {
        fail(s, 0x501);
        return;
    }
    // Contents after invalidation are undefined. Like the JS reference, keep
    // existing bytes and validate the attachment list without allocating.
    for j in 0..len {
        let a = *addr.add(j);
        if n == 0 {
            if !matches!(a,0x400..=0x403|0x1800..=0x1802) {
                fail(s, 0x500);
                return;
            }
        } else if point(a).is_none() {
            fail(
                s,
                if (COLOR..COLOR + 32).contains(&a) {
                    0x502
                } else {
                    0x500
                },
            );
            return;
        }
    }
}

const BLIT_READY: usize = READ_H + 1;
const SKIPPED: usize = BLIT_READY + 1;
const _: () = assert!(SKIPPED < assembly::WORDS_END);
const TRANSFER: &str = r#"
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var filtering: sampler;
@group(0) @binding(2) var<uniform> transform: vec4f;
// Of two images of which one has no alpha: what is written is opaque.
override solid: bool = false;
fn out(c:vec4f) -> vec4f { return vec4f(c.rgb, select(c.a, 1., solid)); }
fn corner(n:u32) -> vec4f {
    return vec4f(select(-1.,3.,n==1u),select(-1.,3.,n==2u),0.,1.);
}
@vertex fn v(@builtin(vertex_index) n:u32) -> @builtin(position) vec4f { return corner(n); }
@fragment fn p(@builtin(position) xy:vec4f) -> @location(0) vec4f {
    let uv = xy.xy*transform.xy+transform.zw;
    if(any(uv<vec2f(0.)) || any(uv>=vec2f(1.))) {discard;}
    return out(textureSampleLevel(source, filtering, uv, 0.));
}
@fragment fn d(@builtin(position) xy:vec4f) -> @builtin(frag_depth) f32 {
    let uv = xy.xy*transform.xy+transform.zw;
    if(any(uv<vec2f(0.)) || any(uv>=vec2f(1.))) {discard;}
    return textureLoad(source, vec2i(uv*vec2f(textureDimensions(source))), 0).r;
}
@fragment fn u(@builtin(position) xy:vec4f) -> @location(0) vec4f {
    let uv = xy.xy*transform.xy+transform.zw;
    if(any(uv<vec2f(0.)) || any(uv>=vec2f(1.))) {discard;}
    return out(textureLoad(source, vec2i(uv*vec2f(textureDimensions(source))), 0));
}
@fragment fn m(@builtin(position) xy:vec4f) -> @location(0) vec4f {
    let last = textureDimensions(source)-1;
    let at = vec2u(xy.xy)*2;
    let to = min(at+1, last);
    return out((textureLoad(source, min(at, last), 0)+textureLoad(source, to, 0)
        +textureLoad(source, vec2u(to.x,min(at.y,last.y)), 0)
        +textureLoad(source, vec2u(min(at.x,last.x),to.y), 0))*.25);
}
@group(0) @binding(0) var volume: texture_3d<f32>;
@fragment fn x(@builtin(position) xy:vec4f) -> @location(0) vec4f {
    let last = textureDimensions(volume)-1;
    let at = vec3u(vec2u(xy.xy)*2, u32(transform.z));
    var sum = vec4f();
    for (var i = 0u; i < 8u; i++) {
        sum += textureLoad(volume, min(at+vec3u(i&1u, (i>>1u)&1u, i>>2u), last), 0);
    }
    return out(sum/8.);
}
struct Out {
    @builtin(position) pos: vec4f,
    @location(0) @interpolate(flat) delta: vec2i,
}
@vertex fn rectangle(@builtin(vertex_index) n:u32, @builtin(instance_index) packed:u32) -> Out {
    return Out(corner(n), vec2i(i32(packed << 16u) >> 16u, i32(packed) >> 16u));
}
@fragment fn c(in: Out) -> @location(0) vec4f {
    let xy = vec2i(in.pos.xy) + in.delta;
    return out(textureLoad(source, vec2i(xy.x, i32(textureDimensions(source).y)-1-xy.y), 0));
}
"#;
// The device's pipelines for these, and for a copy of a rectangle (42), made before the first.
pub unsafe fn ready_transfers(s: &mut State) {
    if s[BLIT_READY] == 0 {
        let (at, bytes) = (TRANSFER.as_ptr(), TRANSFER.len() as u32);
        emit(55, at as *const u32, bytes, (at as u32) & 3);
        s[BLIT_READY] = 1;
    }
}
// How a transfer reads: nearest, linear, or a depth into a depth.
pub const DEEP: u32 = 2;
/// Or texel by texel, of what no sampler filters, and the mean of four of those.
pub const LOADED: u32 = 3;
pub const AVERAGED: u32 = 4;
/// And of eight of a volume's, from the slice the transform's third says on.
pub const AVERAGED_DEEP: u32 = 6;
pub unsafe fn transfer(
    s: &mut State,
    src: u32,
    dst: u32,
    rect: [u32; 4],
    transform: [f32; 4],
    how: u32,
) {
    // Zero denotes the default attachment on each side. It can name
    // different surfaces when WGL selects a separate read DC.
    let same_image = src == dst && (src != 0 || s[READ_W] == 0);
    if same_image || rect[2] == 0 || rect[3] == 0 {
        return;
    }
    ready_transfers(s);
    // What no sampler filters is read texel by texel.
    let how = if how < DEEP && !texels::filtered(kept_in(s, src)) { LOADED } else { how };
    let [x, y, w, h] = rect;
    let [a, b, c, d] = transform.map(f32::to_bits);
    emit(
        56,
        [src, dst, x, y, w, h, a, b, c, d, texels::drawn_as(kept_in(s, dst))
            | ((how != DEEP && solid(s, src, dst)) as u32) << 7].as_ptr(),
        11,
        how,
    );
}
#[no_mangle]
pub extern "C" fn unsupported_blits(s: &State) -> u32 {
    s[SKIPPED]
}
#[no_mangle]
pub unsafe extern "C" fn blit_frame(
    s: &mut State,
    src_x: i32,
    src_y: i32,
    sx: i32,
    sy: i32,
    dst_x: i32,
    dst_y: i32,
    dx: i32,
    dy: i32,
    mask: u32,
    filter: u32,
) {
    if !check(s) {
        return;
    }
    if mask & !0x4500 != 0 {
        fail(s, 0x501);
        return;
    }
    if !matches!(filter, 0x2600 | 0x2601) {
        fail(s, 0x500);
        return;
    }
    let linear = filter == 0x2601;
    if linear && mask & 0x500 != 0 {
        fail(s, 0x502);
        return;
    }
    if !ready(s) || framebuffer_status(s, 0x8ca8) != COMPLETE {
        fail(s, 0x506);
        return;
    }
    if mask & 0x400 != 0 {
        s[SKIPPED] += 1
    }
    if dx == dst_x || dy == dst_y || sx == src_x || sy == src_y {
        return;
    }
    let deep = if s[READ] == 0 { s[DEPTH_BITS] != 0 } else {
        table(s).frames[s[READ] as usize].points[4] != 0
    };
    let boxes = [src_x, src_y, sx, sy, dst_x, dst_y, dx, dy];
    if mask & 0x4000 != 0 && has(s, 1) {
        let Some(from) = source(s) else { return; };
        blit_one(s, from, boxes, linear as u32);
    }
    if mask & 0x100 != 0 && has(s, 2) && deep {
        let Some(from) = depth_source(s) else { return; };
        blit_one(s, from, boxes, DEEP);
    }
}
unsafe fn blit_one(s: &mut State, from: (u32, u32, u32), boxes: [i32; 8], how: u32) {
    let (sw, sh, src) = from;
    let [src_x, src_y, sx, sy, dst_x, dst_y, dx, dy] = boxes;
    let w = s[W] as i32;
    let h = s[H] as i32;
    let left = dst_x.min(dx).clamp(0, w);
    let right = dst_x.max(dx).clamp(0, w);
    let bottom = dst_y.min(dy).clamp(0, h);
    let top = dst_y.max(dy).clamp(0, h);
    if right == left || bottom == top {
        return;
    }
    let mut rect = [
        left as u32,
        bottom as u32,
        (right - left) as u32,
        (top - bottom) as u32,
    ];
    let a = (sx as f64 - src_x as f64) / (dx as f64 - dst_x as f64) / sw as f64;
    let mut b = (sy as f64 - src_y as f64) / (dy as f64 - dst_y as f64) / sh as f64;
    let c = src_x as f64 / sw as f64 - dst_x as f64 * a;
    let mut d = src_y as f64 / sh as f64 - dst_y as f64 * b;
    if src == 0 {
        b = -b;
        d = 1. - d;
    }
    if !offscreen(s) {
        d += h as f64 * b;
        b = -b;
        rect[1] = (h - top) as u32;
    }
    let transform = [a as f32, b as f32, c as f32, d as f32];
    drain(s);
    if offscreen(s) {
        let f = table(s).frames[s[DRAW] as usize];
        if how == DEEP {
            transfer(s, src, device_image(f.points[4]), rect, transform, how);
            return;
        }
        for slot in f.draw {
            if slot != 0 {
                let into = device_image(f.points[(slot - COLOR) as usize]);
                transfer(s, src, into, rect, transform, how)
            }
        }
    } else {
        transfer(s, src, 0, rect, transform, how)
    }
}
#[no_mangle]
pub unsafe extern "C" fn mipmap(s: &mut State, n: u32, named: bool) -> bool {
    if !check(s) {
        return true;
    }
    let id = if named {
        let Some(id) = texture::live(s, n) else {
            return fail(s, 0x502);
        };
        if texture::slot(s, id) >= texture::BUFFER_SLOT && !texture::rows(s, id) {
            return fail(s, 0x500);
        }
        id
    } else {
        match n {
            0xde0 => texture::bound_line(s),
            0xde1 | 0x8513 => s[unit_at(s[UNIT] as usize) + (n == 0x8513) as usize] as usize,
            0x806f | 0x8c18 | 0x8c1a | 0x9009 => texture::volume_id(s, n).unwrap(),
            _ => return fail(s, 0x500),
        }
    };
    drain(s);
    if texture::layered(s, id) { return texture::array_mipmap(s, id); }
    encoder::mipmap(s, id)
}

pub const OUTPUTS: usize = SKIPPED + 1;
pub(super) const ONLY: usize = OUTPUTS + 1;
const _: () = assert!(ONLY < HIGH_UNITS);
// What the pass draws into: four colours, and the depth and stencil.
const ATTACHED: usize = raster::BOXES + raster::EXTRA_WORDS;
/// Whether the pass holds its depth to be read alone, as a draw samples it.
const READS: usize = ATTACHED + 5;
/// Whether the image a call gives lies in this memory, in its record, and not in the program's.
pub(super) const IMAGE_HERE: usize = READS + 1;
/// The last command left out, and its error for the host to say (`renderer.rs` left_out).
pub(super) const LEFT_OUT: usize = IMAGE_HERE + 1;
/// What each colour of the pass is kept in, six bits each (`texels.rs`).
pub(super) const FORMATS: usize = LEFT_OUT + 1;
/// The colour of a clear, of eight bits a channel: one that is a draw takes it with the draw.
pub(super) const CLEAR_WORD: usize = FORMATS + 1;
/// Of what the clear's numbers are: floats, 1 signed, 2 not.
pub(super) const CLEARS_WHOLE: usize = CLEAR_WORD + 1;
const _: () = assert!(CLEARS_WHOLE < HIGH_UNITS);
// Its place is the adapter's too (`device.mjs`, clear).
const _: () = assert!(CLEAR_WORD == 264264);

// A texture a draw samples that its pass draws into: GL has it undefined, and
// WebGPU refuses the pass. None of it is read, but the depth of a draw that
// writes none: that pass holds it read-only. Whether nothing is to be read.
pub(super) unsafe fn feeds_back(s: &mut State, id: usize) -> bool {
    if !drawn_into(s, id) { return false; }
    if own(s[ATTACHED + 4], id) && s[PIPE + 2] & 1 == 0 {
        hold_depth(s, true);
        return false;
    }
    true
}
fn own(a: u32, id: usize) -> bool {
    a & (RENDER | ARRAY) == 0 && (a & 0xffff) as usize == id
}
pub(super) fn drawn_into(s: &State, id: usize) -> bool {
    offscreen(s) && id != 0 && (0..5).any(|k| own(s[ATTACHED + k], id))
}

// Draws queued are of the pass as it was.
pub(super) unsafe fn hold_depth(s: &mut State, read: bool) {
    if s[READS] == read as u32 { return; }
    drain(s);
    s[READS] = read as u32;
    emit(63, core::ptr::null(), read as u32, 0);
}

// For indexed or layered clears, address each selected view explicitly.
// Depth and stencil are shared and must be cleared at most once.
pub unsafe fn clear(s: &mut State, p: &[u32], mode: u32) {
    hold_depth(s, false);
    if !offscreen(s) {
        if s[ONLY] <= 1 {
            emit(1, p.as_ptr(), 1, mode);
        }
        return;
    }
    let f = table(s).frames[s[DRAW] as usize];
    let layered = f.points.iter().any(|a| a & LAYERED != 0);
    if !layered && s[OUTPUTS] <= 1 && s[ONLY] == 0 {
        emit(1, p.as_ptr(), 1, mode);
        return;
    }
    let w = s[W];
    let h = s[H];
    if mode & 0x4000 != 0 {
        for (j, &slot) in f.draw.iter().enumerate() {
            if slot == 0 || (s[ONLY] != 0 && s[ONLY] != 1 + j as u32) {
                continue;
            }
            let channels = (raster::masks(s) >> (4 * j)) & 15;
            let a = f.points[(slot - COLOR) as usize];
            if a == 0 || channels == 0 {
                continue;
            }
            for face in 0..image_layers(s, a) {
                let id = device_image(a | (face << 24));
                let name = texels::drawn_as(kept_in(s, id));
                emit(51, [id, 0, w, h, 0, 0, 0, name].as_ptr(), 9, 1);
                emit(1, p.as_ptr(), 1, 0x4000 | (channels << 16));
                s[DIRTY] = 1;
            }
        }
    }
    if mode & 0x500 != 0 {
        let z = device_image(f.points[4].max(f.points[5]));
        emit(51, [0, z, w, h, 0, 0, 0, 0].as_ptr(), s[BITS] & 6, 1);
        emit(1, p.as_ptr(), 1, mode & !0xf4000);
        s[DIRTY] = 1;
    }
}
#[no_mangle]
pub unsafe extern "C" fn clear_output(
    s: &mut State,
    buffer: u32,
    index: u32,
    kind: u32,
    x: f64,
    y: f64,
    z: f64,
    w: f64,
) {
    let [[a, b], [c, d], [e, f], [g, h]] = [x, y, z, w].map(listed::halves);
    if listed::keep_words(s, Listed::ClearBuffer, &[buffer, index, kind, a, b, c, d, e, f, g, h]) {
        return;
    }
    if !check(s) {
        return;
    }
    let mask = match buffer {
        0x1800 if kind != 3 => 0x4000,
        0x1801 if kind == 0 => 0x100,
        0x1802 if kind == 1 => 0x400,
        0x84f9 if kind == 3 => 0x500,
        _ => {
            fail(s, 0x500);
            return;
        }
    };
    if index >= if buffer == 0x1800 { 4 } else { 1 } {
        fail(s, 0x501);
        return;
    }
    let old = [
        s[CLEAR],
        s[CLEAR + 1],
        s[CLEAR + 2],
        s[CLEAR + 3],
        s[CLEARZ],
        s[CLEARS],
    ];
    if mask == 0x4000 {
        s[ONLY] = index + 1;
        // The program's own numbers: a float holds whole ones to 2^24 alone.
        for (j, v) in [x, y, z, w].iter().enumerate() {
            s[CLEAR + j] = if kind == 0 { (*v as f32).to_bits() } else { *v as i64 as u32 }
        }
        s[CLEARS_WHOLE] = kind;
    }
    if mask & 0x100 != 0 {
        s[CLEARZ] = (x.clamp(0., 1.) as f32).to_bits()
    }
    if mask & 0x400 != 0 {
        s[CLEARS] = (if kind == 3 { y } else { x }) as i32 as u32
    }
    raster::clear(s, &[mask]);
    s[CLEAR..CLEAR + 4].copy_from_slice(&old[..4]);
    s[CLEARZ] = old[4];
    s[CLEARS] = old[5];
    s[ONLY] = 0;
    s[CLEARS_WHOLE] = 0;
}

// Raw device copies use an existing image name, independent of framebuffer
// bindings and of the pixel pack/unpack state. The key is the same one used
// by readback: physical slot, mip level and first layer.
struct CopyImage {
    key: u32,
    w: u32,
    h: u32,
    layers: u32,
    samples: u32,
    internal: u32,
    storage: u32,
}

impl CopyImage {
    fn layout(&self) -> [u16; 3] {
        COPY_FORMATS
            .binary_search_by_key(&self.internal, |row| row[0] as u32)
            .map_or([0, 0, 0], |i| COPY_FORMATS[i])
    }
    fn fits(&self, x: u32, y: u32, z: u32, w: u32, h: u32, d: u32, block: bool) -> bool {
        w <= self.w
            && h <= self.h
            && d <= self.layers
            && x <= self.w - w
            && y <= self.h - h
            && z <= self.layers - d
            && (!block
                || ((x | y) & 3 == 0
                    && (w & 3 == 0 || x + w == self.w)
                    && (h & 3 == 0 || y + h == self.h)))
    }
}

fn copy_target(target: u32) -> bool {
    matches!(
        target,
        0x8d41
            | 0xde0
            | 0xde1
            | 0x806f
            | 0x8c18
            | 0x8c1a
            | 0x8513
            | 0x84f5
            | 0x9009
            | 0x9100
            | 0x9102
    )
}

// Mirror the four queries supported by the reference renderer. A valid
// empty sample list (0) and an invalid target or pname (-1) are distinct.
#[no_mangle]
pub unsafe extern "C" fn internal_format(
    s: &mut State, target: u32, internal: u32, key: u32,
) -> i32 {
    if !check(s) {
        return -1;
    }
    if !copy_target(target) && target != 0x8c2a {
        fail(s, 0x500);
        return -1;
    }
    let known = matches!(internal, 0x1901..=0x1903 | 0x1906..=0x190a | 0x8227 | 0x84f9)
        || QUERY_FORMATS.binary_search_by_key(&internal, |&k| k as u32).is_ok();
    match key {
        0x826f => reply(s, known as u32) as i32,
        0x8270 => reply(s, if known { internal } else { 0 }) as i32,
        0x9380 | 0x80a9 => {
            let multi = matches!(target, 0x8d41 | 0x9100 | 0x9102);
            let max = if known && multi { query(s, 0x8d57) } else { 1 };
            let count = max.ilog2();
            if key == 0x9380 {
                return reply(s, count) as i32;
            }
            for i in 0..count {
                let bits = ((max >> i) as f64).to_bits();
                let at = read_state::RESULT + 2 * i as usize;
                s[at] = bits as u32;
                s[at + 1] = (bits >> 32) as u32;
            }
            count as i32
        }
        _ => {
            fail(s, 0x500);
            -1
        }
    }
}

unsafe fn image_of(s: &State, name: u32, target: u32, level: u32) -> Result<CopyImage, u32> {
    if target == 0x8d41 {
        if level != 0 || s[PTR] == 0 {
            return Err(0x501);
        }
        let tab = table(s);
        let id = find(tab, true, name);
        let rb = tab.renders[id];
        if !rb.live {
            return Err(0x501);
        }
        if kind(rb.format) != 1 {
            return Err(0x502);
        }
        return Ok(CopyImage {
            key: RENDER | id as u32,
            w: rb.w,
            h: rb.h,
            layers: 1,
            samples: rb.samples.max(1),
            internal: rb.format,
            storage: texels::stored(rb.format),
        });
    }
    let id = texture::live(s, name).ok_or(0x501u32)?;
    let cube = texture::cube(s, id);
    if target != if cube { 0x8513 } else if texture::rectangle(s, id) { 0x84f5 } else { 0xde1 } {
        return Err(0x501);
    }
    let (w, h, internal) = encoder::image_level(s, id, 0, level);
    if w == 0 {
        return Err(0x501);
    }
    if (cube && !texture::all_faces(s, id, 1 << level))
        || (level > 0 && encoder::immutable(s, id) == 0 && !encoder::complete(s, id, cube))
    {
        return Err(0x502);
    }
    Ok(CopyImage {
        key: id as u32 | level << 20,
        w,
        h,
        layers: if cube { 6 } else { 1 },
        samples: 1,
        internal,
        storage: encoder::image_storage(s, id),
    })
}

#[no_mangle]
pub unsafe extern "C" fn copy_image(
    s: &mut State,
    source: u32,
    source_target: u32,
    source_level: u32,
    sx: u32,
    sy: u32,
    sz: u32,
    dest: u32,
    dest_target: u32,
    dest_level: u32,
    dx: u32,
    dy: u32,
    dz: u32,
    w: u32,
    h: u32,
    d: u32,
) {
    if !check(s) {
        return;
    }
    if !copy_target(source_target) || !copy_target(dest_target) {
        fail(s, 0x500);
        return;
    }
    let from = match image_of(s, source, source_target, source_level) {
        Ok(v) => v,
        Err(e) => {
            fail(s, e);
            return;
        }
    };
    let to = match image_of(s, dest, dest_target, dest_level) {
        Ok(v) => v,
        Err(e) => {
            fail(s, e);
            return;
        }
    };
    let a = from.layout();
    let b = to.layout();
    if !from.fits(sx, sy, sz, w, h, d, a[2] != 0) || !to.fits(dx, dy, dz, w, h, d, b[2] != 0) {
        fail(s, 0x501);
        return;
    }
    // A native block cannot be copied to the RGBA fallback allocation.
    if from.samples != to.samples
        || from.storage != to.storage
        || (from.internal != to.internal && (a[1] == 0 || a[1] != b[1]))
    {
        fail(s, 0x502);
        return;
    }
    if w == 0 || h == 0 || d == 0 {
        return;
    }
    let shared = from.key == to.key && sz.abs_diff(dz) < d;
    if shared && sx == dx && sy == dy && sz == dz {
        return;
    }
    let round = |n: u32| if texels::plain(from.storage) { n } else { (n + 3) & !3 };
    drain(s);
    emit(
        57,
        [sx, sy, dx, dy, round(w), round(h), d, shared as u32].as_ptr(),
        from.key | sz << 24,
        to.key | dz << 24,
    );
}
