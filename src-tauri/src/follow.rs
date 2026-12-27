//! Follow/tail mode (F19): watch a growing CSV inside CEESVEE. Follow
//! documents are READ-ONLY; a per-document watcher thread polls the file
//! for appended bytes, feeds them through an incremental quote-aware
//! record splitter (a partial trailing record — including an open quoted
//! field — stays hidden until it completes), and appends complete rows to
//! the document. Truncation, replacement, and rotation are detected (the
//! file shrank or its identity changed) and reported instead of silently
//! mixing old and new content; watchers stop and release their handles
//! when the tab closes.

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;

use crate::error::{AppError, AppResult};

/// Poll interval for appended bytes.
const POLL_MS: u64 = 500;
/// Appended bytes are read in chunks of this size.
const READ_CHUNK: usize = 256 * 1024;
/// Event channel for appended rows.
pub const FOLLOW_UPDATE_EVENT: &str = "follow-update";
/// Event channel for truncation/rotation/width/encoding alerts.
pub const FOLLOW_ALERT_EVENT: &str = "follow-alert";

/// Payload for `follow-update`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowUpdate {
    pub doc_id: u64,
    pub new_rows: usize,
    pub total_rows: usize,
    pub revision: u64,
}

/// Why the watcher raised an alert (and paused itself).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FollowAlertKind {
    /// The file shrank or was replaced — old and new content are never
    /// combined silently.
    TruncatedOrRotated,
    /// An appended record is wider than the document.
    WidthChanged,
    /// Appended bytes are not valid UTF-8 under the opened encoding.
    EncodingChanged,
    /// The file disappeared.
    Missing,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowAlert {
    pub doc_id: u64,
    pub kind: FollowAlertKind,
}

/// Incremental, quote-aware record splitter (RFC 4180 subset: the given
/// delimiter, `"` quoting with doubling). Bytes may arrive in arbitrary
/// chunks; an incomplete trailing record — including an open quoted field —
/// is carried until it completes.
pub struct IncrementalCsv {
    carry: Vec<u8>,
    in_quotes: bool,
    in_plain_field: bool,
    decoder: encoding_rs::Decoder,
}

impl IncrementalCsv {
    fn new(encoding: &'static encoding_rs::Encoding) -> Self {
        Self {
            carry: Vec::new(),
            in_quotes: false,
            in_plain_field: false,
            decoder: encoding.new_decoder_with_bom_removal(),
        }
    }

    /// Keep the decoder across polls. A multibyte sequence can straddle
    /// any chunk boundary, including the end of the opening snapshot.
    fn decode(&mut self, bytes: &[u8]) -> AppResult<(String, bool)> {
        let capacity = self
            .decoder
            .max_utf8_buffer_length(bytes.len())
            .ok_or_else(|| AppError::invalid("follow input is too large"))?;
        let mut text = String::with_capacity(capacity);
        let (result, _, errors) = self.decoder.decode_to_string(bytes, &mut text, false);
        if result != encoding_rs::CoderResult::InputEmpty {
            return Err(AppError::invalid("could not decode the full follow input"));
        }
        Ok((text, errors))
    }

    fn record_end(&mut self, byte: u8, delimiter: u8) -> bool {
        if byte == b'"' && !self.in_plain_field {
            // Doubled quotes flip out and back in, even across chunks.
            self.in_quotes = !self.in_quotes;
        } else if !self.in_quotes {
            self.in_plain_field = byte != delimiter && !matches!(byte, b'\n' | b'\r');
            return byte == b'\n';
        }
        false
    }

    /// How many carried bytes are waiting for their record to complete.
    #[cfg(test)]
    pub fn pending_bytes(&self) -> usize {
        self.carry.len()
    }

    /// Split decoded UTF-8 bytes into complete record lines.
    fn feed(&mut self, bytes: &[u8], delimiter: u8) -> Vec<Vec<u8>> {
        let mut lines = Vec::new();
        for &b in bytes {
            if self.record_end(b, delimiter) {
                // A record terminator OUTSIDE quotes completes the carry.
                let mut line = std::mem::take(&mut self.carry);
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                if !line.is_empty() {
                    lines.push(line);
                }
                continue;
            }
            self.carry.push(b);
        }
        lines
    }
}

/// Split one complete record line into fields (quote-aware, "" unescapes).
fn split_record(line: &[u8], delimiter: u8) -> Vec<String> {
    let mut fields: Vec<String> = Vec::new();
    let mut field: Vec<u8> = Vec::new();
    let mut in_quotes = false;
    let mut i = 0;
    while i < line.len() {
        let b = line[i];
        if in_quotes {
            if b == b'"' {
                if line.get(i + 1) == Some(&b'"') {
                    field.push(b'"');
                    i += 2;
                    continue;
                }
                in_quotes = false;
            } else {
                field.push(b);
            }
        } else if b == b'"' && field.is_empty() {
            in_quotes = true;
        } else if b == delimiter {
            fields.push(String::from_utf8_lossy(&field).into_owned());
            field.clear();
        } else {
            field.push(b);
        }
        i += 1;
    }
    fields.push(String::from_utf8_lossy(&field).into_owned());
    fields
}

/// Control block for one running watcher.
pub struct FollowControl {
    pub paused: Arc<AtomicBool>,
    pub stop: Arc<AtomicBool>,
    opening: Option<std::fs::Metadata>,
}

/// Watchers per followed document, managed by Tauri.
#[derive(Default)]
pub struct FollowRegistry(Mutex<HashMap<u64, FollowControl>>);

impl FollowRegistry {
    pub fn insert(&self, doc_id: u64, control: FollowControl) {
        if let Ok(mut map) = self.0.lock() {
            map.insert(doc_id, control);
        }
    }

    pub fn set_paused(&self, doc_id: u64, paused: bool) -> bool {
        self.0
            .lock()
            .ok()
            .and_then(|map| {
                map.get(&doc_id)
                    .map(|c| c.paused.store(paused, Ordering::Relaxed))
            })
            .is_some()
    }

    /// Signal the watcher to stop and forget it. Idempotent.
    pub fn stop(&self, doc_id: u64) {
        if let Ok(mut map) = self.0.lock() {
            if let Some(control) = map.remove(&doc_id) {
                control.stop.store(true, Ordering::Relaxed);
            }
        }
    }

    /// Called under the document write lock, excluding any final watcher append.
    pub fn finish(&self, doc: &mut crate::document::Document) -> AppResult<bool> {
        let mut map = self
            .0
            .lock()
            .map_err(|_| AppError::Other("internal follow lock error".into()))?;
        let Some(control) = map.remove(&doc.id) else {
            return Ok(false);
        };
        drop(map);
        control.stop.store(true, Ordering::Relaxed);
        finish_snapshot(doc, control.opening.as_ref());
        Ok(true)
    }
}

/// A paused, rotated or still-growing file can contain bytes that the grid
/// has never seen. Keep the snapshot editable without overwriting its source.
fn finish_snapshot(doc: &mut crate::document::Document, opening: Option<&std::fs::Metadata>) {
    let unchanged = opening.is_some_and(|before| {
        doc.path
            .as_ref()
            .and_then(|path| path.metadata().ok())
            .is_some_and(|after| {
                FileIdentity::of(before) == FileIdentity::of(&after)
                    && before.len() == after.len()
                    && before
                        .modified()
                        .is_ok_and(|time| Some(time) == after.modified().ok())
            })
    });
    if !unchanged {
        if let Some(path) = doc.path.take() {
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            doc.set_display_name(format!("Snapshot - {name}"));
        }
        doc.set_fingerprint(None);
    }
    doc.set_follow_range(None);
    doc.set_follow(false);
    doc.set_revision(doc.revision() + 1);
}

/// Identity of the followed file, captured when the watch starts. A rotation
/// that replaces the file can leave the new size EQUAL OR LARGER than the
/// old offset, so size alone cannot detect it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileIdentity {
    /// Unix: the inode number — changes whenever the path points at a new
    /// file.
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    dev: u64,
    /// Windows has no inode in std; the creation time changes when the path
    /// is replaced (best-effort: some filesystems don't report it, and NTFS
    /// "tunneling" can briefly preserve it — the size-shrink check still
    /// backstops those cases).
    created: Option<std::time::SystemTime>,
}

impl FileIdentity {
    pub fn of(metadata: &std::fs::Metadata) -> FileIdentity {
        FileIdentity {
            #[cfg(unix)]
            ino: std::os::unix::fs::MetadataExt::ino(metadata),
            #[cfg(unix)]
            dev: std::os::unix::fs::MetadataExt::dev(metadata),
            created: metadata.created().ok(),
        }
    }
}

pub struct FollowStart {
    pub parsed: crate::parse::ParsedFile,
    pub fingerprint: Option<crate::dto::FileFingerprint>,
    pub identity: FileIdentity,
    pub offset: u64,
    pub parser: IncrementalCsv,
    pub opening: Option<std::fs::Metadata>,
}

/// Read from one file handle up to the size we observed. Reading through
/// concurrent appends and then polling from the earlier size repeats rows.
pub fn open_snapshot(path: &std::path::Path) -> AppResult<FollowStart> {
    let file = crate::util::regular_file(path)?;
    let metadata = file.metadata()?;
    let mut bytes = Vec::new();
    file.take(metadata.len()).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != metadata.len() {
        return Err(AppError::invalid(
            "the file changed while starting follow mode",
        ));
    }
    let (encoding, had_bom) = crate::encoding::detect_sample(&bytes, false);
    // A decoder can buffer the first byte of the *next* record even when
    // the decoded text ends in a newline. Check the encoded boundary too.
    let at_boundary = if encoding == encoding_rs::UTF_16LE {
        bytes.ends_with(b"\n\0") && bytes.len().is_multiple_of(2)
    } else if encoding == encoding_rs::UTF_16BE {
        bytes.ends_with(b"\0\n") && bytes.len().is_multiple_of(2)
    } else {
        bytes.ends_with(b"\n")
    };
    let mut parser = IncrementalCsv::new(encoding);
    let (text, errors) = parser.decode(&bytes)?;
    drop(bytes);
    let delimiter = crate::delimiter::detect(&text);
    let mut complete = 0;
    for (i, byte) in text.bytes().enumerate() {
        if parser.record_end(byte, delimiter) {
            complete = i + 1;
        }
    }
    parser.carry.extend_from_slice(&text.as_bytes()[complete..]);
    let parsed = crate::parse::parse_decoded(
        &text[..complete],
        encoding,
        had_bom,
        errors,
        Some(delimiter),
    )?;
    Ok(FollowStart {
        parsed,
        fingerprint: crate::util::metadata_fingerprint(&metadata),
        identity: FileIdentity::of(&metadata),
        offset: metadata.len(),
        opening: (at_boundary && !errors && parser.carry.is_empty()).then_some(metadata),
        parser,
    })
}

/// Everything the watcher thread needs (no Tauri types, so it is testable).
pub struct WatcherConfig {
    pub doc_id: u64,
    pub path: PathBuf,
    /// Byte offset the initial full parse consumed up to (the file length
    /// at open).
    pub start_offset: u64,
    pub delimiter: u8,
    pub n_cols: usize,
    /// Identity at open; a mismatch on any poll means the file was replaced.
    pub identity: FileIdentity,
}

/// One poll step: check the file and drain any complete appended records.
/// Returns rows to append, or an alert. Pure with respect to documents —
/// the caller owns applying rows and emitting events.
pub fn poll_step(
    config: &WatcherConfig,
    offset: &mut u64,
    parser: &mut IncrementalCsv,
) -> AppResult<Result<Vec<Vec<String>>, FollowAlertKind>> {
    let mut file = match crate::util::regular_file(&config.path) {
        Ok(file) => file,
        Err(_) => return Ok(Err(FollowAlertKind::Missing)),
    };
    let metadata = file.metadata()?;
    if FileIdentity::of(&metadata) != config.identity {
        // The path points at a DIFFERENT file now (rotation/replacement) —
        // even if its size grew past our offset. Never silently mix content.
        return Ok(Err(FollowAlertKind::TruncatedOrRotated));
    }
    let len = metadata.len();
    if len < *offset {
        // The file shrank: truncation, replacement, or rotation. Never
        // silently combine old and new content.
        return Ok(Err(FollowAlertKind::TruncatedOrRotated));
    }
    if len == *offset {
        return Ok(Ok(Vec::new()));
    }

    file.seek(SeekFrom::Start(*offset))?;
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut buf = vec![0u8; READ_CHUNK];
    let mut remaining = len - *offset;
    while remaining > 0 {
        let want = remaining.min(READ_CHUNK as u64) as usize;
        let n = file.read(&mut buf[..want])?;
        if n == 0 {
            return Ok(Err(FollowAlertKind::TruncatedOrRotated));
        }
        let (text, errors) = parser.decode(&buf[..n])?;
        if errors || text.contains('\0') {
            return Ok(Err(FollowAlertKind::EncodingChanged));
        }
        for line in parser.feed(text.as_bytes(), config.delimiter) {
            let record = split_record(&line, config.delimiter);
            if record.len() > config.n_cols {
                return Ok(Err(FollowAlertKind::WidthChanged));
            }
            rows.push(record);
        }
        *offset += n as u64;
        remaining -= n as u64;
    }
    Ok(Ok(rows))
}

/// Spawn the watcher thread for one followed document.
#[allow(clippy::too_many_arguments)]
pub fn spawn_watcher(
    app: tauri::AppHandle,
    registry_handle: crate::state::SharedDocument,
    config: WatcherConfig,
    mut parser: IncrementalCsv,
    opening: Option<std::fs::Metadata>,
) -> FollowControl {
    use tauri::Emitter;
    let paused = Arc::new(AtomicBool::new(false));
    let stop = Arc::new(AtomicBool::new(false));
    let control = FollowControl {
        paused: Arc::clone(&paused),
        stop: Arc::clone(&stop),
        opening,
    };

    std::thread::spawn(move || {
        let mut offset = config.start_offset;
        let mut alerted = false;
        while !stop.load(Ordering::Relaxed) {
            std::thread::sleep(std::time::Duration::from_millis(POLL_MS));
            if stop.load(Ordering::Relaxed) {
                break;
            }
            if paused.load(Ordering::Relaxed) || alerted {
                // Paused: view updates stop, but the FILE keeps its bytes —
                // nothing is lost; polling resumes from the same offset.
                continue;
            }
            match poll_step(&config, &mut offset, &mut parser) {
                Ok(Ok(rows)) if rows.is_empty() => {}
                Ok(Ok(rows)) => {
                    let update = {
                        let Ok(mut doc) = registry_handle.write() else {
                            break;
                        };
                        if stop.load(Ordering::Relaxed) {
                            break;
                        }
                        let new_rows = rows.len();
                        doc.append_follow_rows(rows);
                        FollowUpdate {
                            doc_id: config.doc_id,
                            new_rows,
                            total_rows: doc.n_rows(),
                            revision: doc.revision(),
                        }
                    };
                    let _ = app.emit(FOLLOW_UPDATE_EVENT, &update);
                }
                Ok(Err(kind)) => {
                    alerted = true;
                    let _ = app.emit(
                        FOLLOW_ALERT_EVENT,
                        &FollowAlert {
                            doc_id: config.doc_id,
                            kind,
                        },
                    );
                }
                Err(_) => {
                    alerted = true;
                    let _ = app.emit(
                        FOLLOW_ALERT_EVENT,
                        &FollowAlert {
                            doc_id: config.doc_id,
                            kind: FollowAlertKind::Missing,
                        },
                    );
                }
            }
        }
    });

    control
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Test shorthand: feed bytes and split the finished lines into fields.
    fn feed_records(p: &mut IncrementalCsv, bytes: &[u8]) -> Vec<Vec<String>> {
        p.feed(bytes, b',')
            .into_iter()
            .map(|line| split_record(&line, b','))
            .collect()
    }

    fn identity_of(path: &std::path::Path) -> FileIdentity {
        FileIdentity::of(&std::fs::metadata(path).unwrap())
    }

    #[test]
    fn following_a_non_regular_source_fails_before_reading() {
        let dir = tempfile::tempdir().unwrap();
        assert!(matches!(
            open_snapshot(dir.path()),
            Err(AppError::InvalidArg(_))
        ));
        #[cfg(unix)]
        assert!(open_snapshot(std::path::Path::new("/dev/null")).is_err());
    }

    #[test]
    fn stopping_follow_does_not_offer_an_incomplete_snapshot_for_in_place_save() {
        use std::io::Write;
        for (initial, appended, attached) in [
            ("id,name\n1,Ada\n", "", true),
            ("id,name\n1,Ada\n2,partial", "", false),
            ("id,name\n1,Ada\n2,\"open\n", "", false),
            ("id,name\n1,Ada\n", "2,unseen\n", false),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("tail.csv");
            std::fs::write(&path, initial).unwrap();
            let start = open_snapshot(&path).unwrap();
            let mut doc =
                crate::document::Document::from_parsed(7, Some(path.clone()), start.parsed, true);
            doc.set_fingerprint(start.fingerprint);
            doc.set_follow(true);
            let registry = FollowRegistry::default();
            let stop = Arc::new(AtomicBool::new(false));
            registry.insert(
                7,
                FollowControl {
                    paused: Arc::new(AtomicBool::new(true)),
                    stop: stop.clone(),
                    opening: start.opening,
                },
            );
            if !appended.is_empty() {
                std::fs::OpenOptions::new()
                    .append(true)
                    .open(&path)
                    .unwrap()
                    .write_all(appended.as_bytes())
                    .unwrap();
            }
            assert!(registry.finish(&mut doc).unwrap());
            assert!(stop.load(Ordering::Relaxed));
            assert!(!doc.meta().follow);
            assert_eq!(doc.path.is_some(), attached);
            assert_eq!(doc.fingerprint().is_some(), attached);
            assert!(doc.meta().file_name.contains("tail.csv"));
            assert_eq!(doc.rows(), &[vec!["1", "Ada"]]);
            assert!(!registry.finish(&mut doc).unwrap());
            doc.set_cell(0, 1, "Changed".into()).unwrap();
            assert_eq!(
                std::fs::read_to_string(&path).unwrap(),
                format!("{initial}{appended}")
            );
        }
    }

    #[test]
    fn incremental_parser_holds_partial_records_until_complete() {
        let mut p = IncrementalCsv::new(encoding_rs::UTF_8);
        // A record arriving in three fragments.
        assert!(p.feed(b"1,al", b',').is_empty());
        assert!(p.feed(b"pha", b',').is_empty());
        let records = feed_records(&mut p, b"\n2,beta\n3,");
        assert_eq!(records, vec![vec!["1", "alpha"], vec!["2", "beta"]]);
        assert!(p.pending_bytes() > 0, "the partial third record is carried");
        let records = feed_records(&mut p, b"gamma\n");
        assert_eq!(records, vec![vec!["3", "gamma"]]);
    }

    #[test]
    fn open_quoted_fields_stay_hidden_until_closed() {
        let mut p = IncrementalCsv::new(encoding_rs::UTF_8);
        // A newline INSIDE an open quote does not complete the record.
        assert!(p.feed(b"1,\"multi\nline", b',').is_empty());
        let records = feed_records(&mut p, b" still\"\n");
        assert_eq!(records.len(), 1);
        assert_eq!(records[0][1], "multi\nline still");
    }

    #[test]
    fn quotes_inside_unquoted_cells_are_literal_and_do_not_swallow_rows() {
        let mut parser = IncrementalCsv::new(encoding_rs::UTF_8);
        let rows = feed_records(&mut parser, b"1,12\" pipe\n2,other\n");
        assert_eq!(rows, vec![vec!["1", "12\" pipe"], vec!["2", "other"]]);
    }

    #[test]
    fn quotes_unescape_and_crlf_is_handled() {
        let mut p = IncrementalCsv::new(encoding_rs::UTF_8);
        let records = feed_records(&mut p, b"a,\"he said \"\"hi\"\"\"\r\nb,2\r\n");
        assert_eq!(records[0][1], "he said \"hi\"");
        assert_eq!(records[1], vec!["b", "2"]);
    }

    #[test]
    fn follow_resumes_partial_quoted_text_and_split_codepoints_at_open() {
        use std::io::Write;
        for encoding in [
            encoding_rs::UTF_8,
            encoding_rs::UTF_16LE,
            encoding_rs::UTF_16BE,
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("tail.csv");
            let mut bytes = crate::encoding::bom_for(encoding).to_vec();
            let encode = |s| crate::encoding::encode_checked(s, encoding).0;
            bytes.extend(encode("id;note\r\n1;ok\r\n2;\"multi\r\ncaf"));
            let mut tail = encode("é\"\r\n3;after\r\n");
            bytes.push(tail.remove(0));
            std::fs::write(&path, &bytes).unwrap();
            let mut start = open_snapshot(&path).unwrap();
            assert_eq!(
                start.parsed.records,
                vec![vec!["id", "note"], vec!["1", "ok"]]
            );
            assert!(!start.parsed.import.had_decode_errors);
            let config = WatcherConfig {
                doc_id: 1,
                path: path.clone(),
                start_offset: start.offset,
                delimiter: start.parsed.delimiter,
                n_cols: start.parsed.n_cols,
                identity: start.identity,
            };
            let mut offset = start.offset;
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap();
            file.write_all(&tail).unwrap();
            let rows = poll_step(&config, &mut offset, &mut start.parser)
                .unwrap()
                .unwrap();
            assert_eq!(rows, vec![vec!["2", "multi\r\ncafé"], vec!["3", "after"]]);
            assert!(poll_step(&config, &mut offset, &mut start.parser)
                .unwrap()
                .unwrap()
                .is_empty());
        }
    }

    #[test]
    fn appended_windows_1252_cells_keep_their_accents() {
        let mut parser = IncrementalCsv::new(encoding_rs::WINDOWS_1252);
        let (text, errors) = parser.decode(b"1,caf\xE9\n").unwrap();
        assert!(!errors);
        assert_eq!(
            feed_records(&mut parser, text.as_bytes()),
            vec![vec!["1", "café"]]
        );
    }

    #[test]
    fn poll_step_reads_only_appended_bytes_and_detects_truncation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.csv");
        std::fs::write(&path, "id,msg\n1,start\n").unwrap();
        let start = std::fs::metadata(&path).unwrap().len();
        let config = WatcherConfig {
            doc_id: 1,
            path: path.clone(),
            start_offset: start,
            delimiter: b',',
            n_cols: 2,
            identity: identity_of(&path),
        };
        let mut offset = start;
        let mut parser = IncrementalCsv::new(encoding_rs::UTF_8);

        // Nothing appended yet.
        assert!(poll_step(&config, &mut offset, &mut parser)
            .unwrap()
            .unwrap()
            .is_empty());

        // Append one complete and one partial record.
        {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap();
            write!(f, "2,appended\n3,par").unwrap();
        }
        let rows = poll_step(&config, &mut offset, &mut parser)
            .unwrap()
            .unwrap();
        assert_eq!(rows, vec![vec!["2", "appended"]]);

        // Completing the record surfaces it.
        {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap();
            writeln!(f, "tial").unwrap();
        }
        let rows = poll_step(&config, &mut offset, &mut parser)
            .unwrap()
            .unwrap();
        assert_eq!(rows, vec![vec!["3", "partial"]]);

        // Truncation is an alert, never a silent merge.
        std::fs::write(&path, "fresh\n").unwrap();
        let alert = poll_step(&config, &mut offset, &mut parser).unwrap();
        assert_eq!(alert.unwrap_err(), FollowAlertKind::TruncatedOrRotated);
    }

    #[test]
    fn wider_records_and_missing_files_raise_alerts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.csv");
        std::fs::write(&path, "a,b\n").unwrap();
        let start = std::fs::metadata(&path).unwrap().len();
        let config = WatcherConfig {
            doc_id: 1,
            path: path.clone(),
            start_offset: start,
            delimiter: b',',
            n_cols: 2,
            identity: identity_of(&path),
        };
        let mut offset = start;
        let mut parser = IncrementalCsv::new(encoding_rs::UTF_8);
        {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap();
            writeln!(f, "1,2,3").unwrap();
        }
        let alert = poll_step(&config, &mut offset, &mut parser).unwrap();
        assert_eq!(alert.unwrap_err(), FollowAlertKind::WidthChanged);

        std::fs::remove_file(&path).unwrap();
        let mut offset2 = 0;
        let alert = poll_step(&config, &mut offset2, &mut parser).unwrap();
        assert_eq!(alert.unwrap_err(), FollowAlertKind::Missing);
        std::fs::create_dir(&path).unwrap();
        let alert = poll_step(&config, &mut offset2, &mut parser).unwrap();
        assert_eq!(alert.unwrap_err(), FollowAlertKind::Missing);
    }

    #[test]
    fn invalid_utf8_records_raise_encoding_alerts_without_nul() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.csv");
        std::fs::write(&path, "a,b\n").unwrap();
        let start = std::fs::metadata(&path).unwrap().len();
        let config = WatcherConfig {
            doc_id: 1,
            path: path.clone(),
            start_offset: start,
            delimiter: b',',
            n_cols: 2,
            identity: identity_of(&path),
        };
        let mut offset = start;
        let mut parser = IncrementalCsv::new(encoding_rs::UTF_8);
        {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap();
            // 0xFF is invalid UTF-8 but contains no NUL byte.
            f.write_all(b"1,\xFFbad\n").unwrap();
        }
        let alert = poll_step(&config, &mut offset, &mut parser).unwrap();
        assert_eq!(alert.unwrap_err(), FollowAlertKind::EncodingChanged);
    }

    // NTFS creation-time "tunneling" can preserve the created stamp when a
    // same-named file is recreated quickly, so the identity check is
    // best-effort on Windows (backstopped by the size check); the inode
    // comparison is exact — assert it where it exists.
    #[cfg(unix)]
    #[test]
    fn rotation_with_equal_or_larger_size_is_detected_by_identity() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.csv");
        std::fs::write(&path, "a,b\n1,2\n").unwrap();
        let start = std::fs::metadata(&path).unwrap().len();
        let config = WatcherConfig {
            doc_id: 1,
            path: path.clone(),
            start_offset: start,
            delimiter: b',',
            n_cols: 2,
            identity: identity_of(&path),
        };
        let mut offset = start;
        let mut parser = IncrementalCsv::new(encoding_rs::UTF_8);

        // Rotate the way logrotate does: write the NEW file (already LARGER
        // than the old offset — the size check alone would read through it)
        // and RENAME it over the watched path. The new inode is allocated
        // while the old file still exists, so it can never be recycled into
        // the same number (remove-then-create can, on ext4/overlayfs).
        let staged = dir.path().join("log.csv.new");
        std::fs::write(&staged, "a,b\nfresh,rows\nfresh,rows\nfresh,rows\n").unwrap();
        std::fs::rename(&staged, &path).unwrap();
        assert!(std::fs::metadata(&path).unwrap().len() >= start);

        let alert = poll_step(&config, &mut offset, &mut parser).unwrap();
        assert_eq!(alert.unwrap_err(), FollowAlertKind::TruncatedOrRotated);
    }
}
