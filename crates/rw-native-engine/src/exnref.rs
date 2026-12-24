//! The compiler emits the legacy exception instructions (`try … catch … end`) that every browser runs.
//! Wasmtime runs only the standardized form (`try_table` and `exnref`), so the host rewrites them when it
//! loads a project's module:
//!
//! ```text
//! try bt  B  catch t  H  end          block bt              ;; outer
//!                                       block               ;; handler
//!                                         try_table bt (catch t 0)
//!                                           B
//!                                         end
//!                                         br 1
//!                                       end
//!                                       H
//!                                     end
//! ```
//!
//! Branches in `B` that leave the `try` cross two more labels; everything else stays byte for byte.

use anyhow::{Result, bail};
use rayon::prelude::*;
use wasmparser::{BinaryReader, FunctionBody, Operator, OperatorsReader};

pub(crate) fn leb_u32(out: &mut Vec<u8>, mut v: u32) {
    loop {
        let b = (v & 0x7F) as u8;
        v >>= 7;
        if v == 0 {
            out.push(b);
            return;
        }
        out.push(b | 0x80);
    }
}

pub(crate) fn read_leb(bytes: &[u8], pos: &mut usize) -> Result<u32> {
    let mut v: u32 = 0;
    let mut shift = 0;
    loop {
        let Some(&b) = bytes.get(*pos) else { bail!("truncated module") };
        *pos += 1;
        v |= ((b & 0x7F) as u32) << shift;
        if b & 0x80 == 0 {
            return Ok(v);
        }
        shift += 7;
        if shift > 28 {
            bail!("bad LEB128");
        }
    }
}

/// Returns the module unchanged when it has no legacy `try`.
pub fn translate(module: &[u8]) -> Result<Vec<u8>> {
    if module.len() < 8 {
        bail!("not a wasm module");
    }
    let mut out = module[..8].to_vec();
    let mut pos = 8;
    while pos < module.len() {
        let id = module[pos];
        pos += 1;
        let size = read_leb(module, &mut pos)? as usize;
        let data = &module[pos..pos + size];
        pos += size;
        let data = if id == 10 { code_section(data)? } else { data.to_vec() };
        out.push(id);
        leb_u32(&mut out, data.len() as u32);
        out.extend_from_slice(&data);
    }
    Ok(out)
}

fn code_section(data: &[u8]) -> Result<Vec<u8>> {
    let mut pos = 0;
    let count = read_leb(data, &mut pos)?;
    let mut bodies = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let size = read_leb(data, &mut pos)? as usize;
        bodies.push((&data[pos..pos + size], pos));
        pos += size;
    }
    let mut out = Vec::with_capacity(data.len() + 64);
    leb_u32(&mut out, count);
    for new in bodies.into_par_iter().map(|(body, offset)| function(body, offset)).collect::<Result<Vec<_>>>()? {
        leb_u32(&mut out, new.len() as u32);
        out.extend_from_slice(&new);
    }
    Ok(out)
}

#[derive(Clone, Copy, PartialEq)]
enum Frame {
    Plain,
    /// A `try` whose body we are in: leaving it crosses two extra labels.
    TryBody,
    /// A `try` whose handler we are in.
    TryCatch,
}

/// What a `try` catches: `Some(tag)` or `None` for `catch_all`; outer `None`: it catches nothing.
type Catch = Option<Option<u32>>;

fn function(body: &[u8], offset: usize) -> Result<Vec<u8>> {
    let fb = FunctionBody::new(BinaryReader::new(body, offset));
    let mut locals = fb.get_locals_reader()?;
    for _ in 0..locals.get_count() {
        locals.read()?;
    }
    let code_start = locals.original_position() - offset;
    // A function with no `try` is copied as it is; most hold not even a byte that looks like one.
    if !body[code_start..].contains(&0x06) {
        return Ok(body.to_vec());
    }
    let ops = ops(&fb)?;
    if !ops.iter().any(|(op, _)| matches!(op, Operator::Try { .. })) {
        return Ok(body.to_vec());
    }

    // First pass: what each `try` catches, by the index of its operator.
    let mut catches: Vec<(usize, Catch)> = Vec::new();
    let mut stack: Vec<Option<usize>> = Vec::new();
    for (i, (op, _)) in ops.iter().enumerate() {
        match op {
            Operator::Block { .. } | Operator::Loop { .. } | Operator::If { .. } | Operator::TryTable { .. } => stack.push(None),
            Operator::Try { .. } => {
                catches.push((i, None));
                stack.push(Some(catches.len() - 1));
            }
            Operator::Catch { .. } | Operator::CatchAll => {
                let Some(Some(t)) = stack.last() else { bail!("catch outside try") };
                let tag = if let Operator::Catch { tag_index } = op { Some(*tag_index) } else { None };
                if catches[*t].1.is_some() {
                    bail!("a try with more than one catch clause is not supported");
                }
                catches[*t].1 = Some(tag);
            }
            Operator::Delegate { .. } => bail!("delegate is not supported"),
            Operator::Rethrow { .. } => bail!("rethrow is not supported"),
            Operator::End => {
                stack.pop();
            }
            _ => {}
        }
    }

    let mut out = body[..code_start].to_vec();
    let mut frames: Vec<Frame> = Vec::new();
    let mut next_try = 0;
    let extra = |frames: &Vec<Frame>, depth: u32| -> u32 {
        frames.iter().rev().take(depth as usize).filter(|f| **f == Frame::TryBody).count() as u32 * 2
    };
    for (i, (op, range)) in ops.iter().enumerate() {
        let raw = &body[range.start - offset..range.end - offset];
        match op {
            Operator::Block { .. } | Operator::Loop { .. } | Operator::If { .. } | Operator::TryTable { .. } => {
                frames.push(Frame::Plain);
                out.extend_from_slice(raw);
            }
            Operator::Try { .. } => {
                let (at, catch) = catches[next_try];
                debug_assert_eq!(at, i);
                next_try += 1;
                let bt = &raw[1..];
                out.push(0x02);
                out.extend_from_slice(bt);
                out.extend_from_slice(&[0x02, 0x40, 0x1F]);
                out.extend_from_slice(bt);
                match catch {
                    None => out.push(0),
                    Some(Some(tag)) => {
                        out.extend_from_slice(&[1, 0x00]);
                        leb_u32(&mut out, tag);
                        out.push(0);
                    }
                    Some(None) => out.extend_from_slice(&[1, 0x02, 0]),
                }
                frames.push(Frame::TryBody);
            }
            Operator::Catch { .. } | Operator::CatchAll => {
                out.extend_from_slice(&[0x0B, 0x0C, 0x01, 0x0B]);
                *frames.last_mut().unwrap() = Frame::TryCatch;
            }
            Operator::End => match frames.pop() {
                Some(Frame::TryBody) => out.extend_from_slice(&[0x0B, 0x0C, 0x01, 0x0B, 0x0B]),
                _ => out.extend_from_slice(raw),
            },
            Operator::Br { relative_depth } | Operator::BrIf { relative_depth } => {
                let add = extra(&frames, *relative_depth);
                if add == 0 {
                    out.extend_from_slice(raw);
                } else {
                    out.push(raw[0]);
                    leb_u32(&mut out, relative_depth + add);
                }
            }
            Operator::BrTable { targets } => {
                let list = targets.targets().collect::<Result<Vec<_>, _>>()?;
                out.push(0x0E);
                leb_u32(&mut out, list.len() as u32);
                for t in list {
                    leb_u32(&mut out, t + extra(&frames, t));
                }
                leb_u32(&mut out, targets.default() + extra(&frames, targets.default()));
            }
            Operator::BrOnNull { .. } | Operator::BrOnNonNull { .. } | Operator::BrOnCast { .. } | Operator::BrOnCastFail { .. }
                if frames.contains(&Frame::TryBody) =>
            {
                bail!("a typed-reference branch inside try is not supported")
            }
            _ => out.extend_from_slice(raw),
        }
    }
    Ok(out)
}

pub(crate) fn ops<'a>(fb: &FunctionBody<'a>) -> Result<Vec<(Operator<'a>, std::ops::Range<usize>)>> {
    let mut reader: OperatorsReader<'a> = fb.get_operators_reader()?;
    let mut v = Vec::new();
    while !reader.eof() {
        let start = reader.original_position();
        let op = reader.read()?;
        v.push((op, start..reader.original_position()));
    }
    Ok(v)
}
