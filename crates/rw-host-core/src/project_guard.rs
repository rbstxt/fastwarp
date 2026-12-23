// SPDX-License-Identifier: GPL-3.0-only
//! Correctness checks for untrusted project input: duplicated archive entries and the
//! single-owner block-graph walk (shared blocks, cycles and orphan cycles).
//!
//! This is the Rust half of `web/project-guard.js`; the two must stay in sync.
//!
//! ## Why the block-graph walk exists
//!
//! Scratch project #700594743 ("多分1000405ブロックある。") is a 77.8 KB `project.json` with only
//! 1,413 block records, but several blocks' `next` pointers share the same tail. A recursive
//! `next`/input walk that does not track block ownership expands that graph to 998,471 copies
//! (and 470M+ duplicate-id checks). TurboWarp's player opens it in ~2 s because a player never
//! builds a block workspace; an editor that eagerly serializes it hangs instead.
//!
//! FastWarp therefore (1) never materializes a workspace outside editor mode
//! (`crates/rw-native-runtime/js/host.js`), and (2) walks the graph iteratively and refuses broken
//! graphs (shared blocks and loops) before any heavy work, visiting each block record at most once.

use std::collections::HashSet;
use std::fmt;

use serde_json::Value;

/// TurboWarp's invalid-project message for a shared block (`web/project-guard.js`).
pub const BLOCK_SHARED_MESSAGE: &str = "A block belongs to more than one script.";
/// TurboWarp's invalid-project message for a cyclic block graph.
pub const BLOCK_CYCLE_MESSAGE: &str = "Project contains a loop in its scripts.";

/// A rejected project, carrying the message for the invalid-project dialog
/// (`rw-gui/src/modals/dialogs.rs`, "Could not load project:").
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectRejected {
    message: String,
}

impl ProjectRejected {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    /// Consume the rejection, returning the message to show.
    pub fn into_message(self) -> String {
        self.message
    }
}

impl fmt::Display for ProjectRejected {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ProjectRejected {}

/// Validate every target's block graph on a parsed `project.json`.
///
/// `validate_blocks` is `true` only in editor mode: the player never builds a workspace, so a
/// project TurboWarp's player runs must keep loading there (`#700594743` plays fine).
pub fn guard_project_json(
    project_json: &Value,
    validate_blocks: bool,
) -> Result<(), ProjectRejected> {
    let Some(targets) = project_json.get("targets").and_then(Value::as_array) else {
        return Ok(());
    };
    for target in targets {
        guard_target(target, validate_blocks)?;
    }
    Ok(())
}

/// Validate the block graph on a single `.sprite3` `sprite.json`.
///
/// `vm.addSprite` (scratch-parser `unzip.js`, then `sb3.deserialize`) ran none of the
/// `project.json` checks, so a cyclic script could enter the project through a sprite (bug #50).
pub fn guard_sprite_json(
    sprite_json: &Value,
    validate_blocks: bool,
) -> Result<(), ProjectRejected> {
    if !sprite_json.is_object() {
        return Ok(());
    }
    guard_target(sprite_json, validate_blocks)
}

/// Per-target block-graph check shared by `project.json` and `sprite.json`.
fn guard_target(target: &Value, validate_blocks: bool) -> Result<(), ProjectRejected> {
    if !validate_blocks || !target.is_object() {
        return Ok(());
    }
    let Some(blocks) = target.get("blocks").and_then(Value::as_object) else {
        return Ok(());
    };
    count_reachable_blocks(blocks)?;
    Ok(())
}

fn is_block_record(value: &Value) -> bool {
    value.is_object()
}

/// Reject a `next`/input cycle that no `topLevel` root reaches.
///
/// `count_reachable_blocks` walks only from the script roots, so two orphan records pointing at
/// each other (`a.next = b`, `b.next = a`, neither `topLevel`) slipped through: scratch-vm installs
/// both and any later stack walk that starts from an orphan spins forever (bug #39). This pass
/// visits every record the root walk did not reach with an explicit stack and an on-path set, so it
/// stays linear and non-recursive. Only a cycle is an error; a shared orphan is tolerated as before.
/// Mirrors `assertNoOrphanCycles` in `web/project-guard.js`.
fn reject_orphan_cycles<'a>(
    blocks: &'a serde_json::Map<String, Value>,
    reachable: &HashSet<&'a str>,
) -> Result<(), ProjectRejected> {
    let mut done: HashSet<&'a str> = reachable.clone();
    for start in blocks.keys() {
        let Some(start_block) = blocks.get(start) else {
            continue;
        };
        if done.contains(start.as_str()) || !is_block_record(start_block) {
            continue;
        }
        let mut on_path: HashSet<&str> = HashSet::new();
        let mut stack: Vec<WalkFrame<'_>> = vec![WalkFrame {
            id: start.as_str(),
            exit: false,
        }];
        while let Some(frame) = stack.pop() {
            let id = frame.id;
            if frame.exit {
                on_path.remove(id);
                continue;
            }
            let Some(block) = blocks.get(id) else {
                continue;
            };
            if !is_block_record(block) {
                continue;
            }
            if on_path.contains(id) {
                return Err(ProjectRejected::new(BLOCK_CYCLE_MESSAGE));
            }
            if done.contains(id) {
                continue;
            }
            done.insert(id);
            on_path.insert(id);
            stack.push(WalkFrame { id, exit: true });
            if let Some(next) = block.get("next").and_then(Value::as_str) {
                stack.push(WalkFrame {
                    id: next,
                    exit: false,
                });
            }
            for child in input_refs(block) {
                stack.push(WalkFrame {
                    id: child,
                    exit: false,
                });
            }
        }
    }
    Ok(())
}

/// Serialized SB3 input descriptor kinds that name a block id (`scratch-vm/src/serialization/sb3.js`).
const INPUT_SAME_BLOCK_SHADOW: u64 = 1;
const INPUT_BLOCK_NO_SHADOW: u64 = 2;
const INPUT_DIFF_BLOCK_SHADOW: u64 = 3;

/// SB3 descriptor kind, matching scratch-vm's `===` and `web/project-guard.js`.
///
/// JSON may spell an integer as `4` or `4.0`. `Value::as_u64` only sees the first form, so a
/// numeric literal `[1, [4.0, "0"]]` was not recognized as a primitive. `4.5` is not kind 4
/// (`4.5 === 4` is false in `deserializeInputDesc`).
fn descriptor_kind(value: &Value) -> Option<u64> {
    if let Some(kind) = value.as_u64() {
        return Some(kind);
    }
    let kind = value.as_f64()?;
    if !kind.is_finite() || kind < 0.0 {
        return None;
    }
    let integral = kind.trunc();
    if integral != kind || integral > 13.0 {
        return None;
    }
    Some(integral as u64)
}

/// Child block ids of one record, for both the serialized SB3 shape and the hydrated shape.
fn input_refs(block: &Value) -> Vec<&str> {
    let mut refs = Vec::new();
    let Some(inputs) = block.get("inputs").and_then(Value::as_object) else {
        return refs;
    };
    for input in inputs.values() {
        if let Some(desc) = input.as_array() {
            let kind = desc.first().and_then(descriptor_kind).unwrap_or(0);
            match kind {
                INPUT_SAME_BLOCK_SHADOW | INPUT_BLOCK_NO_SHADOW => {
                    if let Some(id) = desc.get(1).and_then(Value::as_str) {
                        refs.push(id);
                    }
                }
                INPUT_DIFF_BLOCK_SHADOW => {
                    if let Some(id) = desc.get(1).and_then(Value::as_str) {
                        refs.push(id);
                    }
                    if let Some(shadow) = desc.get(2).and_then(Value::as_str)
                        && Some(shadow) != desc.get(1).and_then(Value::as_str)
                    {
                        refs.push(shadow);
                    }
                }
                // Not a block id. A primitive descriptor nested in a kind 1–3 slot is a
                // literal shadow, not a record in this map.
                _ => {}
            }
        } else if input.is_object() {
            let block = input.get("block").and_then(Value::as_str);
            let shadow = input.get("shadow").and_then(Value::as_str);
            if let Some(id) = block {
                refs.push(id);
            }
            if let Some(id) = shadow
                && Some(id) != block
            {
                refs.push(id);
            }
        }
    }
    refs
}

struct WalkFrame<'a> {
    id: &'a str,
    exit: bool,
}

/// Iterative single-owner block walk; returns the reachable block count.
///
/// `owned` visits each record at most once, so the shared-suffix DAG in `#700594743` is rejected
/// on its first second reference (~1,413 steps) instead of expanding to 998,471 copies. Repeats of
/// a block still on the walk path are cycles; every other repeat means two parents own it.
pub fn count_reachable_blocks(
    blocks: &serde_json::Map<String, Value>,
) -> Result<usize, ProjectRejected> {
    let roots: Vec<&str> = blocks
        .iter()
        .filter(|(_, block)| is_block_record(block) && block.get("topLevel") == Some(&Value::Bool(true)))
        .map(|(id, _)| id.as_str())
        .collect();
    walk_blocks(blocks, &roots)
}

fn walk_blocks<'a>(
    blocks: &'a serde_json::Map<String, Value>,
    roots: &[&'a str],
) -> Result<usize, ProjectRejected> {
    let mut owned: HashSet<&'a str> = HashSet::with_capacity(roots.len().max(16));
    walk_blocks_into(blocks, roots, &mut owned)?;
    // Script roots never reach orphan records; a loop between two of them still hangs any later
    // stack walk, so it is rejected here too (bug #39).
    reject_orphan_cycles(blocks, &owned)?;
    Ok(owned.len())
}

fn walk_blocks_into<'a>(
    blocks: &'a serde_json::Map<String, Value>,
    roots: &[&'a str],
    owned: &mut HashSet<&'a str>,
) -> Result<(), ProjectRejected> {
    let mut on_chain: HashSet<&str> = HashSet::with_capacity(32);
    let mut stack: Vec<WalkFrame<'_>> = Vec::with_capacity(64);
    for id in roots.iter().rev() {
        stack.push(WalkFrame { id, exit: false });
    }
    while let Some(frame) = stack.pop() {
        let id = frame.id;
        if frame.exit {
            on_chain.remove(id);
            continue;
        }
        let Some(block) = blocks.get(id) else {
            // `scratch-vm` tolerates dangling ids (`blocks.js:1188-1190`); so do we.
            continue;
        };
        if !is_block_record(block) {
            continue;
        }
        if owned.contains(id) {
            return Err(ProjectRejected::new(if on_chain.contains(id) {
                BLOCK_CYCLE_MESSAGE
            } else {
                BLOCK_SHARED_MESSAGE
            }));
        }
        owned.insert(id);
        on_chain.insert(id);
        stack.push(WalkFrame { id, exit: true });
        let mut children: Vec<WalkFrame<'_>> = input_refs(block)
            .into_iter()
            .map(|child| WalkFrame {
                id: child,
                exit: false,
            })
            .collect();
        if let Some(next) = block.get("next").and_then(Value::as_str) {
            children.push(WalkFrame {
                id: next,
                exit: false,
            });
        }
        for child in children.into_iter().rev() {
            stack.push(child);
        }
    }
    Ok(())
}

/// `project.json` or `<single_dir>/project.json` (`web/fast-sb3.js:238-245`).
///
/// Must accept exactly `web/project-guard.js` `/^([^/]*\/)?project\.json$/`: its
/// `([^/]*\/)?` group matches the empty string, so `/project.json` is a `project.json` too — the
/// leading slash is a "directory" of length zero. `sb3::match_project_json_prefix` selected that
/// spelling while this predicate did not, so `/project.json` was a second `project.json` the
/// duplicate guard never counted (bug #37). Verified against the reference regex:
/// `project.json` ✓, `/project.json` ✓, `nested/project.json` ✓, `a/b/project.json` ✗.
pub fn is_project_json_name(name: &str) -> bool {
    if name == "project.json" {
        return true;
    }
    match name.strip_suffix("project.json") {
        Some(dir) => dir.strip_suffix('/').is_some_and(|dir| !dir.contains('/')),
        None => false,
    }
}

/// A `.sprite3` archive's `sprite.json` (`vm.addSprite` → scratch-parser `unzip.js`).
pub fn is_sprite_json_name(name: &str) -> bool {
    name == "sprite.json"
}

/// `project.json` / `sprite.json` (`web/project-guard.js` `isArchiveJsonName`).
pub fn is_archive_json_name(name: &str) -> bool {
    is_project_json_name(name) || is_sprite_json_name(name)
}

/// Return the archive entry names that appear more than once, case-insensitively.
///
/// A repeated path lets the guard read one entry while JSZip/scratch-vm reads another: JSZip keeps
/// the last `project.json` while a central-directory scan may keep the first, so an attacker can
/// show the guard a benign file and the VM a malicious one (bug #37). Mirrors
/// `duplicateEntryNames` in `web/project-guard.js`.
pub fn duplicate_entry_names<'a, I>(names: I) -> Vec<String>
where
    I: IntoIterator<Item = &'a str>,
{
    let mut seen: HashSet<String> = HashSet::new();
    let mut duplicates: Vec<String> = Vec::new();
    for name in names {
        let key = name.to_ascii_lowercase();
        if !seen.insert(key) && !duplicates.iter().any(|existing| existing == name) {
            duplicates.push(name.to_owned());
        }
    }
    duplicates
}

/// Reject an archive that repeats an entry name (`project.json` shadowing, bug #37).
///
/// Also rejects an archive with more than one entry matching the `project.json` / `sprite.json`
/// pattern: `dir/project.json` + `project.json` are distinct names, but scratch-parser's
/// `unzip.js` takes the *first* regex match while the guard's `entries.get("project.json")` takes
/// the root file, so the guard can validate a benign `{}` while the VM opens the malicious
/// `dir/project.json`. Mirrors `guardDuplicateEntries` in `web/project-guard.js`.
pub fn guard_duplicate_entries<'a, I>(names: I) -> Result<(), ProjectRejected>
where
    I: IntoIterator<Item = &'a str>,
{
    let mut seen: HashSet<String> = HashSet::new();
    let mut duplicates: Vec<String> = Vec::new();
    let mut project_jsons = 0usize;
    let mut sprite_jsons = 0usize;
    for name in names {
        let key = name.to_ascii_lowercase();
        if !seen.insert(key) && !duplicates.iter().any(|existing| existing == name) {
            duplicates.push(name.to_owned());
        }
        if is_project_json_name(name) {
            project_jsons += 1;
        }
        if match_sprite_json_name(name) {
            sprite_jsons += 1;
        }
    }
    if let Some(name) = duplicates.first() {
        return Err(ProjectRejected::new(format!(
            "The archive contains more than one '{name}' entry."
        )));
    }
    if project_jsons > 1 {
        return Err(ProjectRejected::new(
            "The archive contains more than one project.json.",
        ));
    }
    if sprite_jsons > 1 {
        return Err(ProjectRejected::new(
            "The archive contains more than one sprite.json.",
        ));
    }
    Ok(())
}

/// `sprite.json` or `<single_dir>/sprite.json`, the layout scratch-parser's `unzip.js` accepts.
///
/// Same shape as [`is_project_json_name`]: the `([^/]*\/)?` group accepts an empty directory, so
/// `/sprite.json` is selected by `sb3::match_sprite_json_prefix` and by scratch-parser's
/// `/^([^/]*\/)?sprite\.json$/` (`web/project-guard.js:193-195`).
fn match_sprite_json_name(name: &str) -> bool {
    if name == "sprite.json" {
        return true;
    }
    match name.strip_suffix("sprite.json") {
        Some(dir) => dir.strip_suffix('/').is_some_and(|dir| !dir.contains('/')),
        None => false,
    }
}

/// Where a project load came from, used to decide whether the block graph must be validated.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProjectLoadMode {
    /// The editor builds a block workspace, so the block graph must be walked.
    Editor,
    /// Player / fullscreen / embed: TurboWarp's player never builds a workspace, and neither
    /// does FastWarp, so the block-graph walk is skipped.
    Player,
}

impl ProjectLoadMode {
    pub fn validate_blocks(self) -> bool {
        self == Self::Editor
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn record(next: Option<&str>, top_level: bool) -> Value {
        json!({
            "opcode": "motion_movesteps",
            "next": next,
            "parent": null,
            "inputs": {},
            "fields": {},
            "shadow": false,
            "topLevel": top_level,
        })
    }

    /// The `#700594743` topology: one chain whose tail is shared by many roots.
    fn shared_suffix_bomb(chain: usize, branches: usize) -> serde_json::Map<String, Value> {
        let mut blocks = serde_json::Map::new();
        for i in 0..chain {
            let next = if i + 1 < chain {
                Some(format!("d{}", i + 1))
            } else {
                None
            };
            blocks.insert(format!("d{i}"), record(next.as_deref(), false));
        }
        for i in 0..branches {
            blocks.insert(format!("r{i}"), record(Some("d0"), true));
        }
        blocks
    }

    fn linear_chain(length: usize) -> serde_json::Map<String, Value> {
        let mut blocks = serde_json::Map::new();
        for i in 0..length {
            let next = if i + 1 < length {
                Some(format!("c{}", i + 1))
            } else {
                None
            };
            blocks.insert(format!("c{i}"), record(next.as_deref(), i == 0));
        }
        blocks
    }

    #[test]
    fn rejects_the_700594743_shared_suffix_dag_immediately() {
        let blocks = shared_suffix_bomb(24, 20);
        let started = std::time::Instant::now();
        let err = count_reachable_blocks(&blocks)
            .expect_err("shared suffix must be rejected");
        assert_eq!(err.message(), BLOCK_SHARED_MESSAGE);
        assert!(started.elapsed().as_millis() < 50, "rejection must be immediate");
    }

    #[test]
    fn rejects_the_real_700594743_record_count_without_expanding_it() {
        let blocks = shared_suffix_bomb(1_400, 13);
        assert_eq!(blocks.len(), 1_413);
        let started = std::time::Instant::now();
        assert!(count_reachable_blocks(&blocks).is_err());
        assert!(started.elapsed().as_millis() < 50);
    }

    #[test]
    fn rejects_a_cyclic_next_chain() {
        let blocks: serde_json::Map<String, Value> = json!({
            "a": record(Some("b"), true),
            "b": record(Some("c"), false),
            "c": record(Some("a"), false),
        })
        .as_object()
        .unwrap()
        .clone();
        let err = count_reachable_blocks(&blocks).unwrap_err();
        assert_eq!(err.message(), BLOCK_CYCLE_MESSAGE);
    }

    #[test]
    fn walks_a_1411_block_linear_next_chain_without_recursion() {
        let blocks = linear_chain(1_411);
        assert_eq!(count_reachable_blocks(&blocks).unwrap(), 1_411);
    }

    #[test]
    fn walks_deeply_nested_inputs_without_recursion() {
        let mut blocks = serde_json::Map::new();
        for i in 0..=2_000usize {
            let inputs = if i < 2_000 {
                json!({"NUM1": [2, format!("n{}", i + 1)]})
            } else {
                json!({})
            };
            blocks.insert(
                format!("n{i}"),
                json!({
                    "opcode": "operator_add",
                    "next": null,
                    "topLevel": i == 0,
                    "inputs": inputs,
                }),
            );
        }
        assert_eq!(count_reachable_blocks(&blocks).unwrap(), 2_001);
    }

    #[test]
    fn primitive_literals_are_not_blocks() {
        let blocks: serde_json::Map<String, Value> = json!({
            "a": {
                "next": null, "topLevel": true,
                "inputs": {
                    "OPERAND1": [1, [4, "10"]],
                    "OPERAND2": [1, [10, "hello"]],
                },
            },
        })
        .as_object()
        .unwrap()
        .clone();
        assert_eq!(count_reachable_blocks(&blocks).unwrap(), 1);
    }

    #[test]
    fn tolerates_dangling_ids_like_scratch_vm() {
        let blocks: serde_json::Map<String, Value> = json!({
            "a": {
                "next": "missing", "topLevel": true,
                "inputs": {"NUM": [3, "gone", "gone"]},
            },
        })
        .as_object()
        .unwrap()
        .clone();
        assert_eq!(count_reachable_blocks(&blocks).unwrap(), 1);
    }

    #[test]
    fn project_json_name_matching_matches_the_zip_layouts_sb3_uses() {
        assert!(is_project_json_name("project.json"));
        assert!(is_project_json_name("nested/project.json"));
        assert!(!is_project_json_name("a/b/project.json"));
        assert!(!is_project_json_name("project.json.bak"));
        // `([^/]*\/)?` matches an empty directory, so the leading-slash spelling is a
        // `project.json` for the reference regex too (web/project-guard.js:140-142), and
        // `sb3::match_project_json_prefix` selects it. Counting it here is what closes the #37
        // bypass for `("/project.json", "project.json")`.
        assert!(is_project_json_name("/project.json"));
        assert!(!is_project_json_name("//project.json"));
    }

    #[test]
    fn load_mode_decides_whether_blocks_are_validated() {
        assert!(ProjectLoadMode::Editor.validate_blocks());
        assert!(!ProjectLoadMode::Player.validate_blocks());
    }

    #[test]
    fn duplicate_entry_names_are_case_insensitive() {
        let duplicates = duplicate_entry_names([
            "project.json",
            "dir/project.json",
            "PROJECT.JSON",
            "a.svg",
            "a.svg",
        ]);
        assert_eq!(duplicates, vec!["PROJECT.JSON".to_owned(), "a.svg".to_owned()]);
    }

    #[test]
    fn guard_duplicate_entries_rejects_shadowed_project_json() {
        // Distinct names, same pattern: the #37 bypass.
        let err = guard_duplicate_entries(["dir/project.json", "project.json"]).unwrap_err();
        assert_eq!(
            err.message(),
            "The archive contains more than one project.json."
        );
        let err = guard_duplicate_entries(["project.json", "project.json"]).unwrap_err();
        assert!(err.message().contains("more than one 'project.json' entry"));
        assert!(guard_duplicate_entries(["project.json", "a.svg", "b.png"]).is_ok());

        // Pinned from `the_duplicate_guard_covers_every_project_json_candidate`: the empty
        // "directory" of `/project.json` is still a `project.json`, whatever the zip says first.
        let err = guard_duplicate_entries(["/project.json", "project.json"]).unwrap_err();
        assert_eq!(
            err.message(),
            "The archive contains more than one project.json."
        );
    }

    #[test]
    fn guard_duplicate_entries_rejects_shadowed_sprite_json() {
        let err = guard_duplicate_entries(["dir/sprite.json", "sprite.json"]).unwrap_err();
        assert_eq!(
            err.message(),
            "The archive contains more than one sprite.json."
        );
    }

    #[test]
    fn guard_project_json_rejects_the_shared_suffix_bomb_in_editor_mode() {
        let bomb = json!({"targets": [{
            "isStage": true, "blocks": shared_suffix_bomb(24, 20),
        }]});
        assert!(guard_project_json(&bomb, true).is_err());
        // The player never builds a workspace, so it accepts the same block graph.
        assert!(guard_project_json(&bomb, false).is_ok());
    }

    #[test]
    fn orphan_cycles_are_rejected_by_the_project_guard() {
        // `a -> b -> b`, neither block topLevel: the root walk reaches nothing.
        let blocks = serde_json::Map::from_iter([(
            "a".to_owned(),
            json!({"opcode": "motion_movesteps", "next": "b", "topLevel": false, "inputs": {}}),
        ), (
            "b".to_owned(),
            json!({"opcode": "motion_movesteps", "next": "b", "topLevel": false, "inputs": {}}),
        )]);
        let project = json!({"targets": [{"isStage": true, "blocks": blocks}]});
        let err = guard_project_json(&project, true).unwrap_err();
        assert_eq!(err.message(), BLOCK_CYCLE_MESSAGE);

        // A linear orphan chain is fine.
        let blocks = serde_json::Map::from_iter([(
            "a".to_owned(),
            json!({"opcode": "motion_movesteps", "next": "b", "topLevel": false, "inputs": {}}),
        ), (
            "b".to_owned(),
            json!({"opcode": "motion_movesteps", "next": null, "topLevel": false, "inputs": {}}),
        )]);
        let project = json!({"targets": [{"isStage": true, "blocks": blocks}]});
        assert!(guard_project_json(&project, true).is_ok());
    }

    #[test]
    fn guard_sprite_json_checks_the_block_graph() {
        let cyclic = json!({
            "isStage": false, "costumes": [], "sounds": [], "lists": {},
            "blocks": {
                "a": {"opcode": "event_whenflagclicked", "next": "b", "topLevel": true},
                "b": {"opcode": "motion_movesteps", "next": "b", "topLevel": false},
            },
        });
        assert_eq!(
            guard_sprite_json(&cyclic, true).unwrap_err().message(),
            BLOCK_CYCLE_MESSAGE
        );
        assert!(guard_sprite_json(&cyclic, false).is_ok());

        let normal = json!({
            "isStage": false, "costumes": [{"name": "c"}], "sounds": [], "lists": {}, "blocks": {},
        });
        assert!(guard_sprite_json(&normal, true).is_ok());
    }
}
