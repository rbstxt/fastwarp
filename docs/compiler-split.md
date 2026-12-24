# Splitting the project compiler into analysis and output

Status: proposal, nothing here is implemented. Line numbers are those of `main` at `9ca9dbf9`; "PR" means an open
pull request on 2026-12-23.

`engine/compiler/*.blood` turns project.json into one WebAssembly module (contracts:
[`engine/docs/architecture.md`](../engine/docs/architecture.md)). FastWarp Native takes that module and hands it to
Cranelift. The question is whether the compiler should be split so that a second output, next to wasm, can use what
the analysis knows: kinds of values, integer ranges, "never NaN", what a list holds.

**Recommendation.** Add the byte-comparison test now. After the open compiler PRs are merged, do steps 1 to 4 below,
which make the analysis readable and reusable and cannot change the output. Send the one fact that Cranelift can use
today, which branches are unlikely, as a standard custom section. Decide on a second output (steps 5 to 7) only after a
measurement shows a gain that wasm cannot express. "What a second output could gain" explains the doubt.

## What is there now

`bwc_parse` runs everything (`root.blood:35-71`); `bwc_emit` only adds the base address to recorded places.

| Pass | Where | Result |
| --- | --- | --- |
| JSON tape, strings, lookup table | `json.blood`, `C.js`, `C.tab` | byte ranges into `C.src` |
| `front` | `front.blood:735` | expressions `N`, statements `S`, variables `V`, procedures `P`, scripts |
| `clones`, `taint` | `analyze.blood:34`, `:60` | which sprites need addresses through `T.vars`; which values must stay text |
| `layout` | `analyze.blood:181` | the static image, `fixed` lists, addresses of strings |
| `kinds` | `analyze.blood:399` | `m`: six bits per node, variable and parameter (finite, infinite, NaN, empty, text, boolean), to a fixed point |
| `flags` | `analyze.blood:462` | `bail`: the fast result can be NaN; `imp`: must not be evaluated twice |
| `yields` | `analyze.blood:502` | `y` on statements, procedures and scripts: can suspend |
| `index_types` | `analyze.blood:1180` | `tys`: TurboWarp's own types, read only by `whole` (`expr.blood:838`) |
| `mod_sets`, `procedure_shapes` | `cache.blood:243`, `analyze.blood:1258`, both called from `emit` (`stmt.blood:1875-1876`) | what each procedure writes and reads; inline, carried and tail-call shapes |
| output | `emit` (`stmt.blood:1872`) | code bytes, frame sizes, then `module` (`wasm.blood:238`) and `write_info` (`info.blood:184`) |

An expression is `N { op, m, a, b, c, f }` and a statement `S { op, a, b, c, d, y, nx }` (`types.blood:23`, `:36`), both
indices into flat vectors. That is already a usable tree IR. All state, 80 fields, is in one struct `C`
(`types.blood:74-87`): source text, IR, facts, and the locals and bytes of the function being written.

The output is written directly: `expr`, `stmt`, `cache` and `batch` contain 480 lines that push a raw opcode
(`c.b(0xA0)`), and the bodies of 11 helper functions are written by hand (`stmt.blood:1355-1870`).

## Where analysis and output are entangled

1. **Integer ranges exist only while code is written.** `int_bounds` (`analyze.blood:1205`) asks `var_bounds`
   (`cache.blood:416`), which reads the upper bits of `c.have[v]`, the table that says which local currently holds a
   variable. It is filled by the output as it goes (`stmt.blood:478`, `:509`, `:1030`, `cache.blood:483`) and merged by
   the register rules (`meet`, `cache.blood:217`). `fits` and `in_bounds` are used on 13 lines of `expr.blood` and
   `stmt.blood`. Nobody can ask for a range before or after output.
2. **The output rewrites the IR.** `spill` and `spill_num` replace a node by `Op.Tmp` with a wasm local number in it
   (`expr.blood:1503`, `:1530`, `:1536`) and clear `imp` and `bail`. `batch` cuts a statement list by changing `nx`
   and mends it afterwards (`batch.blood:215`, `:251`). This is why `procedure_shapes` must run first (comment at
   `analyze.blood:1261`) and why `inline_set` accepts only pure bodies (`stmt.blood:1147`). After `emit` the IR
   is no longer the project, so a second output could not run after the first.
3. **Analysis depends on functions of the output files.** `kinds` calls `strung` and `flags` calls `shaky` and
   `plain_number` (`expr.blood:933`, `:333`, `:927`); `present` calls `fixed_index` (`expr.blood:412`);
   `recursive_body` calls `cost` (`expr.blood:1108`). They are pure, only their place is wrong.
4. **Effects are computed during output.** `walk` and `see` (`cache.blood:279`, `:365`) are rerun for every branch,
   loop and batch (`stmt.blood:809`, `:858`, `:932`, `:991`, `batch.blood:150`, `:217`). Nested loops are walked once
   per level.
5. **Deciding and writing are one function.** `counters` (`cache.blood:452`) proves that a loop counter stays in i32 and
   emits its conversion in the same iteration. `compare` (`expr.blood:1302`) chooses among nine forms while writing them.
6. **Output reports back to analysis tables.** Frame sizes are known only after a body is written (`stmt.blood:1287`,
   `:1343`), are patched into callers (`CHILD`, `stmt.blood:1186`, `:1883`) and go into the info JSON. `val` can add to
   `unsup` (`expr.blood:1046`).
7. **One node, several meanings.** The strict path writes the same nodes a second time (`redo`, `expr.blood:877`), a
   batch writes its statements twice (`batch.blood:229`, `:238`), and an inlined procedure is written at each call
   (`stmt.blood:1149`), where its variables may have other ranges. A table "fact per node" is therefore not enough for
   ranges.

The cost is visible now. PR #43 adds a second loop proof and needs `int_bounds` under an assumption. Since the function
reads the output's state, the PR carries two more copies of it (`loop_expr_bounds`, `env_bounds`). PR #45 changes which
constants count as numbers in the original only.

## What a second output could gain

Most facts already do their work: where `m` says "always a number" the compiler writes no check, where a range is
proved it writes i32. If a fact allows less work, less wasm is the better way to use it, because the browser gains too.
Only these cannot be said in wasm:

| Fact | Who could use it | Judgement |
| --- | --- | --- |
| This branch is almost never taken (NaN fallback, list slow path) | Cranelift: moves the block out of line and allocates registers for the hot path | Expressible as `metadata.code.branch_hint`; Wasmtime 52 reads it behind `Config::wasm_branch_hinting`, off by default because it has not been fuzzed yet |
| Variables, list headers and list data never overlap | Load elimination across stores. Wasmtime puts all accesses to one memory in one alias region | Small: `cache.blood` already keeps values, lengths and data addresses in locals. What is left is reloads after calls |
| The static image does not change | Folding loads of literals | Very small: numbers are immediates already |
| Range of an i32, no overflow | LLVM; Cranelift has no such input for wasm | Needs a different backend |
| Result is not NaN | LLVM (`nnan`) | Changes results if wrong; the root check depends on NaN being passed on |
| Bounds of the linear memory | Nothing: on 64-bit hosts Wasmtime uses guard pages, no check is emitted | None |

In ScratchBench's suite the compiler writes 24,882 instructions in 85 functions, among them 595 self-comparisons
for NaN, 700 `if` and 441 `select` (static counts of the module, `9ca9dbf9`). So the unlikely-branch fact applies
in hundreds of places. What it is worth in time has not been measured.

Larger differences between Cranelift and LLVM come from inlining `rt_*` and from the optimizer itself. The experiment in
`tools/native-bench/wasm2c` (wasm to C to clang with LTO) gets both without a single extra fact. It is the right first
measurement: whatever it does not gain is the most that facts could add.

## Proposed structure

```
front ─> tree IR (N, S, V, P; read-only from here on)
           │
           ├─ facts: per node      kind m, type, may-be-NaN, evaluate-once
           │         per variable  kind, fixed length, holds only numbers
           │         per procedure effects, shape, can suspend
           ▼
        plan: per function a list of instructions ─┬─> wasm printer ─> project.wasm (unchanged)
                                                   └─> second printer, if it proves worth it
```

An instruction of the plan is flat and `Copy`, like `N`: `I { op, ty, a, b, c, imm, flags, lo, hi }`.

- `op`: arithmetic, load and store of a variable or list element, runtime call, structured block, branch, suspend.
- `ty`: i32, f64 or value (the i64 word). The choice is part of the plan, not of the printer.
- `a`, `b`, `c`: numbers of temporaries. The wasm printer maps them to locals with today's free lists.
- `flags`: not NaN, in bounds, cold side, no observer (a store that only `settle` or `flush` needs).
- `lo`, `hi`: the range proved for this instruction. It belongs to the instruction, not to the node, because of point 7.

Suspension is one `op` with a reason ("end of loop", "wait", "watchdog in warp"), so that a printer can choose between
state numbers in a frame, as now, and something else.

## Steps

Every step keeps `project.wasm`, the image, the info JSON and all relocation tables byte for byte the same. A step that
finds a better output is not part of this work; it goes into its own PR with the test's difference as the description.

0. **Byte test** (new file, no conflict with any PR). See the next section.
1. **Move pure functions**, no edits inside them: predicates to `facts.blood`, `walk`, `see`, `mod_sets` and `quiet` to
   `effects.blood`, `int_bounds`, `var_bounds` and `guard_limit` to `ranges.blood`. A one-line `grep` in CI keeps `C.b`,
   `C.get_`, `C.call_` and `local` out of these files.
2. **Leave the IR alone.** `spill` writes to a table `tmp[node]`, and nodes are read through one accessor that shows the
   temporary. `imp` and `bail` get a copy per function. `batch` passes `stop` to `list_of` instead of cutting the list.
   Check: hash `ns`, `ss`, `args` before and after `emit` in a test build.
3. **Decide, then write.** `counters`, `list_flags`, list access and `compare` return a small value (which form, which
   range) and a second function writes it.
4. **Effects once per loop and branch**, stored on the statement. This also removes the repeated walks; measure
   `bwc_parse` before and after.
5. *(Gate.)* **Ranges as a pass.** It computes ranges per function and visit order without looking at `have`. For one
   release of the tests both exist: the output compares its own answer with the pass and fails on a difference. Remove the
   old way when fuzzing and the corpus are silent. This is the hardest step, because a range now also disappears for
   reasons of register use (`forget`, `place`).
6. *(Gate.)* **The plan and the wasm printer**, one statement kind at a time. Until all are moved, the writer can be
   called in the middle of a plan, since both append to the same byte buffer.
7. *(Gate.)* **Second printer**, checked like the wasm one: random projects against TurboWarp
   (`tools/native-bench/fuzz.mjs`).

The gate: backend measurements on ScratchBench and on the corpus show at least 10 % (geometric mean over the affected
tests) from something wasm cannot express, and the hint section has been tried first.

## Testing

`engine/compiler/test/bytes.mjs OLD.wasm NEW.wasm` runs two builds of the compiler on the same input and compares the
result of `bwc_parse` (code, image, info, the three relocation tables, size) and of `bwc_emit` at two base addresses. It
does not run the projects. A module that differs is reported by function name and first differing instruction; the
names are already in the module (`wasm.blood:303`).

- **Repeatable.** Compiling the same project four times gave the same three hashes each time.
- **Fast.** 500 projects from `fuzz.mjs`' generator, 11.4 MB of output, compiled and hashed in 2.8 s; with `num`
  16.5 MB in 5.5 s (one core of a shared four-core machine). CI can afford 10,000 per run.
- **Inputs.** Generator seeds in both modes, the programs of `ranges.mjs`, `engine/tests/projects`, ScratchBench, and the
  projects of `tools/corpus/projects.json`, which CI downloads and never commits.
- **Gap.** The generator makes no wait, forever, repeat until, broadcast, motion, looks, pen, sound, sensing or clone
  statement. Add a generated project with every `Op` and `Sp` once, plain and inside a warp procedure, and fail when a
  new enum value is missing from it.
- **Where the old build comes from.** `.github/actions/engine-wasm` builds the base commit and the head commit.

Equal bytes are the whole proof for steps 1 to 4. The existing jobs (`engine.yml`: fuzz, browser, host) stay for all else.

## Work in progress and the order it suggests

Compiler files changed by the open PRs:

| PR | front | analyze | types | cache | batch | expr | stmt | wasm | other |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| #39 scheduler | | | | | | | x | x | |
| #53 watchdog, recursion (on #39) | x | x | x | | | x | x | x | root |
| #45 value types | x | x | | x | x | x | x | | imports |
| #43 arithmetic in warp loops | | | | x | x | x | | | |
| #38 text | x | | x | | | x | x | x | json, imports |
| #16 compute | x | | x | | | x | x | x | imports |
| #40 lists | | | | | | | x | | info |
| #48 parity gaps | x | x | x | | | | x | | info |

`expr` and `stmt` are in nearly all of them, so steps 1 to 4 before these merges would make every one of them conflict.
Step 0 can go first and helps the PRs themselves: it shows which projects a change touches at all. Then the PRs, then one
step per PR, each merged the same day.

Two combinations need attention whatever happens with this proposal:

- **#43 and #45 change the same lines of `counters` with different meaning.** #45 lets numeric text such as `"5"` have a
  range, converts it (`to_num`) on entry to a counter loop, and skips variables that must keep their text when the loop
  does not run. #43 moves the unconverted lines into `activate_integer`, uses it for a second proof and has one more
  inlined copy. If the conversion is missing in one of the three, `i32.trunc_f64_s` gets a text, which is a NaN, and
  traps. Both rules have to reach all three.
- **#53 turns off what #37 and #43 gained.** With `watch` on, which is its default, every loop in a warp procedure can
  suspend, so the procedure becomes a state machine (`c.sm`). `batch_end` (`batch.blood:195`), `counters`
  (`cache.blood:454`), `list_flags` (`cache.blood:507`) and the integer form of `set` (`stmt.blood:470`) all refuse state
  machines, and #53 changes none of the four. This follows from the code; it has not been measured. A way
  out is a structured loop that leaves for the state machine only when the watchdog fires. That needs two forms of one
  loop from one description, and is the best argument for a plan that I found.

## Costs and alternatives

| Option | Cost | What it brings |
| --- | --- | --- |
| Do nothing | none | The PRs in flight finish undisturbed. Ranges stay tied to output; each new loop proof copies code as #43 did |
| Facts in custom sections or function names | Branch hints: a list next to `coderel`, one section before the code section in `module`. The host rewrites only functions with a legacy `try` (`exnref.rs`), which is `run` alone, so offsets elsewhere stay valid | The only fact Cranelift reads today, without any split. Other facts need a reader of our own; Wasmtime ignores unknown sections. Names (`wasm.blood:303`) are fine for profiles and too weak for facts |
| Steps 0 to 4 | Roughly 350 moved lines and a few hundred changed ones in four files; a pause for other compiler work of a few merges | Ranges and effects in one place, IR usable more than once, smaller functions. No speed |
| All steps | Most of `expr` and `stmt` (3,434 lines) rewritten behind the byte test, plus a second set of the 11 helpers and a second backend to keep correct | A second output, and freedom to choose forms late. Worth it only past the gate |

A hint section changes `project.wasm`, though not its behaviour, so it is a normal change outside steps 1 to 4.

## Open for the lead

1. Is the byte test accepted as a required check for refactoring PRs, and may it come before the open PRs?
2. Who merges #43 with #45, and is the default of #53 acceptable before suspension in warp loops has a fast form?
3. A freeze of `engine/compiler` for the length of steps 1 to 4, after which PR?
4. The gate for steps 5 to 7: 10 % from something wasm cannot say, after branch hints and the LTO experiment.
5. Should branch hints be written always (browsers may use or ignore them) or only when the native host asks, for example
   through an option of `bwc_parse`? Always is simpler; it adds bytes to every module.
