//! List records for the extended flat ABI (ADR-0007).
//!
//! ```text
//! [u32 count][u32 offsets; count + 1][payload]
//! ```
//!
//! Offsets are relative to the payload, non-decreasing, `offsets[0] = 0` and
//! `offsets[count] = payload.len()`. An empty list is `count = 0`, one offset (`0`) and an
//! empty payload. Fixed-size lists may skip the offset table (`[u32 count][elements…]`) when
//! the schema says so.
//!
//! Decoding never trusts the record: the offset table is bounded by the record length before
//! anything is allocated, and every offset is checked against the payload. A malformed record
//! is `Err(())` → `BAD_ARG` at the export, never a panic or an over-allocation.

/// Builds a list record element by element.
pub(crate) struct ListWriter {
    offsets: Vec<u32>,
    payload: Vec<u8>,
}

impl ListWriter {
    pub(crate) fn new() -> Self {
        Self {
            offsets: vec![0],
            payload: Vec::new(),
        }
    }

    /// Append one element.
    pub(crate) fn push(&mut self, element: &[u8]) {
        // The arena caps records well below u32::MAX (ADR-0007); saturate rather than wrap so
        // a hostile host can never make an offset alias an earlier element.
        let end = self.payload.len().saturating_add(element.len());
        self.payload.extend_from_slice(element);
        self.offsets.push(u32::try_from(end).unwrap_or(u32::MAX));
    }

    /// Number of elements pushed so far.
    pub(crate) fn len(&self) -> usize {
        self.offsets.len() - 1
    }

    /// Serialize to the wire record.
    pub(crate) fn finish(self) -> Vec<u8> {
        let count = u32::try_from(self.len()).unwrap_or(u32::MAX);
        let mut out = Vec::with_capacity(4 + self.offsets.len() * 4 + self.payload.len());
        out.extend_from_slice(&count.to_le_bytes());
        for offset in &self.offsets {
            out.extend_from_slice(&offset.to_le_bytes());
        }
        out.extend_from_slice(&self.payload);
        out
    }
}

/// Decode a list record into its elements (borrowed from `record`).
pub(crate) fn list_elements(record: &[u8]) -> Result<Vec<&[u8]>, ()> {
    let count_word = record.get(0..4).ok_or(())?;
    let count = u32::from_le_bytes(count_word.try_into().map_err(|_| ())?) as usize;

    // Bound the count by the record before allocating anything: a hostile count must not
    // turn into a huge `Vec::with_capacity`.
    let table_len = count
        .checked_add(1)
        .and_then(|n| n.checked_mul(4))
        .ok_or(())?;
    let payload_start = 4usize.checked_add(table_len).ok_or(())?;
    if payload_start > record.len() {
        return Err(());
    }
    let payload = &record[payload_start..];

    let mut offsets = Vec::with_capacity(count + 1);
    for i in 0..=count {
        let at = 4 + i * 4;
        let word = record.get(at..at + 4).ok_or(())?;
        offsets.push(u32::from_le_bytes(word.try_into().map_err(|_| ())?) as usize);
    }
    if offsets.first() != Some(&0) || offsets.last() != Some(&payload.len()) {
        return Err(());
    }
    if offsets.windows(2).any(|pair| pair[0] > pair[1]) {
        return Err(());
    }
    Ok((0..count)
        .map(|i| &payload[offsets[i]..offsets[i + 1]])
        .collect())
}

/// Read one little-endian `u32` at `*at`, advancing it.
pub(crate) fn take_u32(record: &[u8], at: &mut usize) -> Result<u32, ()> {
    let end = at.checked_add(4).ok_or(())?;
    let word = record.get(*at..end).ok_or(())?;
    *at = end;
    Ok(u32::from_le_bytes(word.try_into().map_err(|_| ())?))
}

/// Read `len` bytes at `*at`, advancing it.
pub(crate) fn take_bytes<'a>(record: &'a [u8], at: &mut usize, len: u32) -> Result<&'a [u8], ()> {
    let len = len as usize;
    let end = at.checked_add(len).ok_or(())?;
    let out = record.get(*at..end).ok_or(())?;
    *at = end;
    Ok(out)
}

/// Read one little-endian `f64` at `*at`, advancing it.
#[allow(dead_code)] // reserved for the query filter record (blocked on the key-type decision)
pub(crate) fn take_f64(record: &[u8], at: &mut usize) -> Result<f64, ()> {
    let end = at.checked_add(8).ok_or(())?;
    let bytes = record.get(*at..end).ok_or(())?;
    *at = end;
    Ok(f64::from_le_bytes(bytes.try_into().map_err(|_| ())?))
}

/// Parse `[u32 byte_len][UTF-8 bytes]…` tag records. A truncated record or invalid UTF-8
/// is `Err(())`; an empty buffer is an empty list.
pub(crate) fn parse_tags(bytes: &[u8]) -> Result<Vec<String>, ()> {
    let mut tags = Vec::new();
    let mut at = 0usize;
    while at < bytes.len() {
        let len = take_u32(bytes, &mut at)?;
        let tag = take_bytes(bytes, &mut at, len)?;
        tags.push(std::str::from_utf8(tag).map_err(|_| ())?.to_string());
    }
    Ok(tags)
}

/// A list record of UTF-8 key strings.
pub(crate) fn key_list(elements: &[String]) -> Vec<u8> {
    let mut writer = ListWriter::new();
    for element in elements {
        writer.push(element.as_bytes());
    }
    writer.finish()
}

#[cfg(test)]
mod tests {
    use super::{list_elements, take_bytes, take_u32, ListWriter};

    #[test]
    fn cursor_helpers_reject_overruns() {
        let record = [1u8, 0, 0, 0, 0xff];
        let mut at = 0;
        assert_eq!(take_u32(&record, &mut at), Ok(1));
        assert_eq!(take_bytes(&record, &mut at, 1), Ok(&[0xff][..]));
        assert_eq!(take_bytes(&record, &mut at, 1), Err(()));
        let mut at = 0;
        assert_eq!(take_u32(&record[..3], &mut at), Err(()));
    }

    #[test]
    fn empty_list_round_trips() {
        let record = ListWriter::new().finish();
        assert_eq!(record, [0, 0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(list_elements(&record).unwrap(), Vec::<&[u8]>::new());
    }

    #[test]
    fn elements_round_trip_in_order() {
        let mut writer = ListWriter::new();
        writer.push(b"alpha");
        writer.push(b"");
        writer.push(b"beta");
        let record = writer.finish();

        assert_eq!(&record[0..4], &3u32.to_le_bytes());
        let elements = list_elements(&record).unwrap();
        assert_eq!(elements, vec![&b"alpha"[..], &b""[..], &b"beta"[..]]);
    }

    #[test]
    fn truncated_table_is_rejected() {
        let mut record = Vec::new();
        record.extend_from_slice(&2u32.to_le_bytes());
        record.extend_from_slice(&0u32.to_le_bytes()); // only one offset
        assert_eq!(list_elements(&record), Err(()));
    }

    #[test]
    fn hostile_count_is_rejected_without_allocating() {
        let mut record = Vec::new();
        record.extend_from_slice(&u32::MAX.to_le_bytes());
        assert_eq!(list_elements(&record), Err(()));
    }

    #[test]
    fn non_monotonic_offsets_are_rejected() {
        let mut record = Vec::new();
        record.extend_from_slice(&1u32.to_le_bytes());
        record.extend_from_slice(&2u32.to_le_bytes()); // first offset must be 0
        record.extend_from_slice(&2u32.to_le_bytes());
        record.extend_from_slice(b"hi");
        assert_eq!(list_elements(&record), Err(()));
    }

    #[test]
    fn last_offset_must_end_the_payload() {
        let mut record = Vec::new();
        record.extend_from_slice(&1u32.to_le_bytes());
        record.extend_from_slice(&0u32.to_le_bytes());
        record.extend_from_slice(&1u32.to_le_bytes()); // payload is 2 bytes
        record.extend_from_slice(b"hi");
        assert_eq!(list_elements(&record), Err(()));
    }
}
