//! code_room - the machine code the engine has or will have for the modules it was given, reckoned
//! from their wasm, as no engine tells: its first compiler's as they are called, and beside it the
//! second's once they ran long. The first's stays for as long as any thread of the process has not
//! collected since, and ours make nothing to collect. Measured by `tools/translator/jsc-warm.mjs`.

/// Hundredths of a byte of machine code a byte of wasm: of a module just made, and of a warm one.
const COLD: u64 = 250;
const WARM: u64 = 415;
/// How many steps of its executor's work a module takes to be warm, evenly.
pub const STEPS: u32 = 25;
/// Kept by the step they were made in: as many of them as there are steps to be told apart.
const ROUND: usize = 32;

struct Made {
    /// The step under way, and wasm bytes: of the modules made in each of the last steps, and of
    /// those warm by now.
    step: u32,
    by_step: [u32; ROUND],
    warm: u32,
}

static mut MADE: Made = Made { step: 0, by_step: [0; ROUND], warm: 0 };

impl Made {
    /// The steps up to this one: what was made `STEPS` ago is warm.
    fn go_to(&mut self, step: u32) {
        while self.step < step {
            self.step += 1;
            if self.step >= STEPS {
                let old = (self.step - STEPS) as usize % ROUND;
                self.warm += self.by_step[old];
                self.by_step[old] = 0;
            }
            if step - self.step > 2 * ROUND as u32 {
                // All there is was warm long ago.
                self.warm += self.by_step.iter().sum::<u32>();
                self.by_step = [0; ROUND];
                self.step = step;
            }
        }
    }

    fn code(&self) -> u64 {
        let mut sum = self.warm as u64 * WARM;
        for age in 0..STEPS.min(self.step + 1) {
            let bytes = self.by_step[(self.step - age) as usize % ROUND] as u64;
            sum += bytes * (COLD + (WARM - COLD) * age as u64 / STEPS as u64);
        }
        sum / 100
    }
}

/// A module of so many bytes was made in a step: the step it is to be told gone with.
#[no_mangle]
pub unsafe extern "C" fn codeMade(bytes: u32, step: u32) -> u32 {
    let made = &mut *core::ptr::addr_of_mut!(MADE);
    made.go_to(step);
    made.by_step[made.step as usize % ROUND] += bytes;
    made.step
}

/// The engine collected one.
#[no_mangle]
pub unsafe extern "C" fn codeGone(bytes: u32, born: u32) {
    let made = &mut *core::ptr::addr_of_mut!(MADE);
    let of = if made.step - born >= STEPS { &mut made.warm }
        else { &mut made.by_step[born as usize % ROUND] };
    *of -= bytes;
}

/// KiB of machine code there is or will be for them all, as of a step.
#[no_mangle]
pub unsafe extern "C" fn codeHeld(step: u32) -> u32 {
    let made = &mut *core::ptr::addr_of_mut!(MADE);
    made.go_to(step);
    made.code().div_ceil(1024) as u32
}
