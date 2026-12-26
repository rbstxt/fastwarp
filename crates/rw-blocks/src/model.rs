use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt::Write;

use egui::{Pos2, Vec2, pos2};
use roxmltree::{Node, NodeId};
use serde_json::{Value, json};

use crate::definitions::{Definitions, Shape, definition};

pub type Id = String;

#[cfg(test)]
thread_local! {
    static INGEST_REPAIR_WALKS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Small ordered map from field/input names to values.
///
/// A block has a handful of fields and inputs at most, and a large workspace has tens of
/// thousands of blocks; a `BTreeMap` would allocate a full node per map. Entries stay sorted by
/// key, so iteration order, equality and lookups match the `BTreeMap` it replaces.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StringMap<V> {
    entries: Vec<(String, V)>,
}

impl<V> Default for StringMap<V> {
    fn default() -> Self {
        Self {
            entries: Vec::new(),
        }
    }
}

impl<V> StringMap<V> {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }

    fn position(&self, key: &str) -> Result<usize, usize> {
        self.entries
            .binary_search_by(|(name, _)| name.as_str().cmp(key))
    }

    pub fn get(&self, key: &str) -> Option<&V> {
        self.position(key).ok().map(|index| &self.entries[index].1)
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut V> {
        self.position(key)
            .ok()
            .map(move |index| &mut self.entries[index].1)
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.position(key).is_ok()
    }

    pub fn insert(&mut self, key: String, value: V) -> Option<V> {
        match self.position(&key) {
            Ok(index) => Some(std::mem::replace(&mut self.entries[index].1, value)),
            Err(index) => {
                self.entries.insert(index, (key, value));
                None
            }
        }
    }

    pub fn remove(&mut self, key: &str) -> Option<V> {
        self.position(key)
            .ok()
            .map(|index| self.entries.remove(index).1)
    }

    pub fn entry(&mut self, key: String) -> StringMapEntry<'_, V> {
        match self.position(&key) {
            Ok(index) => StringMapEntry::Occupied(StringMapOccupied { map: self, index }),
            Err(index) => StringMapEntry::Vacant(StringMapVacant {
                map: self,
                index,
                key,
            }),
        }
    }

    pub fn keys(&self) -> StringMapKeys<'_, V> {
        StringMapKeys(self.entries.iter())
    }

    pub fn values(&self) -> StringMapValues<'_, V> {
        StringMapValues(self.entries.iter())
    }

    pub fn values_mut(&mut self) -> StringMapValuesMut<'_, V> {
        StringMapValuesMut(self.entries.iter_mut())
    }

    pub fn iter(&self) -> StringMapIter<'_, V> {
        StringMapIter(self.entries.iter())
    }

    pub fn iter_mut(&mut self) -> StringMapIterMut<'_, V> {
        StringMapIterMut(self.entries.iter_mut())
    }
}

impl<V, const N: usize> From<[(String, V); N]> for StringMap<V> {
    fn from(entries: [(String, V); N]) -> Self {
        let mut entries: Vec<(String, V)> = entries.into_iter().collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        Self { entries }
    }
}

impl<V> std::ops::Index<&str> for StringMap<V> {
    type Output = V;

    fn index(&self, key: &str) -> &V {
        self.get(key)
            .unwrap_or_else(|| panic!("no entry found for key {key}"))
    }
}

impl<V> std::ops::Index<&String> for StringMap<V> {
    type Output = V;

    fn index(&self, key: &String) -> &V {
        self.index(key.as_str())
    }
}

pub enum StringMapEntry<'a, V> {
    Occupied(StringMapOccupied<'a, V>),
    Vacant(StringMapVacant<'a, V>),
}

pub struct StringMapOccupied<'a, V> {
    map: &'a mut StringMap<V>,
    index: usize,
}

pub struct StringMapVacant<'a, V> {
    map: &'a mut StringMap<V>,
    index: usize,
    key: String,
}

impl<'a, V> StringMapOccupied<'a, V> {
    pub fn into_mut(self) -> &'a mut V {
        let map = self.map;
        &mut map.entries[self.index].1
    }
}

impl<'a, V> StringMapVacant<'a, V> {
    pub fn insert(self, value: V) -> &'a mut V {
        let map = self.map;
        map.entries.insert(self.index, (self.key, value));
        &mut map.entries[self.index].1
    }
}

impl<'a, V> StringMapEntry<'a, V> {
    pub fn or_insert(self, default: V) -> &'a mut V {
        match self {
            Self::Occupied(entry) => entry.into_mut(),
            Self::Vacant(entry) => entry.insert(default),
        }
    }

    pub fn or_insert_with(self, default: impl FnOnce() -> V) -> &'a mut V {
        match self {
            Self::Occupied(entry) => entry.into_mut(),
            Self::Vacant(entry) => entry.insert(default()),
        }
    }

    pub fn or_default(self) -> &'a mut V
    where
        V: Default,
    {
        self.or_insert_with(V::default)
    }
}

#[derive(Clone)]
pub struct StringMapIter<'a, V>(std::slice::Iter<'a, (String, V)>);

impl<'a, V> Iterator for StringMapIter<'a, V> {
    type Item = (&'a String, &'a V);

    fn next(&mut self) -> Option<Self::Item> {
        self.0.next().map(|(key, value)| (key, value))
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.0.size_hint()
    }
}

impl<V> DoubleEndedIterator for StringMapIter<'_, V> {
    fn next_back(&mut self) -> Option<Self::Item> {
        self.0.next_back().map(|(key, value)| (key, value))
    }
}

impl<V> ExactSizeIterator for StringMapIter<'_, V> {}

pub struct StringMapIterMut<'a, V>(std::slice::IterMut<'a, (String, V)>);

impl<'a, V> Iterator for StringMapIterMut<'a, V> {
    type Item = (&'a String, &'a mut V);

    fn next(&mut self) -> Option<Self::Item> {
        self.0.next().map(|(key, value)| (&*key, value))
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.0.size_hint()
    }
}

impl<V> DoubleEndedIterator for StringMapIterMut<'_, V> {
    fn next_back(&mut self) -> Option<Self::Item> {
        self.0.next_back().map(|(key, value)| (&*key, value))
    }
}

impl<V> ExactSizeIterator for StringMapIterMut<'_, V> {}

#[derive(Clone)]
pub struct StringMapKeys<'a, V>(std::slice::Iter<'a, (String, V)>);

impl<'a, V> Iterator for StringMapKeys<'a, V> {
    type Item = &'a String;

    fn next(&mut self) -> Option<Self::Item> {
        self.0.next().map(|(key, _)| key)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.0.size_hint()
    }
}

impl<V> DoubleEndedIterator for StringMapKeys<'_, V> {
    fn next_back(&mut self) -> Option<Self::Item> {
        self.0.next_back().map(|(key, _)| key)
    }
}

impl<V> ExactSizeIterator for StringMapKeys<'_, V> {}

#[derive(Clone)]
pub struct StringMapValues<'a, V>(std::slice::Iter<'a, (String, V)>);

impl<'a, V> Iterator for StringMapValues<'a, V> {
    type Item = &'a V;

    fn next(&mut self) -> Option<Self::Item> {
        self.0.next().map(|(_, value)| value)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.0.size_hint()
    }
}

impl<V> DoubleEndedIterator for StringMapValues<'_, V> {
    fn next_back(&mut self) -> Option<Self::Item> {
        self.0.next_back().map(|(_, value)| value)
    }
}

impl<V> ExactSizeIterator for StringMapValues<'_, V> {}

pub struct StringMapValuesMut<'a, V>(std::slice::IterMut<'a, (String, V)>);

impl<'a, V> Iterator for StringMapValuesMut<'a, V> {
    type Item = &'a mut V;

    fn next(&mut self) -> Option<Self::Item> {
        self.0.next().map(|(_, value)| value)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.0.size_hint()
    }
}

impl<V> DoubleEndedIterator for StringMapValuesMut<'_, V> {
    fn next_back(&mut self) -> Option<Self::Item> {
        self.0.next_back().map(|(_, value)| value)
    }
}

impl<V> ExactSizeIterator for StringMapValuesMut<'_, V> {}

impl<'a, V> IntoIterator for &'a StringMap<V> {
    type Item = (&'a String, &'a V);
    type IntoIter = StringMapIter<'a, V>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

impl<'a, V> IntoIterator for &'a mut StringMap<V> {
    type Item = (&'a String, &'a mut V);
    type IntoIter = StringMapIterMut<'a, V>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter_mut()
    }
}

impl<V> IntoIterator for StringMap<V> {
    type Item = (String, V);
    type IntoIter = std::vec::IntoIter<(String, V)>;

    fn into_iter(self) -> Self::IntoIter {
        self.entries.into_iter()
    }
}

/// What an ingestion pass had to repair, so the UI can tell the user once.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct IngestReport {
    /// Blocks kept in the resulting workspace.
    pub blocks: usize,
    /// Declared roots that no longer exist in the payload (for example a root id repeated inside a
    /// `<next>` chain), so the editor can mention them instead of silently losing a stack.
    pub dropped_roots: usize,
    /// Edges pointing back at an ancestor (an endless `next`/input loop when laid out).
    pub cycles: usize,
    /// Edges reusing a block that another parent already owns.
    pub shared: usize,
    /// Edges pointing at blocks that are not part of the payload.
    pub dangling: usize,
}

impl IngestReport {
    pub fn is_clean(&self) -> bool {
        self.dropped_roots == 0 && self.cycles == 0 && self.shared == 0 && self.dangling == 0
    }

    /// One-line, user-facing description of what was repaired. `None` when nothing was repaired.
    pub fn notice(&self) -> Option<String> {
        if self.is_clean() {
            return None;
        }
        let mut reasons = Vec::new();
        if self.dropped_roots > 0 {
            reasons.push(format!("{} missing scripts removed", self.dropped_roots));
        }
        if self.cycles > 0 {
            reasons.push(format!("{} block loops removed", self.cycles));
        }
        if self.shared > 0 {
            reasons.push(format!("{} shared blocks unlinked", self.shared));
        }
        if self.dangling > 0 {
            reasons.push(format!("{} missing blocks unlinked", self.dangling));
        }
        Some(format!(
            "This project's scripts are malformed; {} were repaired so it stays responsive ({} blocks kept).",
            reasons.join(", "),
            self.blocks
        ))
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Field {
    pub text: String,
    pub id: Option<Id>,
    pub variable_type: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Input {
    pub statement: bool,
    pub active: Option<Id>,
    pub shadow: Option<Id>,
}

impl Input {
    pub fn visible(&self) -> Option<&Id> {
        self.active.as_ref().or(self.shadow.as_ref())
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Block {
    pub opcode: String,
    pub at: Pos2,
    pub shadow: bool,
    pub fields: StringMap<Field>,
    pub inputs: StringMap<Input>,
    pub next: Option<Id>,
    pub mutation: Option<Xml>,
    pub attrs: BTreeMap<String, String>,
}

impl Block {
    pub fn shape(&self, definitions: &Definitions) -> Shape {
        match self.opcode.as_str() {
            "control_stop"
                if self
                    .fields
                    .get("STOP_OPTION")
                    .is_some_and(|f| f.text.starts_with("other scripts")) =>
            {
                Shape::Stack
            }
            "procedures_call" => match self.mutation.as_ref().and_then(|m| m.attr("return")) {
                Some("1" | "true") => Shape::Round,
                Some("2") => Shape::Boolean,
                _ => Shape::Stack,
            },
            _ => definition(definitions, &self.opcode)
                .map(|d| d.shape)
                .unwrap_or_default(),
        }
    }

    pub fn children(&self) -> impl Iterator<Item = &Id> {
        self.inputs
            .values()
            .flat_map(|i| i.active.iter().chain(i.shadow.iter()))
            .chain(self.next.iter())
    }

    pub fn argument_ids(&self) -> Vec<String> {
        self.mutation
            .as_ref()
            .map(|mutation| mutation.argument_list("argumentids"))
            .unwrap_or_default()
    }
}

#[derive(Default)]
pub struct Xml {
    pub tag: String,
    pub attrs: BTreeMap<String, String>,
    pub children: Vec<Xml>,
    pub text: String,
}

impl Clone for Xml {
    fn clone(&self) -> Self {
        let shallow = |node: &Xml, capacity: usize| Xml {
            tag: node.tag.clone(),
            attrs: node.attrs.clone(),
            children: Vec::with_capacity(capacity),
            text: node.text.clone(),
        };
        if self.children.is_empty() {
            return shallow(self, 0);
        }
        // Iterative pre-order copy: a mutation tree may be arbitrarily deep.
        let mut arena = Vec::new();
        let mut parents = Vec::new();
        let mut stack = vec![(self, usize::MAX)];
        while let Some((source, parent)) = stack.pop() {
            let index = arena.len();
            arena.push(shallow(source, source.children.len()));
            parents.push(parent);
            for child in source.children.iter().rev() {
                stack.push((child, index));
            }
        }
        for index in (1..arena.len()).rev() {
            arena[index].children.reverse();
            let node = std::mem::take(&mut arena[index]);
            arena[parents[index]].children.push(node);
        }
        arena[0].children.reverse();
        std::mem::take(&mut arena[0])
    }
}

impl PartialEq for Xml {
    fn eq(&self, other: &Self) -> bool {
        let same_node = |a: &Xml, b: &Xml| {
            a.tag == b.tag
                && a.text == b.text
                && a.attrs == b.attrs
                && a.children.len() == b.children.len()
        };
        if !same_node(self, other) {
            return false;
        }
        if self.children.is_empty() {
            return true;
        }
        // A fixed inline stack keeps ordinary shallow mutations allocation-free; deeper trees
        // spill to the heap instead of recursing on the wasm stack.
        let mut inline: [Option<(&Xml, &Xml)>; 32] = [None; 32];
        let mut inline_len = 0usize;
        let mut overflow: Vec<(&Xml, &Xml)> = Vec::new();
        for (a, b) in self.children.iter().zip(other.children.iter()).rev() {
            if inline_len < inline.len() {
                inline[inline_len] = Some((a, b));
                inline_len += 1;
            } else {
                overflow.push((a, b));
            }
        }
        loop {
            let (a, b) = if let Some(pair) = overflow.pop() {
                pair
            } else if inline_len > 0 {
                inline_len -= 1;
                inline[inline_len].take().expect("inline comparison stack")
            } else {
                break;
            };
            if !same_node(a, b) {
                return false;
            }
            for (ac, bc) in a.children.iter().zip(b.children.iter()).rev() {
                if inline_len < inline.len() {
                    inline[inline_len] = Some((ac, bc));
                    inline_len += 1;
                } else {
                    overflow.push((ac, bc));
                }
            }
        }
        true
    }
}

impl std::fmt::Debug for Xml {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        enum Task<'a> {
            Node(&'a Xml),
            After(&'a str),
            Comma,
        }
        let mut stack = vec![Task::Node(self)];
        while let Some(task) = stack.pop() {
            match task {
                Task::Node(node) => {
                    write!(
                        f,
                        "Xml {{ tag: {:?}, attrs: {:?}, children: [",
                        node.tag, node.attrs
                    )?;
                    stack.push(Task::After(&node.text));
                    for (index, child) in node.children.iter().enumerate().rev() {
                        stack.push(Task::Node(child));
                        if index > 0 {
                            stack.push(Task::Comma);
                        }
                    }
                }
                Task::After(text) => write!(f, "], text: {:?} }}", text)?,
                Task::Comma => f.write_str(", ")?,
            }
        }
        Ok(())
    }
}

impl Drop for Xml {
    fn drop(&mut self) {
        if self.children.is_empty() {
            return;
        }
        // Reuse the child list as the work stack and empty each node before it drops.
        let mut stack = std::mem::take(&mut self.children);
        while let Some(mut child) = stack.pop() {
            if !child.children.is_empty() {
                stack.append(&mut child.children);
            }
        }
    }
}

impl Xml {
    pub fn new(tag: &str) -> Self {
        Self {
            tag: tag.to_owned(),
            attrs: BTreeMap::new(),
            children: Vec::new(),
            text: String::new(),
        }
    }

    pub fn attr(&self, key: &str) -> Option<&str> {
        self.attrs.get(key).map(String::as_str)
    }

    fn argument_list(&self, key: &str) -> Vec<String> {
        self.attr(key)
            .and_then(|value| serde_json::from_str(value).ok())
            .unwrap_or_default()
    }

    /// Parse a `<mutation>` subtree from a roxmltree node (the toolbox flyout path, whose XML is
    /// already built by `toolbox.rs`). The workspace loader uses the streaming parser instead.
    fn parse_roxmltree(node: Node<'_, '_>) -> Self {
        let mut nodes: Vec<Self> = Vec::new();
        let mut index_of: HashMap<NodeId, usize> = HashMap::new();
        let mut children_of: Vec<Vec<usize>> = Vec::new();
        for element in node.descendants().filter(Node::is_element) {
            let index = nodes.len();
            nodes.push(Self {
                tag: element.tag_name().name().to_owned(),
                attrs: attributes(element),
                text: element
                    .children()
                    .filter(Node::is_text)
                    .filter_map(|n| n.text())
                    .collect(),
                children: Vec::new(),
            });
            children_of.push(Vec::new());
            if let Some(parent) = element
                .parent()
                .and_then(|parent| index_of.get(&parent.id()).copied())
            {
                children_of[parent].push(index);
            }
            index_of.insert(element.id(), index);
        }
        let mut arena: Vec<Option<Self>> = nodes.into_iter().map(Some).collect();
        for index in (0..arena.len()).rev() {
            let children: Vec<Self> = children_of[index]
                .iter()
                .filter_map(|&child| arena[child].take())
                .collect();
            if let Some(node) = arena[index].as_mut() {
                node.children = children;
            }
        }
        arena.first_mut().and_then(Option::take).unwrap_or_default()
    }

    fn write(&self, out: &mut String) {
        // Iterative pre-order serialization: `<mutation>` nesting is untrusted input and must not
        // recurse on the wasm stack.
        enum Step<'a> {
            Open(&'a Xml),
            Close(&'a str),
        }
        let mut stack = vec![Step::Open(self)];
        while let Some(step) = stack.pop() {
            match step {
                Step::Open(node) => {
                    let _ = write!(out, "<{}", node.tag);
                    for (key, value) in &node.attrs {
                        attr(out, key, value);
                    }
                    out.push('>');
                    escape(out, &node.text);
                    stack.push(Step::Close(&node.tag));
                    for child in node.children.iter().rev() {
                        stack.push(Step::Open(child));
                    }
                }
                Step::Close(tag) => {
                    let _ = write!(out, "</{tag}>");
                }
            }
        }
    }

    pub fn to_xml(&self) -> String {
        let mut xml = String::new();
        self.write(&mut xml);
        xml
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Variable {
    pub name: String,
    pub kind: String,
    pub local: bool,
    pub cloud: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Comment {
    pub block: Option<Id>,
    pub text: String,
    pub at: Pos2,
    pub size: Vec2,
    pub minimized: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Workspace {
    pub blocks: BTreeMap<Id, Block>,
    pub roots: Vec<Id>,
    pub variables: BTreeMap<Id, Variable>,
    pub comments: BTreeMap<Id, Comment>,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Socket {
    Next(Id),
    Input(Id, String),
}

impl Socket {
    pub fn parent(&self) -> &Id {
        match self {
            Self::Next(id) | Self::Input(id, _) => id,
        }
    }

    fn event(&self, event: &mut Value, parent: &str, input: &str) {
        event[parent] = json!(self.parent());
        if let Self::Input(_, name) = self {
            event[input] = json!(name);
        }
    }
}

fn attributes(node: Node<'_, '_>) -> BTreeMap<String, String> {
    node.attributes()
        .map(|a| (a.name().to_owned(), a.value().to_owned()))
        .collect()
}

fn number(node: Node<'_, '_>, key: &str, fallback: f32) -> f32 {
    node.attribute(key)
        .and_then(|value| value.parse::<f32>().ok())
        .filter(|x| x.is_finite())
        .unwrap_or(fallback)
}

fn parse_comment(node: Node<'_, '_>, block: Option<Id>) -> Comment {
    Comment {
        block,
        text: node.text().unwrap_or_default().to_owned(),
        at: pos2(number(node, "x", 0.0), number(node, "y", 0.0)),
        size: egui::vec2(number(node, "w", 160.0), number(node, "h", 80.0)),
        minimized: node.attribute("minimized") == Some("true"),
    }
}

mod workspace_xml {
    use std::collections::{BTreeMap, BTreeSet};

    use egui::pos2;
    use quick_xml::XmlVersion;
    use quick_xml::events::{BytesRef, BytesStart, Event};
    use quick_xml::reader::Reader;

    use super::{
        Block, Comment, Field, Id, IngestReport, Input, StringMap, Variable, Workspace, Xml,
    };

    struct BlockFrame {
        id: Id,
        opcode: String,
        x: f32,
        y: f32,
        shadow: bool,
        fields: StringMap<Field>,
        inputs: StringMap<Input>,
        next: Option<Id>,
        mutation: Option<Xml>,
        attrs: BTreeMap<String, String>,
    }

    enum Frame {
        Root,
        Variables,
        Variable {
            id: Option<Id>,
            kind: String,
            local: bool,
            cloud: bool,
            text: String,
        },
        Comment {
            id: Option<Id>,
            x: f32,
            y: f32,
            w: f32,
            h: f32,
            minimized: bool,
            text: String,
        },
        Block(BlockFrame),
        Value {
            name: Option<String>,
            statement: bool,
            active: Option<Id>,
            shadow: Option<Id>,
        },
        Next {
            child: Option<Id>,
        },
        Field {
            name: Option<String>,
            id: Option<Id>,
            variable_type: Option<String>,
            text: String,
        },
        Xml(Xml),
        Ignored,
    }

    fn number(value: &str, fallback: f32) -> f32 {
        value
            .parse::<f32>()
            .ok()
            .filter(|x| x.is_finite())
            .unwrap_or(fallback)
    }

    fn for_each_attr(
        start: &BytesStart<'_>,
        mut visit: impl FnMut(&str, &str) -> Result<(), String>,
    ) -> Result<(), String> {
        for attr in start.attributes() {
            let attr = attr.map_err(|error| error.to_string())?;
            let local = attr.key.local_name();
            let key = std::str::from_utf8(local.as_ref()).map_err(|error| error.to_string())?;
            let value = attr
                .normalized_value(XmlVersion::Implicit1_0)
                .map_err(|error| error.to_string())?;
            visit(key, value.as_ref())?;
        }
        Ok(())
    }

    struct Parser {
        workspace: Workspace,
        stack: Vec<Frame>,
        root_seen: BTreeSet<Id>,
        root_index: usize,
    }

    /// Parse a workspace with a streaming pull reader and an explicit frame stack. Neither the
    /// document nor `<mutation>` subtrees recurse, so nesting depth is not limited.
    pub fn parse(input: &str) -> Result<(Workspace, IngestReport), String> {
        let input = input.strip_prefix('\u{feff}').unwrap_or(input);
        let mut reader = Reader::from_str(input);
        let mut parser = Parser {
            workspace: Workspace::default(),
            stack: vec![Frame::Root],
            root_seen: BTreeSet::new(),
            root_index: 0,
        };
        let mut root = false;
        loop {
            let event = reader.read_event().map_err(|error| error.to_string())?;
            root |= matches!(event, Event::Start(_) | Event::Empty(_));
            match event {
                Event::Start(start) => parser.start(&start)?,
                Event::Empty(start) => {
                    parser.start(&start)?;
                    parser.end()?;
                }
                Event::End(_) => parser.end()?,
                Event::Text(text) => {
                    let decoded = text.xml10_content().map_err(|error| error.to_string())?;
                    parser.text(&decoded);
                }
                Event::CData(data) => {
                    let decoded = data.xml10_content().map_err(|error| error.to_string())?;
                    parser.text(&decoded);
                }
                Event::GeneralRef(reference) => parser.reference(&reference)?,
                Event::Eof => break,
                _ => {}
            }
        }
        if parser.stack.len() != 1 {
            return Err("unclosed XML element".into());
        }
        // Without this an empty payload would replace the scripts on screen with nothing.
        if !root {
            return Err("no root element".into());
        }
        let mut report = IngestReport::default();
        parser.workspace.finish_ingest(&mut report);
        Ok((parser.workspace, report))
    }

    impl Parser {
        fn text(&mut self, value: &str) {
            match self.stack.last_mut() {
                Some(Frame::Xml(node)) => node.text.push_str(value),
                Some(Frame::Variable { text, .. })
                | Some(Frame::Comment { text, .. })
                | Some(Frame::Field { text, .. }) => text.push_str(value),
                _ => {}
            }
        }

        fn push_char(&mut self, ch: char) {
            match self.stack.last_mut() {
                Some(Frame::Xml(node)) => node.text.push(ch),
                Some(Frame::Variable { text, .. })
                | Some(Frame::Comment { text, .. })
                | Some(Frame::Field { text, .. }) => text.push(ch),
                _ => {}
            }
        }

        fn reference(&mut self, reference: &BytesRef<'_>) -> Result<(), String> {
            if let Some(ch) = reference
                .resolve_char_ref()
                .map_err(|error| error.to_string())?
            {
                self.push_char(ch);
                return Ok(());
            }
            let name = reference.decode().map_err(|error| error.to_string())?;
            let resolved = match name.as_ref() {
                "amp" => "&",
                "lt" => "<",
                "gt" => ">",
                "quot" => "\"",
                "apos" => "'",
                other => return Err(format!("unknown XML entity: &{other};")),
            };
            self.text(resolved);
            Ok(())
        }

        fn start(&mut self, start: &BytesStart<'_>) -> Result<(), String> {
            let local = start.local_name();
            let tag = std::str::from_utf8(local.as_ref()).map_err(|error| error.to_string())?;
            if matches!(self.stack.last(), Some(Frame::Xml(_))) {
                let mut attrs = BTreeMap::new();
                for_each_attr(start, |key, value| {
                    attrs.insert(key.to_owned(), value.to_owned());
                    Ok(())
                })?;
                let mut node = Xml::new(tag);
                node.attrs = attrs;
                self.stack.push(Frame::Xml(node));
                return Ok(());
            }
            if matches!(self.stack.last(), Some(Frame::Ignored)) {
                self.stack.push(Frame::Ignored);
                return Ok(());
            }
            match tag {
                "xml" => self.stack.push(Frame::Root),
                "variables" if matches!(self.stack.last(), Some(Frame::Root)) => {
                    self.stack.push(Frame::Variables);
                }
                "variable" if matches!(self.stack.last(), Some(Frame::Variables)) => {
                    let mut id = None;
                    let mut kind = String::new();
                    let mut local = false;
                    let mut cloud = false;
                    for_each_attr(start, |key, value| {
                        match key {
                            "id" => id = Some(value.to_owned()),
                            "type" => kind = value.to_owned(),
                            "islocal" => local = value == "true",
                            "iscloud" => cloud = value == "true",
                            _ => {}
                        }
                        Ok(())
                    })?;
                    self.stack.push(Frame::Variable {
                        id,
                        kind,
                        local,
                        cloud,
                        text: String::new(),
                    });
                }
                "comment" if matches!(self.stack.last(), Some(Frame::Root | Frame::Block(_))) => {
                    let mut id = None;
                    let mut x = 0.0;
                    let mut y = 0.0;
                    let mut w = 160.0;
                    let mut h = 80.0;
                    let mut minimized = false;
                    for_each_attr(start, |key, value| {
                        match key {
                            "id" => id = Some(value.to_owned()),
                            "x" => x = number(value, 0.0),
                            "y" => y = number(value, 0.0),
                            "w" => w = number(value, 160.0),
                            "h" => h = number(value, 80.0),
                            "minimized" => minimized = value == "true",
                            _ => {}
                        }
                        Ok(())
                    })?;
                    self.stack.push(Frame::Comment {
                        id,
                        x,
                        y,
                        w,
                        h,
                        minimized,
                        text: String::new(),
                    });
                }
                "block" | "shadow"
                    if matches!(
                        self.stack.last(),
                        Some(
                            Frame::Root
                                | Frame::Value { .. }
                                | Frame::Next { .. }
                                | Frame::Block(_)
                        )
                    ) =>
                {
                    let top_level = matches!(self.stack.last(), Some(Frame::Root));
                    if top_level {
                        self.root_seen.clear();
                        self.root_index = 0;
                    }
                    let index = self.root_index;
                    self.root_index += 1;
                    let mut id = None;
                    let mut opcode = String::new();
                    let mut x = 0.0;
                    let mut y = 0.0;
                    let mut attrs = BTreeMap::new();
                    for_each_attr(start, |key, value| {
                        match key {
                            "id" => id = Some(value.to_owned()),
                            "type" => opcode = value.to_owned(),
                            "x" => x = number(value, 0.0),
                            "y" => y = number(value, 0.0),
                            _ => {
                                attrs.insert(key.to_owned(), value.to_owned());
                            }
                        }
                        Ok(())
                    })?;
                    let mut id =
                        id.unwrap_or_else(|| format!("@{}-{index}", self.workspace.roots.len()));
                    while self.workspace.blocks.contains_key(&id)
                        || !self.root_seen.insert(id.clone())
                    {
                        id.push('@');
                    }
                    self.stack.push(Frame::Block(BlockFrame {
                        id,
                        opcode,
                        x,
                        y,
                        shadow: tag == "shadow",
                        fields: StringMap::new(),
                        inputs: StringMap::new(),
                        next: None,
                        mutation: None,
                        attrs,
                    }));
                }
                "value" | "statement" if matches!(self.stack.last(), Some(Frame::Block(_))) => {
                    let mut name = None;
                    for_each_attr(start, |key, value| {
                        if key == "name" {
                            name = Some(value.to_owned());
                        }
                        Ok(())
                    })?;
                    self.stack.push(Frame::Value {
                        name,
                        statement: tag == "statement",
                        active: None,
                        shadow: None,
                    });
                }
                "next" if matches!(self.stack.last(), Some(Frame::Block(_))) => {
                    self.stack.push(Frame::Next { child: None });
                }
                "field" if matches!(self.stack.last(), Some(Frame::Block(_))) => {
                    let mut name = None;
                    let mut id = None;
                    let mut variable_type = None;
                    for_each_attr(start, |key, value| {
                        match key {
                            "name" => name = Some(value.to_owned()),
                            "id" => id = Some(value.to_owned()),
                            "variabletype" => variable_type = Some(value.to_owned()),
                            _ => {}
                        }
                        Ok(())
                    })?;
                    self.stack.push(Frame::Field {
                        name,
                        id,
                        variable_type,
                        text: String::new(),
                    });
                }
                "mutation" if matches!(self.stack.last(), Some(Frame::Block(_))) => {
                    let mut attrs = BTreeMap::new();
                    for_each_attr(start, |key, value| {
                        attrs.insert(key.to_owned(), value.to_owned());
                        Ok(())
                    })?;
                    let mut node = Xml::new(tag);
                    node.attrs = attrs;
                    self.stack.push(Frame::Xml(node));
                }
                _ => self.stack.push(Frame::Ignored),
            }
            Ok(())
        }

        fn end(&mut self) -> Result<(), String> {
            let Some(frame) = self.stack.pop() else {
                return Err("unexpected closing element".into());
            };
            match frame {
                Frame::Root | Frame::Variables | Frame::Ignored => {}
                Frame::Variable {
                    id,
                    kind,
                    local,
                    cloud,
                    text,
                } => {
                    if let Some(id) = id {
                        self.workspace.variables.insert(
                            id,
                            Variable {
                                name: text,
                                kind,
                                local,
                                cloud,
                            },
                        );
                    }
                }
                Frame::Comment {
                    id,
                    x,
                    y,
                    w,
                    h,
                    minimized,
                    text,
                } => {
                    let block = match self.stack.last() {
                        Some(Frame::Block(block)) => Some(block.id.clone()),
                        _ => None,
                    };
                    let id = id.unwrap_or_else(|| match &block {
                        Some(block_id) => format!("comment-{block_id}"),
                        None => format!("comment-{}", self.workspace.comments.len()),
                    });
                    let comment = Comment {
                        block,
                        text,
                        at: pos2(x, y),
                        size: egui::vec2(w, h),
                        minimized,
                    };
                    self.workspace.comments.insert(id, comment);
                }
                Frame::Field {
                    name,
                    id,
                    variable_type,
                    text,
                } => {
                    if let (Some(name), Some(Frame::Block(block))) = (name, self.stack.last_mut()) {
                        block.fields.insert(
                            name,
                            Field {
                                text,
                                id,
                                variable_type,
                            },
                        );
                    }
                }
                Frame::Value {
                    name,
                    statement,
                    active,
                    shadow,
                } => {
                    if let (Some(name), Some(Frame::Block(block))) = (name, self.stack.last_mut()) {
                        block.inputs.insert(
                            name,
                            Input {
                                statement,
                                active,
                                shadow,
                            },
                        );
                    }
                }
                Frame::Next { child } => {
                    if let Some(Frame::Block(block)) = self.stack.last_mut() {
                        block.next = child;
                    }
                }
                Frame::Xml(node) => match self.stack.last_mut() {
                    Some(Frame::Xml(parent)) => parent.children.push(node),
                    Some(Frame::Block(block)) => block.mutation = Some(node),
                    _ => {}
                },
                Frame::Block(frame) => {
                    let id = frame.id.clone();
                    let shadow = frame.shadow;
                    self.workspace.blocks.insert(
                        id.clone(),
                        Block {
                            opcode: frame.opcode,
                            at: pos2(frame.x, frame.y),
                            shadow,
                            fields: frame.fields,
                            inputs: frame.inputs,
                            next: frame.next,
                            mutation: frame.mutation,
                            attrs: frame.attrs,
                        },
                    );
                    match self.stack.last_mut() {
                        Some(Frame::Root) => self.workspace.roots.push(id),
                        Some(Frame::Value {
                            active,
                            shadow: shadow_slot,
                            ..
                        }) => {
                            if shadow {
                                if shadow_slot.is_none() {
                                    *shadow_slot = Some(id);
                                }
                            } else if active.is_none() {
                                *active = Some(id);
                            }
                        }
                        Some(Frame::Next { child }) => {
                            if child.is_none() {
                                *child = Some(id);
                            }
                        }
                        _ => {}
                    }
                }
            }
            Ok(())
        }
    }
}

impl Workspace {
    /// Parse an untrusted Scratch workspace XML payload.
    ///
    /// The resulting graph is validated once for cycles, shared children, dangling edges and
    /// missing roots. Both the XML reader and every graph walk are iterative, so the 1,411-block
    /// chain in `#700594743` and arbitrarily deep inputs decode in linear time without using the
    /// wasm stack for nesting.
    pub fn parse(xml: &str) -> Result<Self, String> {
        Self::parse_reported(xml).map(|(workspace, _)| workspace)
    }

    /// [`Workspace::parse`] plus the [`IngestReport`] describing anything that had to be repaired.
    pub fn parse_reported(xml: &str) -> Result<(Self, IngestReport), String> {
        workspace_xml::parse(xml)
    }

    /// Whether the payload is already a clean forest rooted at `self.roots`: every declared root
    /// exists and is unique, every edge names an existing block, every block is reached exactly
    /// once from the roots, and every attached comment names an existing block. The repairing walk
    /// below would leave such a workspace untouched, so the caller can skip it.
    fn ingest_is_clean_forest(&self) -> bool {
        let n = self.blocks.len();
        let mut index: rustc_hash::FxHashMap<&str, u32> =
            rustc_hash::FxHashMap::with_capacity_and_hasher(n, Default::default());
        let mut blocks: Vec<&Block> = Vec::with_capacity(n);
        for (i, (id, block)) in self.blocks.iter().enumerate() {
            index.insert(id.as_str(), i as u32);
            blocks.push(block);
        }
        for comment in self.comments.values() {
            if comment
                .block
                .as_deref()
                .is_some_and(|id| !index.contains_key(id))
            {
                return false;
            }
        }
        let mut visited = vec![false; n];
        let mut stack: Vec<u32> = Vec::with_capacity(n);
        for root in &self.roots {
            let Some(&i) = index.get(root.as_str()) else {
                return false;
            };
            stack.push(i);
        }
        let mut seen = 0usize;
        while let Some(i) = stack.pop() {
            let i = i as usize;
            if visited[i] {
                return false;
            }
            visited[i] = true;
            seen += 1;
            let block = blocks[i];
            for input in block.inputs.values() {
                for child in input.active.iter().chain(input.shadow.iter()) {
                    let Some(&child_i) = index.get(child.as_str()) else {
                        return false;
                    };
                    stack.push(child_i);
                }
            }
            if let Some(next) = &block.next {
                let Some(&next_i) = index.get(next.as_str()) else {
                    return false;
                };
                stack.push(next_i);
            }
        }
        seen == n
    }

    #[cfg(test)]
    fn repair_walks() -> usize {
        INGEST_REPAIR_WALKS.with(|count| count.get())
    }

    /// Enforce the invariants the rest of the editor relies on and record what had to change.
    ///
    /// A block may have at most one parent (the reference block model is a forest of stacks), the
    /// graph must be acyclic, and every referenced id must exist. Enforcing it once at ingest
    /// means every later pass (`Layout::build`, `descendants`, drag/drop, `block_xml`) can walk
    /// the graph without re-checking and without risking an infinite loop, an unbounded expansion,
    /// or a stack overflow.
    pub fn finish_ingest(&mut self, report: &mut IngestReport) {
        if self.ingest_is_clean_forest() {
            report.blocks = self.blocks.len();
            return;
        }
        #[cfg(test)]
        INGEST_REPAIR_WALKS.with(|count| count.set(count.get() + 1));
        // 1. Drop edges that point at blocks the payload does not contain.
        let present: BTreeSet<Id> = self.blocks.keys().cloned().collect();
        for block in self.blocks.values_mut() {
            if block
                .next
                .as_ref()
                .is_some_and(|next| !present.contains(next))
            {
                block.next = None;
                report.dangling += 1;
            }
            for input in block.inputs.values_mut() {
                if input
                    .active
                    .as_ref()
                    .is_some_and(|id| !present.contains(id))
                {
                    input.active = None;
                    report.dangling += 1;
                }
                if input
                    .shadow
                    .as_ref()
                    .is_some_and(|id| !present.contains(id))
                {
                    input.shadow = None;
                    report.dangling += 1;
                }
            }
        }

        fn outgoing(block: &Block) -> Vec<Id> {
            let mut out: Vec<Id> = Vec::new();
            for input in block.inputs.values() {
                for child in input.active.iter().chain(input.shadow.iter()) {
                    out.push(child.clone());
                }
            }
            if let Some(next) = &block.next {
                out.push(next.clone());
            }
            out
        }

        // 2. Iterative depth-first walk from every declared root, then from any block the roots did
        //    not reach (an orphan stack still needs an entry point). `on_stack` holds the current
        //    path, which is what separates a real back-edge from a merely shared child. Keeping
        //    only the discovering edge makes the result a forest, so every later traversal is
        //    linear.
        #[derive(Clone, Copy)]
        enum Frame {
            Enter,
            Exit,
        }

        let mut owner: HashMap<Id, Id> = HashMap::new();
        let mut discovered: Vec<Id> = Vec::with_capacity(self.blocks.len());
        let mut roots: Vec<Id> = Vec::new();
        let mut stack: Vec<(Id, Frame)> = Vec::new();
        let mut on_stack: BTreeSet<Id> = BTreeSet::new();

        let pending_roots: Vec<Id> = self.roots.clone();
        let mut next_root = 0usize;
        loop {
            while let Some((id, frame)) = stack.pop() {
                match frame {
                    Frame::Exit => {
                        on_stack.remove(&id);
                    }
                    Frame::Enter => {
                        if !on_stack.insert(id.clone()) {
                            continue;
                        }
                        stack.push((id.clone(), Frame::Exit));
                        let Some(block) = self.blocks.get(&id) else {
                            continue;
                        };
                        for child in outgoing(block) {
                            if on_stack.contains(&child) {
                                report.cycles += 1;
                                continue;
                            }
                            if owner.contains_key(&child) {
                                report.shared += 1;
                                continue;
                            }
                            owner.insert(child.clone(), id.clone());
                            discovered.push(child.clone());
                            stack.push((child, Frame::Enter));
                        }
                    }
                }
            }

            // Next declared root, then the next never-reached block as a fresh root.
            let mut next_seed = None;
            while next_root < pending_roots.len() {
                let root = pending_roots[next_root].clone();
                next_root += 1;
                // A declared root that names no block cannot seed a stack: keeping it would put an
                // id that is not in `blocks` into `roots` (and into `reachable`), so `roots` would
                // stop being exactly the parentless blocks and `dropped_roots` would not count it.
                if owner.contains_key(&root) || !self.blocks.contains_key(&root) {
                    continue;
                }
                next_seed = Some(root);
                break;
            }
            if next_seed.is_none() {
                next_seed = self
                    .blocks
                    .keys()
                    .find(|id| !owner.contains_key(*id))
                    .cloned();
            }
            let Some(seed) = next_seed else {
                break;
            };
            roots.push(seed.clone());
            owner.insert(seed.clone(), String::new());
            discovered.push(seed.clone());
            stack.push((seed, Frame::Enter));
        }

        // 3. Apply the surviving edges: anything whose target is owned by a different block is cut,
        //    turning the payload into a forest of stacks the layout can walk in linear time.
        let reachable: BTreeSet<Id> = discovered.into_iter().collect();
        self.blocks.retain(|id, _| reachable.contains(id));
        for (id, block) in self.blocks.iter_mut() {
            if block
                .next
                .as_ref()
                .is_some_and(|next| owner.get(next) != Some(id))
            {
                block.next = None;
            }
            for input in block.inputs.values_mut() {
                if input
                    .active
                    .as_ref()
                    .is_some_and(|child| owner.get(child) != Some(id))
                {
                    input.active = None;
                }
                if input
                    .shadow
                    .as_ref()
                    .is_some_and(|child| owner.get(child) != Some(id))
                {
                    input.shadow = None;
                }
            }
        }
        let mut seen_roots = BTreeSet::new();
        let kept_roots: Vec<Id> = roots
            .into_iter()
            .filter(|root| reachable.contains(root) && seen_roots.insert(root.clone()))
            .collect();
        report.dropped_roots += self.roots.len().saturating_sub(kept_roots.len());
        self.roots = kept_roots;
        self.comments.retain(|_, comment| {
            comment
                .block
                .as_ref()
                .is_none_or(|id| reachable.contains(id))
        });
        report.blocks = self.blocks.len();
    }

    /// Fill in the shadow `text` inputs that a `generateshadows` `procedures_call` is supposed to
    /// carry (`blocks_vertical/procedures.js:462-486`, `api.js:493-501`).
    pub(crate) fn restore_call_shadows(&mut self) {
        let targets: Vec<Id> = self
            .blocks
            .iter()
            .filter(|(_, block)| block.opcode == "procedures_call")
            .map(|(id, _)| id.clone())
            .collect();
        let mut sequence = 0usize;
        for id in targets {
            let Some(block) = self.blocks.get(&id) else {
                continue;
            };
            let Some(mutation) = block.mutation.as_ref() else {
                continue;
            };
            if mutation.attr("generateshadows") != Some("true") {
                continue;
            }
            let code = mutation.attr("proccode").unwrap_or_default().to_owned();
            // Only the debugger's addon blocks are repaired here: ordinary custom blocks always
            // ship their shadows, and inventing them would mutate projects that were saved
            // without the addon (scratch-blocks only attaches the shadows while building the
            // palette, `api.js:493-501`).
            if !rw_addons::debugger::is_addon_block(&code) {
                continue;
            }
            let slots = mutation.argument_list("argumentids");
            let defaults: Vec<String> = mutation
                .attr("argumentdefaults")
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or_default();
            let kinds: Vec<char> = parse_proccode(&code)
                .into_iter()
                .filter_map(|part| match part {
                    ProcPart::Arg(kind) => Some(kind),
                    ProcPart::Label(_) => None,
                })
                .collect();
            for (index, (slot, kind)) in slots.iter().zip(kinds.iter()).enumerate() {
                if *kind == 'b' || slot.is_empty() {
                    continue;
                }
                let occupied = self
                    .blocks
                    .get(&id)
                    .and_then(|block| block.inputs.get(slot))
                    .is_some_and(|input| input.shadow.is_some() || input.active.is_some());
                if occupied {
                    continue;
                }
                let child_id = loop {
                    sequence += 1;
                    let candidate = format!("{id}-addon-shadow-{sequence}");
                    if !self.blocks.contains_key(&candidate) {
                        break candidate;
                    }
                };
                let value = defaults.get(index).cloned().unwrap_or_default();
                self.blocks.insert(
                    child_id.clone(),
                    Block {
                        opcode: "text".into(),
                        shadow: true,
                        fields: StringMap::from([(
                            "TEXT".into(),
                            Field {
                                text: value,
                                ..Field::default()
                            },
                        )]),
                        ..Block::default()
                    },
                );
                if let Some(block) = self.blocks.get_mut(&id) {
                    block.inputs.insert(
                        slot.clone(),
                        Input {
                            shadow: Some(child_id),
                            ..Input::default()
                        },
                    );
                }
            }
        }
    }

    /// Decode the compact "RWB1" binary workspace payload produced by `web/workspace-binary.js`.
    pub fn from_binary(data: &[u8]) -> Option<Self> {
        Some(Self::decode_binary(data)?.0)
    }

    /// [`Workspace::from_binary`] plus the [`IngestReport`] describing anything that was repaired.
    pub fn from_binary_reported(data: &[u8]) -> Option<(Self, IngestReport)> {
        Self::decode_binary(data)
    }

    /// Mirror scratch-blocks' procedures.js populateArgumentOnPrototype_ for loaded prototypes.
    pub fn restore_prototype_arguments(&mut self) {
        let prototypes: Vec<_> = self
            .blocks
            .iter()
            .filter(|(_, block)| block.opcode == "procedures_prototype")
            .map(|(id, _)| id.clone())
            .collect();
        let mut sequence = 0;
        let mut displaced = false;
        for prototype in prototypes {
            let Some(mutation) = self.blocks[&prototype].mutation.as_ref() else {
                continue;
            };
            let Some(code) = mutation.attr("proccode") else {
                continue;
            };
            let kinds = parse_proccode(code)
                .into_iter()
                .filter_map(|part| match part {
                    ProcPart::Arg(kind) => Some(kind),
                    ProcPart::Label(_) => None,
                });
            let ids = mutation.argument_list("argumentids");
            let names = mutation.argument_list("argumentnames");
            let mut seen_slots = BTreeSet::new();
            let mut used_reporters = BTreeSet::new();
            for (index, (kind, slot)) in kinds.zip(ids).enumerate() {
                if !seen_slots.insert(slot.clone()) || slot.is_empty() {
                    continue;
                }
                let opcode = if kind == 'b' {
                    "argument_reporter_boolean"
                } else {
                    "argument_reporter_string_number"
                };
                let input = self.blocks[&prototype].inputs.get(&slot);
                let existing = input
                    .into_iter()
                    .flat_map(|input| input.active.iter().chain(input.shadow.iter()))
                    .find(|id| {
                        !used_reporters.contains(*id)
                            && self
                                .blocks
                                .get(*id)
                                .is_some_and(|block| block.opcode == opcode)
                    })
                    .cloned();
                let reporter = if let Some(id) = existing {
                    id
                } else {
                    loop {
                        sequence += 1;
                        let id = format!("rustwarp-prototype-argument-{sequence}");
                        if let std::collections::btree_map::Entry::Vacant(entry) =
                            self.blocks.entry(id.clone())
                        {
                            entry.insert(Block {
                                opcode: opcode.into(),
                                ..Block::default()
                            });
                            break id;
                        }
                    }
                };
                used_reporters.insert(reporter.clone());
                let block = self.blocks.get_mut(&reporter).unwrap();
                block.shadow = true;
                if let Some(name) = names.get(index) {
                    block
                        .fields
                        .entry("VALUE".into())
                        .or_default()
                        .text
                        .clone_from(name);
                }
                let previous = self.blocks.get_mut(&prototype).unwrap().inputs.insert(
                    slot,
                    Input {
                        shadow: Some(reporter.clone()),
                        ..Input::default()
                    },
                );
                displaced |= previous.is_some_and(|input| {
                    input
                        .active
                        .into_iter()
                        .chain(input.shadow)
                        .any(|id| id != reporter)
                });
            }
        }
        if displaced {
            let reachable: BTreeSet<_> = self
                .roots
                .iter()
                .flat_map(|root| self.descendants(root))
                .map(str::to_owned)
                .collect();
            self.blocks.retain(|id, _| reachable.contains(id));
            self.comments.retain(|_, comment| {
                comment
                    .block
                    .as_ref()
                    .is_none_or(|id| reachable.contains(id))
            });
        }
    }

    /// Decode an `RWB1` payload and repair its block graph on ingest.
    fn decode_binary(data: &[u8]) -> Option<(Self, IngestReport)> {
        const MAGIC: u32 = 0x5257_4231; // "RWB1"
        const NONE: u32 = u32::MAX;

        struct Reader<'a> {
            buf: &'a [u8],
            pos: usize,
        }
        impl<'a> Reader<'a> {
            fn remaining(&self) -> usize {
                self.buf.len().saturating_sub(self.pos)
            }
            fn u8(&mut self) -> Option<u8> {
                let v = *self.buf.get(self.pos)?;
                self.pos += 1;
                Some(v)
            }
            fn u16(&mut self) -> Option<u16> {
                let end = self.pos.checked_add(2)?;
                let s = self.buf.get(self.pos..end)?;
                self.pos = end;
                Some(u16::from_le_bytes([s[0], s[1]]))
            }
            fn u32(&mut self) -> Option<u32> {
                let end = self.pos.checked_add(4)?;
                let s = self.buf.get(self.pos..end)?;
                self.pos = end;
                Some(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
            }
            fn f32(&mut self) -> Option<f32> {
                let v = f32::from_bits(self.u32()?);
                Some(if v.is_finite() { v } else { 0.0 })
            }
            fn str_raw(&mut self) -> Option<String> {
                let len = self.u32()? as usize;
                let end = self.pos.checked_add(len)?;
                let s = self.buf.get(self.pos..end)?;
                self.pos = end;
                Some(String::from_utf8_lossy(s).into_owned())
            }
        }

        const MAX_PREALLOC: usize = 65_536;

        /// Read one pre-order serialized `<mutation>` subtree without recursion.
        ///
        /// The encoder writes each node as `tag, attrs, text, child_count, children…`. Depth is
        /// unbounded: the explicit stack handles arbitrarily nested trees and the resulting
        /// [`Xml`] clones, compares and drops iteratively.
        fn read_xml(r: &mut Reader<'_>, strings: &[String]) -> Option<Xml> {
            // `(node, children still to read)`
            let mut stack: Vec<(Xml, u16)> = Vec::new();
            loop {
                let tag = strings.get(r.u32()? as usize)?.clone();
                let attr_count = r.u16()? as usize;
                let mut attrs = BTreeMap::new();
                for _ in 0..attr_count.min(MAX_PREALLOC) {
                    let k = strings.get(r.u32()? as usize)?.clone();
                    let v = strings.get(r.u32()? as usize)?.clone();
                    attrs.insert(k, v);
                }
                let text = strings.get(r.u32()? as usize)?.clone();
                let child_count = r.u16()?;
                let node = Xml {
                    tag,
                    attrs,
                    children: Vec::with_capacity(
                        (child_count as usize)
                            .min(r.remaining() / 8)
                            .min(MAX_PREALLOC),
                    ),
                    text,
                };
                stack.push((node, child_count));
                // Close every finished node, then read the next pending sibling.
                loop {
                    let Some((_, remaining)) = stack.last_mut() else {
                        return None;
                    };
                    if *remaining > 0 {
                        *remaining -= 1;
                        break;
                    }
                    let (done, _) = stack.pop()?;
                    match stack.last_mut() {
                        Some((parent, _)) => parent.children.push(done),
                        None => return Some(done),
                    }
                }
            }
        }

        let mut r = Reader { buf: data, pos: 0 };
        if r.u32()? != MAGIC {
            return None;
        }
        let str_count = r.u32()? as usize;
        let mut strings = Vec::with_capacity(str_count.min(r.remaining() / 4).min(MAX_PREALLOC));
        for _ in 0..str_count {
            strings.push(r.str_raw()?);
        }
        let get_str = |idx: u32| -> Option<String> { strings.get(idx as usize).cloned() };
        let get_opt_str = |idx: u32| -> Option<Option<String>> {
            if idx == NONE {
                Some(None)
            } else {
                Some(Some(strings.get(idx as usize)?.clone()))
            }
        };

        let mut workspace = Self::default();

        let var_count = r.u32()? as usize;
        for _ in 0..var_count {
            let id = get_str(r.u32()?)?;
            let name = get_str(r.u32()?)?;
            let kind = get_str(r.u32()?)?;
            let flags = r.u8()?;
            workspace.variables.insert(
                id,
                Variable {
                    name,
                    kind,
                    local: (flags & 1) != 0,
                    cloud: (flags & 2) != 0,
                },
            );
        }

        let comment_count = r.u32()? as usize;
        for _ in 0..comment_count {
            let id = get_str(r.u32()?)?;
            let block = get_opt_str(r.u32()?)?;
            let text = get_str(r.u32()?)?;
            let x = r.f32()?;
            let y = r.f32()?;
            let w = r.f32()?;
            let h = r.f32()?;
            let minimized = r.u8()? != 0;
            workspace.comments.insert(
                id,
                Comment {
                    block,
                    text,
                    at: pos2(x, y),
                    size: egui::vec2(w, h),
                    minimized,
                },
            );
        }

        let root_count = r.u32()? as usize;
        workspace
            .roots
            .reserve(root_count.min(r.remaining() / 4).min(MAX_PREALLOC));
        for _ in 0..root_count {
            workspace.roots.push(get_str(r.u32()?)?);
        }

        let block_count = r.u32()? as usize;
        let mut decoded_blocks: Vec<(Id, Block)> =
            Vec::with_capacity(block_count.min(r.remaining() / 8).min(MAX_PREALLOC));
        for _ in 0..block_count {
            let id = get_str(r.u32()?)?;
            let opcode = get_str(r.u32()?)?;
            let x = r.f32()?;
            let y = r.f32()?;
            let flags = r.u8()?;
            let shadow = (flags & 1) != 0;
            let has_next = (flags & 2) != 0;
            let has_mutation = (flags & 4) != 0;
            let next = if has_next {
                Some(get_str(r.u32()?)?)
            } else {
                None
            };

            let field_count = r.u16()? as usize;
            let mut fields = StringMap::new();
            for _ in 0..field_count {
                let name = get_str(r.u32()?)?;
                let text = get_str(r.u32()?)?;
                let fid = get_opt_str(r.u32()?)?;
                let variable_type = get_opt_str(r.u32()?)?;
                fields.insert(
                    name,
                    Field {
                        text,
                        id: fid,
                        variable_type,
                    },
                );
            }

            let input_count = r.u16()? as usize;
            let mut inputs = StringMap::new();
            for _ in 0..input_count {
                let name = get_str(r.u32()?)?;
                let active = get_opt_str(r.u32()?)?;
                let shadow_id = get_opt_str(r.u32()?)?;
                let statement = r.u8()? != 0;
                inputs.insert(
                    name,
                    Input {
                        statement,
                        active,
                        shadow: shadow_id,
                    },
                );
            }

            let mutation = if has_mutation {
                Some(read_xml(&mut r, &strings)?)
            } else {
                None
            };

            decoded_blocks.push((
                id,
                Block {
                    opcode,
                    at: pos2(x, y),
                    shadow,
                    fields,
                    inputs,
                    next,
                    mutation,
                    attrs: BTreeMap::new(),
                },
            ));
        }
        // BTreeMap::from_iter sorts and bulk-builds the tree; inserting ten thousand blocks one
        // by one spends most of its time in tree node splits.
        workspace.blocks = decoded_blocks.into_iter().collect();

        let mut seen_roots = BTreeSet::new();
        workspace
            .roots
            .retain(|id| workspace.blocks.contains_key(id) && seen_roots.insert(id.clone()));
        let mut report = IngestReport::default();
        workspace.finish_ingest(&mut report);
        Some((workspace, report))
    }

    pub fn add_root(&mut self, node: Node<'_, '_>) {
        let mut seen = BTreeSet::new();
        let ids: HashMap<_, _> = node
            .descendants()
            .filter(|n| n.has_tag_name("block") || n.has_tag_name("shadow"))
            .enumerate()
            .map(|(i, node)| {
                let mut id = node
                    .attribute("id")
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("@{}-{i}", self.roots.len()));
                while self.blocks.contains_key(&id) || !seen.insert(id.clone()) {
                    id.push('@');
                }
                (node.id(), id)
            })
            .collect();
        for node in node
            .descendants()
            .filter(|node| ids.contains_key(&node.id()))
        {
            let id = ids[&node.id()].clone();
            let mut block = Block {
                opcode: node.attribute("type").unwrap_or_default().to_owned(),
                at: pos2(number(node, "x", 0.0), number(node, "y", 0.0)),
                shadow: node.has_tag_name("shadow"),
                attrs: attributes(node),
                ..Block::default()
            };
            for key in ["x", "y", "id", "type"] {
                block.attrs.remove(key);
            }
            for c in node.children().filter(Node::is_element) {
                match c.tag_name().name() {
                    "field" => {
                        if let Some(name) = c.attribute("name") {
                            block.fields.insert(
                                name.to_owned(),
                                Field {
                                    text: c.text().unwrap_or_default().to_owned(),
                                    id: c.attribute("id").map(str::to_owned),
                                    variable_type: c.attribute("variabletype").map(str::to_owned),
                                },
                            );
                        }
                    }
                    "mutation" => block.mutation = Some(Xml::parse_roxmltree(c)),
                    "value" | "statement" => {
                        if let Some(name) = c.attribute("name") {
                            let child = |tag| {
                                c.children()
                                    .find(|n| n.has_tag_name(tag))
                                    .and_then(|n| ids.get(&n.id()))
                                    .cloned()
                            };
                            block.inputs.insert(
                                name.to_owned(),
                                Input {
                                    statement: c.has_tag_name("statement"),
                                    active: child("block"),
                                    shadow: child("shadow"),
                                },
                            );
                        }
                    }
                    "next" => block.next = c.children().find_map(|n| ids.get(&n.id())).cloned(),
                    "comment" => {
                        let comment_id = c
                            .attribute("id")
                            .map(str::to_owned)
                            .unwrap_or_else(|| format!("comment-{id}"));
                        self.comments
                            .insert(comment_id, parse_comment(c, Some(id.clone())));
                    }
                    _ => {}
                }
            }
            self.blocks.insert(id, block);
        }
        if let Some(root) = ids.get(&node.id()) {
            self.roots.push(root.clone());
        }
    }

    pub fn parents(&self) -> BTreeMap<&str, Socket> {
        let mut parents = BTreeMap::new();
        for (id, block) in &self.blocks {
            if let Some(next) = &block.next {
                parents.insert(next.as_str(), Socket::Next(id.clone()));
            }
            for (name, input) in &block.inputs {
                for child in input.active.iter().chain(input.shadow.iter()) {
                    parents.insert(child.as_str(), Socket::Input(id.clone(), name.clone()));
                }
            }
        }
        parents
    }

    pub fn descendants<'a>(&'a self, root: &'a str) -> BTreeSet<&'a str> {
        let mut ids = BTreeSet::new();
        let mut pending = vec![root];
        while let Some(id) = pending.pop() {
            if let Some(block) = self.blocks.get(id).filter(|_| ids.insert(id)) {
                pending.extend(block.children().map(String::as_str));
            }
        }
        ids
    }

    pub fn stack_tail<'a>(&'a self, root: &'a str) -> &'a str {
        let mut id = root;
        let mut visited = BTreeSet::new();
        visited.insert(id);
        while let Some(next) = self.blocks.get(id).and_then(|b| b.next.as_deref()) {
            if !visited.insert(next) {
                break;
            }
            id = next;
        }
        id
    }

    /// Zero-allocation single-block parent lookup (avoids building a full workspace parent map).
    pub fn parent_of(&self, target: &str) -> Option<Socket> {
        for (parent, block) in &self.blocks {
            if block.next.as_deref() == Some(target) {
                return Some(Socket::Next(parent.clone()));
            }
            for (name, input) in &block.inputs {
                if input.active.as_deref() == Some(target)
                    || input.shadow.as_deref() == Some(target)
                {
                    return Some(Socket::Input(parent.clone(), name.clone()));
                }
            }
        }
        None
    }

    /// Extract a minimal workspace containing only the single script rooted at `root`
    /// plus variable metadata (used for O(1) drag snap previews).
    pub fn single_script(&self, root: &str) -> Self {
        let ids = self.descendants(root);
        let mut ws = Self {
            variables: self.variables.clone(),
            ..Self::default()
        };
        if self.blocks.contains_key(root) {
            ws.roots.push(root.to_owned());
        }
        for id in ids {
            if let Some(block) = self.blocks.get(id) {
                ws.blocks.insert(id.to_owned(), block.clone());
            }
        }
        ws
    }

    pub fn duplicate_source(&self, root: &str) -> Self {
        let mut source = self.single_script(root);
        // The context-menu duplicate clones block XML, which omits empty comment text.
        // scratch-blocks core/scratch_blocks_utils.js:184–197, core/xml.js:194–196,276–281,
        // core/block_svg.js:916–922 (trailing whitespace is trimmed).
        source.comments.extend(
            self.comments
                .iter()
                .filter(|(_, comment)| {
                    comment
                        .block
                        .as_ref()
                        .is_some_and(|id| source.blocks.contains_key(id))
                        && !comment.text.trim_end().is_empty()
                })
                .map(|(id, comment)| (id.clone(), comment.clone())),
        );
        source
    }

    pub fn delete_count(&self, id: &str, heal: bool) -> usize {
        let Some(root) = self.blocks.get(id) else {
            return 0;
        };
        let mut deleted = self.descendants(id);
        if heal && let Some(next) = root.next.as_deref() {
            let kept = self.descendants(next);
            deleted.retain(|block_id| !kept.contains(block_id));
        }
        deleted
            .into_iter()
            .filter(|block_id| self.blocks.get(*block_id).is_some_and(|b| !b.shadow))
            .count()
    }

    /// Remove `id` from whatever slot holds it and make it a root at `at`.
    ///
    /// The slot has to match the edge `parent_of` reported: an input has two (`active` for the
    /// block the user dragged in, `shadow` for the default it replaced), and clearing the wrong
    /// one leaves `id` attached to its parent *and* listed in `roots`, which is exactly the
    /// "block in two places" state the forest invariant forbids.
    pub fn detach(&mut self, id: &str, at: Pos2) {
        let parent = self.parent_of(id);
        if let Some(socket) = parent
            && let Some(old_parent) = self.blocks.get_mut(socket.parent())
        {
            match socket {
                Socket::Next(_) => old_parent.next = None,
                Socket::Input(_, name) => {
                    if let Some(input) = old_parent.inputs.get_mut(&name) {
                        if input.active.as_deref() == Some(id) {
                            input.active = None;
                        } else if input.shadow.as_deref() == Some(id) {
                            input.shadow = None;
                        }
                    }
                }
            }
        }
        if let Some(block) = self.blocks.get_mut(id) {
            block.at = at;
            if !self.roots.iter().any(|root| root == id) {
                self.roots.push(id.to_owned());
            }
        }
    }

    pub fn connect(&mut self, id: &str, socket: &Socket, statement: bool, at: Pos2) -> Option<Id> {
        if id == socket.parent()
            || !self.blocks.contains_key(socket.parent())
            || !self.blocks.contains_key(id)
            || self.descendants(id).contains(socket.parent().as_str())
        {
            return None;
        }

        self.detach(id, at);
        let parent = self.blocks.get_mut(socket.parent())?;
        let replaced = match socket {
            Socket::Next(_) => parent.next.replace(id.to_owned()),
            Socket::Input(_, name) => {
                let input = parent.inputs.entry(name.clone()).or_default();
                input.statement = statement;
                input.active.replace(id.to_owned())
            }
        };
        self.roots.retain(|root| root != id);
        if let Some(block) = self.blocks.get_mut(id) {
            block.at = Pos2::ZERO;
        }
        if let Some(replaced) = &replaced {
            if !self.roots.iter().any(|root| root == replaced) {
                self.roots.push(replaced.clone());
            }
            if let Some(block) = self.blocks.get_mut(replaced) {
                block.at = at + egui::vec2(48.0, 48.0);
            }
        }
        replaced
    }

    pub fn remove_tree(&mut self, id: &str) {
        let ids: BTreeSet<_> = self
            .descendants(id)
            .into_iter()
            .map(str::to_owned)
            .collect();
        if ids.is_empty() {
            return;
        }
        self.detach(id, Pos2::ZERO);
        self.roots.retain(|root| root != id);
        self.blocks.retain(|id, _| !ids.contains(id));
        self.comments
            .retain(|_, c| c.block.as_ref().is_none_or(|id| !ids.contains(id)));
    }

    pub fn import(
        &mut self,
        source: &Self,
        root: &str,
        at: Pos2,
        include_next: bool,
        mut key: impl FnMut() -> Id,
    ) -> Option<Id> {
        let first = source.blocks.get(root)?;
        let mut ids = source.descendants(root);
        if !include_next && let Some(next) = &first.next {
            for id in source.descendants(next) {
                ids.remove(id);
            }
        }
        let mapping: BTreeMap<_, _> = ids.into_iter().map(|id| (id, key())).collect();
        for (&id, new_id) in &mapping {
            let Some(orig) = source.blocks.get(id) else {
                continue;
            };
            let mut block = orig.clone();
            block.next = block
                .next
                .as_deref()
                .and_then(|id| mapping.get(id))
                .cloned();
            for input in block.inputs.values_mut() {
                input.active = input
                    .active
                    .as_deref()
                    .and_then(|id| mapping.get(id))
                    .cloned();
                input.shadow = input
                    .shadow
                    .as_deref()
                    .and_then(|id| mapping.get(id))
                    .cloned();
            }
            self.blocks.insert(new_id.clone(), block);
        }
        for comment in source.comments.values() {
            if let Some(id) = comment.block.as_deref().and_then(|id| mapping.get(id)) {
                let mut comment = comment.clone();
                comment.block = Some(id.clone());
                comment.at += at - first.at;
                self.comments.insert(key(), comment);
            }
        }
        let root = mapping.get(root)?.clone();
        let block = self.blocks.get_mut(&root)?;
        block.at = at;
        block.shadow = false;
        self.roots.push(root.clone());
        Some(root)
    }

    pub fn block_xml(&self, root: &str, include: impl Fn(&str) -> bool) -> (String, Vec<String>) {
        enum Item<'a> {
            Block(&'a str, bool),
            Open(&'a str, Option<&'a str>),
            Close(&'a str),
        }
        let mut out = String::new();
        let mut ids = Vec::new();
        let mut visited: BTreeSet<&str> = BTreeSet::new();
        let mut stack = vec![Item::Block(root, true)];
        while let Some(item) = stack.pop() {
            match item {
                Item::Open(tag, name) => {
                    let _ = write!(out, "<{tag}");
                    if let Some(name) = name {
                        attr(&mut out, "name", name);
                    }
                    out.push('>');
                }
                Item::Close(tag) => {
                    let _ = write!(out, "</{tag}>");
                }
                Item::Block(id, top) => {
                    if !visited.insert(id) {
                        continue;
                    }
                    let Some(block) = self.blocks.get(id).filter(|_| include(id)) else {
                        continue;
                    };
                    let tag = if block.shadow { "shadow" } else { "block" };
                    ids.push(id.to_owned());
                    let _ = write!(out, "<{tag}");
                    attr(&mut out, "id", id);
                    attr(&mut out, "type", &block.opcode);
                    if top {
                        attr(&mut out, "x", &rounded(block.at.x).to_string());
                        attr(&mut out, "y", &rounded(block.at.y).to_string());
                    }
                    for (key, value) in &block.attrs {
                        attr(&mut out, key, value);
                    }
                    out.push('>');
                    if let Some(mutation) = &block.mutation {
                        mutation.write(&mut out);
                    }
                    for (name, field) in &block.fields {
                        out.push_str("<field");
                        attr(&mut out, "name", name);
                        if let Some(id) = &field.id {
                            attr(&mut out, "id", id);
                        }
                        if let Some(kind) = &field.variable_type {
                            attr(&mut out, "variabletype", kind);
                        }
                        out.push('>');
                        escape(&mut out, &field.text);
                        out.push_str("</field>");
                    }
                    stack.push(Item::Close(tag));
                    if let Some(next) = block.next.as_deref().filter(|id| include(id)) {
                        stack.extend([
                            Item::Close("next"),
                            Item::Block(next, false),
                            Item::Open("next", None),
                        ]);
                    }
                    for (name, input) in block.inputs.iter().rev() {
                        let active = input.active.as_deref().filter(|id| include(id));
                        let shadow = input.shadow.as_deref().filter(|id| include(id));
                        if active.is_none() && shadow.is_none() {
                            continue;
                        }
                        let tag = if input.statement {
                            "statement"
                        } else {
                            "value"
                        };
                        stack.push(Item::Close(tag));
                        if let Some(id) = active {
                            stack.push(Item::Block(id, false));
                        }
                        if let Some(id) = shadow {
                            stack.push(Item::Block(id, false));
                        }
                        stack.push(Item::Open(tag, Some(name)));
                    }
                }
            }
        }
        (out, ids)
    }
}

#[inline]
#[doc(hidden)]
pub fn is_valid_xml_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x09 | 0x0A | 0x0D | 0x20..=0xD7FF | 0xE000..=0xFFFD | 0x10000..=0x10FFFF
    )
}

pub fn escape(out: &mut String, value: &str) {
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ if is_valid_xml_char(ch) => out.push(ch),
            _ => {}
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProcPart {
    Label(String),
    Arg(char),
}

/// Parse a Scratch procedure `proccode` while honoring escaped `\%s`, `\%b`, `\%n`.
pub fn parse_proccode(proccode: &str) -> Vec<ProcPart> {
    let mut parts = Vec::new();
    let mut label = String::new();
    let bytes = proccode.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 2 < bytes.len() && bytes[i + 1] == b'%' {
            let next = bytes[i + 2];
            if matches!(next, b's' | b'b' | b'n') {
                label.push('%');
                label.push(next as char);
                i += 3;
                continue;
            }
        }
        if bytes[i] == b'%' && i + 1 < bytes.len() && matches!(bytes[i + 1], b's' | b'b' | b'n') {
            if !label.trim().is_empty() {
                parts.push(ProcPart::Label(label.trim().to_owned()));
            }
            label.clear();
            parts.push(ProcPart::Arg(bytes[i + 1] as char));
            i += 2;
            continue;
        }
        let ch = proccode[i..].chars().next().unwrap();
        label.push(ch);
        i += ch.len_utf8();
    }
    if !label.trim().is_empty() {
        parts.push(ProcPart::Label(label.trim().to_owned()));
    }
    parts
}

/// Escape literal `%s` / `%b` / `%n` inside a procedure label segment.
pub fn escape_proccode_label(label: &str) -> String {
    let mut out = String::with_capacity(label.len());
    let bytes = label.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 1 < bytes.len() && matches!(bytes[i + 1], b's' | b'b' | b'n') {
            out.push('\\');
            out.push('%');
            out.push(bytes[i + 1] as char);
            i += 2;
        } else {
            let ch = label[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn attr(out: &mut String, key: &str, value: &str) {
    let _ = write!(out, " {key}=\"");
    escape(out, value);
    out.push('"');
}

fn rounded(value: f32) -> i64 {
    (value + 0.5).floor() as i64
}

fn coordinates(at: Pos2) -> String {
    format!("{},{}", rounded(at.x), rounded(at.y))
}

/// Borrowed parent connection used while diffing two workspaces; [`Socket`] owns its ids and
/// input names, which would clone two strings for every edge of a large workspace.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ParentRef<'a> {
    Next(&'a str),
    Input(&'a str, &'a str),
}

impl<'a> ParentRef<'a> {
    fn parent(self) -> &'a str {
        match self {
            Self::Next(id) | Self::Input(id, _) => id,
        }
    }

    fn event(self, event: &mut Value, parent_key: &str, input_key: &str) {
        event[parent_key] = json!(self.parent());
        if let Self::Input(_, name) = self {
            event[input_key] = json!(name);
        }
    }
}

fn parent_map(workspace: &Workspace) -> rustc_hash::FxHashMap<&str, ParentRef<'_>> {
    let mut parents =
        rustc_hash::FxHashMap::with_capacity_and_hasher(workspace.blocks.len(), Default::default());
    for (id, block) in &workspace.blocks {
        if let Some(next) = &block.next {
            parents.insert(next.as_str(), ParentRef::Next(id.as_str()));
        }
        for (name, input) in &block.inputs {
            for child in input.active.iter().chain(input.shadow.iter()) {
                parents.insert(child.as_str(), ParentRef::Input(id.as_str(), name.as_str()));
            }
        }
    }
    parents
}

enum MergeItem<'a> {
    Old(&'a str, &'a Block),
    New(&'a str, &'a Block),
    Both(&'a str, &'a Block, &'a Block),
}

/// Walk two sorted block maps together. Both maps are BTreeMaps keyed by block id, so the diff
/// only needs a linear merge instead of a random tree lookup per block.
fn merge_blocks<'a>(
    before: &'a BTreeMap<Id, Block>,
    after: &'a BTreeMap<Id, Block>,
    mut visit: impl FnMut(MergeItem<'a>),
) {
    let mut old = before.iter().peekable();
    let mut new = after.iter().peekable();
    loop {
        match (old.peek(), new.peek()) {
            (Some((old_id, _)), Some((new_id, _))) => match old_id.cmp(new_id) {
                std::cmp::Ordering::Less => {
                    let (id, block) = old.next().expect("peeked");
                    visit(MergeItem::Old(id.as_str(), block));
                }
                std::cmp::Ordering::Greater => {
                    let (id, block) = new.next().expect("peeked");
                    visit(MergeItem::New(id.as_str(), block));
                }
                std::cmp::Ordering::Equal => {
                    let (id, old_block) = old.next().expect("peeked");
                    let (_, new_block) = new.next().expect("peeked");
                    visit(MergeItem::Both(id.as_str(), old_block, new_block));
                }
            },
            (Some(_), None) => {
                let (id, block) = old.next().expect("peeked");
                visit(MergeItem::Old(id.as_str(), block));
            }
            (None, Some(_)) => {
                let (id, block) = new.next().expect("peeked");
                visit(MergeItem::New(id.as_str(), block));
            }
            (None, None) => break,
        }
    }
}

pub(crate) fn changes(before: &Workspace, after: &Workspace) -> Vec<Value> {
    let mut events = Vec::new();
    let old_parents = parent_map(before);
    let new_parents = parent_map(after);
    for (id, var) in &after.variables {
        if let Some(old) = before.variables.get(id) {
            if old.name != var.name {
                events.push(
                    json!({"type":"var_rename","varId":id,"oldName":old.name,"newName":var.name}),
                );
            }
        } else {
            events.push(json!({"type":"var_create","varId":id,"varType":var.kind,"varName":var.name,"isLocal":var.local,"isCloud":var.cloud}));
        }
    }
    merge_blocks(&before.blocks, &after.blocks, |item| match item {
        MergeItem::Old(id, _) => {
            if let Some(parent) = old_parents
                .get(id)
                .filter(|p| after.blocks.contains_key(p.parent()))
            {
                let mut event = json!({"type":"move","blockId":id});
                parent.event(&mut event, "oldParentId", "oldInputName");
                events.push(event);
            }
        }
        MergeItem::Both(id, block, new) => {
            let parent = old_parents.get(id);
            if let Some(parent) = parent.filter(|p| Some(*p) != new_parents.get(id)) {
                let mut event =
                    json!({"type":"move","blockId":id,"newCoordinate":coordinates(new.at)});
                parent.event(&mut event, "oldParentId", "oldInputName");
                events.push(event);
            } else if parent.is_none() && !new_parents.contains_key(id) && new.at != block.at {
                events
                    .push(json!({"type":"move","blockId":id,"newCoordinate":coordinates(new.at)}));
            }
        }
        MergeItem::New(..) => {}
    });
    for (id, comment) in &before.comments {
        if !after.comments.contains_key(id) {
            events.push(json!({"type":"comment_delete","commentId":id,"blockId":comment.block,"text":comment.text,
                "xy":{"x":comment.at.x,"y":comment.at.y},"width":comment.size.x,"height":comment.size.y,"minimized":comment.minimized}));
        }
    }
    merge_blocks(&before.blocks, &after.blocks, |item| {
        if let MergeItem::Old(id, _) = item
            && old_parents
                .get(id)
                .is_none_or(|p| after.blocks.contains_key(p.parent()))
        {
            let (_, ids) = before.block_xml(id, |id| !after.blocks.contains_key(id));
            events.push(json!({"type":"delete","blockId":id,"ids":ids}));
        }
    });
    merge_blocks(&before.blocks, &after.blocks, |item| {
        if let MergeItem::New(id, _) = item
            && new_parents
                .get(id)
                .is_none_or(|p| before.blocks.contains_key(p.parent()))
        {
            let (xml, ids) = after.block_xml(id, |id| !before.blocks.contains_key(id));
            events.push(json!({"type":"create","blockId":id,"ids":ids,"xml":xml}));
        }
    });
    // Emit reparenting moves in child-id order, as the sorted parent map used to.
    let mut reparented: Vec<(&str, ParentRef<'_>)> = Vec::new();
    for (&id, &parent) in &new_parents {
        if old_parents.get(id) != Some(&parent) {
            reparented.push((id, parent));
        }
    }
    reparented.sort_unstable_by(|a, b| a.0.cmp(b.0));
    for (id, parent) in reparented {
        if before.blocks.contains_key(id) || before.blocks.contains_key(parent.parent()) {
            let mut event = json!({"type":"move","blockId":id});
            parent.event(&mut event, "newParentId", "newInputName");
            events.push(event);
        }
    }
    // Scratch VM clears the old port's active block on detach. Re-attach the
    // preserved shadow when the input becomes empty so it still runs its default.
    merge_blocks(&before.blocks, &after.blocks, |item| {
        if let MergeItem::Both(parent_id, old, block) = item {
            for (name, input) in &block.inputs {
                let Some(shadow) = &input.shadow else {
                    continue;
                };
                if input.active.is_none()
                    && old.inputs.get(name).is_some_and(|old| {
                        old.active.is_some() && old.shadow.as_ref() == Some(shadow)
                    })
                {
                    events.push(json!({"type":"move","blockId":shadow,"newParentId":parent_id,"newInputName":name}));
                }
            }
        }
    });
    merge_blocks(&before.blocks, &after.blocks, |item| {
        if let MergeItem::Both(id, old, new) = item {
            if old.mutation != new.mutation {
                events.push(json!({"type":"change","blockId":id,"element":"mutation",
                    "oldValue":old.mutation.as_ref().map(Xml::to_xml),"newValue":new.mutation.as_ref().map(Xml::to_xml)}));
            }
            for (name, field) in &new.fields {
                let old_value = old
                    .fields
                    .get(name)
                    .map(|f| f.id.as_ref().unwrap_or(&f.text));
                if old_value != Some(field.id.as_ref().unwrap_or(&field.text)) {
                    events.push(
                        json!({"type":"change","blockId":id,"element":"field","name":name,
                        "oldValue":old_value,
                        "newValue":field.id.as_ref().unwrap_or(&field.text)}),
                    );
                }
            }
        }
    });
    for (id, comment) in &after.comments {
        if let Some(old) = before.comments.get(id) {
            if comment.at != old.at {
                events.push(json!({"type":"comment_move","commentId":id,"blockId":comment.block,
                    "oldCoordinate_":{"x":old.at.x,"y":old.at.y},"newCoordinate_":{"x":comment.at.x,"y":comment.at.y}}));
            }
            if (comment.size, comment.minimized, &comment.text)
                != (old.size, old.minimized, &old.text)
            {
                events.push(json!({"type":"comment_change","commentId":id,"blockId":comment.block,
                    "newContents_":{"width":comment.size.x,"height":comment.size.y,"minimized":comment.minimized,"text":comment.text}}));
            }
        } else {
            events.push(json!({"type":"comment_create","commentId":id,"blockId":comment.block,"text":comment.text,
                "xy":{"x":comment.at.x,"y":comment.at.y},"width":comment.size.x,"height":comment.size.y,"minimized":comment.minimized}));
        }
    }
    for (id, var) in &before.variables {
        if !after.variables.contains_key(id) {
            events.push(json!({"type":"var_delete","varId":id,"varType":var.kind,"varName":var.name,"isLocal":var.local,"isCloud":var.cloud}));
        }
    }
    events
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duplicate_omits_blank_comments_and_keeps_written_comments_on_their_blocks() {
        let original = Workspace::parse(
            r#"<xml>
            <block type="event_whenflagclicked" id="hat"><comment id="blank"></comment>
                <next><block type="motion_movesteps" id="move"><comment id="written">Walk</comment>
                    <next><block type="motion_turnright" id="turn"><comment id="space">   </comment></block></next>
                </block></next>
            </block>
            <comment id="loose">Independent note</comment>
            </xml>"#,
        )
        .unwrap();
        let source = original.duplicate_source("hat");
        let mut destination = original.clone();
        let mut keys = ["hat-copy", "move-copy", "turn-copy", "note-copy"].into_iter();
        let root = destination
            .import(&source, "hat", Pos2::ZERO, true, || {
                keys.next().unwrap().to_owned()
            })
            .unwrap();

        assert_eq!(destination.blocks[&root].next.as_deref(), Some("move-copy"));
        assert_eq!(
            destination.blocks["move-copy"].next.as_deref(),
            Some("turn-copy")
        );
        assert_eq!(
            destination.comments["note-copy"].block.as_deref(),
            Some("move-copy")
        );
        assert_eq!(destination.comments["note-copy"].text, "Walk");
        let mut expected = original.comments;
        expected.insert(
            "note-copy".into(),
            destination.comments["note-copy"].clone(),
        );
        assert_eq!(destination.comments, expected);
    }

    #[test]
    fn carries_project_xml_fields_shadows_mutations_and_comments() {
        let workspace = Workspace::parse(r#"<xml xmlns="http://www.w3.org/1999/xhtml">
            <variables><variable type="list" id="v" islocal="true">a &amp; b</variable></variables>
            <comment id="c" x="12" y="8" w="200" h="100">hello &lt;world&gt;</comment>
            <block type="motion_movesteps" id="id with &quot;quotes&quot;" x="40" y="-20">
                <mutation test="&amp;&quot;">&lt;x&gt;</mutation>
                <value name="STEPS">
                    <shadow type="math_number" id="s"><field name="NUM">10</field></shadow>
                    <block type="data_listcontents" id="r"><field name="LIST" id="v" variabletype="list">a &amp; b</field></block>
                </value>
            </block>
        </xml>"#).unwrap();
        assert!(workspace.variables["v"].local);
        assert_eq!(workspace.comments["c"].text, "hello <world>");
        let id = &workspace.roots[0];
        assert_eq!(workspace.blocks[id].at, pos2(40.0, -20.0));
        let (xml, ids) = workspace.block_xml(id, |_| true);
        assert_eq!(ids, [id.as_str(), "s", "r"]);
        let round_trip = Workspace::parse(&format!("<xml>{xml}</xml>")).unwrap();
        assert_eq!(workspace.blocks, round_trip.blocks);
    }

    #[test]
    fn removing_an_attached_reporter_disconnects_it_and_reveals_its_shadow_in_the_vm() {
        let before = Workspace::parse(
            r#"<xml>
            <block type="motion_movesteps" id="parent"><value name="STEPS">
                <shadow type="math_number" id="shadow"/><block type="operator_add" id="reporter"/>
            </value></block></xml>"#,
        )
        .unwrap();
        let mut after = before.clone();
        after.remove_tree("reporter");
        let events = changes(&before, &after);
        assert_eq!(
            events[0],
            json!({"type":"move","blockId":"reporter","oldParentId":"parent","oldInputName":"STEPS"})
        );
        assert_eq!(events[1]["type"], "delete");
        assert_eq!(
            events[2],
            json!({"type":"move","blockId":"shadow","newParentId":"parent","newInputName":"STEPS"})
        );
    }

    /// A linear `next` chain, where every `<block>` owns its own `<next>` element.
    ///
    /// The length stays modest so these behavioural tests remain quick; the graph-repair
    /// behaviour under test does not depend on the chain being thousands long.
    fn chain(blocks: usize) -> String {
        let mut xml = String::from("<xml><block id=\"b0\" type=\"event_whenflagclicked\"><next>");
        for index in 1..blocks {
            xml.push_str(&format!(
                "<block id=\"b{index}\" type=\"motion_movesteps\"><next>"
            ));
        }
        for _ in 1..=blocks {
            xml.push_str("</next></block>");
        }
        xml.push_str("</xml>");
        xml
    }

    #[test]
    fn payloads_without_a_whole_document_are_errors() {
        for xml in ["", "  ", "<!-- -->", "<xml>", "<xml><block></xml>"] {
            assert!(Workspace::parse(xml).is_err(), "{xml:?}");
        }
        assert!(Workspace::parse("<xml/>").unwrap().blocks.is_empty());
    }

    #[test]
    fn linear_next_chain_is_ingested_without_dropping_blocks() {
        let (workspace, report) = Workspace::parse_reported(&chain(120)).expect("chain parses");
        assert_eq!(workspace.blocks.len(), 120);
        assert_eq!(workspace.roots.len(), 1);
        assert!(
            report.is_clean(),
            "clean chain must not be repaired: {report:?}"
        );
    }

    #[test]
    fn duplicate_ids_in_a_nested_chain_do_not_form_a_loop() {
        // XML cannot express a graph cycle (every `<block>` node is distinct), only duplicate ids.
        // The parser must rename the duplicates rather than letting them alias into a loop.
        let xml = r#"<xml>
            <block id="b0" type="event_whenflagclicked"><next>
                <block id="b1" type="motion_movesteps"><next>
                    <block id="b0" type="motion_turnright"/>
                </next></block>
            </next></block>
        </xml>"#;
        let (workspace, report) = Workspace::parse_reported(xml).expect("duplicate chain parses");
        assert_eq!(workspace.blocks.len(), 3);
        assert_eq!(report.cycles, 0);
        let mut seen = BTreeSet::new();
        let mut next = workspace.roots.first().cloned();
        while let Some(id) = next {
            assert!(seen.insert(id.clone()), "walk revisited {id}");
            next = workspace
                .blocks
                .get(&id)
                .and_then(|block| block.next.clone());
        }
        assert_eq!(seen.len(), 3);
    }

    #[test]
    fn a_shared_child_is_unlinked_to_keep_the_graph_a_forest() {
        // XML cannot express sharing (a repeated `id` is renamed, see the duplicate-id test above),
        // so the invariant is exercised on a hand-built graph: `a` and `c` both claim `b`.
        let mut workspace = Workspace::default();
        for (id, next) in [("a", "b"), ("b", ""), ("c", "b")] {
            workspace.blocks.insert(
                id.to_owned(),
                Block {
                    opcode: "motion_movesteps".into(),
                    next: (!next.is_empty()).then(|| next.to_owned()),
                    ..Block::default()
                },
            );
        }
        workspace.roots.push("a".into());
        workspace.roots.push("c".into());

        let mut report = IngestReport::default();
        workspace.finish_ingest(&mut report);
        assert_eq!(workspace.blocks.len(), 3);
        assert!(
            report.shared >= 1,
            "shared child must be reported: {report:?}"
        );
        // Exactly one parent may own `b`, so every later traversal is a forest walk.
        let owners = workspace
            .blocks
            .values()
            .filter(|block| block.next.as_deref() == Some("b"))
            .count();
        assert_eq!(owners, 1);
    }

    #[test]
    fn duplicate_ids_are_renamed_so_each_block_keeps_one_parent() {
        // A repeated `id` must not alias two blocks into one: the second copy is renamed, so both
        // stacks survive with their own child.
        let xml = r#"<xml>
            <block id="a" type="event_whenflagclicked"><next>
                <block id="b" type="motion_movesteps"/>
            </next></block>
            <block id="c" type="event_whenkeypressed"><next>
                <block id="b" type="motion_movesteps"/>
            </next></block>
        </xml>"#;
        let (workspace, report) = Workspace::parse_reported(xml).expect("shared xml parses");
        assert_eq!(workspace.blocks.len(), 4, "both copies of `b` are kept");
        assert!(report.cycles == 0 && report.shared == 0);
        let b_owners = workspace
            .blocks
            .values()
            .filter(|block| {
                block
                    .next
                    .as_deref()
                    .is_some_and(|next| next.starts_with('b'))
            })
            .count();
        assert_eq!(b_owners, 2, "each stack keeps its own renamed child");
    }

    #[test]
    fn deeply_nested_expression_payload_is_kept() {
        // Built as a graph rather than XML: this checks that ingest does not cap input nesting.
        let mut workspace = Workspace::default();
        workspace.roots.push("e0".into());
        let depth = 600;
        for index in 0..=depth {
            let mut inputs = StringMap::new();
            if index < depth {
                inputs.insert(
                    "INPUT".to_owned(),
                    Input {
                        statement: false,
                        active: Some(format!("e{}", index + 1)),
                        shadow: None,
                    },
                );
            }
            workspace.blocks.insert(
                format!("e{index}"),
                Block {
                    opcode: "operator_not".into(),
                    inputs,
                    ..Block::default()
                },
            );
        }

        let started = std::time::Instant::now();
        let mut report = IngestReport::default();
        workspace.finish_ingest(&mut report);
        let elapsed = started.elapsed();
        assert!(
            elapsed < std::time::Duration::from_millis(500),
            "deep ingest took {elapsed:?}"
        );
        assert!(
            report.is_clean(),
            "deep input must not be repaired: {report:?}"
        );
        // Everything kept hangs off the single root; nothing was promoted to an overlapping root.
        assert_eq!(workspace.roots, vec!["e0".to_string()]);
        assert_eq!(workspace.descendants("e0").len(), workspace.blocks.len());
        assert_eq!(workspace.blocks.len(), depth + 1);
    }

    #[test]
    fn dangling_and_cyclic_edges_are_cut_by_finish_ingest() {
        // XML cannot reference a block that is not in the payload, but the binary host payload and
        // in-editor edits can, so `finish_ingest` is exercised directly on a hand-built graph.
        let mut workspace = Workspace::default();
        workspace.blocks.insert(
            "a".into(),
            Block {
                opcode: "event_whenflagclicked".into(),
                next: Some("b".into()),
                ..Block::default()
            },
        );
        workspace.blocks.insert(
            "b".into(),
            Block {
                opcode: "motion_movesteps".into(),
                next: Some("gone".into()),
                ..Block::default()
            },
        );
        workspace.roots.push("a".into());
        let mut report = IngestReport::default();
        workspace.finish_ingest(&mut report);

        assert_eq!(workspace.blocks.len(), 2);
        assert_eq!(report.dangling, 1);
        assert_eq!(workspace.blocks["b"].next, None);

        // Now a genuine cycle: b points back at a.
        let mut workspace = Workspace::default();
        workspace.blocks.insert(
            "a".into(),
            Block {
                opcode: "event_whenflagclicked".into(),
                next: Some("b".into()),
                ..Block::default()
            },
        );
        workspace.blocks.insert(
            "b".into(),
            Block {
                opcode: "motion_movesteps".into(),
                next: Some("a".into()),
                ..Block::default()
            },
        );
        workspace.roots.push("a".into());
        let mut report = IngestReport::default();
        workspace.finish_ingest(&mut report);
        assert_eq!(report.cycles, 1);
        let mut walked = 0usize;
        let mut next = Some("a".to_string());
        let mut visited = BTreeSet::new();
        while let Some(id) = next {
            assert!(visited.insert(id.clone()), "cycle survived");
            walked += 1;
            next = workspace
                .blocks
                .get(&id)
                .and_then(|block| block.next.clone());
        }
        assert_eq!(walked, 2);
    }

    #[test]
    fn string_map_stays_sorted_and_matches_map_semantics() {
        let mut map: StringMap<i32> = StringMap::new();
        assert!(map.is_empty());
        assert_eq!(map.insert("ZED".into(), 1), None);
        assert_eq!(map.insert("ALPHA".into(), 2), None);
        assert_eq!(map.insert("MID".into(), 3), None);
        assert_eq!(map.insert("ALPHA".into(), 4), Some(2));
        let keys: Vec<&str> = map.keys().map(String::as_str).collect();
        assert_eq!(keys, vec!["ALPHA", "MID", "ZED"]);
        assert_eq!(map["ALPHA"], 4);
        assert_eq!(map.get("MID"), Some(&3));
        assert_eq!(map.get("missing"), None);
        assert!(map.contains_key("ZED"));
        *map.entry("MID".into()).or_insert(0) += 5;
        *map.entry("BETA".into()).or_default() += 7;
        let pairs: Vec<(&str, i32)> = map.iter().map(|(k, v)| (k.as_str(), *v)).collect();
        assert_eq!(
            pairs,
            vec![("ALPHA", 4), ("BETA", 7), ("MID", 8), ("ZED", 1)]
        );
        for value in map.values_mut() {
            *value *= 2;
        }
        assert_eq!(map.remove("BETA"), Some(14));
        assert_eq!(map.remove("BETA"), None);
        assert_eq!(map.len(), 3);
        let reversed: Vec<&str> = map.iter().rev().map(|(k, _)| k.as_str()).collect();
        assert_eq!(reversed, vec!["ZED", "MID", "ALPHA"]);
        let same: StringMap<i32> =
            StringMap::from([("ZED".into(), 2), ("ALPHA".into(), 8), ("MID".into(), 16)]);
        assert_eq!(map, same);
        map.clear();
        assert!(map.is_empty());
    }

    #[test]
    fn report_notice_is_silent_for_clean_workspaces() {
        let (_, report) = Workspace::parse_reported(&chain(50)).expect("chain parses");
        assert_eq!(report.notice(), None);
    }

    #[test]
    fn clean_forests_skip_the_repair_walk_and_dirty_ones_take_it() {
        let before = Workspace::repair_walks();
        let (clean, report) = Workspace::parse_reported(&chain(50)).expect("chain parses");
        assert!(report.is_clean());
        assert_eq!(Workspace::repair_walks(), before);
        assert_eq!(clean.blocks.len(), 50);

        // Every kind of damage must still go through the repairing walk.
        let finish = |workspace: &mut Workspace| -> IngestReport {
            let before = Workspace::repair_walks();
            let mut report = IngestReport::default();
            workspace.finish_ingest(&mut report);
            assert_eq!(Workspace::repair_walks(), before + 1);
            report
        };
        let dirty = |workspace: &mut Workspace| {
            assert!(!finish(workspace).is_clean());
        };

        // Dangling edge.
        let mut workspace = Workspace::default();
        workspace.roots.push("a".into());
        workspace.blocks.insert(
            "a".into(),
            Block {
                opcode: "event_whenflagclicked".into(),
                next: Some("gone".into()),
                ..Block::default()
            },
        );
        dirty(&mut workspace);
        assert_eq!(workspace.blocks["a"].next, None);

        // Shared child: both roots point at the same next block.
        let mut workspace = Workspace::default();
        workspace.roots.extend(["a".into(), "c".into()]);
        for (id, next) in [("a", "b"), ("c", "b")] {
            workspace.blocks.insert(
                id.into(),
                Block {
                    opcode: "event_whenflagclicked".into(),
                    next: Some(next.into()),
                    ..Block::default()
                },
            );
        }
        workspace.blocks.insert(
            "b".into(),
            Block {
                opcode: "motion_movesteps".into(),
                ..Block::default()
            },
        );
        dirty(&mut workspace);
        assert_eq!(workspace.blocks.len(), 3);

        // Cycle.
        let mut workspace = Workspace::default();
        workspace.roots.push("a".into());
        for (id, next) in [("a", "b"), ("b", "a")] {
            workspace.blocks.insert(
                id.into(),
                Block {
                    opcode: "event_whenflagclicked".into(),
                    next: Some(next.into()),
                    ..Block::default()
                },
            );
        }
        dirty(&mut workspace);

        // Declared root that names no block, and a comment attached to a missing block.
        let mut workspace = Workspace::default();
        workspace.roots.push("a".into());
        workspace.blocks.insert(
            "a".into(),
            Block {
                opcode: "event_whenflagclicked".into(),
                ..Block::default()
            },
        );
        workspace.comments.insert(
            "note".into(),
            Comment {
                block: Some("gone".into()),
                text: String::new(),
                at: Pos2::ZERO,
                size: Vec2::ZERO,
                minimized: false,
            },
        );
        // A comment attached to a missing block is dropped without a repair count.
        finish(&mut workspace);
        assert!(!workspace.comments.contains_key("note"));

        let mut workspace = Workspace::default();
        workspace.roots.extend(["a".into(), "missing".into()]);
        workspace.blocks.insert(
            "a".into(),
            Block {
                opcode: "event_whenflagclicked".into(),
                ..Block::default()
            },
        );
        dirty(&mut workspace);
        assert_eq!(workspace.roots, vec!["a".to_owned()]);
    }

    /// The mutation depth cap and the native workspace depth cap that this parser replaces.
    /// A regression input must be ten times deeper than each old limit.
    const OLD_MUTATION_DEPTH: usize = 32;
    const OLD_WORKSPACE_DEPTH: usize = 500;
    /// wasm-ld's default stack for `wasm32-unknown-unknown` is 1 MiB; `web/build.sh` does not
    /// override it, so the regression threads run with the same budget.
    const SMALL_STACK: usize = 1024 * 1024;

    fn on_small_stack(run: impl FnOnce() + Send + 'static) {
        std::thread::Builder::new()
            .name("small-stack".into())
            .stack_size(SMALL_STACK)
            .spawn(run)
            .expect("spawn small-stack thread")
            .join()
            .expect("small-stack test panicked");
    }

    fn mutation_depth_and_count(root: &Xml) -> (usize, usize) {
        let mut max_depth = 0usize;
        let mut count = 0usize;
        let mut stack = vec![(root, 0usize)];
        while let Some((node, depth)) = stack.pop() {
            max_depth = max_depth.max(depth);
            count += 1;
            for child in &node.children {
                stack.push((child, depth + 1));
            }
        }
        (max_depth, count)
    }

    fn deep_mutation_xml(depth: usize) -> String {
        let mut xml =
            String::from("<xml><block id=\"m\" type=\"procedures_call\"><mutation proccode=\"p\">");
        for level in 0..depth {
            xml.push_str(&format!("<a level=\"{level}\">"));
        }
        xml.push_str("leaf");
        for _ in 0..depth {
            xml.push_str("</a>");
        }
        xml.push_str("</mutation></block></xml>");
        xml
    }

    fn workspace_binary_with_mutation_depth(depth: usize) -> Vec<u8> {
        let mut strings: Vec<String> = Vec::new();
        let mut intern = |value: &str| -> u32 {
            if let Some(index) = strings.iter().position(|s| s == value) {
                return index as u32;
            }
            strings.push(value.to_owned());
            (strings.len() - 1) as u32
        };
        let block = intern("m");
        let opcode = intern("procedures_call");
        let mutation = intern("mutation");
        let tag = intern("a");
        let empty = intern("");
        let mut body = Vec::new();
        let mut u32le = |body: &mut Vec<u8>, value: u32| {
            body.extend_from_slice(&value.to_le_bytes());
        };
        u32le(&mut body, 0); // variables
        u32le(&mut body, 0); // comments
        u32le(&mut body, 1); // roots
        u32le(&mut body, block);
        u32le(&mut body, 1); // blocks
        u32le(&mut body, block);
        u32le(&mut body, opcode);
        body.extend_from_slice(&0f32.to_le_bytes());
        body.extend_from_slice(&0f32.to_le_bytes());
        body.push(0b100); // has mutation, no next, not shadow
        body.extend_from_slice(&0u16.to_le_bytes()); // fields
        body.extend_from_slice(&0u16.to_le_bytes()); // inputs
        // Pre-order mutation tree: root has one child, each `<a>` has one child except the leaf.
        u32le(&mut body, mutation);
        body.extend_from_slice(&0u16.to_le_bytes()); // attrs
        u32le(&mut body, empty); // text
        body.extend_from_slice(&1u16.to_le_bytes()); // children
        for level in 0..depth {
            u32le(&mut body, tag);
            body.extend_from_slice(&0u16.to_le_bytes()); // attrs
            u32le(&mut body, empty); // text
            let children: u16 = if level + 1 < depth { 1 } else { 0 };
            body.extend_from_slice(&children.to_le_bytes());
        }
        let mut payload = Vec::new();
        payload.extend_from_slice(&0x5257_4231u32.to_le_bytes());
        payload.extend_from_slice(&(strings.len() as u32).to_le_bytes());
        for string in &strings {
            payload.extend_from_slice(&(string.len() as u32).to_le_bytes());
            payload.extend_from_slice(string.as_bytes());
        }
        payload.extend_from_slice(&body);
        payload
    }

    fn deep_workspace_xml(depth: usize) -> String {
        let mut xml = String::with_capacity(depth * 96 + 128);
        xml.push_str("<xml>");
        for level in 0..=depth {
            xml.push_str(&format!("<block id=\"n{level}\" type=\"control_forever\">"));
            if level == depth {
                xml.push_str("<field name=\"LEAF\">value</field>");
            } else {
                xml.push_str("<statement name=\"SUBSTACK\">");
            }
        }
        xml.push_str("</block>");
        for _ in 0..depth {
            xml.push_str("</statement></block>");
        }
        xml.push_str("</xml>");
        xml
    }

    #[test]
    fn deep_mutation_trees_round_trip_on_a_small_stack() {
        let depth = OLD_MUTATION_DEPTH * 10;
        let xml = deep_mutation_xml(depth);
        let binary = workspace_binary_with_mutation_depth(depth);
        on_small_stack(move || {
            let mut workspace = Workspace::parse(&xml).expect("deep mutation XML parses");
            let mutation = workspace.blocks["m"]
                .mutation
                .as_ref()
                .expect("mutation kept");
            assert_eq!(mutation_depth_and_count(mutation), (depth, depth + 1));
            assert_eq!(mutation.attr("proccode"), Some("p"));

            let original = workspace.clone();
            assert_eq!(
                original, workspace,
                "cloned deep mutation must compare equal"
            );
            workspace
                .blocks
                .get_mut("m")
                .unwrap()
                .mutation
                .as_mut()
                .unwrap()
                .attrs
                .insert("edited".into(), "1".into());
            let (saved, _) = workspace.block_xml("m", |_| true);
            let reparsed =
                Workspace::parse(&format!("<xml>{saved}</xml>")).expect("saved mutation reparses");
            assert_eq!(reparsed.blocks, workspace.blocks);
            assert_ne!(reparsed.blocks, original.blocks);
            let cloned = workspace.blocks["m"].mutation.as_ref().unwrap().clone();
            assert_eq!(
                cloned.to_xml(),
                workspace.blocks["m"].mutation.as_ref().unwrap().to_xml()
            );

            let (mut from_binary, _) =
                Workspace::from_binary_reported(&binary).expect("deep binary mutation decodes");
            assert_eq!(
                mutation_depth_and_count(from_binary.blocks["m"].mutation.as_ref().unwrap()),
                (depth, depth + 1)
            );
            from_binary
                .blocks
                .get_mut("m")
                .unwrap()
                .mutation
                .as_mut()
                .unwrap()
                .attrs
                .insert("edited".into(), "1".into());
            let (binary_saved, _) = from_binary.block_xml("m", |_| true);
            let binary_reparsed = Workspace::parse(&format!("<xml>{binary_saved}</xml>"))
                .expect("binary-saved mutation reparses");
            assert_eq!(binary_reparsed.blocks, from_binary.blocks);

            // Drop the deep trees explicitly while still on the small stack.
            drop(workspace);
            drop(reparsed);
            drop(from_binary);
            drop(binary_reparsed);
            drop(original);
            drop(cloned);
        });
    }

    #[test]
    fn deep_workspace_xml_round_trips_on_a_small_stack() {
        let depth = OLD_WORKSPACE_DEPTH * 10;
        let xml = deep_workspace_xml(depth);
        on_small_stack(move || {
            let mut workspace = Workspace::parse(&xml).expect("deep workspace XML parses");
            assert_eq!(workspace.blocks.len(), depth + 1);
            assert_eq!(workspace.roots, vec!["n0".to_owned()]);
            let leaf = format!("n{depth}");
            let leaf_id = leaf.as_str();
            assert_eq!(workspace.blocks[leaf_id].fields["LEAF"].text, "value");
            workspace
                .blocks
                .get_mut(leaf_id)
                .unwrap()
                .fields
                .get_mut("LEAF")
                .unwrap()
                .text = "edited".into();
            let (saved, ids) = workspace.block_xml("n0", |_| true);
            assert_eq!(ids.len(), depth + 1);
            let reparsed =
                Workspace::parse(&format!("<xml>{saved}</xml>")).expect("saved workspace reparses");
            assert_eq!(reparsed.roots, workspace.roots);
            assert_eq!(reparsed.blocks, workspace.blocks);
            drop(workspace);
            drop(reparsed);
        });
    }

    #[test]
    fn binary_payload_with_a_cycle_is_repaired() {
        // Hand-build a two-block RWB1 payload where both blocks point at each other.
        let mut strings: Vec<String> = Vec::new();
        let mut intern = |value: &str| -> u32 {
            if let Some(index) = strings.iter().position(|s| s == value) {
                return index as u32;
            }
            strings.push(value.to_owned());
            (strings.len() - 1) as u32
        };
        let b0 = intern("b0");
        let b1 = intern("b1");
        let opcode0 = intern("event_whenflagclicked");
        let opcode1 = intern("motion_movesteps");

        let mut body = Vec::new();
        let mut u32le = |body: &mut Vec<u8>, value: u32| {
            body.extend_from_slice(&value.to_le_bytes());
        };
        // Variables, comments, roots.
        u32le(&mut body, 0);
        u32le(&mut body, 0);
        u32le(&mut body, 1);
        u32le(&mut body, b0);
        // Blocks.
        u32le(&mut body, 2);
        for (id, opcode, next) in [(b0, opcode0, b1), (b1, opcode1, b0)] {
            u32le(&mut body, id);
            u32le(&mut body, opcode);
            body.extend_from_slice(&0f32.to_le_bytes());
            body.extend_from_slice(&0f32.to_le_bytes());
            body.push(0b10); // has_next, not shadow, no mutation
            u32le(&mut body, next);
            body.extend_from_slice(&0u16.to_le_bytes()); // fields
            body.extend_from_slice(&0u16.to_le_bytes()); // inputs
        }

        let mut payload = Vec::new();
        payload.extend_from_slice(&0x5257_4231u32.to_le_bytes());
        payload.extend_from_slice(&(strings.len() as u32).to_le_bytes());
        for string in &strings {
            payload.extend_from_slice(&(string.len() as u32).to_le_bytes());
            payload.extend_from_slice(string.as_bytes());
        }
        payload.extend_from_slice(&body);

        let (workspace, report) =
            Workspace::from_binary_reported(&payload).expect("cycle payload decodes");
        assert_eq!(workspace.blocks.len(), 2);
        assert_eq!(report.cycles, 1, "the repair must survive on the report");
        assert!(
            report.notice().is_some(),
            "a repaired binary load must notify"
        );
        let mut seen = BTreeSet::new();
        let mut next = workspace.roots.first().cloned();
        while let Some(id) = next {
            assert!(seen.insert(id.clone()), "binary cycle survived");
            next = workspace
                .blocks
                .get(&id)
                .and_then(|block| block.next.clone());
        }
    }

    /// `depth` is the nesting of the innermost block. `n0` is depth 0 and contains `n1`.
    fn nested_input_chain(opcode: &str, input: &str, statement: bool, depth: usize) -> Workspace {
        let mut workspace = Workspace::default();
        workspace.roots.push("n0".into());
        for index in 0..=depth {
            let mut inputs = StringMap::new();
            if index < depth {
                inputs.insert(
                    input.to_owned(),
                    Input {
                        statement,
                        active: Some(format!("n{}", index + 1)),
                        shadow: None,
                    },
                );
            }
            workspace.blocks.insert(
                format!("n{index}"),
                Block {
                    opcode: opcode.to_owned(),
                    inputs,
                    ..Block::default()
                },
            );
        }
        workspace
    }

    #[test]
    fn deeply_nested_statement_and_value_inputs_are_kept() {
        for (opcode, input, statement) in [
            ("control_forever", "SUBSTACK", true),
            ("operator_add", "NUM1", false),
        ] {
            let mut workspace = nested_input_chain(opcode, input, statement, 600);
            let mut report = IngestReport::default();
            workspace.finish_ingest(&mut report);
            assert!(report.is_clean(), "{opcode} was repaired: {report:?}");
            assert_eq!(workspace.blocks.len(), 601, "{opcode}");
        }
    }

    #[test]
    fn a_next_chain_of_control_forever_does_not_count_as_nesting() {
        // 501 `control_forever` blocks joined by `next`, not `SUBSTACK`, stay at depth 0.
        let mut workspace = Workspace::default();
        workspace.roots.push("n0".into());
        for index in 0..=501 {
            workspace.blocks.insert(
                format!("n{index}"),
                Block {
                    opcode: "control_forever".into(),
                    next: (index < 501).then(|| format!("n{}", index + 1)),
                    ..Block::default()
                },
            );
        }
        let mut report = IngestReport::default();
        workspace.finish_ingest(&mut report);
        assert!(report.is_clean(), "{report:?}");
        assert_eq!(workspace.blocks.len(), 502);
    }

    /// One `RWB1` block. A field makes the record variable-length, so a skip that assumes a
    /// fixed size falls out of alignment with the next record.
    struct BinBlock {
        id: &'static str,
        opcode: &'static str,
        next: Option<&'static str>,
        field: Option<(&'static str, &'static str)>,
    }

    fn encode_blocks(blocks: &[BinBlock]) -> Vec<u8> {
        let mut strings: Vec<String> = Vec::new();
        let mut intern = |value: &str| -> u32 {
            if let Some(index) = strings.iter().position(|existing| existing == value) {
                return index as u32;
            }
            strings.push(value.to_owned());
            (strings.len() - 1) as u32
        };
        let mut u32le = |body: &mut Vec<u8>, value: u32| {
            body.extend_from_slice(&value.to_le_bytes());
        };
        let mut u16le = |body: &mut Vec<u8>, value: u16| {
            body.extend_from_slice(&value.to_le_bytes());
        };
        let mut body = Vec::new();
        u32le(&mut body, 0); // variables
        u32le(&mut body, 0); // comments
        u32le(&mut body, 1); // one root
        u32le(&mut body, intern(blocks[0].id));
        u32le(&mut body, blocks.len() as u32);
        for block in blocks {
            u32le(&mut body, intern(block.id));
            u32le(&mut body, intern(block.opcode));
            body.extend_from_slice(&0f32.to_le_bytes());
            body.extend_from_slice(&0f32.to_le_bytes());
            body.push(if block.next.is_some() { 0b10 } else { 0 });
            if let Some(next) = block.next {
                u32le(&mut body, intern(next));
            }
            if let Some((name, text)) = block.field {
                u16le(&mut body, 1);
                u32le(&mut body, intern(name));
                u32le(&mut body, intern(text));
                u32le(&mut body, u32::MAX);
                u32le(&mut body, u32::MAX);
            } else {
                u16le(&mut body, 0);
            }
            u16le(&mut body, 0); // inputs
        }
        let mut payload = Vec::new();
        payload.extend_from_slice(&0x5257_4231u32.to_le_bytes());
        payload.extend_from_slice(&(strings.len() as u32).to_le_bytes());
        for string in &strings {
            payload.extend_from_slice(&(string.len() as u32).to_le_bytes());
            payload.extend_from_slice(string.as_bytes());
        }
        payload.extend_from_slice(&body);
        payload
    }

    #[test]
    fn binary_records_are_all_read() {
        let payload = encode_blocks(&[
            BinBlock {
                id: "b0",
                opcode: "event_whenflagclicked",
                next: Some("b1"),
                field: Some(("LABEL", "kept")),
            },
            BinBlock {
                id: "b1",
                opcode: "motion_movesteps",
                next: Some("b2"),
                field: None,
            },
            BinBlock {
                id: "b2",
                opcode: "motion_movesteps",
                next: Some("b3"),
                field: Some(("STEPS", "10")),
            },
            BinBlock {
                id: "b3",
                opcode: "motion_turnright",
                next: None,
                field: Some(("DEGREES", "15")),
            },
        ]);
        let (workspace, report) = Workspace::decode_binary(&payload).expect("payload decodes");
        assert_eq!(workspace.blocks.len(), 4);
        assert_eq!(workspace.blocks["b0"].fields["LABEL"].text, "kept");
        assert_eq!(workspace.blocks["b2"].fields["STEPS"].text, "10");
        assert_eq!(workspace.blocks["b3"].fields["DEGREES"].text, "15");
        assert_eq!(workspace.blocks["b1"].next.as_deref(), Some("b2"));
        assert!(report.is_clean(), "{report:?}");

        // A short read of the same stream is a hard failure, not a silent prefix.
        assert!(
            Workspace::decode_binary(&payload[..payload.len() - 8]).is_none(),
            "an unreadable record must not be ignored"
        );
    }

    /// scratch-blocks attaches an empty `text` shadow to every `%s` argument of a
    /// `generateshadows` call when it builds the palette (`blocks_vertical/procedures.js:462-486`);
    /// the debugger's `log`/`warn`/`error`/timer blocks need that repair, and no other procedure
    /// call may be touched.
    #[test]
    fn restore_call_shadows_fills_addon_block_inputs_only() {
        let xml = r#"<xml>
            <block id="addon" type="procedures_call">
                <mutation generateshadows="true" proccode="{zwsp}{zwsp}log{zwsp}{zwsp} %s"
                    argumentids='["arg0"]' argumentdefaults='[""]' warp="false"/>
            </block>
            <block id="timer" type="procedures_call">
                <mutation generateshadows="true" proccode="{zwsp}{zwsp}start timer{zwsp}{zwsp} %s"
                    argumentids='["arg0"]' argumentdefaults='["timer1"]' warp="false"/>
            </block>
            <block id="custom" type="procedures_call">
                <mutation generateshadows="true" proccode="my block %s"
                    argumentids='["arg0"]' argumentdefaults='[""]' warp="false"/>
            </block>
            <block id="boolean" type="procedures_call">
                <mutation generateshadows="true" proccode="{zwsp}{zwsp}breakpoint{zwsp}{zwsp}"
                    argumentids='[]' argumentdefaults='[]' warp="false"/>
            </block>
        </xml>"#
            .replace("{zwsp}", "\u{200B}");
        let mut workspace = Workspace::parse(&xml).expect("valid workspace xml");
        assert!(
            workspace.blocks["addon"].inputs.is_empty(),
            "loading a project must not invent blocks; only the palette repairs its calls"
        );
        workspace.restore_call_shadows();
        // `.sa-pause`/breakpoint has no arguments, so nothing to attach.
        assert!(workspace.blocks["boolean"].inputs.is_empty());
        // The ordinary custom block is left alone: a project saved without the addon keeps its
        // exact shape.
        assert!(workspace.blocks["custom"].inputs.is_empty());
        for id in ["addon", "timer"] {
            let input = workspace.blocks[id]
                .inputs
                .get("arg0")
                .unwrap_or_else(|| panic!("{id} must gain a shadow input"));
            let shadow = input.shadow.as_ref().expect("shadow block id");
            let child = &workspace.blocks[shadow];
            assert!(child.shadow, "{id} shadow must be a shadow");
            assert_eq!(child.opcode, "text");
            assert!(input.active.is_none());
        }
        assert_eq!(
            workspace.blocks[&workspace.blocks["timer"].inputs["arg0"]
                .shadow
                .clone()
                .unwrap()]
                .fields["TEXT"]
                .text,
            "timer1",
            "argumentdefaults fill the shadow value"
        );
        assert_eq!(
            workspace.blocks[&workspace.blocks["addon"].inputs["arg0"]
                .shadow
                .clone()
                .unwrap()]
                .fields["TEXT"]
                .text,
            "",
            "an empty default is an empty shadow"
        );
        // Running it twice is idempotent.
        let mut again = workspace.clone();
        let before = again.blocks.len();
        again.restore_call_shadows();
        assert_eq!(again.blocks.len(), before);
    }
}
