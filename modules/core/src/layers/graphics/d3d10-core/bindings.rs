/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What a stage of a draw binds: the layout its shader asks for, and the group of what the program
//! has bound there, found again by what is in it.
use crate::declare::{self, binding, Dimension, Entry, Kind as Asked};
use crate::frame::{any_usage, Frame, Numbers};
use crate::objects::{Buffer, Laid, Object, View};
use crate::said::{cannot, lacks, Said};
use crate::table::*;
use crate::writes::{self, SLOTS_WRITTEN};
use alloc::collections::BTreeMap;
use alloc::format;
use alloc::vec::Vec;
use core::cell::Cell;

/// The constant buffers of a stage bound at an offset given with each draw: a pipeline's two share
/// the eight every GPU allows. The group is then the same wherever their bytes lie.
const MOVED: usize = 4;
/// The frames a group waits to be found again.
const RESTS: u32 = 60;
const TEXTURE_BINDING: u32 = 4;
const STORAGE_BINDING: u32 = 8;
const COPY_DST: u32 = 2;
/// The bytes a vertex stream nothing is bound to is read through.
const NOTHING: u32 = 16;

enum Takes {
    Constants(u32),
    /// Where each stream the stage reads itself begins.
    Pulls,
    Pulled(usize),
    Texture(Sampled, ViewDimension, bool),
    Sampler(SamplerBinding),
    /// The depth a pixel shader tests itself against, and whether it has several samples.
    Early(bool),
    /// A buffer's bytes, through the view in the slot, and what the view says of them.
    Elements(usize),
    Told(usize),
    /// The same of what is written: its bytes, what the view says of them, its count, and a texture's
    /// texels.
    Put(usize),
    PutTold(usize),
    Counted(usize),
    Stored(usize, Access, ViewDimension, Format),
}
struct Bind {
    binding: u32,
    takes: Takes,
    /// At an offset given with each draw.
    moved: bool,
}
pub struct Bindings {
    pub layout: Number,
    binds: Vec<Bind>,
}

/// All a shader may see of a constant buffer.
pub const WHOLE: [u32; 2] = [0, 4096];
/// A part of a constant buffer as it was laid among a frame's uniforms.
#[derive(Clone, Copy, Default)]
pub struct Part {
    buffer: u32,
    window: [u32; 2],
    /// Which change of any buffer its bytes are of.
    change: u32,
    laid: Laid,
}
/// The stage's half of what the program has bound, by slot, in the program's numbers.
#[derive(Clone)]
pub struct Bound {
    pub program: u32,
    pub constants: [u32; 14],
    /// What the shader sees of each: its first constant, and how many.
    pub windows: [[u32; 2]; 14],
    /// Where the bytes of a part were last laid.
    pub seen: [Cell<Part>; 14],
    pub views: [u32; 128],
    pub samplers: [u32; 16],
    /// What it writes through.
    pub writes: [u32; SLOTS_WRITTEN],
}
impl Default for Bound {
    fn default() -> Self {
        Self { program: 0, constants: [0; 14], windows: [WHOLE; 14],
            seen: core::array::from_fn(|_| Cell::default()), views: [0; 128], samplers: [0; 16],
            writes: [0; SLOTS_WRITTEN] }
    }
}

/// What the streams a vertex stage reads itself are bound by.
pub struct Pulls<'a> {
    /// Each one's start, stride, length and first instance, and then the draw's first vertex.
    pub words: &'a [u32],
    pub buffers: &'a [Number],
    /// Where the words lie, of a draw whose counts are among them.
    pub laid: Option<(Number, u32)>,
    /// The depth image a pixel shader tests itself against.
    pub early: Number,
}

fn sampled(of: declare::Sampled) -> Sampled {
    match of {
        declare::Sampled::Float => Sampled::Float,
        declare::Sampled::Unfilterable => Sampled::Unfilterable,
        declare::Sampled::Depth => Sampled::Depth,
        declare::Sampled::Sint => Sampled::Sint,
        declare::Sampled::Uint => Sampled::Uint,
    }
}
fn shape(of: Dimension) -> ViewDimension {
    match of {
        Dimension::Two => ViewDimension::Two,
        Dimension::TwoArray => ViewDimension::TwoArray,
        Dimension::Three => ViewDimension::Three,
        Dimension::Cube => ViewDimension::Cube,
        Dimension::CubeArray => ViewDimension::CubeArray,
    }
}

fn bind(entry: &Entry) -> Bind {
    let at = entry.binding;
    let takes = match entry.kind {
        Asked::Buffer(_, least) if at < binding::TEXTURE => Takes::Constants(least),
        Asked::Buffer(..) if at == binding::PULL_PARAMS => Takes::Pulls,
        Asked::Buffer(..) if (binding::PULL..binding::PULL_PARAMS).contains(&at) => {
            Takes::Pulled((at - binding::PULL) as usize)
        }
        Asked::Texture(of, in_shape, multisampled) if at < binding::SAMPLER => {
            Takes::Texture(sampled(of), shape(in_shape), multisampled)
        }
        Asked::Texture(_, _, multisampled) => Takes::Early(multisampled),
        Asked::Sampler(filter) => Takes::Sampler(match filter {
            declare::Filter::Filtering => SamplerBinding::Filtering,
            declare::Filter::NonFiltering => SamplerBinding::NonFiltering,
            declare::Filter::Comparison => SamplerBinding::Comparison,
        }),
        Asked::Buffer(..) if at < binding::SAMPLER => {
            Takes::Elements((at - binding::TEXTURE) as usize)
        }
        Asked::Buffer(..) if (binding::BUFFER_VIEW..binding::UAV).contains(&at) => {
            Takes::Told((at - binding::BUFFER_VIEW) as usize)
        }
        Asked::Storage(loaded, of, format) => Takes::Stored((at - binding::UAV) as usize,
            if loaded { Access::ReadWrite } else { Access::Write }, shape(of),
            Format::named(format).unwrap_or(Format::None)),
        Asked::Buffer(..) if at < binding::UAV_VIEW => Takes::Put((at - binding::UAV) as usize),
        Asked::Buffer(..) if at < binding::UAV_COUNTER => {
            Takes::PutTold((at - binding::UAV_VIEW) as usize)
        }
        Asked::Buffer(..) if at < binding::PULL => {
            Takes::Counted((at - binding::UAV_COUNTER) as usize)
        }
        _ => cannot("a binding of no kind it knows"),
    };
    Bind { binding: at, takes, moved: false }
}

impl Bindings {
    /// `pulls`: the bytes of where the streams begin.
    pub fn of(entries: &[Entry], pulls: u32, groups: &mut Groups, numbers: &mut Numbers) -> Self {
        let mut binds: Vec<Bind> = entries.iter().map(bind).collect();
        binds.sort_unstable_by_key(|one| one.binding);
        // Where the streams begin differs by draw more than any constants do.
        let uniform = |one: &&mut Bind| matches!(one.takes, Takes::Constants(_) | Takes::Pulls);
        binds.iter_mut().rev().filter(|one| matches!(one.takes, Takes::Pulls))
            .for_each(|one| one.moved = true);
        let left = MOVED - binds.iter().filter(|one| one.moved).count();
        binds.iter_mut().filter(uniform).filter(|one| !one.moved).take(left)
            .for_each(|one| one.moved = true);
        let seen = entries.first().map_or(declare::VERTEX, |one| one.visibility);
        let layout: Vec<LayoutEntry> = binds.iter().map(|one| LayoutEntry {
            binding: one.binding,
            visibility: seen,
            kind: match one.takes {
                Takes::Constants(least) => {
                    Binding::Buffer(BufferBinding::Uniform, least, one.moved)
                }
                Takes::Pulls => Binding::Buffer(BufferBinding::Uniform, pulls, one.moved),
                Takes::Pulled(_) | Takes::Elements(_) => {
                    Binding::Buffer(BufferBinding::ReadOnly, 0, false)
                }
                Takes::Told(_) | Takes::PutTold(_) => {
                    Binding::Buffer(BufferBinding::Uniform, 0, false)
                }
                Takes::Put(_) | Takes::Counted(_) => {
                    Binding::Buffer(BufferBinding::Storage, 0, false)
                }
                Takes::Stored(_, access, shape, format) => {
                    Binding::Storage(access, shape, format)
                }
                Takes::Texture(of, shape, multisampled) => {
                    Binding::Texture(of, shape, multisampled)
                }
                Takes::Sampler(ty) => Binding::Sampler(ty),
                Takes::Early(multisampled) => {
                    Binding::Texture(Sampled::Depth, ViewDimension::Two, multisampled)
                }
            },
        }).collect();
        Self { layout: groups.layout(Words::layout(&layout), numbers), binds }
    }
}

/// An image of nothing a shader reads where no texture it can read is bound: what it is read as,
/// and its shape.
struct Empty {
    of: (Sampled, ViewDimension),
    view: Number,
}

struct Group {
    number: Number,
    frame: u32,
}

/// The layouts and the groups made, by their words.
#[derive(Default)]
pub struct Groups {
    layouts: BTreeMap<Vec<u32>, Number>,
    groups: BTreeMap<Vec<u32>, Group>,
    empties: Vec<Empty>,
    /// A point sampler and a comparison that never passes, for where none of the kind is bound.
    plain: [Number; 2],
    /// Where what is written through no view goes, by its binding: no two are one.
    nowhere: BTreeMap<(u32, u32, u32), Number>,
    /// A group's words as they are put together.
    words: Words,
    offsets: Vec<u32>,
    /// The constants of nothing, and where the last draw's streams began, as they were laid.
    zeros: Laid,
    pulled: (Vec<u32>, Laid),
}

/// Whether a binding of the first kind reads a texture of the second.
fn reads(asked: Sampled, held: Sampled) -> bool {
    asked == held || (asked == Sampled::Unfilterable
        && matches!(held, Sampled::Float | Sampled::Depth))
}
fn name(of: Sampled) -> &'static str {
    Sampled::NAMES[of as usize]
}
fn name_shape(of: ViewDimension) -> &'static str {
    ViewDimension::NAMES[of as usize]
}

/// Why a view bound is not read, if it is not.
fn mismatch(view: &View, asked: Sampled, shape: ViewDimension, multisampled: bool)
    -> Option<alloc::string::String>
{
    if !reads(asked, view.sampled) {
        return Some(format!("a {} texture bound where the shader reads a {} one is read as an \
            empty texture", name(view.sampled), name(asked)));
    }
    if view.multisampled != multisampled {
        return Some(format!("a {} texture bound where the shader reads the other kind is read as \
            an empty texture", if view.multisampled { "multisampled" } else { "one-sample" }));
    }
    (view.shape != shape).then(|| format!("a {} view bound where the shader reads a {} one is \
        read as an empty texture", name_shape(view.shape), name_shape(shape)))
}

impl Groups {
    pub fn layout(&mut self, words: Words, numbers: &mut Numbers) -> Number {
        *self.layouts.entry(words.0).or_insert_with_key(|key| {
            numbers.make(Kind::Layout, &Words(key.clone()))
        })
    }

    fn empty(&mut self, of: (Sampled, ViewDimension), numbers: &mut Numbers) -> Number {
        if let Some(empty) = self.empties.iter().find(|one| one.of == of) {
            return empty.view;
        }
        let (sampled, shape) = of;
        let layers = if matches!(shape, ViewDimension::Cube | ViewDimension::CubeArray) { 6 }
            else { 1 };
        let texture = numbers.make(Kind::Texture, &Words::texture(&Texture {
            format: match sampled {
                Sampled::Float | Sampled::Unfilterable => Format::Rgba8Unorm,
                Sampled::Depth => Format::Depth32,
                Sampled::Sint => Format::Rgba8Sint,
                Sampled::Uint => Format::Rgba8Uint,
            },
            volume: shape == ViewDimension::Three,
            size: [1, 1, layers],
            levels: 1,
            samples: 1,
            usage: TEXTURE_BINDING | COPY_DST,
            views: &[],
        }));
        let view = numbers.make(Kind::View, &Words::view(&crate::table::View { texture,
            format: Format::None, shape, levels: (0, 1), layers: (0, layers),
            aspect: Aspect::All }));
        self.empties.push(Empty { of, view });
        view
    }

    fn plain(&mut self, compares: bool, numbers: &mut Numbers) -> Number {
        let made = &mut self.plain[compares as usize];
        if *made == NONE {
            *made = numbers.make(Kind::Sampler, &Words::sampler(&Sampler {
                address: [Address::Clamp; 3],
                magnify: Filter::Nearest,
                minify: Filter::Nearest,
                between: Filter::Nearest,
                least: 0.0,
                most: 32.0,
                compare: if compares { Compare::Never } else { Compare::None },
                anisotropy: 1,
            }));
        }
        *made
    }

    /// What is bound for a stage, told to the pass.
    pub fn bind(&mut self, slot: usize, of: &Bindings, bound: &Bound, pulls: &Pulls,
        objects: &mut [crate::device::Held], frame: &mut Frame, said: &mut Said)
    {
        let (number, offsets) = self.gather(of, bound, pulls, objects, frame, said);
        frame.group(slot, number, offsets);
    }
    /// The group of what is bound for a stage, and the offsets its constants begin at. Every texture
    /// it reads was settled before.
    pub fn gather(&mut self, of: &Bindings, bound: &Bound, pulls: &Pulls,
        objects: &mut [crate::device::Held], frame: &mut Frame, said: &mut Said)
        -> (Number, &[u32])
    {
        let mut words = core::mem::take(&mut self.words);
        words.0.clear();
        self.offsets.clear();
        words.words(&[of.layout, of.binds.len() as u32]);
        for one in &of.binds {
            words.word(one.binding);
            let uniform = match one.takes {
                Takes::Constants(declared) => {
                    let slot = one.binding as usize;
                    let number = bound.constants[slot];
                    let object = &mut objects[number as usize].object;
                    let window = bound.windows[slot];
                    Some((match object {
                        Object::Buffer(buffer) if buffer.constant && window != WHOLE => part_of(
                            buffer, number, window, declared, &bound.seen[slot], frame, said),
                        _ => constants(object, declared, &mut self.zeros, frame),
                    }, declared))
                }
                Takes::Pulls => Some((pulls.laid.unwrap_or_else(|| self.pulls(pulls.words, frame)),
                    pulls.words.len() as u32 * 4)),
                _ => None,
            };
            if let Some(((page, offset), declared)) = uniform {
                let fixed = if one.moved {
                    self.offsets.push(offset);
                    0
                } else {
                    offset
                };
                words.words(&[1, page, fixed, declared]);
                continue;
            }
            match one.takes {
                Takes::Pulled(at) => match pulls.buffers[at] {
                    NONE => {
                        words.words(&[1, frame.zeros(NOTHING), 0, NOTHING]);
                    }
                    buffer => {
                        words.words(&[1, buffer, 0, 0]);
                    }
                },
                Takes::Texture(asked, shape, multisampled) => {
                    let number = bound.views[(one.binding - binding::TEXTURE) as usize];
                    let view = match &objects[number as usize].object {
                        Object::View(view) => {
                            let why = mismatch(view, asked, shape, multisampled);
                            if let Some(why) = &why {
                                said.diverge(why);
                            }
                            why.is_none().then_some(view.image)
                        }
                        Object::BufferView(view) => {
                            said.diverge(&format!("a buffer's view (format {}) bound where the \
                                shader reads a texture is read as an empty texture",
                                view.elements[0]));
                            None
                        }
                        _ => None,
                    };
                    let view = view.unwrap_or_else(|| {
                        self.empty((asked, shape), &mut frame.numbers)
                    });
                    words.words(&[0, view, 0, 0]);
                }
                Takes::Elements(slot) => {
                    let bound = elements(bound.views[slot], objects, frame, said);
                    words.words(&bound.map_or([1, frame.zeros(NOTHING), 0, NOTHING], |buffer| {
                        [1, buffer, 0, 0]
                    }));
                }
                Takes::Told(slot) => {
                    let told = told(bound.views[slot], objects, frame);
                    words.words(&[1, told.unwrap_or_else(|| frame.zeros(NOTHING)), 0, NOTHING]);
                }
                Takes::Early(_) => {
                    words.words(&[0, pulls.early, 0, 0]);
                }
                Takes::Put(slot) => {
                    let to = writes::bytes(bound.writes[slot], objects, said);
                    let to = to.unwrap_or_else(|| self.nowhere(one.binding, &mut frame.numbers));
                    words.words(&[1, to, 0, 0]);
                }
                Takes::PutTold(slot) => {
                    let told = writes::told(bound.writes[slot], objects, frame);
                    words.words(&[1, told.unwrap_or_else(|| frame.zeros(NOTHING)), 0, NOTHING]);
                }
                Takes::Counted(slot) => {
                    let to = writes::counter(bound.writes[slot], objects);
                    let to = to.unwrap_or_else(|| self.nowhere(one.binding, &mut frame.numbers));
                    words.words(&[1, to, 0, 4]);
                }
                Takes::Stored(slot, _, shape, format) => {
                    let to = writes::texels(bound.writes[slot], shape, format, objects,
                        &mut frame.numbers, said);
                    let to = to.unwrap_or_else(|| {
                        self.no_texels(one.binding, shape, format, &mut frame.numbers)
                    });
                    words.words(&[0, to, 0, 0]);
                }
                Takes::Sampler(ty) => {
                    let number = bound.samplers[(one.binding - binding::SAMPLER) as usize];
                    let sampler = self.sampler(ty, &mut objects[number as usize].object, frame,
                        said);
                    words.words(&[0, sampler, 0, 0]);
                }
                _ => (),
            }
        }
        let number = self.found(&words, frame);
        self.words = words;
        (number, &self.offsets)
    }
    fn nowhere(&mut self, binding: u32, numbers: &mut Numbers) -> Number {
        *self.nowhere.entry((binding, 0, 0)).or_insert_with(|| {
            numbers.make(Kind::Buffer, &Words::buffer(NOTHING, any_usage()))
        })
    }
    fn no_texels(&mut self, binding: u32, shape: ViewDimension, format: Format,
        numbers: &mut Numbers) -> Number
    {
        *self.nowhere.entry((binding, shape as u32 + 1, format as u32)).or_insert_with(|| {
            let texture = numbers.make(Kind::Texture, &Words::texture(&Texture { format,
                volume: shape == ViewDimension::Three, size: [1; 3], levels: 1, samples: 1,
                usage: STORAGE_BINDING, views: &[] }));
            numbers.make(Kind::View, &Words::view(&crate::table::View { texture, format, shape,
                levels: (0, 1), layers: (0, 1), aspect: Aspect::All }))
        })
    }
    /// A group of these words.
    pub fn group(&mut self, words: Words, frame: &mut Frame) -> Number {
        self.found(&words, frame)
    }
    fn found(&mut self, words: &Words, frame: &mut Frame) -> Number {
        let now = frame.number;
        if let Some(group) = self.groups.get_mut(&words.0) {
            group.frame = now;
            return group.number;
        }
        let number = frame.numbers.make(Kind::Group, words);
        self.groups.insert(words.0.clone(), Group { number, frame: now });
        number
    }

    fn pulls(&mut self, words: &[u32], frame: &mut Frame) -> (Number, u32) {
        let (last, laid) = &mut self.pulled;
        if last != words {
            last.clear();
            last.extend_from_slice(words);
            laid.frame = 0;
        }
        // Words are bytes one after another.
        let bytes = unsafe {
            core::slice::from_raw_parts(words.as_ptr().cast(), words.len() * 4)
        };
        laid_in(laid, bytes, bytes.len() as u32, frame)
    }

    fn sampler(&mut self, ty: SamplerBinding, object: &mut Object, frame: &mut Frame,
        said: &mut Said) -> Number
    {
        let compares = ty == SamplerBinding::Comparison;
        let Object::Sampler(state) = object else {
            return self.plain(compares, &mut frame.numbers);
        };
        if state.compares() != compares {
            said.diverge("a sampler bound where the shader declares the other kind, comparison or \
                not, is replaced by a point sampler of the declared kind");
            return self.plain(compares, &mut frame.numbers);
        }
        let nearest = ty == SamplerBinding::NonFiltering;
        let made = state.made[nearest as usize];
        if made != NONE {
            return made;
        }
        if let Some(departure) = state.departure(nearest) {
            said.diverge(departure);
        }
        let made = frame.numbers.make(Kind::Sampler, &state.describe(nearest));
        state.made[nearest as usize] = made;
        made
    }

    /// After a run: the groups that name what is gone, and those no draw found for long.
    pub fn forget(&mut self, gone: &[Number], frame: &mut Frame) {
        let (now, first) = (frame.number, frame.first());
        let numbers = &mut frame.numbers;
        self.groups.retain(|words, group| {
            let names = || words[2..].chunks(5)
                .any(|one| gone.contains(&one[2]));
            let none = gone.is_empty();
            let kept = (now - group.frame <= RESTS || group.frame >= first)
                && (none || !names());
            if !kept {
                numbers.let_go(Kind::Group, group.number);
            }
            kept
        });
    }
}

/// The buffer a shader reads through a view, or none where it reads zeros.
fn elements(view: u32, objects: &mut [crate::device::Held], frame: &mut Frame, said: &mut Said)
    -> Option<Number>
{
    let of = match &objects[view as usize].object {
        Object::BufferView(view) if view.is_read() => view.buffer,
        Object::BufferView(view) => {
            said.diverge(&format!("a buffer view of format {} is read as zeros: no decoding is \
                kept for it", view.elements[0]));
            return None;
        }
        Object::View(_) => {
            said.diverge("a texture view bound where the shader reads a buffer is read as zeros");
            return None;
        }
        _ => return None,
    };
    let Object::Buffer(buffer) = &mut objects[of as usize].object else { return None };
    buffer.touched = frame.number;
    Some(buffer.gpu)
}
/// What the view says of its elements, in a buffer of its own: a group then names the same one
/// every frame.
fn told(view: u32, objects: &mut [crate::device::Held], frame: &mut Frame) -> Option<Number> {
    let Object::BufferView(view) = &mut objects[view as usize].object else { return None };
    if !view.is_read() {
        return None;
    }
    if view.told == NONE {
        view.told = frame.told(&view.elements);
    }
    Some(view.told)
}

/// Where a constant buffer's bytes lie among the frame's uniforms, laid again where they changed
/// since. Zeros where none is bound, and past its end.
fn constants(object: &mut Object, declared: u32, zeros: &mut Laid, frame: &mut Frame)
    -> (Number, u32)
{
    let (bytes, laid): (&[u8], _) = match object {
        Object::Buffer(buffer) if buffer.constant && buffer.gpu != NONE => {
            buffer.touched = frame.number;
            return (buffer.gpu, 0);
        }
        Object::Buffer(buffer) if buffer.constant => (&buffer.kept, &mut buffer.laid),
        Object::Buffer(_) => {
            lacks("a buffer bound as constants and made for something else");
            (&[], zeros)
        }
        _ => (&[], zeros),
    };
    laid_in(laid, bytes, declared, frame)
}
/// The same of a part of one: what is past it is zero.
fn part_of(buffer: &mut Buffer, number: u32, window: [u32; 2], declared: u32, seen: &Cell<Part>,
    frame: &mut Frame, said: &mut Said) -> (Number, u32)
{
    let [from, to] = [window[0], window[0].saturating_add(window[1])]
        .map(|at| at.saturating_mul(16).min(buffer.size));
    if buffer.gpu != NONE {
        buffer.touched = frame.number;
        if from + declared > to && to < buffer.size {
            said.diverge("a window of a constant buffer the GPU wrote is read on past its end: what \
                the buffer has there, and not zero");
        }
        return (buffer.gpu, from);
    }
    let mut part = seen.get();
    if (part.buffer, part.window, part.change) != (number, window, buffer.change) {
        part = Part { buffer: number, window, change: buffer.change, laid: Laid::default() };
    }
    let place = laid_in(&mut part.laid, &buffer.kept[from as usize..to as usize], declared, frame);
    seen.set(part);
    place
}
fn laid_in(laid: &mut Laid, bytes: &[u8], declared: u32, frame: &mut Frame) -> (Number, u32) {
    if laid.frame != frame.number || laid.bytes < declared {
        let (page, offset) = frame.lay(bytes, declared as usize);
        *laid = Laid { frame: frame.number, bytes: declared, page, offset };
    }
    (laid.page, laid.offset)
}
