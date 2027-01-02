/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What a shader writes through views, and a compute shader's run. A buffer is written as words, a
//! texture as a GPU stores it, or as words too where it makes atomic operations or packs a format no
//! GPU stores: its texels are copied out before and back after. Where nothing is bound what is
//! written goes nowhere.
use crate::device::{Device, Held, STAGES};
use crate::bindings::Bound;
use crate::frame::{Frame, Grid, Numbers};
use crate::library::texel;
use crate::objects::{translated, Object, Program, Range};
use crate::passes::COMPUTED;
use crate::said::{lacks, Said};
use crate::shader::{dimension, returned, Options, Structure, Uav};
use crate::table::*;
use crate::wire::Request;
use crate::{dxbc, stages, textures};
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

pub const SLOTS_WRITTEN: usize = 64;
/// An initial count that leaves the one there is.
const KEPT: u32 = u32::MAX;
/// The stages that write, as `Setting::stage` has them.
pub const PIXEL: usize = 1;
const COMPUTE: usize = 3;
/// Which of them writes what a stage may not read.
fn writer(stage: usize) -> usize {
    if stage == COMPUTE { COMPUTE } else { PIXEL }
}

/// A view a shader writes through.
pub struct Written {
    pub from: u32,
    pub seen: Seen,
    /// What an append view counts by, as first used; and the count a binding gave it, if one that
    /// is not there yet.
    counter: Number,
    count: Option<u32>,
}
pub enum Seen {
    /// The format, the first, how many and the bytes of one, and those words on the GPU.
    Elements([u32; 4], Number),
    Texels(Texels),
}
/// A level of a texture, and some of its layers, or all of a volume's.
pub struct Texels {
    texture: Number,
    format: Format,
    /// The DXGI format the program asked for.
    pub asked: u32,
    pub of: Range,
    /// The first layer or slice, and how many.
    slices: (u32, u32),
    /// It in each shape a shader has asked for.
    made: Vec<(ViewDimension, Number)>,
    words: Option<InWords>,
}
/// A texture's texels one after another in a buffer, rows as a copy lays them out.
struct InWords {
    buffer: Number,
    room: u32,
    /// The texels of a row, the rows, the width and the layers, as the shader is told.
    told: Number,
}

/// A slot a shader writes through.
pub struct Writes {
    pub slot: u32,
    /// Whether an append view's count is used.
    pub counts: bool,
    /// Of a texture, the format it is declared in where none is bound: what is written there goes
    /// nowhere, and the rest of what the shader writes does not with it.
    stands: Option<Format>,
    /// Whether atomic operations are made on that texture, which a GPU makes on buffers alone.
    atomic: bool,
    /// A buffer's typed elements, whose format says how they are packed.
    elements: bool,
}
impl Writes {
    pub fn of(one: &Uav) -> Self {
        let texture = one.structure == Structure::Typed && one.dimension != dimension::BUFFER;
        Self { slot: one.slot, counts: one.counted, atomic: texture && one.words,
            elements: one.structure == Structure::Typed && !texture, stands: texture.then_some(match one.returned {
            returned::UINT => Format::R32Uint,
            returned::SINT => Format::R32Sint,
            _ => Format::R32Float,
        }) }
    }
    /// Whether the texels of a texture there are written as words (`translate.rs` says the same).
    fn as_words(&self, format: Format) -> bool {
        self.stands.is_some() && (self.atomic || texel(Format::NAMES[format as usize]).is_some())
    }
}

/// Whether a GPU stores texels of a format, or is asked nothing of it.
pub fn stored(format: Format) -> bool {
    use Format::*;
    matches!(format, R32Float | R32Uint | R32Sint | Rg32Float | Rg32Uint | Rg32Sint | Rgba32Float
        | Rgba32Uint | Rgba32Sint | Rgba16Float | Rgba16Uint | Rgba16Sint | Rgba8Unorm
        | Rgba8Snorm | Rgba8Uint | Rgba8Sint)
}

impl Written {
    /// What the GPU has of it alone.
    pub fn leave(self, frame: &mut Frame) {
        match self.seen {
            Seen::Elements(_, told) if told != NONE => frame.leave(Kind::Buffer, told),
            Seen::Texels(texels) => {
                texels.made.into_iter().for_each(|one| frame.leave(Kind::View, one.1));
                if let Some(words) = texels.words {
                    frame.rest(words.buffer, words.room);
                    frame.leave(Kind::Buffer, words.told);
                }
            }
            _ => (),
        }
        if self.counter != NONE {
            frame.leave(Kind::Buffer, self.counter);
        }
    }
    /// Where it counts, with the count a binding gave it there.
    fn counted(&mut self, frame: &mut Frame) -> Number {
        if self.counter == NONE {
            self.counter = frame.buffer(COUNTER);
            self.count.get_or_insert(0);
        }
        if let Some(count) = self.count.take() {
            frame.write_after(self.counter, 0, &count.to_le_bytes());
        }
        self.counter
    }
}
/// The bytes of a counter's buffer, the least that any has.
const COUNTER: u32 = 256;

fn written(number: u32, objects: &mut [Held]) -> Option<&mut Written> {
    match &mut objects[number as usize].object {
        Object::Written(one) => Some(one),
        _ => None,
    }
}
/// The texture a view has, in the shape and the format the shader declares.
pub fn texels(number: u32, shape: ViewDimension, format: Format, objects: &mut [Held],
    numbers: &mut Numbers, said: &mut Said) -> Option<Number>
{
    let one = written(number, objects)?;
    let texels = match &mut one.seen {
        Seen::Texels(texels) if texels.format == format
            && texels.of.volume == (shape == ViewDimension::Three) => texels,
        _ => {
            said.diverge("a texture a shader writes in a format WebGPU does not store, or views in \
                another, is written into nothing");
            return None;
        }
    };
    if let Some(one) = texels.made.iter().find(|one| one.0 == shape) {
        return Some(one.1);
    }
    let layers = if shape == ViewDimension::Two { (texels.of.layers.0, 1) } else { texels.of.layers };
    let view = numbers.make(Kind::View, &Words::view(&View { texture: texels.texture, format, shape,
        levels: texels.of.levels, layers, aspect: Aspect::All }));
    texels.made.push((shape, view));
    Some(view)
}
/// The buffer a view is of.
pub fn bytes(number: u32, objects: &mut [Held], said: &mut Said) -> Option<Number> {
    let one = written(number, objects)?;
    if let Seen::Texels(texels) = &one.seen {
        if texels.words.is_none() {
            said.diverge("a texture bound where the shader writes a buffer is written into nothing");
        }
        return texels.words.as_ref().map(|words| words.buffer);
    }
    match &objects[one.from as usize].object {
        Object::Buffer(buffer) if buffer.gpu != NONE => Some(buffer.gpu),
        _ => None,
    }
}
/// What a view says of its elements.
pub fn told(number: u32, objects: &mut [Held], frame: &mut Frame) -> Option<Number> {
    let (elements, told) = match &mut written(number, objects)?.seen {
        Seen::Elements(elements, told) => (elements, told),
        Seen::Texels(texels) => return texels.words.as_ref().map(|words| words.told),
    };
    if *told == NONE {
        *told = frame.told(elements);
    }
    Some(*told)
}
pub fn counter(number: u32, objects: &mut [Held]) -> Option<Number> {
    written(number, objects).map(|one| one.counter)
}

/// The formats a shader packs an element in its own way for: one of them is known as it is made.
fn packed(format: u32) -> Option<Format> {
    use Format::{R16Float, R16Sint, R16Snorm, R16Uint, R16Unorm, R8Sint, R8Snorm, R8Uint, R8Unorm,
        Rg11b10, Rg16Snorm, Rg16Unorm, Rg8Sint, Rg8Snorm, Rg8Uint, Rg8Unorm, Rgb10a2Uint,
        Rgb10a2Unorm};
    let format = match format {
        24 => Rgb10a2Unorm,
        25 => Rgb10a2Uint,
        26 => Rg11b10,
        35 => Rg16Unorm,
        37 => Rg16Snorm,
        49 => Rg8Unorm,
        50 => Rg8Uint,
        51 => Rg8Snorm,
        52 => Rg8Sint,
        54 => R16Float,
        56 => R16Unorm,
        57 => R16Uint,
        58 => R16Snorm,
        59 => R16Sint,
        61 => R8Unorm,
        62 => R8Uint,
        63 => R8Snorm,
        64 => R8Sint,
        _ => return None,
    };
    Some(format)
}

/// The format each slot of a shader is declared in, by what is bound there.
pub fn formats(program: &Program, bound: &Bound, objects: &[Held], mut each: impl FnMut(u32, Format)) {
    for one in &program.writes {
        let view = bound.writes.get(one.slot as usize).copied().unwrap_or(0);
        if let (true, Object::Written(Written { seen: Seen::Elements(told, _), .. })) =
            (one.elements, &objects[view as usize].object)
        {
            if let Some(format) = packed(told[0]) {
                each(one.slot, format);
            }
        }
        let Some(stands) = one.stands else { continue };
        let format = match &objects[view as usize].object {
            Object::Written(Written { seen: Seen::Texels(texels), .. }) => texels.format,
            _ => stands,
        };
        if !stored(format) && !one.as_words(format) {
            lacks(&format!("a texture written through a view, kept in {}",
                Format::NAMES[format as usize]));
        }
        each(one.slot, format);
    }
}

impl Device {
    pub fn read_written(&mut self, request: &mut Request) -> Option<Object> {
        let [of, is_texture, format, first, second, third] = request.some();
        let (from, seen) = if is_texture == 0 {
            let Object::Buffer(_) = self.objects.get(of as usize)?.object else { return None };
            (of, Seen::Elements([format, first, second, third], NONE))
        } else {
            let number = self.seen_as(of, format).unwrap_or(of);
            let image = match &mut self.objects.get_mut(number as usize)?.object {
                Object::Image(image) => image,
                Object::Unmade => return Some(Object::Unmade),
                _ => return None,
            };
            image.kin.settled = true;
            let asked = format;
            let (format, _) = textures::seen(image, format, &self.can);
            let (layers, slices) = (if image.volume { (0, 1) } else { (second, third) },
                (second, third));
            (number, Seen::Texels(Texels { texture: image.gpu, format, asked, slices,
                made: Vec::new(), words: None,
                of: Range { texture: image.serial, memory: image.kin.memory, volume: image.volume,
                    levels: (first, 1), layers } }))
        };
        Some(Object::Written(Written { from, seen, counter: NONE, count: None }))
    }

    /// What a stage writes through from a slot on, and the count each append view goes on from. The
    /// pixels' are all there are.
    pub fn set_written(&mut self, stage: usize, first: usize, numbers: &[u32], counts: &[u32]) {
        let writes = &mut self.now.stage(stage).writes;
        let Some(slots) = writes.get(first..first + numbers.len()).map(|_| first..first + numbers.len())
        else {
            return;
        };
        if stage == PIXEL {
            writes.fill(0);
        }
        writes[slots].copy_from_slice(numbers);
        for (&number, &count) in numbers.iter().zip(counts).filter(|one| *one.1 != KEPT) {
            if let Some(one) = written(number, &mut self.objects) {
                one.count = Some(count);
            }
        }
        for reader in (0..STAGES).filter(|&one| writer(one) == stage) {
            for slot in 0..128 {
                let view = self.now.stage(reader).views[slot];
                if view != 0 && self.is_written(reader, view) {
                    self.now.stage(reader).views[slot] = 0;
                    self.said.diverge("a shader resource bound to be written through is unbound from \
                        the shader stages, as the runtime does");
                }
            }
        }
    }
    /// Whether what a view of a stage reads is written beside it.
    pub fn is_written(&mut self, stage: usize, view: u32) -> bool {
        let Self { now, objects, .. } = self;
        let all = &now.stage(writer(stage)).writes;
        let of = |number: u32| match &objects[number as usize].object {
            Object::Written(one) => Some(one),
            _ => None,
        };
        match &objects[view as usize].object {
            Object::View(view) => all.iter().filter_map(|&one| of(one)).any(|one| {
                matches!(&one.seen, Seen::Texels(texels) if texels.of.meets(&view.of))
            }),
            Object::BufferView(view) => all.iter().filter_map(|&one| of(one)).any(|one| {
                one.from == view.buffer
            }),
            _ => false,
        }
    }

    /// The views a stage's shader writes through, with the slots they are in.
    fn all_written(&mut self, stage: usize) -> Vec<(u32, bool, bool)> {
        let program = self.now.stage(stage).program;
        let Object::Program(program) = &self.objects[program as usize].object else {
            return Vec::new();
        };
        // Of most draws.
        if program.writes.is_empty() {
            return Vec::new();
        }
        let writes = self.now.stage(stage).writes;
        program.writes.iter().filter_map(|one| {
            let number = writes.get(one.slot as usize).copied()?;
            let Object::Written(view) = &self.objects[number as usize].object else { return None };
            let as_words = matches!(&view.seen, Seen::Texels(texels) if one.as_words(texels.format));
            Some((number, one.counts, as_words))
        }).collect()
    }
    /// The numbers of those, which a pass has all its draws write.
    pub fn written_by(&mut self, stage: usize) -> Vec<u32> {
        self.all_written(stage).into_iter().map(|one| one.0).collect()
    }
    /// What a shader of a stage writes has its turn: the clears that wait on it are made, its counts
    /// are where it goes on from, and the texels it writes as words are in them.
    pub fn ready_written(&mut self, stage: usize) {
        for (number, counts, as_words) in self.all_written(stage) {
            let Some(one) = written(number, &mut self.objects) else { continue };
            if counts {
                one.counted(&mut self.frame);
            }
            let from = one.from;
            if let Seen::Texels(Texels { of, .. }) = &one.seen {
                let of = *of;
                self.reach(from, &of, true, false);
                self.frame.settle(of.texture, &mut self.said);
                self.touch(from);
                if as_words {
                    self.carry_words(number, true);
                }
            } else {
                self.write_unknown(from);
            }
        }
    }
    /// The texels it wrote as words are the textures' again.
    pub fn give_written(&mut self, stage: usize) {
        for (number, _, as_words) in self.all_written(stage) {
            if as_words {
                self.carry_words(number, false);
            }
        }
    }
    /// A texture's texels into words or out of them, after what was drawn.
    fn carry_words(&mut self, number: u32, out: bool) {
        let Self { objects, frame, .. } = self;
        let Object::Written(Written { from, .. }) = &objects[number as usize].object else { return };
        let Object::Image(image) = &objects[*from as usize].object else { return };
        let bytes = image.kept.bytes;
        let sides = |level| [image.side(level, 0), image.side(level, 1)];
        let Some(Written { seen: Seen::Texels(Texels { of, .. }), .. }) =
            (match &objects[number as usize].object {
                Object::Written(one) => Some(one),
                _ => None,
            }) else { return };
        let [width, height] = sides(of.levels.0);
        let Some(Written { seen: Seen::Texels(texels), .. }) = written(number, objects) else { return };
        let (pitch, slices) = ((width * bytes).next_multiple_of(256), texels.slices);
        let words = texels.words.get_or_insert_with(|| {
            let room = (pitch * height * slices.1).next_power_of_two();
            InWords { buffer: frame.buffer(room), room,
                told: frame.told(&[pitch / bytes, height, width, slices.1]) }
        });
        let place = Place { texture: texels.texture, level: texels.of.levels.0, x: 0, y: 0,
            z: slices.0, aspect: Aspect::All };
        let rows = Rows { offset: 0, bytes: pitch, rows: height };
        let size = [width, height, slices.1];
        if out {
            frame.read_image(&place, words.buffer, &rows, size);
        } else {
            frame.write_image(words.buffer, &rows, &place, size);
        }
    }

    /// The count of an append view into a buffer.
    pub fn copy_count(&mut self, to: u32, offset: u32, view: u32) {
        let Some(one) = written(view, &mut self.objects) else { return };
        let counter = one.counted(&mut self.frame);
        let most = if let Seen::Elements([_, _, count, _], _) = one.seen { count } else { 0 };
        self.copy_word(counter, to, offset, most);
    }

    /// The compute shader bound, over a grid of groups.
    pub fn dispatch(&mut self, grid: Grid) {
        let Object::Program(_) = &self.objects[self.now.compute.program as usize].object else {
            return;
        };
        let key = self.compute_pass();
        if let Err(why) = &self.passes[&key] {
            let why = format!("a dispatch was skipped: {why}");
            self.said.lose(&why);
            return;
        }
        self.ready_textures(&[COMPUTE]);
        self.ready_written(COMPUTE);
        self.run_bound(&key, COMPUTE, grid);
        self.give_written(COMPUTE);
    }
    /// The pass of it, by the formats it writes textures in.
    fn compute_pass(&mut self) -> Vec<u32> {
        let number = self.now.compute.program;
        let mut key: Vec<u32> = [COMPUTED, self.serial(number)].into();
        let Object::Program(program) = &self.objects[number as usize].object else { return key };
        let mut all = Vec::new();
        formats(program, &self.now.compute, &self.objects, |slot, format| {
            key.extend([slot, format as u32]);
            all.push((slot, Format::NAMES[format as usize]));
        });
        if !self.passes.contains_key(&key) {
            let made = self.link_compute(number, all);
            self.passes.insert(key.clone(), made);
        }
        key
    }
    fn link_compute(&mut self, number: u32, formats: Vec<(u32, &'static str)>)
        -> Result<crate::passes::Pass, String>
    {
        let damaged = || String::from("a shader whose program is damaged");
        let Object::Program(program) = &self.objects[number as usize].object else {
            return Err(damaged());
        };
        let bytes = program.bytes.clone();
        let container = dxbc::read(&bytes).ok_or_else(damaged)?;
        let shader = translated(&container, &Options { formats, ..Options::default() })
            .ok_or_else(damaged)?;
        self.of_shader(stages::compute(&shader), &[], Vec::new())
    }
}
