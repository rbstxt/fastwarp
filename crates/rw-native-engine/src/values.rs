//! NaN-boxed Scratch values in the runtime's memory (`engine/web/host/values.js`).

pub const NUMBER_TAG_LIMIT: u64 = 0xFFF9_0000_0000_0000;
pub const BOOL_TAG: u64 = 0xFFF9_0000_0000_0000;
pub const STRING_TAG: u64 = 0xFFFA_0000_0000_0000;
pub const TAG_MASK: u64 = 0xFFFF_0000_0000_0000;
pub const PAYLOAD_MASK: u64 = 0x0000_FFFF_FFFF_FFFF;

/// A value as the host sees it. Strings stay in memory until they are read.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Value {
    Number(f64),
    Bool(bool),
    Str(u32),
}

impl Value {
    pub fn from_bits(bits: u64) -> Value {
        if bits & TAG_MASK == STRING_TAG {
            Value::Str((bits & PAYLOAD_MASK) as u32)
        } else if bits & TAG_MASK == BOOL_TAG {
            Value::Bool(bits & 1 != 0)
        } else {
            Value::Number(f64::from_bits(bits))
        }
    }
}

pub fn number_bits(n: f64) -> u64 {
    if n.is_nan() { 0x7FF8_0000_0000_0000 } else { n.to_bits() }
}

pub fn bool_bits(b: bool) -> u64 {
    BOOL_TAG | b as u64
}

pub fn string_bits(ptr: u32) -> u64 {
    STRING_TAG | ptr as u64
}

/// Little-endian reads and writes; an address outside memory reads as zero and writes nothing, as the
/// runtime's own functions never trap on any input.
pub struct Mem<'a>(pub &'a [u8]);

impl Mem<'_> {
    fn get<const N: usize>(&self, ptr: u32) -> [u8; N] {
        let p = ptr as usize;
        self.0.get(p..p + N).map(|s| s.try_into().unwrap()).unwrap_or([0; N])
    }
    pub fn u32(&self, ptr: u32) -> u32 { u32::from_le_bytes(self.get(ptr)) }
    pub fn i32(&self, ptr: u32) -> i32 { i32::from_le_bytes(self.get(ptr)) }
    pub fn u64(&self, ptr: u32) -> u64 { u64::from_le_bytes(self.get(ptr)) }
    pub fn f64(&self, ptr: u32) -> f64 { f64::from_le_bytes(self.get(ptr)) }

    /// UTF-16 units of a string object (flag 0x100: the text is in a shared buffer whose address is at +16).
    pub fn units(&self, ptr: u32) -> Vec<u16> {
        if ptr == 0 {
            return Vec::new();
        }
        let len = self.u32(ptr) as usize;
        let start = if self.u32(ptr + 4) & 0x100 != 0 { self.u32(ptr + 16) } else { ptr + 16 } as usize;
        let bytes = self.0.get(start..start + len * 2).unwrap_or(&[]);
        bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect()
    }

    pub fn string(&self, ptr: u32) -> String {
        String::from_utf16_lossy(&self.units(ptr))
    }

    /// List header: data, len, cap, flags.
    pub fn list(&self, ptr: u32) -> (u32, u32, u32, u32) {
        (self.u32(ptr), self.u32(ptr + 4), self.u32(ptr + 8), self.u32(ptr + 12))
    }
}

pub struct MemMut<'a>(pub &'a mut [u8]);

impl MemMut<'_> {
    pub fn u32(&self, ptr: u32) -> u32 { Mem(self.0).u32(ptr) }
    pub fn i32(&self, ptr: u32) -> i32 { Mem(self.0).i32(ptr) }
    fn put<const N: usize>(&mut self, ptr: u32, bytes: [u8; N]) {
        let p = ptr as usize;
        if let Some(s) = self.0.get_mut(p..p + N) {
            s.copy_from_slice(&bytes);
        }
    }
    pub fn set_u32(&mut self, ptr: u32, v: u32) { self.put(ptr, v.to_le_bytes()) }
    pub fn set_i32(&mut self, ptr: u32, v: i32) { self.put(ptr, v.to_le_bytes()) }
    pub fn set_u64(&mut self, ptr: u32, v: u64) { self.put(ptr, v.to_le_bytes()) }
    pub fn set_f64(&mut self, ptr: u32, v: f64) { self.put(ptr, v.to_le_bytes()) }
    pub fn set_units(&mut self, ptr: u32, units: &[u16]) {
        for (i, u) in units.iter().enumerate() {
            self.put(ptr + i as u32 * 2, u.to_le_bytes());
        }
    }
}
