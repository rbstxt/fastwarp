//! Puts the functions of a project in an order that keeps all threads busy until the end of compilation.
//!
//! Wasmtime spreads the functions over the threads by position: it halves the list, then the halves, down to
//! more pieces than there are threads, and each piece is compiled from front to back. The compiler puts the
//! functions in the order of the project's scripts, and when a large one comes late in its piece, one thread is
//! still at it when all others are done. So every piece gets a large function at its front and the small ones last.

use crate::exnref::{leb_u32, read_leb};
use anyhow::Result;

/// More pieces than Wasmtime makes at first; those that a thread takes from another are halved further.
const PIECES: usize = 16;

/// The new place of each function.
pub struct Order {
    pub imports: u32,
    /// By the new place, the old one, both without the imports.
    pub old: Vec<u32>,
    new: Vec<u32>,
}

impl Order {
    /// The order for functions with bodies of these sizes.
    pub fn new(imports: u32, sizes: &[usize]) -> Order {
        let mut by_size: Vec<u32> = (0..sizes.len() as u32).collect();
        by_size.sort_by_key(|&f| std::cmp::Reverse(sizes[f as usize]));
        let mut old = Vec::with_capacity(sizes.len());
        for piece in 0..PIECES {
            // The pieces that threads begin with are the first, that at the half, those at the quarters and so on.
            let turn = piece.reverse_bits() >> (usize::BITS - PIECES.trailing_zeros());
            old.extend(by_size.iter().skip(turn).step_by(PIECES));
        }
        let mut new = vec![0; old.len()];
        for (place, &f) in old.iter().enumerate() {
            new[f as usize] = place as u32;
        }
        Order { imports, old, new }
    }

    /// The order that a module has.
    pub fn unchanged(imports: u32, count: usize) -> Order {
        let places: Vec<u32> = (0..count as u32).collect();
        Order { imports, old: places.clone(), new: places }
    }

    /// The new index of a function, in the index space that begins with the imports.
    pub fn index(&self, f: u32) -> u32 {
        match f.checked_sub(self.imports) {
            Some(own) => self.imports + self.new[own as usize],
            None => f,
        }
    }

    /// The section `id` with the new indices, where it holds any. `None` for one of a form that the compiler
    /// does not write.
    pub fn section(&self, id: u8, bytes: &[u8]) -> Result<Option<Vec<u8>>> {
        let (mut out, mut pos) = (Vec::with_capacity(bytes.len() + 16), 0);
        match id {
            // The types of the functions.
            3 => {
                let types = (0..read_leb(bytes, &mut pos)?).map(|_| read_leb(bytes, &mut pos)).collect::<Result<Vec<_>>>()?;
                leb_u32(&mut out, types.len() as u32);
                self.old.iter().for_each(|&f| leb_u32(&mut out, types[f as usize]));
            }
            // Exports: a name, the kind (0 for functions) and an index.
            7 => {
                let count = read_leb(bytes, &mut pos)?;
                leb_u32(&mut out, count);
                for _ in 0..count {
                    let len = read_leb(bytes, &mut pos)?;
                    leb_u32(&mut out, len);
                    let name_and_kind = &bytes[pos..pos + len as usize + 1];
                    out.extend_from_slice(name_and_kind);
                    pos += name_and_kind.len();
                    let index = read_leb(bytes, &mut pos)?;
                    leb_u32(&mut out, if name_and_kind.ends_with(&[0]) { self.index(index) } else { index });
                }
            }
            8 => leb_u32(&mut out, self.index(read_leb(bytes, &mut pos)?)),
            // One list of functions for the table 0, from a constant offset below 64 on.
            9 => {
                let [1, 0, 0x41, offset @ 0..64, 0x0B, ..] = *bytes else { return Ok(None) };
                out.extend_from_slice(&[1, 0, 0x41, offset, 0x0B]);
                pos = 5;
                let count = read_leb(bytes, &mut pos)?;
                leb_u32(&mut out, count);
                for _ in 0..count {
                    leb_u32(&mut out, self.index(read_leb(bytes, &mut pos)?));
                }
            }
            _ => return Ok(Some(bytes.to_vec())),
        }
        Ok((pos == bytes.len()).then_some(out))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_functions_come_first_in_their_pieces() {
        let sizes: Vec<usize> = (0..160).map(|i| i * 7 % 160).collect();
        let order = Order::new(3, &sizes);
        let mut all = order.old.clone();
        all.sort();
        assert!(all.into_iter().eq(0..160));
        let size = |place: usize| sizes[order.old[place] as usize];
        assert_eq!((size(0), size(80), size(40), size(120)), (159, 158, 157, 156));
        for piece in 0..PIECES {
            assert!((0..9).all(|i| size(piece * 10 + i) > size(piece * 10 + i + 1)));
        }
        assert_eq!(order.index(2), 2);
        assert!((0..160).all(|place| order.index(3 + order.old[place]) == 3 + place as u32));
    }

    #[test]
    fn sections_get_the_new_indices() {
        // Two functions of which the second is larger, behind one import.
        let order = Order::new(1, &[10, 20]);
        assert_eq!(order.section(3, &[2, 5, 6]).unwrap().unwrap(), [2, 6, 5]);
        assert_eq!(order.section(7, &[2, 1, b'a', 0, 1, 1, b'b', 3, 1]).unwrap().unwrap(), [2, 1, b'a', 0, 2, 1, b'b', 3, 1]);
        assert_eq!(order.section(8, &[0]).unwrap().unwrap(), [0]);
        assert_eq!(order.section(9, &[1, 0, 0x41, 0, 0x0B, 2, 2, 1]).unwrap().unwrap(), [1, 0, 0x41, 0, 0x0B, 2, 1, 2]);
        assert!(order.section(9, &[1, 1, 0, 0]).unwrap().is_none());
    }
}
