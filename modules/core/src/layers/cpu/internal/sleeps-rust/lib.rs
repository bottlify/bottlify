/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What an executor beside the process's thread has of the scheduler's waits: how its own thread
//! falls asleep on an object and wakes (`sleeps.rs`). The same source as the scheduler's module is
//! made of, over the same words of the run's memory, and small, as each executor links it.

#![no_std]

#[path = "../../../kernel/internal/sched-rust/lock.rs"]
mod lock;
#[path = "../../../kernel/internal/sched-rust/owned.rs"]
mod owned;
#[path = "../../../kernel/internal/sched-rust/posts.rs"]
mod posts;
#[path = "../../../kernel/internal/sched-rust/sleeps.rs"]
mod sleeps;
#[path = "../../../kernel/internal/sched-rust/waits.rs"]
mod waits;
#[path = "../../../kernel/internal/sched-rust/words.rs"]
mod words;

use words::{count, get, link, set, unlink, word};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}
