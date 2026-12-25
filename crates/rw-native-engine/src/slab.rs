//! Slots that are used again, with keys that notice it: a key to something that is gone finds nothing.

#[derive(Debug)]
pub struct Key<T>(u32, u32, std::marker::PhantomData<fn() -> T>);

impl<T> Clone for Key<T> {
    fn clone(&self) -> Self { *self }
}
impl<T> Copy for Key<T> {}
impl<T> PartialEq for Key<T> {
    fn eq(&self, other: &Self) -> bool { (self.0, self.1) == (other.0, other.1) }
}
impl<T> Eq for Key<T> {}

impl<T> Key<T> {
    /// Finds nothing in any slab.
    pub const NONE: Key<T> = Key(u32::MAX, 0, std::marker::PhantomData);

    pub fn slot(self) -> u32 { self.0 }

    /// The key as a number that is not 0. Keeps 20 bits of the slot and 11 of its generation, which is
    /// enough for keys that are not kept for long.
    pub fn number(self) -> i32 { ((self.1 & 0x7FF) << 20 | (self.0 + 1) & 0xF_FFFF) as i32 }
    pub fn from_number(n: i32) -> Key<T> { Key((n as u32 & 0xF_FFFF).wrapping_sub(1), n as u32 >> 20, std::marker::PhantomData) }
}

pub struct Slab<T> {
    slots: Vec<(u32, Option<T>)>,
    free: Vec<u32>,
    generations: u32,
}

impl<T> Default for Slab<T> {
    fn default() -> Self { Slab { slots: Vec::new(), free: Vec::new(), generations: u32::MAX >> 1 } }
}

impl<T> Slab<T> {
    /// For keys that are used as numbers.
    pub fn numbered() -> Slab<T> { Slab { generations: 0x7FF, ..Slab::default() } }
    pub fn insert(&mut self, value: T) -> Key<T> {
        if let Some(i) = self.free.pop() {
            let slot = &mut self.slots[i as usize];
            slot.1 = Some(value);
            return Key(i, slot.0, std::marker::PhantomData);
        }
        self.slots.push((0, Some(value)));
        Key(self.slots.len() as u32 - 1, 0, std::marker::PhantomData)
    }
    pub fn remove(&mut self, key: Key<T>) -> Option<T> {
        let slot = self.slots.get_mut(key.0 as usize).filter(|s| s.0 == key.1)?;
        let value = slot.1.take()?;
        slot.0 = (slot.0 + 1) & self.generations;
        self.free.push(key.0);
        Some(value)
    }
    /// The key of what is in a slot now.
    #[inline]
    pub fn key_at(&self, slot: u32) -> Option<Key<T>> { self.slots.get(slot as usize).filter(|s| s.1.is_some()).map(|s| Key(slot, s.0, std::marker::PhantomData)) }
    /// Leaves the value where it is, but only the new key finds it.
    pub fn rename(&mut self, key: Key<T>) -> Option<Key<T>> {
        let slot = self.slots.get_mut(key.0 as usize).filter(|s| s.0 == key.1 && s.1.is_some())?;
        slot.0 = (slot.0 + 1) & self.generations;
        Some(Key(key.0, slot.0, std::marker::PhantomData))
    }
    #[inline]
    pub fn get(&self, key: Key<T>) -> Option<&T> {
        match self.slots.get(key.0 as usize) {
            Some((generation, Some(value))) if *generation == key.1 => Some(value),
            _ => None,
        }
    }
    #[inline]
    pub fn get_mut(&mut self, key: Key<T>) -> Option<&mut T> {
        match self.slots.get_mut(key.0 as usize) {
            Some((generation, Some(value))) if *generation == key.1 => Some(value),
            _ => None,
        }
    }
}
