/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// Of the fixed stages' WGSL, what one entry point reaches. A browser's compiler reads all it is
// given, for each module anew: a tenth of the text is most of a stutter at a first draw.
use crate::translate::Text;
use core::fmt::{self, Write};
use core::ptr::addr_of_mut;

#[derive(Clone, Copy)]
struct Item<'a> {
    text: &'a str,
    name: &'a str,
    used: bool,
}
const ITEMS: usize = 512;

// The source without its comments and the sections of what the draw has not: `level` 0 has neither
// a chain of stages nor more than two reads, 1 the chain.
pub fn sections(t: &mut Text, source: &str, level: u32) -> fmt::Result {
    let mut skipped: Option<&str> = None;
    for line in source.lines() {
        if let Some(end) = skipped {
            if line.trim_start() == end {
                skipped = None;
            }
            continue;
        }
        skipped = match line {
            "/*" => Some("*/"),
            "// @many" if level < 2 => Some("// @end-many"),
            "// @long-chain" if level < 1 => Some("// @end-chain"),
            _ => None,
        };
        if skipped.is_none() && !line.is_empty() && !line.trim_start().starts_with("//") {
            writeln!(t, "{line}")?;
        }
    }
    Ok(())
}

// What a text has for a use alone, between `/*use` and `*/`, made its own in place, and how many
// matrices it has room for.
pub fn mark(text: &mut [u8], using: &str, worlds: u32) {
    let find = |text: &[u8], from: usize, what: &[u8]| {
        text[from..].windows(what.len()).position(|w| w == what).map(|i| from + i)
    };
    let mut at = 0;
    while let Some(open) = find(text, at, b"/*") {
        let Some(close) = find(text, open, b"*/") else { return };
        let name = &text[open + 2..close];
        if name.starts_with(using.as_bytes())
            && name.get(using.len()).is_some_and(u8::is_ascii_whitespace)
        {
            text[open..open + 2 + using.len()].fill(b' ');
            text[close..close + 2].fill(b' ');
            if let Some(room) = find(&text[..close], open, b"kWorlds") {
                let mut n = worlds;
                for digit in text[room..room + 7].iter_mut().rev() {
                    *digit = if n == 0 { b' ' } else { b'0' + (n % 10) as u8 };
                    n /= 10;
                }
            }
        }
        at = close + 2;
    }
}

// The names in a text, in their order: WGSL's words are among them.
fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !c.is_ascii_alphanumeric() && c != '_').filter(|w| !w.is_empty())
}

fn name(text: &str) -> &str {
    let mut all = words(text);
    while let Some(word) = all.next() {
        match word {
            "fn" | "struct" | "alias" | "const" | "override" => return all.next().unwrap_or(""),
            // Its address space, if it has one, is before its name.
            "var" => return all.find(|w| !matches!(*w, "uniform" | "private")).unwrap_or(""),
            _ => {}
        }
    }
    ""
}

// A declaration and the rest: it ends outside all brackets, by a semicolon or its own brace.
fn first(source: &str) -> Option<(&str, &str)> {
    let source = source.trim_start_matches(|c: char| c.is_whitespace() || c == ';');
    let mut depth = 0;
    for (i, c) in source.bytes().enumerate() {
        match c {
            b'{' | b'(' => depth += 1,
            b'}' | b')' => depth -= 1,
            _ => {}
        }
        if depth == 0 && matches!(c, b'}' | b';') {
            return Some(source.split_at(i + 1));
        }
    }
    None
}

pub unsafe fn write(t: &mut Text, source: &str, entry: &str) -> fmt::Result {
    static mut FOUND: [Item; ITEMS] = [Item { text: "", name: "", used: false }; ITEMS];
    static mut OPEN: [u16; ITEMS] = [0; ITEMS];
    // For this call alone: the text they point into is written over by the next.
    let items = &mut *addr_of_mut!(FOUND).cast::<[Item<'_>; ITEMS]>();
    let open = &mut *addr_of_mut!(OPEN);
    let (mut count, mut left, mut rest) = (0, 0, source);
    while let Some((text, after)) = first(rest) {
        let name = name(text);
        // Nothing calls another entry, though a field of a structure may have its name.
        if name != entry && (text.starts_with("@vertex") || text.starts_with("@fragment")) {
            rest = after;
            continue;
        }
        // A pipeline gives its constants by name, reached or not.
        let used = name == entry || text.starts_with("override");
        *items.get_mut(count).ok_or(fmt::Error)? = Item { text, name, used };
        if used {
            open[left] = count as u16;
            left += 1;
        }
        count += 1;
        rest = after;
    }
    while left != 0 {
        left -= 1;
        for word in words(items[open[left] as usize].text) {
            if let Some(i) = items[..count].iter().position(|one| one.name == word) {
                if !items[i].used {
                    items[i].used = true;
                    open[left] = i as u16;
                    left += 1;
                }
            }
        }
    }
    for one in items[..count].iter().filter(|one| one.used) {
        writeln!(t, "{}", one.text)?;
    }
    Ok(())
}
