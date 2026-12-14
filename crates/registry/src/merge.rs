//! The merge rule from #369: one record per key, the newest change wins per
//! record, removal markers are kept, and "owned here" never merges.
//!
//! Merging is a join over a total order, so it is independent of the order
//! exports arrive in and repeating one changes nothing. Records that are
//! facts about this device (a live `owned-here`, `pending` or `unfinished`
//! record) are left out of the join on both sides.

use crate::document::{Book, Record};
use crate::types::{Entry, State};

/// The total order the join uses: the stamp first, then the content, so two
/// different records with one stamp (which a correct stamper never makes)
/// still merge the same way in any order.
fn rank(r: &Record) -> (&crate::types::Stamp, bool, State) {
    (&r.changed, r.removed, r.state)
}

/// What an incoming record becomes here, or `None` if it is ignored.
fn admit(r: &Record) -> Option<Record> {
    if r.is_live() && matches!(r.state, State::Pending | State::Unfinished) {
        return None;
    }
    let state = if r.is_live() && r.state == State::OwnedHere {
        State::Known
    } else {
        r.state
    };
    Some(Record {
        state,
        changed: r.changed.clone(),
        removed: r.removed,
        setup_public_key: None,
    })
}

/// Merges `incoming` into `book` and returns the entries that changed.
/// Raises the clock to every counter `incoming` holds, used or not.
pub(crate) fn merge(book: &mut Book, incoming: &Book) -> Vec<Entry> {
    let mut changed = Vec::new();
    for (key, theirs) in &incoming.records {
        book.clock = book.clock.max(theirs.changed.counter);
        let Some(theirs) = admit(theirs) else {
            continue;
        };
        let wins = match book.records.get(key) {
            None => true,
            Some(ours) if ours.is_live() && ours.state.is_per_device() => false,
            Some(ours) => rank(&theirs) > rank(ours),
        };
        if wins {
            changed.push(theirs.entry(key));
            book.records.insert(key.clone(), theirs);
        }
    }
    changed
}
