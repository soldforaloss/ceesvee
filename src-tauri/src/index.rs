//! F10: streaming record index for huge files opened in read-only mode.
//!
//! Instead of materialising every cell as a `String`, an indexed document
//! keeps only a table of record-start byte offsets (8 bytes per row) plus a
//! file handle. The source is scanned once in fixed-size chunks with a
//! quote-state-aware state machine (RFC 4180: `""` escapes inside quoted
//! fields, quotes only open a quoted field at field start), so embedded
//! newlines can never corrupt offsets. Reads then seek + parse just the
//! requested records with the same `csv` parser the in-memory path uses.
//!
//! Non-UTF-8 sources (UTF-16, Windows-1252, …) are streaming-decoded ONCE
//! into a UTF-8 cache file under the app cache dir; the index refers to the
//! cache. Each cache directory holds a held-open `lock` file while its owner
//! process lives, so [`sweep_stale`] can safely delete directories left
//! behind by an abnormal termination.

use std::borrow::Cow;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use encoding_rs::{Encoding, UTF_8};
use serde::Serialize;

use crate::error::{AppError, AppResult};
use crate::parse::{ImportInfo, RecordShapes};
use crate::{delimiter, encoding, util};

/// Bytes read from the source per scan step (tests shrink this to force
/// records to straddle chunk boundaries).
const DEFAULT_CHUNK_SIZE: usize = 1024 * 1024;
/// Records materialised at a time during sequential visits.
const VISIT_BLOCK: usize = 4096;
/// Also budget bytes: an outlier can make every padded row extremely wide.
/// One large record may exceed this target and is then read on its own.
const VISIT_BYTES: u64 = 16 * 1024 * 1024;
/// Scattered reads coalesce indices whose gap is at most this many records
/// into one contiguous read.
const COALESCE_GAP: usize = 64;
/// Bytes sampled by [`estimate`] to extrapolate row count and memory.
const PROBE_BYTES: usize = 4 * 1024 * 1024;

/// Estimated in-memory size above which the open flow asks the user to choose
/// a mode (1 GiB).
pub const MEMORY_DECISION_THRESHOLD: u64 = 1024 * 1024 * 1024;
/// Raw file size above which the open flow always asks, regardless of the
/// estimate (512 MiB).
pub const SIZE_DECISION_THRESHOLD: u64 = 512 * 1024 * 1024;

// ----- scanning state machine ---------------------------------------------------

/// Streaming record-boundary scanner. Fed chunks of the (UTF-8) data bytes;
/// quote and CRLF state carry across chunk boundaries.
struct Scanner {
    delim: u8,
    pos: u64,
    /// 1-based physical line number of the current position (embedded quoted
    /// newlines advance it, matching the `csv` crate's line accounting).
    line: u64,
    in_quotes: bool,
    /// The previous byte closed a quoted section (`"` seen while in quotes);
    /// a `"` right after re-opens it (the `""` escape).
    quote_closed: bool,
    at_field_start: bool,
    pending_cr: bool,
    record_start: u64,
    record_line: u64,
    record_delims: usize,
    record_has_bytes: bool,
    saw_crlf: bool,
    probe_only: bool,
    records: usize,
    max_fields: usize,
    offsets: Vec<u64>,
    shapes: RecordShapes,
}

impl Scanner {
    fn new(delim: u8, start_offset: u64) -> Scanner {
        Scanner {
            delim,
            pos: start_offset,
            line: 1,
            in_quotes: false,
            quote_closed: false,
            at_field_start: true,
            pending_cr: false,
            record_start: start_offset,
            record_line: 1,
            record_delims: 0,
            record_has_bytes: false,
            saw_crlf: false,
            probe_only: false,
            records: 0,
            max_fields: 0,
            offsets: Vec::new(),
            shapes: RecordShapes::default(),
        }
    }

    fn emit_record(&mut self) {
        let fields = self.record_delims + 1;
        self.records += 1;
        self.max_fields = self.max_fields.max(fields);
        // The pre-open estimate needs two counters, never per-row offsets
        // or import diagnostics. A 4 MiB sample can contain millions of rows.
        if self.probe_only {
            return;
        }
        self.offsets.push(self.record_start);
        self.shapes.add(self.records - 1, self.record_line, fields);
    }

    fn feed(&mut self, chunk: &[u8]) {
        for &b in chunk {
            let was_pending_cr = self.pending_cr;
            self.pending_cr = false;
            let was_quote_closed = self.quote_closed;
            self.quote_closed = false;

            if was_pending_cr && b == b'\n' {
                // The LF half of a CRLF terminator (or of an embedded CRLF):
                // already handled at the CR; just move past it.
                self.saw_crlf = true;
                self.pos += 1;
                if !self.in_quotes && !self.record_has_bytes {
                    self.record_start = self.pos;
                }
                continue;
            }

            if self.in_quotes {
                match b {
                    b'"' => {
                        self.in_quotes = false;
                        self.quote_closed = true;
                    }
                    b'\n' => self.line += 1,
                    b'\r' => {
                        self.line += 1;
                        self.pending_cr = true;
                    }
                    _ => {}
                }
                self.pos += 1;
                continue;
            }

            match b {
                b'"' if was_quote_closed => {
                    // `""` escape: back inside the quoted field.
                    self.in_quotes = true;
                    self.record_has_bytes = true;
                }
                b'"' if self.at_field_start => {
                    self.in_quotes = true;
                    self.at_field_start = false;
                    self.record_has_bytes = true;
                }
                b'"' => {
                    // A quote in the middle of an unquoted field is literal
                    // content (lenient, like the csv crate).
                    self.record_has_bytes = true;
                }
                b'\r' | b'\n' => {
                    if self.record_has_bytes {
                        self.emit_record();
                    }
                    self.line += 1;
                    self.pending_cr = b == b'\r';
                    self.record_start = self.pos + 1;
                    self.record_line = self.line;
                    self.record_delims = 0;
                    self.record_has_bytes = false;
                    self.at_field_start = true;
                }
                d if d == self.delim => {
                    self.record_delims += 1;
                    self.record_has_bytes = true;
                    self.at_field_start = true;
                }
                _ => {
                    self.record_has_bytes = true;
                    self.at_field_start = false;
                }
            }
            self.pos += 1;
        }
    }

    fn flush_tail(&mut self) {
        if self.record_has_bytes || self.in_quotes {
            self.emit_record();
        }
    }

    /// Flush the final record (no trailing newline) and summarise shapes.
    /// Returns `(offsets, data_len, saw_crlf, import, max_fields)`.
    fn finish(mut self) -> (Vec<u64>, u64, bool, ImportInfo, usize) {
        self.flush_tail();
        let import = self.shapes.finish(false); // caller supplies the decoder result
        (
            self.offsets,
            self.pos,
            self.saw_crlf,
            import,
            self.max_fields,
        )
    }
}

// ----- cache-directory lifecycle -------------------------------------------------

/// Owns one index cache directory. The `lock` file inside is held open (and
/// OS-locked) for the guard's lifetime; dropping the guard releases the lock
/// and removes the directory (best-effort).
pub struct IndexDirGuard {
    dir: PathBuf,
    lock: Option<File>,
}

impl IndexDirGuard {
    /// Create a fresh, uniquely named cache directory under `root` and take
    /// its lock. Also used by F17 archive extraction, which shares the cache
    /// root, the lock protocol, and the startup sweep.
    pub(crate) fn create(root: &Path) -> AppResult<IndexDirGuard> {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        fs::create_dir_all(root)?;
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0);
        let dir = root.join(format!(
            "idx-{}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed),
            nanos
        ));
        fs::create_dir(&dir)?;
        let lock = File::create(dir.join("lock"))?;
        // Advisory (POSIX) / mandatory (Windows) exclusive lock marks the
        // directory as owned by a live process.
        if lock.try_lock().is_err() {
            return Err(AppError::Other("index cache directory is locked".into()));
        }
        Ok(IndexDirGuard {
            dir,
            lock: Some(lock),
        })
    }

    fn cache_file(&self) -> PathBuf {
        self.dir.join("cache.csv")
    }

    /// The directory this guard owns (F17 places extracted archive entries
    /// inside it).
    pub(crate) fn dir(&self) -> &Path {
        &self.dir
    }
}

impl Drop for IndexDirGuard {
    fn drop(&mut self) {
        // Release the lock before deleting (Windows cannot delete an open file).
        self.lock.take();
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// Delete index cache directories whose owning process is gone (their `lock`
/// file can be exclusively locked). Called once at startup; directories in
/// use by another running instance are skipped.
pub fn sweep_stale(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let dir = entry.path();
        if !entry.file_type().is_ok_and(|kind| kind.is_dir())
            || !entry.file_name().to_string_lossy().starts_with("idx-")
        {
            continue;
        }
        // A cache without a lock file may still be under construction.
        let Ok(file) = util::regular_file(&dir.join("lock")) else {
            continue;
        };
        if file.try_lock().is_ok() {
            drop(file);
            let _ = fs::remove_dir_all(&dir);
        }
    }
}

// ----- building the index ---------------------------------------------------------

/// Overrides for indexing; `None` means auto-detect (same knobs as
/// [`crate::parse::ParseSettings`] plus the header toggle).
#[derive(Default)]
pub struct IndexSettings {
    pub delimiter: Option<u8>,
    pub encoding: Option<&'static Encoding>,
    pub has_header_row: Option<bool>,
    /// Scan chunk size override for tests (0 = default 1 MiB).
    pub chunk_size: usize,
}

/// Everything a [`crate::document::Document`] needs to present an indexed file.
pub struct IndexedFile {
    pub handle: IndexHandle,
    pub headers: Vec<String>,
    pub has_header_row: bool,
    pub encoding_name: String,
    pub had_bom: bool,
    pub uses_crlf: bool,
    pub import: ImportInfo,
}

/// Some regular files (notably Linux procfs) report zero bytes even when
/// reads return data. Use the size only to avoid overallocating small probes.
fn read_probe(file: impl Read, size: u64, limit: usize) -> std::io::Result<Vec<u8>> {
    let mut probe = Vec::with_capacity(size.min(limit as u64) as usize);
    file.take(limit as u64).read_to_end(&mut probe)?;
    Ok(probe)
}

/// Scan `source` and build its record index, streaming the file in chunks.
/// Non-UTF-8 sources are transcoded into a UTF-8 cache file under
/// `cache_root`. `progress` receives byte deltas of the SOURCE file and may
/// fail to cancel the scan (partial cache files are cleaned up by the guard).
pub fn build_index(
    source: &Path,
    cache_root: &Path,
    settings: &IndexSettings,
    progress: &mut dyn FnMut(u64) -> AppResult<()>,
) -> AppResult<IndexedFile> {
    let chunk_size = if settings.chunk_size == 0 {
        DEFAULT_CHUNK_SIZE
    } else {
        settings.chunk_size
    };
    let mut file = util::regular_file(source)?;
    let original = file.metadata()?;

    // ---- probe: encoding + delimiter from the first chunk -----------------
    let probe_limit = chunk_size.max(64 * 1024);
    let probe = read_probe(&mut file, original.len(), probe_limit)?;

    let (enc, had_bom) = match settings.encoding {
        Some(e) => {
            let had_bom = Encoding::for_bom(&probe)
                .map(|(bom_enc, _)| bom_enc == e)
                .unwrap_or(false);
            (e, had_bom)
        }
        None => encoding::detect_sample(&probe, probe.len() as u64 == original.len()),
    };
    let (probe_text, _) = encoding::decode(&probe, enc);
    if probe_text.as_bytes().iter().take(8192).any(|&b| b == 0) {
        return Err(AppError::invalid(
            "this does not look like a delimited text file",
        ));
    }
    let delim = settings
        .delimiter
        .unwrap_or_else(|| delimiter::detect(&probe_text));

    // ---- full scan ---------------------------------------------------------
    let utf8_direct = enc == UTF_8;
    let bom_len = if had_bom {
        Encoding::for_bom(&probe).map(|(_, len)| len).unwrap_or(0)
    } else {
        0
    };

    // Replay the in-memory probe, then continue from the file's current
    // position. Only the direct path strips its own BOM; the decoder handles
    // a matching BOM for transcoded data.
    let start = if utf8_direct { bom_len } else { 0 };
    let mut file = probe[start..].chain(file);
    let mut had_decode_errors = false;
    let mut buf = vec![0u8; chunk_size];

    let (offsets, data_len, saw_crlf, mut import, n_cols, guard) = if utf8_direct {
        // Offsets point into the source file itself; records decode lossily
        // on read, so damage is tolerated without a cache copy.
        let mut scanner = Scanner::new(delim, bom_len as u64);
        let mut checker = Utf8Checker::default();
        loop {
            let n = file.read(&mut buf)?;
            if n == 0 {
                break;
            }
            checker.feed(&buf[..n]);
            scanner.feed(&buf[..n]);
            progress(n as u64)?;
        }
        had_decode_errors = checker.finish();
        let (offsets, data_len, saw_crlf, import, n_cols) = scanner.finish();
        (offsets, data_len, saw_crlf, import, n_cols, None)
    } else {
        // Streaming-decode into the UTF-8 cache, scanning the decoded bytes.
        let guard = IndexDirGuard::create(cache_root)?;
        let cache_path = guard.cache_file();
        let mut writer = BufWriter::new(File::create(&cache_path)?);
        // Strip only a matching BOM: a conflicting one must not override
        // the encoding the user explicitly chose.
        let mut decoder = enc.new_decoder_with_bom_removal();
        let mut scanner = Scanner::new(delim, 0);
        let mut decoded = String::with_capacity(chunk_size + 16);
        loop {
            let n = file.read(&mut buf)?;
            let last = n == 0;
            let mut input = &buf[..n];
            loop {
                decoded.clear();
                let (result, read, had_errors) =
                    decoder.decode_to_string(input, &mut decoded, last);
                had_decode_errors |= had_errors;
                input = &input[read..];
                scanner.feed(decoded.as_bytes());
                writer.write_all(decoded.as_bytes())?;
                if result == encoding_rs::CoderResult::InputEmpty {
                    break;
                }
            }
            progress(n as u64)?;
            if last {
                break;
            }
        }
        writer.flush()?;
        let (offsets, data_len, saw_crlf, import, n_cols) = scanner.finish();
        (offsets, data_len, saw_crlf, import, n_cols, Some(guard))
    };
    import.had_decode_errors = had_decode_errors;

    if offsets.is_empty() {
        return Err(AppError::invalid("the file contains no records"));
    }

    let data_path = guard
        .as_ref()
        .map(|g| g.cache_file())
        .unwrap_or_else(|| source.to_path_buf());
    // Direct-read indexes remember the source's identity as of the scan so
    // window reads can detect ANY later rewrite (see `source_check`).
    if source_changed(&original, &source.metadata()?) {
        return Err(AppError::Other(
            "the source file changed during indexing; reopen the document".into(),
        ));
    }
    let source_check = guard.is_none().then_some(original);

    let mut handle = IndexHandle {
        data_path,
        offsets,
        data_len,
        delimiter: delim,
        n_cols,
        first_data: 0,
        source_check,
        guard,
    };

    // ---- header row --------------------------------------------------------
    let first_record = handle.read_records(0, 1)?.pop().unwrap_or_default();
    let has_header_row = settings
        .has_header_row
        .unwrap_or_else(|| util::looks_like_header(&first_record));
    let headers = if has_header_row {
        handle.first_data = 1;
        let mut h = first_record;
        h.resize(handle.n_cols, String::new());
        h
    } else {
        (0..handle.n_cols)
            .map(|i| format!("Column {}", i + 1))
            .collect()
    };

    Ok(IndexedFile {
        handle,
        headers,
        has_header_row,
        encoding_name: enc.name().to_string(),
        had_bom,
        uses_crlf: saw_crlf,
        import,
    })
}

/// Incremental UTF-8 validity check with carry-over of an incomplete trailing
/// sequence between chunks. Only used to FLAG damage (reads decode lossily).
#[derive(Default)]
struct Utf8Checker {
    carry: Vec<u8>,
    invalid: bool,
}

impl Utf8Checker {
    fn feed(&mut self, chunk: &[u8]) {
        if self.invalid {
            return;
        }
        // Validate the input in place unless a character straddled chunks.
        let mut joined = std::mem::take(&mut self.carry);
        let data = if joined.is_empty() {
            chunk
        } else {
            joined.extend_from_slice(chunk);
            &joined
        };
        if let Err(e) = std::str::from_utf8(data) {
            if e.error_len().is_some() {
                self.invalid = true;
            } else {
                // Incomplete sequence at the end: carry it into the next chunk.
                self.carry = data[e.valid_up_to()..].to_vec();
            }
        }
    }

    fn finish(self) -> bool {
        self.invalid || !self.carry.is_empty()
    }
}

// ----- the handle ------------------------------------------------------------------

/// Keep full filesystem timestamp precision for in-process checks. The
/// millisecond fingerprint sent to the UI can miss fast same-length rewrites.
fn source_changed(before: &fs::Metadata, after: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if before.dev() != after.dev() || before.ino() != after.ino() {
            return true;
        }
    }
    before.len() != after.len() || before.modified().ok() != after.modified().ok()
}

/// A built record index: offsets into `data_path` (the UTF-8 source or the
/// UTF-8 cache). Cheap to hold; every read opens, seeks and parses just the
/// requested window.
pub struct IndexHandle {
    data_path: PathBuf,
    /// Absolute start offset of every record, in order (header included).
    offsets: Vec<u64>,
    data_len: u64,
    delimiter: u8,
    n_cols: usize,
    /// Index of the first DATA record (1 when a header row exists).
    first_data: usize,
    /// Identity of `data_path` as of the scan, when the index reads the
    /// SOURCE file directly (UTF-8 path). Every window read re-validates it,
    /// so an in-place rewrite — even one that keeps the length — errors
    /// instead of slicing stale offsets over new bytes. `None` for the cache
    /// path (the cache file is private to this process).
    source_check: Option<fs::Metadata>,
    /// Keeps the UTF-8 cache directory (when one exists) alive for the
    /// handle's lifetime; dropping the handle deletes it.
    #[allow(dead_code)] // held for its Drop effect
    guard: Option<IndexDirGuard>,
}

impl IndexHandle {
    pub fn n_data_records(&self) -> usize {
        self.offsets.len() - self.first_data
    }

    #[cfg(test)]
    pub fn n_cols(&self) -> usize {
        self.n_cols
    }

    pub fn delimiter(&self) -> u8 {
        self.delimiter
    }

    /// Whether this index reads through a transcoded UTF-8 cache directory.
    #[cfg(test)]
    pub fn has_cache_dir(&self) -> bool {
        self.guard.is_some()
    }

    /// Approximate memory the offset table itself occupies (for diagnostics).
    #[cfg(test)]
    pub fn index_bytes(&self) -> usize {
        self.offsets.len() * std::mem::size_of::<u64>()
    }

    /// Read data records `[start, end)` (data-record coordinates: the header
    /// record, when present, is transparent). Rows are padded to `n_cols`.
    pub fn read_records(&self, start: usize, end: usize) -> AppResult<Vec<Vec<String>>> {
        let end = end.min(self.n_data_records());
        let mut rows = Vec::new();
        if start < end {
            self.visit_block(start, end, |_, row| {
                rows.push(std::mem::take(row));
                Ok(true)
            })?;
        }
        Ok(rows)
    }

    /// Estimate a nonempty absolute range including padding, row storage,
    /// the source window, parser buffer and decoded strings.
    fn window_bytes(&self, start: usize, end: usize) -> u64 {
        let last = self.offsets.get(end).copied().unwrap_or(self.data_len);
        let row = (self.n_cols as u64)
            .saturating_mul(size_of::<String>() as u64)
            .saturating_add(size_of::<Vec<String>>() as u64);
        (last - self.offsets[start])
            .saturating_mul(3)
            .saturating_add(row.saturating_mul((end - start) as u64))
    }

    /// Limit both sequential reads and sparse runs, including any skipped
    /// records between nearby selected rows, to the same memory target.
    fn visit_end(&self, start: usize, end: usize) -> usize {
        let mut stop = end.min(start.saturating_add(VISIT_BLOCK));
        while stop > start + 1
            && self.window_bytes(start + self.first_data, stop + self.first_data) > VISIT_BYTES
        {
            stop = start + (stop - start) / 2;
        }
        stop
    }

    fn open_checked(&self) -> AppResult<File> {
        // A direct-read source must still be the file that was scanned: an
        // in-place rewrite that kept the length would otherwise be sliced
        // silently with stale offsets.
        let file = util::regular_file(&self.data_path)?;
        self.check_version(&file.metadata()?)?;
        Ok(file)
    }

    fn check_version(&self, metadata: &fs::Metadata) -> AppResult<()> {
        if metadata.len() < self.data_len
            || self
                .source_check
                .as_ref()
                .is_some_and(|before| source_changed(before, metadata))
        {
            return Err(AppError::Other(
                "the source file changed on disk; reload the document".into(),
            ));
        }
        Ok(())
    }

    fn data_offset(&self, row: usize) -> u64 {
        self.offsets
            .get(row + self.first_data)
            .copied()
            .unwrap_or(self.data_len)
    }

    /// Append one bounded run of data records to the current read buffer.
    fn read_run(
        &self,
        file: &mut File,
        start: usize,
        end: usize,
        window: &mut Vec<u8>,
    ) -> AppResult<()> {
        if self.window_bytes(start + self.first_data, end + self.first_data)
            > MEMORY_DECISION_THRESHOLD
        {
            return Err(AppError::invalid(
                "reading this record window would use over 1 GiB. Check the delimiter or reduce the record size",
            ));
        }
        let a = self.data_offset(start);
        let b = self.data_offset(end);
        file.seek(SeekFrom::Start(a))?;
        let base = window.len();
        window.resize(base + (b - a) as usize, 0);
        file.read_exact(&mut window[base..])?;
        Ok(())
    }

    /// Decode into one reusable row. A collector may take ownership of its
    /// contents instead of copying them. Stopping skips the rest of the block.
    fn visit_window(
        &self,
        mut window: Vec<u8>,
        count: usize,
        mut visit: impl FnMut(usize, &mut Vec<String>) -> AppResult<bool>,
    ) -> AppResult<bool> {
        // The file BOM was already skipped while indexing. A U+FEFF at
        // the start of a window is cell text, so shield it from csv's own
        // BOM removal by prefixing a skipped empty line.
        if window.starts_with(b"\xEF\xBB\xBF") {
            window.insert(0, b'\n');
        }
        let mut reader = csv::ReaderBuilder::new()
            .delimiter(self.delimiter)
            .has_headers(false)
            .flexible(true)
            .from_reader(window.as_slice());
        let mut row: Vec<String> = Vec::new();
        let mut read = 0;
        let mut record = csv::ByteRecord::new();
        while reader.read_byte_record(&mut record)? {
            if read >= count || record.len() > self.n_cols {
                return Err(AppError::Other(
                    "the source file changed on disk; reload the document".into(),
                ));
            }
            for cell in &mut row {
                cell.clear();
            }
            row.resize_with(self.n_cols, String::new);
            for (cell, field) in row.iter_mut().zip(record.iter()) {
                match String::from_utf8_lossy(field) {
                    Cow::Borrowed(text) => cell.push_str(text),
                    Cow::Owned(text) => *cell = text,
                }
            }
            if !visit(read, &mut row)? {
                return Ok(false);
            }
            read += 1;
        }
        if read != count {
            return Err(AppError::Other(
                "the source file changed on disk; reload the document".into(),
            ));
        }
        Ok(true)
    }

    fn visit_block(
        &self,
        start: usize,
        end: usize,
        mut f: impl FnMut(usize, &mut Vec<String>) -> AppResult<bool>,
    ) -> AppResult<bool> {
        let mut window = Vec::new();
        self.read_run(&mut self.open_checked()?, start, end, &mut window)?;
        self.visit_window(window, end - start, |i, row| f(start + i, row))
    }

    /// Visit data rows `[range)` in order, in bounded blocks. The callback's
    /// row borrow is only valid during the call; returning `Ok(false)` stops
    /// the visit early.
    pub fn visit(
        &self,
        range: Range<usize>,
        f: &mut dyn FnMut(usize, &[String]) -> AppResult<bool>,
    ) -> AppResult<()> {
        let end = range.end.min(self.n_data_records());
        let mut start = range.start.min(end);
        while start < end {
            let block_end = self.visit_end(start, end);
            if !self.visit_block(start, block_end, |i, row| f(i, row))? {
                return Ok(());
            }
            start = block_end;
        }
        Ok(())
    }

    /// Coalesce disk reads but compact away the gaps before parsing. Whole
    /// records retain their original terminators. Sorting and deduplicating
    /// also keeps a possibly unterminated last record at the very end.
    fn selected_window(&self, sorted: &[usize]) -> AppResult<Vec<u8>> {
        let mut file = self.open_checked()?;
        let mut window = Vec::new();
        let mut run_start = 0;
        while run_start < sorted.len() {
            let mut run_end = run_start;
            let lo = sorted[run_start];
            let stop = self.visit_end(lo, sorted[sorted.len() - 1] + 1);
            while run_end + 1 < sorted.len()
                && sorted[run_end + 1] < stop
                && sorted[run_end + 1] - sorted[run_end] <= COALESCE_GAP
            {
                run_end += 1;
            }
            let hi = sorted[run_end];
            let base = window.len();
            self.read_run(&mut file, lo, hi + 1, &mut window)?;
            if hi - lo != run_end - run_start {
                let offset = self.data_offset(lo);
                let mut write = base;
                for &row in &sorted[run_start..=run_end] {
                    let start = base + (self.data_offset(row) - offset) as usize;
                    let end = base + (self.data_offset(row + 1) - offset) as usize;
                    window.copy_within(start..end, write);
                    write += end - start;
                }
                window.truncate(write);
            }
            run_start = run_end + 1;
        }
        // One file handle serves the entire selection. Check for a rewrite
        // or path replacement during the reads before exposing any rows.
        if self.source_check.is_some() {
            self.check_version(&self.data_path.metadata()?)?;
        }
        Ok(window)
    }

    /// Visit specific data rows in CALLER order, chunked and coalesced so
    /// nearby indices share one contiguous read.
    pub fn visit_at(
        &self,
        mut indices: &[usize],
        f: &mut dyn FnMut(usize, &[String]) -> AppResult<bool>,
    ) -> AppResult<()> {
        let n = self.n_data_records();
        // Normal grid pages are contiguous. Keep the bounded sequential
        // reader's fast path, but never clamp an invalid requested index.
        if let (Some(&first), Some(&last)) = (indices.first(), indices.last()) {
            if indices.len() <= VISIT_BLOCK
                && last < n
                && indices
                    .windows(2)
                    .all(|p| p[0].checked_add(1) == Some(p[1]))
            {
                return self.visit(first..last + 1, f);
            }
        }
        while !indices.is_empty() {
            // The selected rows stay in memory until we can emit them in
            // caller order. Budget that storage separately from each run.
            let mut bytes = 0u64;
            let mut count = 0;
            for &i in indices.iter().take(VISIT_BLOCK) {
                if i >= n {
                    return Err(AppError::invalid(format!("row {i} is out of range")));
                }
                let row = i + self.first_data;
                bytes = bytes.saturating_add(self.window_bytes(row, row + 1));
                if count > 0 && bytes > VISIT_BYTES {
                    break;
                }
                count += 1;
            }
            let (chunk, rest) = indices.split_at(count);
            indices = rest;
            // An ordered filter result can be streamed with no row cache.
            if chunk.windows(2).all(|pair| pair[0] < pair[1]) {
                let window = self.selected_window(chunk)?;
                if !self.visit_window(window, chunk.len(), |i, row| f(chunk[i], row))? {
                    return Ok(());
                }
                continue;
            }
            // For an arbitrary ordering, decode each distinct row once.
            let mut sorted: Vec<usize> = chunk.to_vec();
            sorted.sort_unstable();
            sorted.dedup();
            let mut fetched: HashMap<usize, Vec<String>> = HashMap::with_capacity(sorted.len());
            let window = self.selected_window(&sorted)?;
            self.visit_window(window, sorted.len(), |i, row| {
                fetched.insert(sorted[i], std::mem::take(row));
                Ok(true)
            })?;
            for &i in chunk {
                let row = fetched.get(&i).expect("fetched above");
                if !f(i, row)? {
                    return Ok(());
                }
            }
        }
        Ok(())
    }
}

// ----- open-time estimation --------------------------------------------------------

/// What `probe_open` reports to the UI so it can offer indexed mode.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenEstimate {
    pub file_size: u64,
    pub estimated_rows: u64,
    /// Rough bytes the fully materialised in-memory document would need.
    pub estimated_memory: u64,
    pub needs_decision: bool,
    pub encoding: String,
}

/// Sample the head of `path` and extrapolate the in-memory cost of opening it
/// editable. Over the thresholds, the open flow asks the user to choose.
pub fn estimate(path: &Path) -> AppResult<OpenEstimate> {
    let file = util::regular_file(path)?;
    let file_size = file.metadata()?.len();

    let probe = read_probe(file, file_size, PROBE_BYTES)?;
    let len = probe.len();
    let (enc, _) = encoding::detect_sample(&probe, len as u64 == file_size);
    let (text, _) = encoding::decode(&probe, enc);
    let delim = delimiter::detect(&text);

    let mut scanner = Scanner::new(delim, 0);
    scanner.probe_only = true;
    scanner.feed(text.as_bytes());
    scanner.flush_tail();
    let sampled_fields = scanner.max_fields.max(1);
    // Drop the (possibly truncated) final sample record from the average.
    let complete_records = scanner.records.saturating_sub(1).max(1);

    let decoded_ratio = if len == 0 {
        1.0
    } else {
        text.len() as f64 / len as f64
    };
    let decoded_total = file_size as f64 * decoded_ratio;
    let avg_record_bytes = (text.len() as f64 / complete_records as f64).max(1.0);
    let estimated_rows = (decoded_total / avg_record_bytes).ceil() as u64;

    // Cell text + String headers (24B) & modest allocator slack + row Vec
    // headers. Deliberately rough: this only picks a threshold.
    let estimated_memory = (decoded_total
        + estimated_rows as f64 * sampled_fields as f64 * 40.0
        + estimated_rows as f64 * 32.0) as u64;

    Ok(OpenEstimate {
        file_size,
        estimated_rows,
        estimated_memory,
        needs_decision: estimated_memory > MEMORY_DECISION_THRESHOLD
            || file_size > SIZE_DECISION_THRESHOLD,
        encoding: enc.name().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse::{parse, ParseSettings, RaggedSample};

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ceesvee-index-test-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_source(root: &Path, bytes: &[u8]) -> PathBuf {
        let path = root.join("source.csv");
        fs::write(&path, bytes).unwrap();
        path
    }

    fn build(bytes: &[u8], chunk_size: usize) -> (IndexedFile, PathBuf) {
        let root = temp_root("build");
        let source = write_source(&root, bytes);
        let settings = IndexSettings {
            chunk_size,
            ..Default::default()
        };
        let indexed = build_index(&source, &root.join("indexes"), &settings, &mut |_| Ok(()))
            .expect("index builds");
        (indexed, root)
    }

    /// Golden pair: every record read through the index must equal parse.rs's
    /// in-memory result for the same bytes.
    fn assert_matches_parse(bytes: &[u8], chunk_size: usize) {
        let (indexed, root) = build(bytes, chunk_size);
        let parsed = parse(bytes, &ParseSettings::default()).unwrap();

        let n_data = indexed.handle.n_data_records();
        let expected_data = parsed.records.len() - usize::from(indexed.has_header_row);
        assert_eq!(n_data, expected_data, "record count");
        assert_eq!(indexed.handle.n_cols(), parsed.n_cols, "n_cols");

        let rows = indexed.handle.read_records(0, n_data).unwrap();
        let skip = usize::from(indexed.has_header_row);
        for (i, row) in rows.iter().enumerate() {
            assert_eq!(row, &parsed.records[i + skip], "row {i}");
        }
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn matches_parse_for_plain_csv() {
        assert_matches_parse(b"name,qty\nApple,3\nBanana,7\n", 1024);
    }

    #[test]
    fn matches_parse_with_quoted_newlines_and_escapes() {
        let src = b"h1,h2\n\"line\nbreak\",x\n\"say \"\"hi\"\"\",y\nplain,z\n";
        assert_matches_parse(src, 1024);
    }

    #[test]
    fn quoted_newline_straddles_chunk_boundary() {
        // Chunk size 8 forces the quoted field (with its embedded newline)
        // to span several chunks; offsets must be unaffected.
        let src = b"a,b\n\"long\nquoted\nfield\",2\nlast,3\n";
        assert_matches_parse(src, 8);
        for chunk in [1usize, 3, 5, 16] {
            assert_matches_parse(src, chunk);
        }
    }

    #[test]
    fn crlf_and_missing_trailing_newline() {
        assert_matches_parse(b"a,b\r\n1,2\r\n3,4", 1024);
        let (indexed, root) = build(b"a,b\r\n1,2\r\n", 1024);
        assert!(indexed.uses_crlf);
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn empty_lines_are_skipped_like_parse() {
        assert_matches_parse(b"a,b\n1,2\n\n\n3,4\n\n", 1024);
    }

    #[test]
    fn ragged_records_pad_and_report() {
        let src = b"a,b,c\n1,2\n4,5,6\n7\n";
        assert_matches_parse(src, 1024);
        let (indexed, root) = build(src, 1024);
        assert_eq!(indexed.import.modal_field_count, 3);
        assert_eq!(indexed.import.ragged_total, 2);
        assert_eq!(
            indexed.import.ragged_samples,
            vec![
                RaggedSample {
                    record: 1,
                    line: 2,
                    fields: 2
                },
                RaggedSample {
                    record: 3,
                    line: 4,
                    fields: 1
                },
            ]
        );
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn ragged_line_numbers_account_for_quoted_newlines() {
        let src = b"a,b\n\"x\ny\",2\n3";
        assert_matches_parse(src, 4);
        let (indexed, root) = build(src, 4);
        assert_eq!(
            indexed.import.ragged_samples,
            vec![RaggedSample {
                record: 2,
                line: 4,
                fields: 1
            }]
        );
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn utf16le_source_goes_through_cache() {
        let mut bytes = vec![0xFF, 0xFE];
        for unit in "name,qty\ncafé,3\nnaïve,7\n".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        let root = temp_root("utf16");
        let source = write_source(&root, &bytes);
        let indexed = build_index(
            &source,
            &root.join("indexes"),
            &IndexSettings::default(),
            &mut |_| Ok(()),
        )
        .unwrap();
        assert_eq!(indexed.encoding_name, "UTF-16LE");
        assert!(indexed.had_bom);
        assert!(indexed.handle.has_cache_dir(), "uses a cache dir");
        let rows = indexed.handle.read_records(0, 2).unwrap();
        assert_eq!(rows[0], vec!["café", "3"]);
        assert_eq!(rows[1], vec!["naïve", "7"]);
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn windows_1252_source_goes_through_cache() {
        // "café,1\nnaïve,2\n" in Windows-1252 (é=0xE9, ï=0xEF).
        let bytes = b"name,qty\ncaf\xE9,1\nna\xEFve,2\n";
        let root = temp_root("w1252");
        let source = write_source(&root, bytes);
        let indexed = build_index(
            &source,
            &root.join("indexes"),
            &IndexSettings {
                encoding: Some(encoding_rs::WINDOWS_1252),
                ..Default::default()
            },
            &mut |_| Ok(()),
        )
        .unwrap();
        let rows = indexed.handle.read_records(0, 2).unwrap();
        assert_eq!(rows[0], vec!["café", "1"]);
        assert_eq!(rows[1], vec!["naïve", "2"]);
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn utf8_source_reads_directly_without_cache() {
        let (indexed, root) = build("name\nsmörgås\n".as_bytes(), 1024);
        assert!(!indexed.handle.has_cache_dir(), "no cache dir for UTF-8");
        assert_eq!(indexed.handle.data_path.file_name().unwrap(), "source.csv");
        let rows = indexed.handle.read_records(0, 1).unwrap();
        assert_eq!(rows[0], vec!["smörgås"]);
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn utf8_bom_offsets_skip_bom() {
        let src = b"\xEF\xBB\xBFa,b\n1,2\n";
        let (indexed, root) = build(src, 1024);
        assert!(indexed.had_bom);
        assert_eq!(indexed.headers, vec!["a", "b"]);
        let rows = indexed.handle.read_records(0, 1).unwrap();
        assert_eq!(rows[0], vec!["1", "2"]);
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_probe_boundary_splitting_a_utf8_character_does_not_change_the_encoding() {
        let mut text = "id\n".to_string();
        text.push_str(&"a".repeat(64 * 1024 - text.len() - 1));
        text.push_str("é\n");
        let (indexed, root) = build(text.as_bytes(), 64 * 1024);
        assert_eq!(indexed.encoding_name, "UTF-8");
        assert!(indexed.handle.read_records(0, 1).unwrap()[0][0].ends_with('é'));
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn encoding_override_matches_editable_parse_even_with_an_unrelated_bom() {
        let root = tempfile::tempdir().unwrap();
        let bytes = b"\xEF\xBB\xBFa,b\n1,\xE9\n";
        let source = write_source(root.path(), bytes);
        let encoding = Some(encoding_rs::WINDOWS_1252);
        let indexed = build_index(
            &source,
            root.path(),
            &IndexSettings {
                encoding,
                has_header_row: Some(true),
                ..Default::default()
            },
            &mut |_| Ok(()),
        )
        .unwrap();
        let parsed = parse(
            bytes,
            &ParseSettings {
                encoding,
                delimiter: None,
            },
        )
        .unwrap();
        assert_eq!(indexed.headers, parsed.records[0]);
        assert_eq!(
            indexed.handle.read_records(0, 1).unwrap()[0],
            parsed.records[1]
        );
    }

    #[test]
    fn row_text_is_unchanged_when_a_window_starts_with_a_bom_character() {
        let bytes = "id\nbefore\n\u{feff}value\n".as_bytes();
        let (indexed, root) = build(bytes, 1024);
        let together = indexed.handle.read_records(0, 2).unwrap();
        let alone = indexed.handle.read_records(1, 2).unwrap();
        assert_eq!(alone[0], together[1]);
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn invalid_utf8_is_flagged_and_read_lossily() {
        // Force UTF-8 (like parse.rs's equivalent test): 0xFF is invalid, so
        // the damage flag must be set and reads must substitute U+FFFD.
        let src = b"a,b\nfirst-field,1\n\xFFbad,2\nok,3\n";
        let root = temp_root("damage");
        let source = write_source(&root, src);
        let indexed = build_index(
            &source,
            &root.join("indexes"),
            &IndexSettings {
                encoding: Some(encoding_rs::UTF_8),
                ..Default::default()
            },
            &mut |_| Ok(()),
        )
        .unwrap();
        assert!(indexed.import.had_decode_errors);
        assert!(!indexed.handle.has_cache_dir(), "UTF-8 stays direct");
        let rows = indexed.handle.read_records(0, 3).unwrap();
        assert_eq!(rows[1][0], "\u{FFFD}bad");
        let mut buffers = Vec::new();
        indexed
            .handle
            .visit(0..3, &mut |i, row| {
                assert_eq!(row, rows[i]);
                buffers.push(row[0].as_ptr());
                Ok(true)
            })
            .unwrap();
        // The replacement text owns a new allocation. Adopt it and reuse
        // it for the next valid cell instead of copying the expanded text.
        assert_ne!(buffers[0], buffers[1]);
        assert_eq!(buffers[1], buffers[2]);
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn utf8_validation_matches_one_shot_at_every_chunk_boundary() {
        for data in [
            "city\n東京🍊é\n".as_bytes(),
            b"city\n\xF0\x9F\x8D",
            b"city\n\xE2\x82x",
            b"\x80",
        ] {
            for size in 1..=data.len() {
                let mut checker = Utf8Checker::default();
                for part in data.chunks(size) {
                    checker.feed(part);
                }
                assert_eq!(checker.finish(), std::str::from_utf8(data).is_err());
            }
        }
    }

    #[test]
    fn bounded_probes_detect_data_even_when_the_reported_size_is_zero() {
        let mut file = b"\xEF\xBB\xBFid\tname\0tail".as_slice();
        let probe = read_probe(&mut file, 0, 11).unwrap();
        assert_eq!(probe, b"\xEF\xBB\xBFid\tname\0");
        assert_eq!(file, b"tail");
        assert!(read_probe(&[][..], 0, PROBE_BYTES).unwrap().is_empty());
    }

    #[test]
    fn probe_counts_without_retaining_an_index_or_losing_the_last_row() {
        let text = format!(
            "id,qty\r\n{}\"line\nbreak\",2,last",
            "1,2\n".repeat(200_000)
        );
        let mut probe = Scanner::new(b',', 0);
        probe.probe_only = true;
        probe.feed(text.as_bytes());
        probe.flush_tail();
        assert_eq!((probe.records, probe.max_fields), (200_002, 3));
        assert_eq!(probe.offsets.capacity(), 0);
    }

    #[test]
    fn direct_reads_require_the_reported_size_to_cover_the_index() {
        let (mut indexed, root) = build(b"id\n1\n2\n", 1024);
        // Simulate a file returning more bytes than its metadata reports.
        // Even a read inside the advertised range must reject that index.
        indexed.handle.data_len += 1;
        let err = indexed.handle.read_records(0, 1).unwrap_err();
        assert!(err.to_string().contains("changed"));
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn oversized_windows_are_rejected_before_allocating_or_reading() {
        let (mut indexed, root) = build(b"id\n1\n", 1024);
        // Simulate a huge padded record without a multi-gigabyte fixture.
        indexed.handle.n_cols = MEMORY_DECISION_THRESHOLD as usize / size_of::<String>();
        assert!(matches!(
            indexed.handle.read_records(0, 1),
            Err(AppError::InvalidArg(_))
        ));
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_wide_header_limits_sequential_and_sparse_read_windows() {
        let root = tempfile::tempdir().unwrap();
        let cols = VISIT_BYTES as usize / (64 * size_of::<String>()) + 1;
        let mut data = format!("id{}\n", ",".repeat(cols - 1));
        for i in 0..64 {
            data.push_str(&format!("{i}\n"));
        }
        let indexed = build_index(
            &write_source(root.path(), data.as_bytes()),
            root.path(),
            &IndexSettings {
                delimiter: Some(b','),
                has_header_row: Some(true),
                ..Default::default()
            },
            &mut |_| Ok(()),
        )
        .unwrap();
        let handle = indexed.handle;
        let end = handle.visit_end(0, 64);
        assert!((1..64).contains(&end));
        assert!(handle.window_bytes(1, end + 1) <= VISIT_BYTES);
        let mut seen = Vec::new();
        handle
            .visit(0..64, &mut |i, row| {
                assert_eq!(row.len(), cols);
                assert_eq!(row[0], i.to_string());
                seen.push(i);
                Ok(true)
            })
            .unwrap();
        assert_eq!(seen, (0..64).collect::<Vec<_>>());
        seen.clear();
        handle
            .visit_at(&[63, 0, 63, 1], &mut |i, row| {
                assert_eq!(row[0], i.to_string());
                seen.push(i);
                Ok(true)
            })
            .unwrap();
        assert_eq!(seen, [63, 0, 63, 1]);
    }

    #[test]
    fn probing_and_indexing_reject_non_regular_files() {
        let root = tempfile::tempdir().unwrap();
        assert!(matches!(
            estimate(root.path()),
            Err(AppError::InvalidArg(_))
        ));
        assert!(matches!(
            build_index(
                root.path(),
                root.path(),
                &IndexSettings::default(),
                &mut |_| Ok(())
            ),
            Err(AppError::InvalidArg(_))
        ));
        #[cfg(unix)]
        assert!(estimate(Path::new("/dev/null")).is_err());
    }

    #[test]
    fn windowed_reads_return_exactly_requested_records() {
        let mut src = String::from("h\n");
        for i in 0..500 {
            src.push_str(&format!("row-{i}\n"));
        }
        let (indexed, root) = build(src.as_bytes(), 64);
        let rows = indexed.handle.read_records(100, 110).unwrap();
        assert_eq!(rows.len(), 10);
        assert_eq!(rows[0], vec!["row-100"]);
        assert_eq!(rows[9], vec!["row-109"]);
        // Range clamped to the end.
        let tail = indexed.handle.read_records(498, 600).unwrap();
        assert_eq!(tail.len(), 2);
        assert_eq!(tail[1], vec!["row-499"]);
        assert_eq!(indexed.handle.read_records(498, usize::MAX).unwrap(), tail);
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn visit_streams_all_rows_in_order_and_can_stop() {
        let mut src = String::from("h\n");
        for i in 0..1000 {
            src.push_str(&format!("{i}\n"));
        }
        let (indexed, root) = build(src.as_bytes(), 256);
        let mut seen = Vec::new();
        indexed
            .handle
            .visit(0..1000, &mut |i, row| {
                seen.push((i, row[0].clone()));
                Ok(true)
            })
            .unwrap();
        assert_eq!(seen.len(), 1000);
        assert_eq!(seen[0], (0, "0".into()));
        assert_eq!(seen[999], (999, "999".into()));

        let mut count = 0;
        indexed
            .handle
            .visit(0..1000, &mut |_, _| {
                count += 1;
                Ok(count < 5)
            })
            .unwrap();
        assert_eq!(count, 5, "early exit stops the visit");
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn visit_at_preserves_caller_order_and_coalesces() {
        let mut src = String::from("h\n");
        for i in 0..300 {
            src.push_str(&format!("{i}\n"));
        }
        let (indexed, root) = build(src.as_bytes(), 128);
        let want = [250usize, 3, 4, 251, 0, 299];
        let mut seen = Vec::new();
        indexed
            .handle
            .visit_at(&want, &mut |i, row| {
                seen.push((i, row[0].clone()));
                Ok(true)
            })
            .unwrap();
        assert_eq!(
            seen,
            want.iter().map(|&i| (i, i.to_string())).collect::<Vec<_>>()
        );
        seen.clear();
        indexed
            .handle
            .visit_at(&[297, 298, 299], &mut |i, row| {
                seen.push((i, row[0].clone()));
                Ok(i < 298)
            })
            .unwrap();
        assert_eq!(seen, [(297, "297".into()), (298, "298".into())]);
        for invalid in [&[300][..], &[299, 300], &[usize::MAX, 0]] {
            assert!(indexed
                .handle
                .visit_at(invalid, &mut |_, _| panic!("unexpected row"))
                .is_err());
        }
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn visits_reuse_cell_buffers_and_clear_missing_fields() {
        let (indexed, root) = build(b"id,lot\nabc,123\ndef\nghi,789\n", 3);
        let mut first = None;
        indexed
            .handle
            .visit(0..3, &mut |i, row| {
                let ptr = row[0].as_ptr();
                assert_eq!(*first.get_or_insert(ptr), ptr);
                assert_eq!(row[1], ["123", "", "789"][i]);
                Ok(true)
            })
            .unwrap();
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn sparse_visits_preserve_record_boundaries_order_and_early_stop() {
        let mut text = String::from("id\tname\tqty\r\n");
        for i in 0..260 {
            match i {
                1 | 140 => text.push_str("\u{feff}id\tbom\t4\r\n"),
                259 => text.push_str("259\tlast\t1"),
                _ if i % 3 == 0 => text.push_str(&format!("{i}\t\"one\n\"\"two\"\"\"\t3\r\n\r\n")),
                _ => text.push_str(&format!("{i}\tshort\r\n")),
            }
        }
        let (indexed, root) = build(text.as_bytes(), 7);
        let parsed = parse(text.as_bytes(), &ParseSettings::default()).unwrap();
        for indices in [[1, 3, 4, 68, 140, 141, 259], [259, 140, 3, 140, 1, 259, 68]] {
            let mut seen = Vec::new();
            indexed
                .handle
                .visit_at(&indices, &mut |i, row| {
                    assert_eq!(row, parsed.records[i + 1]);
                    seen.push(i);
                    Ok(true)
                })
                .unwrap();
            assert_eq!(seen, indices);
            seen.clear();
            indexed
                .handle
                .visit_at(&indices, &mut |i, _| {
                    seen.push(i);
                    Ok(false)
                })
                .unwrap();
            assert_eq!(seen, indices[..1]);
            assert!(matches!(
                indexed
                    .handle
                    .visit_at(&indices, &mut |_, _| Err(AppError::Cancelled)),
                Err(AppError::Cancelled)
            ));
        }
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_rewrite_during_the_scan_invalidates_the_index() {
        let root = tempfile::tempdir().unwrap();
        let source = write_source(root.path(), b"id\none\ntwo\n");
        let mut changed = false;
        let result = build_index(&source, root.path(), &IndexSettings::default(), &mut |_| {
            if !changed {
                fs::write(&source, b"id\none\ntwo\nthree\n")?;
                changed = true;
            }
            Ok(())
        });
        assert!(result.is_err());
    }

    #[test]
    fn sparse_reads_detect_source_changes_between_batches() {
        let root = tempfile::tempdir().unwrap();
        let text = format!("id\n{}", "1\n".repeat(VISIT_BLOCK + 1));
        let path = write_source(root.path(), text.as_bytes());
        let indexed = build_index(&path, root.path(), &IndexSettings::default(), &mut |_| {
            Ok(())
        })
        .unwrap();
        let rows: Vec<_> = (0..=VISIT_BLOCK).collect();
        let result = indexed.handle.visit_at(&rows, &mut |i, _| {
            if i == 0 {
                fs::write(&path, "id\n2\n")?;
            }
            assert!(i < VISIT_BLOCK);
            Ok(true)
        });
        assert!(result.unwrap_err().to_string().contains("changed"));
    }

    #[test]
    fn same_length_rewrite_errors_instead_of_stale_slices() {
        // An in-place rewrite that KEEPS the byte length must still be
        // detected: stale offsets over new bytes would silently corrupt
        // every window read.
        let root = temp_root("rewrite");
        let source = write_source(&root, b"a\n111\n222\n");
        let indexed = build_index(
            &source,
            &root.join("indexes"),
            &IndexSettings::default(),
            &mut |_| Ok(()),
        )
        .unwrap();
        assert_eq!(indexed.handle.read_records(0, 1).unwrap()[0], vec!["111"]);
        fs::write(&source, b"a\n333\n444\n").unwrap();
        // Force a different mtime explicitly — same-millisecond rewrites are
        // real on fast filesystems and would make this test flaky.
        let file = fs::OpenOptions::new().write(true).open(&source).unwrap();
        file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_millis(50))
            .unwrap();
        drop(file);
        assert!(
            indexed.handle.read_records(0, 1).is_err(),
            "reads must reject a rewritten source even at the same length"
        );
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn shrunk_file_errors_instead_of_garbage() {
        let root = temp_root("shrink");
        let source = write_source(&root, b"a\n1\n2\n3\n");
        let indexed = build_index(
            &source,
            &root.join("indexes"),
            &IndexSettings::default(),
            &mut |_| Ok(()),
        )
        .unwrap();
        fs::write(&source, b"a\n1\n").unwrap();
        assert!(indexed.handle.read_records(0, 3).is_err());
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn cancellation_propagates_and_cleans_cache() {
        let mut bytes = vec![0xFF, 0xFE];
        for unit in "a,b\n1,2\n3,4\n".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        let root = temp_root("cancel");
        let source = write_source(&root, &bytes);
        let indexes = root.join("indexes");
        let mut calls = 0;
        let result = build_index(
            &source,
            &indexes,
            &IndexSettings {
                chunk_size: 4,
                ..Default::default()
            },
            &mut |_| {
                calls += 1;
                if calls >= 2 {
                    Err(AppError::Cancelled)
                } else {
                    Ok(())
                }
            },
        );
        assert!(matches!(result, Err(AppError::Cancelled)));
        // The guard dropped on the error path, so no cache dirs remain.
        let leftover = fs::read_dir(&indexes).map(|d| d.count()).unwrap_or(0);
        assert_eq!(leftover, 0, "cache directory cleaned up on cancel");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn guard_drop_removes_cache_dir() {
        let root = temp_root("guard");
        let guard = IndexDirGuard::create(&root.join("indexes")).unwrap();
        let dir = guard.dir.clone();
        assert!(dir.is_dir());
        drop(guard);
        assert!(!dir.exists(), "guard removes its directory");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn sweep_removes_stale_but_keeps_locked_dirs() {
        let root = temp_root("sweep");
        let indexes = root.join("indexes");

        // Stale: a directory whose lock is not held by anyone.
        let stale = indexes.join("idx-stale");
        fs::create_dir_all(&stale).unwrap();
        fs::write(stale.join("lock"), b"").unwrap();
        fs::write(stale.join("cache.csv"), b"a\n1\n").unwrap();

        // Live: a guard currently holds its lock.
        let live = IndexDirGuard::create(&indexes).unwrap();

        // A directory we did not create and an in-progress cache whose lock
        // file has not been created yet must both survive the startup sweep.
        let unrelated = indexes.join("unrelated");
        let starting = indexes.join("idx-starting");
        fs::create_dir(&unrelated).unwrap();
        fs::create_dir(&starting).unwrap();
        fs::write(unrelated.join("lock"), b"").unwrap();

        sweep_stale(&indexes);
        assert!(!stale.exists(), "stale dir removed");
        assert!(live.dir.is_dir(), "live dir kept");
        assert!(unrelated.is_dir() && starting.is_dir());
        drop(live);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn estimate_extrapolates_and_flags_decisions() {
        let root = temp_root("estimate");
        let mut src = String::from("name,qty,price\n");
        for i in 0..2000 {
            src.push_str(&format!("item-{i},{},{}.50\n", i % 100, i % 10));
        }
        let source = write_source(&root, src.as_bytes());
        let est = estimate(&source).unwrap();
        assert_eq!(est.file_size, src.len() as u64);
        // The whole file fit in the probe, so the row estimate is near-exact
        // (allowing the truncated-final-record adjustment).
        assert!(
            (est.estimated_rows as i64 - 2001).abs() <= 2,
            "estimated {} rows",
            est.estimated_rows
        );
        assert!(est.estimated_memory > est.file_size);
        assert!(!est.needs_decision, "small file needs no decision");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn bounded_memory_scan_of_many_rows() {
        // A wide-ish synthetic file with 200k rows: the index must hold only
        // offsets (8B/record), not cells. We can't measure RSS portably in a
        // unit test, but we can assert the handle's own footprint is exactly
        // the offset table and that scanning visited everything.
        let mut src = String::with_capacity(6 * 1024 * 1024);
        src.push_str("a,b,c\n");
        for i in 0..200_000 {
            src.push_str(&format!("{i},x{i},y{i}\n"));
        }
        let (indexed, root) = build(src.as_bytes(), DEFAULT_CHUNK_SIZE);
        assert_eq!(indexed.handle.n_data_records(), 200_000);
        assert_eq!(
            indexed.handle.index_bytes(),
            (200_000 + 1) * 8,
            "index stores offsets only"
        );
        let rows = indexed.handle.read_records(199_998, 200_000).unwrap();
        assert_eq!(rows[1], vec!["199999", "x199999", "y199999"]);
        drop(indexed);
        let _ = fs::remove_dir_all(root);
    }
}
