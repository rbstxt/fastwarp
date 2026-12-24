//! Reading projects without a browser (`engine/web/host/zip.js` and `checkProject` in `loader.js`): an
//! .sb3 file, a bare project.json, or a folder that holds one.
//!
//! An .sb3 stays on disk. Only its list of names is kept, and an asset is read and inflated when someone
//! asks for it, straight into the buffer they get, so a large project costs no more memory than what is in
//! use. Nothing in the file is trusted: sizes are only hints, names are only keys.
//!
//! Which entry a name means follows scratch-parser, scratch-vm and jszip: names are case-sensitive, an entry
//! inside one folder counts too, and of two entries with one name the last wins.

use anyhow::{Context, Result, anyhow, bail};
use miniz_oxide::inflate::TINFLStatus;
use miniz_oxide::inflate::core::{DecompressorOxide, decompress, inflate_flags};
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::collections::HashMap;
use std::fs::File;
use std::path::{Path, PathBuf};

/// Nothing larger fits in the 32-bit memory a project runs in; the limit also ends decompression bombs.
const MAX_FILE: usize = i32::MAX as usize;

const DAMAGED: &str = "The project's data is damaged, or it is a Scratch 1.4 project. Only Scratch 3.0 projects can be opened.";
const SCRATCH_1: &str = "This is a Scratch 1.4 project. Only projects saved with Scratch 3.0 can be opened.";
const SCRATCH_2: &str = "This is a Scratch 2.0 project. Only projects saved with Scratch 3.0 can be opened.";
const SPRITE: &str = "This is a sprite, not a project.";
const NOT_A_PROJECT: &str = "This is not a Scratch project: it lists no sprites.";
const BROKEN_ZIP: &str = "The project file is damaged or incomplete: it has no readable list of contents.";
const NO_PROJECT: &str = "The file has no project.json, so it is not a Scratch project.";

/// One project and wherever its assets are.
pub struct ProjectFiles {
    json: Vec<u8>,
    assets: Assets,
}

enum Assets {
    None,
    Zip(Zip),
    Folder(PathBuf),
}

impl ProjectFiles {
    pub fn open(path: impl AsRef<Path>) -> Result<ProjectFiles> {
        let path = path.as_ref();
        let failed = |error| anyhow!("Cannot read {}: {error}", path.display());
        if std::fs::metadata(path).map_err(failed)?.is_dir() {
            let json = path.join("project.json");
            let json = std::fs::read(&json).map_err(|error| anyhow!("Cannot read {}: {error}", json.display()))?;
            return ProjectFiles::checked(json, Assets::Folder(path.to_owned()));
        }
        let file = File::open(path).map_err(failed)?;
        let len = file.metadata().map_err(failed)?.len();
        ProjectFiles::from_input(Input::File(file, len))
    }

    /// An .sb3 or a project.json that is already in memory.
    pub fn from_bytes(bytes: Vec<u8>) -> Result<ProjectFiles> { ProjectFiles::from_input(Input::Bytes(bytes)) }

    fn from_input(input: Input) -> Result<ProjectFiles> {
        // The name says little about the contents, so look at them, as scratch-parser does.
        let mut head = [0; 3];
        match input.read_at(0, &mut head) {
            Some(()) if head.starts_with(b"PK") => {}
            Some(()) if &head == b"Scr" => bail!(SCRATCH_1),
            _ if input.len() == 0 => bail!("The file is empty."),
            _ => return ProjectFiles::checked(input.into_bytes()?, Assets::None),
        }
        let zip = Zip::new(input)?;
        let Some(entry) = zip.project else { bail!(if zip.names.contains_key("sprite.json") { SPRITE } else { NO_PROJECT }) };
        let json = zip.read(&zip.entries[entry as usize])?.into_owned();
        ProjectFiles::checked(json, Assets::Zip(zip))
    }

    fn checked(mut json: Vec<u8>, assets: Assets) -> Result<ProjectFiles> {
        // JavaScript's TextDecoder drops the byte order mark that some editors write.
        if json.starts_with(b"\xEF\xBB\xBF") {
            json.drain(..3);
        }
        // Reading the whole project just to check it takes as long as compiling it, so look closely only at
        // what does not look right. What fails to compile can be given to `check_project` then.
        if !looks_right(&json) {
            check_project(&json)?;
        }
        Ok(ProjectFiles { json, assets })
    }

    /// The text of project.json; empty after `forget_project_json`.
    pub fn project_json(&self) -> &[u8] { &self.json }

    /// Frees the text of project.json, which nothing needs once the project is compiled. Assets stay readable.
    /// Hands the text over, so that it can be dropped as soon as it is compiled.
    pub fn take_project_json(&mut self) -> Vec<u8> { std::mem::take(&mut self.json) }
    pub fn forget_project_json(&mut self) { self.json = Vec::new(); }

    /// The contents of an asset, by its `md5ext`; `None` when it is missing or cannot be unpacked, with which
    /// a project still runs, as in Scratch. Read anew on each call.
    pub fn asset(&self, name: &str) -> Option<Cow<'_, [u8]>> {
        match &self.assets {
            Assets::None => None,
            Assets::Zip(zip) => zip.read(zip.find(name)?).ok(),
            Assets::Folder(folder) => {
                // The name comes from the project: it may name a file in this folder and nothing else.
                if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\', ':', '\0']) {
                    return None;
                }
                let read = |path: PathBuf| std::fs::metadata(&path).ok()?.is_file().then(|| std::fs::read(&path).ok())?;
                read(folder.join(name)).or_else(|| read(folder.join("assets").join(name))).map(Cow::Owned)
            }
        }
    }
}

/// `/^\s*\{\s*"targets"/` on the first 200 bytes.
fn looks_right(json: &[u8]) -> bool {
    let head = json[..json.len().min(200)].trim_ascii_start();
    head.strip_prefix(b"{").is_some_and(|rest| rest.trim_ascii_start().starts_with(b"\"targets\""))
}

/// Reads all of a project.json, without keeping any of it, to tell what is wrong with it.
pub fn check_project(json: &[u8]) -> Result<()> {
    // Text that is not UTF-8 is replaced, as in JavaScript, and the values are only passed over: a half of a
    // surrogate pair or deep nesting is no error here.
    let text = String::from_utf8_lossy(json);
    let top: HashMap<String, &RawValue> =
        serde_json::from_str(&text).map_err(|error| anyhow!(if error.is_data() { NOT_A_PROJECT } else { DAMAGED }))?;
    // Scratch 2 files are JSON too, but list "children" where Scratch 3 lists "targets".
    if top.get("targets").is_some_and(|targets| targets.get().starts_with('[')) {
        Ok(())
    } else if top.contains_key("children") || top.contains_key("objName") {
        bail!(SCRATCH_2)
    } else if top.contains_key("isStage") {
        bail!(SPRITE)
    } else {
        bail!(NOT_A_PROJECT)
    }
}

/// Bytes at any position. A file is read in place rather than mapped: a mapping counts as this process's
/// memory, and a file cut short while mapped would end the process.
enum Input {
    File(File, u64),
    Bytes(Vec<u8>),
}

impl Input {
    fn len(&self) -> u64 {
        match self {
            Input::File(_, len) => *len,
            Input::Bytes(bytes) => bytes.len() as u64,
        }
    }

    /// Fills `buf` from `at`; `None` when the input ends before that.
    fn read_at(&self, at: u64, buf: &mut [u8]) -> Option<()> {
        match self {
            Input::File(file, _) => read_exact_at(file, buf, at).ok(),
            Input::Bytes(bytes) => {
                let at = usize::try_from(at).ok()?;
                buf.copy_from_slice(bytes.get(at..at.checked_add(buf.len())?)?);
                Some(())
            }
        }
    }

    /// `len` bytes from `at`, which must be inside the input: no size from the file reserves more than there is.
    fn slice(&self, at: u64, len: u64) -> Option<Cow<'_, [u8]>> {
        if at.checked_add(len)? > self.len() {
            return None;
        }
        let len = usize::try_from(len).ok().filter(|len| *len <= MAX_FILE)?;
        if let Input::Bytes(bytes) = self {
            return Some(Cow::Borrowed(&bytes[at as usize..at as usize + len]));
        }
        let mut out = Vec::new();
        out.try_reserve_exact(len).ok()?;
        out.resize(len, 0);
        self.read_at(at, &mut out)?;
        Some(Cow::Owned(out))
    }

    fn into_bytes(self) -> Result<Vec<u8>> {
        if let Input::Bytes(bytes) = self {
            return Ok(bytes);
        }
        Ok(self.slice(0, self.len()).context("The file is too large or cannot be read.")?.into_owned())
    }
}

#[cfg(unix)]
fn read_exact_at(file: &File, buf: &mut [u8], at: u64) -> std::io::Result<()> {
    std::os::unix::fs::FileExt::read_exact_at(file, buf, at)
}

#[cfg(windows)]
fn read_exact_at(file: &File, mut buf: &mut [u8], mut at: u64) -> std::io::Result<()> {
    while !buf.is_empty() {
        let n = std::os::windows::fs::FileExt::seek_read(file, buf, at)?;
        if n == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        buf = &mut buf[n..];
        at += n as u64;
    }
    Ok(())
}

fn u16_at(b: &[u8], at: usize) -> u16 { u16::from_le_bytes([b[at], b[at + 1]]) }
fn u32_at(b: &[u8], at: usize) -> u32 { u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]]) }

const LOCAL: &[u8] = b"PK\x03\x04";
const CENTRAL: &[u8] = b"PK\x01\x02";
const END: &[u8] = b"PK\x05\x06";
const LOCAL_SIZE: usize = 30;
const CENTRAL_SIZE: usize = 46;
const END_SIZE: usize = 22;

/// An entry as the central directory describes it, which holds even where a data descriptor leaves the sizes
/// in the local header empty.
struct Entry {
    /// Where its local header is.
    at: u64,
    packed: u32,
    /// What the file says it unpacks to: a hint for the first allocation.
    size: u32,
    method: u16,
    encrypted: bool,
}

struct Zip {
    input: Input,
    entries: Vec<Entry>,
    names: HashMap<Box<str>, u32>,
    /// Names without their folder, for entries inside exactly one.
    in_folder: HashMap<Box<str>, u32>,
    /// The first `project.json`, in a folder or not.
    project: Option<u32>,
}

impl Zip {
    fn new(input: Input) -> Result<Zip> {
        let (central, zero) = central_directory(&input).context(BROKEN_ZIP)?;
        let mut zip = Zip { input, entries: Vec::new(), names: HashMap::new(), in_folder: HashMap::new(), project: None };
        let mut rest = &central[..];
        // The count at the end may be wrong; jszip reads on as long as there are entries too.
        while rest.len() >= CENTRAL_SIZE && rest.starts_with(CENTRAL) {
            let (head, tail) = rest.split_at(CENTRAL_SIZE);
            let (name, extra, comment) = (u16_at(head, 28) as usize, u16_at(head, 30) as usize, u16_at(head, 32) as usize);
            let Some(raw) = tail.get(..name) else { break };
            rest = tail.get(name + extra + comment..).unwrap_or(&[]);
            let entry = Entry {
                at: zero + u32_at(head, 42) as u64,
                packed: u32_at(head, 20),
                size: u32_at(head, 24),
                method: u16_at(head, 10),
                encrypted: u16_at(head, 8) & 1 != 0,
            };
            // 0x10 is the folder flag of DOS, which other systems set as well.
            if u32_at(head, 38) & 0x10 != 0 {
                continue;
            }
            // Some Windows programs write "\" here and "/" in the local header.
            let local = if raw.contains(&b'\\') { zip.local_name(&entry) } else { None };
            let name = tidy(&String::from_utf8_lossy(local.as_deref().unwrap_or(raw)));
            if !name.ends_with('/') {
                zip.add(name, entry);
            }
        }
        zip.finish();
        Ok(zip)
    }

    /// A later entry replaces the contents of an earlier one with its name but not its place in the order.
    fn add(&mut self, name: String, entry: Entry) {
        let index = self.entries.len() as u32;
        match self.names.get(&*name) {
            Some(&old) => self.entries[old as usize] = entry,
            None => {
                self.names.insert(name.into(), index);
                self.entries.push(entry);
            }
        }
    }

    fn finish(&mut self) {
        for (name, &index) in &self.names {
            let base = match name.split_once('/') {
                Some((_, base)) if !base.contains('/') => {
                    let first = self.in_folder.entry(base.into()).or_insert(index);
                    *first = index.min(*first);
                    base
                }
                Some(_) => continue,
                None => name,
            };
            if base == "project.json" {
                self.project = Some(self.project.map_or(index, |first| index.min(first)));
            }
        }
    }

    fn find(&self, name: &str) -> Option<&Entry> {
        let index = self.names.get(name).or_else(|| self.in_folder.get(name))?;
        self.entries.get(*index as usize)
    }

    fn local_header(&self, entry: &Entry) -> Option<[u8; LOCAL_SIZE]> {
        let mut head = [0; LOCAL_SIZE];
        self.input.read_at(entry.at, &mut head)?;
        head.starts_with(LOCAL).then_some(head)
    }

    fn local_name(&self, entry: &Entry) -> Option<Vec<u8>> {
        let len = u16_at(&self.local_header(entry)?, 26);
        Some(self.input.slice(entry.at + LOCAL_SIZE as u64, len as u64)?.into_owned())
    }

    fn read(&self, entry: &Entry) -> Result<Cow<'_, [u8]>> {
        if entry.encrypted {
            bail!("The file is protected by a password.");
        }
        let head = self.local_header(entry).context("The file is damaged or incomplete.")?;
        // The name and extra field may differ in length from those in the central directory.
        let start = entry.at + LOCAL_SIZE as u64 + u16_at(&head, 26) as u64 + u16_at(&head, 28) as u64;
        match entry.method {
            0 => self.input.slice(start, entry.packed as u64),
            8 => inflate(&self.input, start, entry.packed as u64, entry.size as u64).map(Cow::Owned),
            method => bail!("The file uses a compression method Scratch does not know ({method})."),
        }
        .context("The file is damaged or incomplete.")
    }
}

/// jszip's `utils.resolve`: names are keys here, but "./project.json" means project.json.
fn tidy(name: &str) -> String {
    if !name.split('/').skip(1).any(str::is_empty) && !name.split('/').any(|part| part == "." || part == "..") {
        return name.to_owned();
    }
    let last = name.split('/').count() - 1;
    let mut parts = Vec::new();
    for (i, part) in name.split('/').enumerate() {
        match part {
            "." => {}
            "" if i != 0 && i != last => {}
            ".." => drop(parts.pop()),
            _ => parts.push(part),
        }
    }
    parts.join("/")
}

/// The central directory, and what to add to the offsets in it: the length of anything put before the zip.
fn central_directory(input: &Input) -> Option<(Vec<u8>, u64)> {
    const STEP: usize = 1 << 14;
    let mut buf = vec![0; STEP + END_SIZE];
    // The record is at the very end, or before a comment or whatever was added to the file. Search from the
    // end; each step sees the start of the one before, so that a record across the border is found.
    let mut to = input.len();
    loop {
        let from = to.saturating_sub(STEP as u64);
        let len = (input.len().min(to + END_SIZE as u64) - from) as usize;
        input.read_at(from, &mut buf[..len])?;
        for at in (0..(to - from) as usize).rev() {
            if buf[at..len].starts_with(END) && at + END_SIZE <= len {
                let end = from + at as u64;
                let (size, offset) = (u32_at(&buf, at + 12) as u64, u32_at(&buf, at + 16) as u64);
                // By its size first: right even if something was put before the zip, when the offset is not.
                for start in [end.checked_sub(size).filter(|start| *start >= offset), Some(offset)].into_iter().flatten() {
                    let mut signature = [0; 4];
                    if start < end && input.read_at(start, &mut signature).is_some() && signature == CENTRAL {
                        return Some((input.slice(start, end - start)?.into_owned(), start - offset));
                    }
                }
                // An archive without entries, unless this is only part of a comment.
                if size == 0 && offset == end {
                    return Some((Vec::new(), 0));
                }
            }
        }
        if from == 0 {
            return None;
        }
        to = from;
    }
}

/// Raw deflate data from `start`, at most `packed` bytes of it.
fn inflate(input: &Input, start: u64, packed: u64, size: u64) -> Option<Vec<u8>> {
    const IN: usize = 1 << 15;
    const OUT: usize = 1 << 16;
    let end = start.checked_add(packed)?.min(input.len());
    let packed = end.checked_sub(start)?;
    let mut out = Vec::new();
    // Deflate cannot do better than 1032:1, and a wrong size may still be large for the machine. Memory is
    // only touched as the data comes, and the buffer grows if there is more than the file says.
    let hint = size.min(packed.saturating_mul(1032)).min(1 << 26) as usize;
    out.try_reserve_exact(hint).ok()?;
    let mut state = Box::<DecompressorOxide>::default();
    let mut buf = vec![0; IN.min(packed as usize)];
    let (mut at, mut filled, mut used, mut written) = (start, 0, 0, 0);
    loop {
        if used == filled {
            filled = (end - at).min(IN as u64) as usize;
            used = 0;
            input.read_at(at, &mut buf[..filled])?;
            at += filled as u64;
        }
        if written == out.len() {
            if out.len() == out.capacity() {
                if out.len() >= MAX_FILE {
                    return None;
                }
                out.try_reserve(OUT).ok()?;
            }
            out.resize(out.capacity().min(out.len() + OUT), 0);
        }
        let more = if at < end { inflate_flags::TINFL_FLAG_HAS_MORE_INPUT } else { 0 };
        let flags = more | inflate_flags::TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF;
        let (status, read, wrote) = decompress(&mut state, &buf[used..filled], &mut out, written, flags);
        if read == 0 && wrote == 0 && status != TINFLStatus::Done {
            return None;
        }
        used += read;
        written += wrote;
        match status {
            TINFLStatus::Done => break,
            TINFLStatus::HasMoreOutput => out.resize(written, 0),
            TINFLStatus::NeedsMoreInput if at < end || used < filled => {}
            _ => return None,
        }
    }
    out.truncate(written);
    if out.capacity() - written > written / 8 {
        out.shrink_to_fit();
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const JSON: &[u8] = br#"{"targets":[{"isStage":true,"name":"Stage"}],"meta":{"semver":"3.0.0"}}"#;

    /// Builds archives as the writers met in practice do, or wrong on purpose.
    #[derive(Default)]
    struct Builder {
        out: Vec<u8>,
        central: Vec<u8>,
        count: u16,
        descriptors: bool,
    }

    impl Builder {
        fn add(self, name: &str, data: &[u8], deflated: bool) -> Self {
            let size = data.len() as u32;
            self.add_as(name, name, data, deflated, size)
        }

        fn add_as(mut self, name: &str, local_name: &str, data: &[u8], deflated: bool, size: u32) -> Self {
            let packed = if deflated { miniz_oxide::deflate::compress_to_vec(data, 6) } else { data.to_vec() };
            let at = self.out.len() as u32;
            let method = if deflated { 8u16 } else { 0 };
            let flags = if self.descriptors { 8u16 } else { 0 };
            let mut fields = Vec::new();
            for v in [20, flags, method, 0, 0] {
                fields.extend(v.to_le_bytes());
            }
            let sizes = |descriptor: bool| if descriptor { [0; 3] } else { [0xDEAD_BEEFu32, packed.len() as u32, size] };
            self.out.extend(LOCAL);
            self.out.extend(&fields);
            sizes(self.descriptors).iter().for_each(|v| self.out.extend(v.to_le_bytes()));
            self.out.extend((local_name.len() as u16).to_le_bytes());
            // An extra field that the central directory does not repeat, as Info-ZIP writes it.
            self.out.extend(7u16.to_le_bytes());
            self.out.extend(local_name.as_bytes());
            self.out.extend([0x55, 0x54, 3, 0, 1, 2, 3]);
            self.out.extend(&packed);
            if self.descriptors {
                self.out.extend(b"PK\x07\x08");
                sizes(false).iter().for_each(|v| self.out.extend(v.to_le_bytes()));
            }
            self.central.extend(CENTRAL);
            self.central.extend(20u16.to_le_bytes());
            self.central.extend(&fields);
            sizes(false).iter().for_each(|v| self.central.extend(v.to_le_bytes()));
            for v in [name.len() as u16, 0, 3, 0, 0] {
                self.central.extend(v.to_le_bytes());
            }
            self.central.extend(0u32.to_le_bytes());
            self.central.extend(at.to_le_bytes());
            self.central.extend(name.as_bytes());
            self.central.extend(b"abc");
            self.count += 1;
            self
        }

        fn end(mut self, comment: &[u8]) -> Vec<u8> {
            let at = self.out.len() as u32;
            self.out.extend(&self.central);
            self.out.extend(END);
            for v in [0, 0, self.count, self.count] {
                self.out.extend(v.to_le_bytes());
            }
            self.out.extend((self.central.len() as u32).to_le_bytes());
            self.out.extend(at.to_le_bytes());
            self.out.extend((comment.len() as u16).to_le_bytes());
            self.out.extend(comment);
            self.out
        }
    }

    fn zip() -> Builder { Builder::default() }

    /// Bytes that deflate badly in part, larger than the buffers of `inflate`.
    fn noise(len: usize) -> Vec<u8> {
        let mut x = 1u32;
        let mut next = || {
            x = x.wrapping_mul(1664525).wrapping_add(1013904223);
            x >> 24
        };
        (0..len).map(|i| if i % 5000 < 2500 { next() as u8 } else { (i / 100) as u8 }).collect()
    }

    fn error(bytes: impl Into<Vec<u8>>) -> String { ProjectFiles::from_bytes(bytes.into()).err().expect("an error").to_string() }

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(name: &str) -> TempDir {
            let dir = std::env::temp_dir().join(format!("fastwarp-sb3-{}-{name}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) { drop(std::fs::remove_dir_all(&self.0)) }
    }

    #[test]
    fn reads_stored_and_deflated_from_memory_and_disk() {
        let big = noise(400_000);
        let dir = TempDir::new("kinds");
        for descriptors in [false, true] {
            for deflated in [false, true] {
                for comment in [&b""[..], b"made by hand", b"PK\x05\x06 in a comment that is longer than a record"] {
                    let bytes = Builder { descriptors, ..zip() }
                        .add("project.json", JSON, deflated)
                        .add("a.png", &big, deflated)
                        .add("empty.svg", b"", deflated)
                        .end(comment);
                    let path = dir.0.join("project.sb3");
                    std::fs::write(&path, &bytes).unwrap();
                    for mut p in [ProjectFiles::from_bytes(bytes).unwrap(), ProjectFiles::open(&path).unwrap()] {
                        assert_eq!(p.project_json(), JSON);
                        p.forget_project_json();
                        assert_eq!(p.project_json(), b"");
                        assert_eq!(p.asset("a.png").as_deref(), Some(&big[..]));
                        assert_eq!(p.asset("a.png").as_deref(), Some(&big[..]));
                        assert_eq!(p.asset("empty.svg").as_deref(), Some(&b""[..]));
                        assert!(p.asset("missing.wav").is_none());
                        assert!(p.asset("A.PNG").is_none());
                        assert!(p.asset("").is_none());
                    }
                }
            }
        }
    }

    #[test]
    fn a_right_size_is_allocated_once() {
        for len in [0, 1, 65535, 65536, 65537, 400_000] {
            let data = noise(len);
            let packed = miniz_oxide::deflate::compress_to_vec(&data, 6);
            let (n, input) = (packed.len() as u64, Input::Bytes(packed));
            let out = inflate(&input, 0, n, len as u64).unwrap();
            assert_eq!(out, data);
            assert_eq!(out.capacity(), len);
        }
    }

    #[test]
    fn comment_of_the_largest_size_and_added_bytes() {
        let whole = || zip().add("project.json", JSON, true).add("a.png", b"1", false);
        assert!(ProjectFiles::from_bytes(whole().end(&[b'x'; 65535])).is_ok());
        // Every place of the record relative to the steps of the search.
        for extra in (16384 - 30..16384 + 30).chain([200_000]) {
            let mut bytes = whole().end(b"");
            bytes.resize(bytes.len() + extra, 0);
            assert!(ProjectFiles::from_bytes(bytes).is_ok(), "{extra}");
        }
        // Something put before the zip leaves its offsets too small.
        let mut bytes = b"PK, but no zip yet".to_vec();
        bytes.extend(whole().end(b""));
        assert_eq!(ProjectFiles::from_bytes(bytes).unwrap().asset("a.png").as_deref(), Some(&b"1"[..]));
    }

    #[test]
    fn names_as_scratch_finds_them() {
        let open = |b: Builder| ProjectFiles::from_bytes(b.end(b"")).unwrap();
        let p = open(zip().add("My game/", b"", false).add("My game/project.json", JSON, true).add("My game/a.png", b"1", false).add("a/b/c.png", b"2", false));
        assert_eq!(p.project_json(), JSON);
        assert_eq!(p.asset("a.png").as_deref(), Some(&b"1"[..]));
        assert_eq!(p.asset("My game/a.png").as_deref(), Some(&b"1"[..]));
        // Only one folder deep.
        assert!(p.asset("c.png").is_none());
        assert!(p.asset("My game/").is_none());

        // The entry itself before one in a folder, the last of two with one name, "\" as a separator.
        let p = open(
            zip()
                .add("./project.json", JSON, true)
                .add("x/a.png", b"1", false)
                .add("a.png", b"2", false)
                .add("a.png", b"3", false)
                .add("y/b.png", b"4", false)
                .add("z/b.png", b"5", false)
                .add_as("w\\c.png", "w/c.png", b"6", false, 1)
                .add("日本語.svg", b"7", false),
        );
        for (name, data) in [("a.png", b"3"), ("b.png", b"4"), ("c.png", b"6"), ("日本語.svg", b"7")] {
            assert_eq!(p.asset(name).as_deref(), Some(&data[..]), "{name}");
        }
        assert_eq!(tidy("a//b/../c/./d"), "a/c/d");
        assert_eq!(tidy("../../etc/passwd"), "etc/passwd");
        assert_eq!(tidy("a/b/"), "a/b/");
    }

    #[test]
    fn sizes_are_only_hints() {
        let data = noise(300_000);
        for size in [0, 1, 299_999, 300_001, 0x7FFF_FFFF, u32::MAX] {
            let p = ProjectFiles::from_bytes(
                zip().add_as("project.json", "project.json", JSON, true, size).add_as("a.png", "a.png", &data, true, size).end(b""),
            )
            .unwrap();
            assert_eq!(p.project_json(), JSON);
            let asset = p.asset("a.png").unwrap().into_owned();
            assert!(asset == data && asset.capacity() < 400_000, "{size}: {}", asset.capacity());
        }
        // A packed size beyond the file: deflate data says itself where it ends, stored data does not.
        for (deflated, readable) in [(true, true), (false, false)] {
            let mut bytes = zip().add("project.json", JSON, true).add("a.png", b"hello", deflated).end(b"");
            let at = (0..bytes.len()).rfind(|&i| bytes[i..].starts_with(CENTRAL)).unwrap();
            bytes[at + 20..at + 24].copy_from_slice(&u32::MAX.to_le_bytes());
            let p = ProjectFiles::from_bytes(bytes).unwrap();
            assert_eq!(p.asset("a.png").as_deref(), readable.then_some(&b"hello"[..]));
        }
    }

    #[test]
    fn cut_short_anywhere() {
        let whole = zip().add("project.json", JSON, true).add("a.png", &noise(500), true).end(b"");
        for len in 0..whole.len() {
            let message = error(&whole[..len]);
            match len {
                0 => assert_eq!(message, "The file is empty."),
                1 => assert_eq!(message, DAMAGED),
                2 => assert_eq!(message, DAMAGED),
                _ => assert_eq!(message, BROKEN_ZIP, "{len}"),
            }
        }
    }

    #[test]
    fn a_damaged_asset_is_missing_and_a_damaged_project_an_error() {
        let bytes = zip().add("project.json", JSON, false).add("a.png", &noise(5000), true).end(b"");
        let local = (1..bytes.len()).find(|&i| bytes[i..].starts_with(LOCAL)).unwrap();
        let mut broken = bytes.clone();
        broken[local] = 0;
        assert!(ProjectFiles::from_bytes(broken).unwrap().asset("a.png").is_none());
        let mut broken = bytes.clone();
        broken[local + LOCAL_SIZE + 5 + 7] = 0xFF;
        assert!(ProjectFiles::from_bytes(broken).unwrap().asset("a.png").is_none());
        let mut broken = bytes;
        broken[0..4].copy_from_slice(b"PK\0\0");
        assert_eq!(error(broken), "The file is damaged or incomplete.");

        let mut locked = zip().add("project.json", JSON, false).end(b"");
        let at = (0..locked.len()).rfind(|&i| locked[i..].starts_with(CENTRAL)).unwrap();
        locked[at + 8] |= 1;
        assert_eq!(error(locked.clone()), "The file is protected by a password.");
        locked[at + 8] = 0;
        locked[at + 10] = 14;
        assert!(error(locked).contains("compression method"));
    }

    #[test]
    fn says_what_is_wrong() {
        assert_eq!(error("ScratchV02"), SCRATCH_1);
        assert_eq!(error(r#"{"objName":"Stage","children":[]}"#), SCRATCH_2);
        assert_eq!(error(zip().add("project.json", br#"{"children":[{"objName":"Cat"}],"info":{}}"#, true).end(b"")), SCRATCH_2);
        assert_eq!(error(r#"{"isStage":false,"name":"Cat"}"#), SPRITE);
        assert_eq!(error(zip().add("sprite.json", b"{}", true).end(b"")), SPRITE);
        assert_eq!(error(zip().add("a.png", b"", true).end(b"")), NO_PROJECT);
        assert_eq!(error(zip().end(b"")), NO_PROJECT);
        for text in [r#"{"meta":1,"targets":{}}"#, r#"{"meta":1}"#, "[]", "null", "1", "\"targets\""] {
            assert_eq!(error(text), NOT_A_PROJECT, "{text}");
        }
        for text in ["", " ", "{", "\0\0\0\0", r#"{"meta":1,"targets":[}"#, r#"{"meta":1,"targets":[]"#, r#"{"meta":1,"targets":[]} x"#] {
            assert!([DAMAGED, "The file is empty."].contains(&&*error(text)), "{text}");
        }
        let missing = ProjectFiles::open("/no/such/file.sb3").err().unwrap().to_string();
        assert!(missing.starts_with("Cannot read /no/such/file.sb3: "), "{missing}");
    }

    #[test]
    fn accepts_what_json_parse_accepts() {
        let deep = format!(r#"{{"a":{}{},"targets":[]}}"#, "[".repeat(100_000), "]".repeat(100_000));
        for text in [
            &b" \n{ \"targets\" : []}"[..],
            b"\xEF\xBB\xBF{\"targets\":[]}",
            br#"{"meta":{"targets":1},"x":"\ud800","y":1e999,"targets":[1,"\udc00"]}"#,
            br#"{"targets":1,"targets":[]}"#,
            br#"{"x":1,"target\u0073":[]}"#,
            b"{\"meta\":\"\xFF\xFE\",\"targets\":[]}",
            deep.as_bytes(),
        ] {
            let p = ProjectFiles::from_bytes(text.to_vec()).unwrap();
            assert!(p.project_json().trim_ascii_start().starts_with(b"{"));
            assert!(p.asset("a.png").is_none());
        }
        // The quick look does not read on; whoever fails to compile it can ask for the rest.
        let cut = br#"{"targets":["#;
        assert!(ProjectFiles::from_bytes(cut.to_vec()).is_ok());
        assert_eq!(check_project(cut).unwrap_err().to_string(), DAMAGED);
    }

    #[test]
    fn folders() {
        let dir = TempDir::new("folder");
        let game = dir.0.join("game");
        std::fs::create_dir_all(game.join("assets")).unwrap();
        std::fs::write(dir.0.join("secret.txt"), "no").unwrap();
        let no_json = ProjectFiles::open(&game).err().unwrap().to_string();
        assert!(no_json.starts_with("Cannot read ") && no_json.contains("project.json: "), "{no_json}");
        std::fs::write(game.join("project.json"), JSON).unwrap();
        std::fs::write(game.join("a.png"), "beside").unwrap();
        std::fs::write(game.join("assets/a.png"), "inside").unwrap();
        std::fs::write(game.join("assets/b.png"), "inside").unwrap();
        let p = ProjectFiles::open(&game).unwrap();
        assert_eq!(p.project_json(), JSON);
        assert_eq!(p.asset("a.png").as_deref(), Some(&b"beside"[..]));
        assert_eq!(p.asset("b.png").as_deref(), Some(&b"inside"[..]));
        let secret = dir.0.join("secret.txt");
        for name in ["", ".", "..", "assets", "../secret.txt", "assets/../../secret.txt", "..\\secret.txt", "C:x", "a\0", secret.to_str().unwrap()] {
            assert!(p.asset(name).is_none(), "{name}");
        }
        let p = ProjectFiles::open(game.join("project.json")).unwrap();
        assert_eq!(p.project_json(), JSON);
        assert!(p.asset("a.png").is_none());
    }

    #[test]
    fn a_bomb_grows_with_its_contents_only() {
        // 40 MB of zeros that claim to be 3 bytes.
        let bytes = zip().add("project.json", JSON, true).add_as("a.png", "a.png", &vec![0; 40_000_000], true, 3).end(b"");
        assert!(bytes.len() < 100_000);
        assert_eq!(ProjectFiles::from_bytes(bytes).unwrap().asset("a.png").unwrap().len(), 40_000_000);
    }

    /// Random damage must end in an error or a missing asset, never in a panic.
    #[test]
    fn random_damage() {
        let names = ["project.json", "a.png", "b.svg", "f/c.wav", "c.wav"];
        let build = |descriptors, deflated| {
            Builder { descriptors, ..zip() }.add("project.json", JSON, deflated).add("a.png", &noise(3000), true).add("b.svg", b"<svg/>", false).add("f/c.wav", &noise(200), deflated).end(b"note")
        };
        let seeds = [build(false, false), build(false, true), build(true, true)];
        let mut x = 0x9E37_79B9_7F4A_7C15u64;
        let mut next = move |n: usize| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x >> 16) as usize % n.max(1)
        };
        let interesting = [0u32, 1, 0x7F, 0xFF, 0x7FFF, 0xFFFF, 0x7FFF_FFFF, 0x8000_0000, u32::MAX, u32::MAX - 21];
        let (mut opened, mut refused) = (0, 0);
        for round in 0..60_000 {
            let mut bytes = seeds[next(seeds.len())].clone();
            for _ in 0..1 + next(4) {
                let len = bytes.len();
                // Mostly in the central directory and the end record, where each byte decides something.
                let at = if next(3) == 0 { next(len) } else { len - 1 - next(len.min(330)) };
                match next(7) {
                    0 => bytes[at] = next(256) as u8,
                    1 => bytes[at] ^= 1 << next(8),
                    2 => {
                        let v = interesting[next(interesting.len())].to_le_bytes();
                        for (b, v) in bytes[at..].iter_mut().zip(v) {
                            *b = v;
                        }
                    }
                    3 => {
                        let v = (next(2 * len) as u32).to_le_bytes();
                        for (b, v) in bytes[at..].iter_mut().zip(v) {
                            *b = v;
                        }
                    }
                    4 => bytes.truncate(at.max(1)),
                    5 => {
                        let from = next(len);
                        let part = bytes[from..len.min(from + 1 + next(60))].to_vec();
                        bytes.splice(at..at, part);
                    }
                    _ => drop(bytes.drain(at..len.min(at + 1 + next(20)))),
                }
                if bytes.is_empty() {
                    bytes.push(b'P');
                }
            }
            if round % 8 == 0 {
                // Without this the first bytes stop most of the files at the door.
                bytes.splice(0..bytes.len().min(2), *b"PK");
            }
            match ProjectFiles::from_bytes(bytes) {
                Ok(p) => {
                    opened += 1;
                    for name in names {
                        p.asset(name);
                    }
                }
                Err(error) => {
                    refused += 1;
                    assert!(!error.to_string().is_empty());
                }
            }
        }
        assert!(opened > 5_000 && refused > 5_000, "{opened} opened, {refused} refused");
    }
}
