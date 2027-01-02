/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What the contexts of a group have one of besides textures, buffers, lists and GLSL: framebuffers,
//! renderbuffers, samplers, syncs and ARB programs, as the drivers of Windows share them (Wine's
//! opengl32 test_sharelists). Each kind is a table in the run's memory that a context finds by a few
//! words of its own, and every member has the same words: who changes them tells the others.
//! Framebuffer zero, the two default programs and every binding stay a context's own. An object
//! deleted while another member has it bound has no name, and goes when that lets go of it.
use super::*;

/// Where such words are, and how many.
const WORDS: [(usize, usize); 6] = [
    (framebuffer::PTR, 1),
    (sampler::TABLE, 3),
    (sync::TABLE, 4),
    (assembly::TABLE, 4),
    (assembly::LOW, 2),
    (assembly::SOURCE_COUNT, 1),
];

/// After a change of the words: the other members have them too.
pub(super) unsafe fn tell(s: &mut State) {
    let words = WORDS.map(|(at, n)| [0, 1, 2, 3].map(|k| if k < n { s[at + k] } else { 0 }));
    texture::for_each_member(s, |member| {
        for ((at, n), words) in WORDS.into_iter().zip(&words) {
            member[at..at + n].copy_from_slice(&words[..n]);
        }
    });
}

/// Whether this context has an object at one of these words, or another of its group.
pub(super) unsafe fn held(s: &mut State, at: &[usize], index: usize) -> bool {
    let has = |one: &State| at.iter().any(|&k| one[k] as usize == index);
    let mut found = has(s);
    texture::for_each_member(s, |member| found |= has(member));
    found
}

/// A context that has made nothing takes the tables of a group it is a member of now.
pub(super) unsafe fn join(s: &mut State, from: &mut State) {
    framebuffer::release_framebuffers(s);
    sampler::release(s);
    sync::release_syncs(s);
    assembly::release_table(s);
    for (at, n) in WORDS {
        s[at..at + n].copy_from_slice(&from[at..at + n]);
    }
    assembly::found_again(s);
}

/// A context going from a group that others stay in holds none of its objects any more.
pub(super) unsafe fn leave(s: &mut State) {
    let mut others = false;
    texture::for_each_member(s, |_| others = true);
    if !others { return; }
    framebuffer::let_all_go(s);
    sampler::let_all_go(s);
    sync::made_by_none(s);
    assembly::let_all_go(s);
    for (at, n) in WORDS { s[at..at + n].fill(0); }
    s[assembly::LOW] = 1;
}
