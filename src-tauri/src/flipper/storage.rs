use crate::error::{FlipperError, Result};
use crate::flipper::client::FlipperClient;
use crate::flipper::diag;
use crate::flipper::framing::{read_response, write_message};
use crate::flipper::session::check_response;
use crate::flipper::transport::TransportKind;
use crate::pb;
use crate::pb::main::Content;
use crate::pb_storage;
use md5::{Digest, Md5};
use std::io::{Cursor, Read, Write};
use std::time::Duration;

const SERIAL_WRITE_CHUNK_SIZE: usize = 8192;
const BLE_WRITE_CHUNK_SIZE: usize = 512;
const BLE_WRITE_ACK_TIMEOUT: Duration = Duration::from_secs(30);
const NORMAL_RPC_TIMEOUT: Duration = Duration::from_secs(5);

fn write_chunk_size(kind: TransportKind) -> usize {
    match kind {
        TransportKind::Serial => SERIAL_WRITE_CHUNK_SIZE,
        TransportKind::Ble => BLE_WRITE_CHUNK_SIZE,
    }
}

fn read_matching_response(client: &mut FlipperClient, expected_id: u32) -> Result<pb::Main> {
    loop {
        let msg = read_response(&mut *client.transport)?;
        if msg.command_id == expected_id {
            check_response(&msg, expected_id)?;
            return Ok(msg);
        }
        diag::log_event(
            "StorageWriteForeignResponse",
            format!(
                "expected_command_id={} received_command_id={} has_next={}",
                expected_id, msg.command_id, msg.has_next
            ),
        );
    }
}

/// Send a single request and read one response, validating command_id + status.
fn send_single(client: &mut FlipperClient, content: Content) -> Result<pb::Main> {
    let id = client.next_command_id();
    let req = pb::Main {
        command_id: id,
        command_status: 0,
        has_next: false,
        content: Some(content),
    };
    write_message(&mut *client.transport, &req)?;
    let resp = read_response(&mut *client.transport)?;
    check_response(&resp, id)?;
    Ok(resp)
}

/// List the contents of a directory on the Flipper.
pub fn storage_list(client: &mut FlipperClient, path: &str) -> Result<Vec<pb_storage::File>> {
    storage_list_with_limit(client, path, None)
}

/// List a directory while rejecting and draining the response as soon as the
/// decoded entry count crosses `max_entries`. This bounds retained directory
/// metadata for callers walking untrusted device trees.
pub fn storage_list_bounded(
    client: &mut FlipperClient,
    path: &str,
    max_entries: usize,
) -> Result<Vec<pb_storage::File>> {
    storage_list_with_limit(client, path, Some(max_entries))
}

fn storage_list_with_limit(
    client: &mut FlipperClient,
    path: &str,
    max_entries: Option<usize>,
) -> Result<Vec<pb_storage::File>> {
    let id = client.next_command_id();
    let req = pb::Main {
        command_id: id,
        command_status: 0,
        has_next: false,
        content: Some(Content::StorageListRequest(pb_storage::ListRequest {
            path: path.to_string(),
            include_md5: false,
            filter_max_size: 0,
        })),
    };
    write_message(&mut *client.transport, &req)?;

    let mut files = Vec::new();
    loop {
        let msg = read_response(&mut *client.transport)?;
        check_response(&msg, id)?;
        let has_next = msg.has_next;
        if let Some(Content::StorageListResponse(r)) = msg.content {
            if max_entries.is_some_and(|limit| files.len().saturating_add(r.file.len()) > limit) {
                drain_read_stream(client, id, has_next)?;
                return Err(FlipperError::InvalidInput(format!(
                    "device directory listing exceeds the {}-entry limit",
                    max_entries.expect("checked above")
                )));
            }
            files.extend(r.file);
        }
        if !has_next {
            break;
        }
    }
    Ok(files)
}

/// Get metadata for a file or directory.
pub fn storage_stat(client: &mut FlipperClient, path: &str) -> Result<pb_storage::File> {
    let resp = send_single(
        client,
        Content::StorageStatRequest(pb_storage::StatRequest {
            path: path.to_string(),
        }),
    )?;
    match resp.content {
        Some(Content::StorageStatResponse(r)) => r.file.ok_or(FlipperError::UnexpectedResponse),
        _ => Err(FlipperError::UnexpectedResponse),
    }
}

/// Read a file from the Flipper, returning its contents as bytes.
///
/// `on_progress(bytes_received, total_bytes)` is called after each chunk is received,
/// so the caller can report progress upstream (e.g. via Tauri events).
/// `cancelled` is checked between chunks — if set, the transfer aborts early.
pub fn storage_read<F>(
    client: &mut FlipperClient,
    path: &str,
    on_progress: F,
    cancelled: impl Fn() -> bool,
) -> Result<Vec<u8>>
where
    F: Fn(usize, usize),
{
    let mut data = Vec::new();
    storage_read_to_writer(
        client,
        path,
        &mut data,
        None,
        |received, total| on_progress(received as usize, total as usize),
        cancelled,
    )?;
    Ok(data)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageStreamSummary {
    pub bytes: u64,
    pub md5: String,
}

fn md5_hex(hasher: Md5) -> String {
    format!("{:x}", hasher.finalize())
}

fn ensure_integrity(algorithm: &'static str, expected: &str, actual: &str) -> Result<()> {
    if expected.eq_ignore_ascii_case(actual) {
        Ok(())
    } else {
        Err(FlipperError::IntegrityMismatch {
            algorithm,
            expected: expected.to_string(),
            actual: actual.to_string(),
        })
    }
}

fn drain_read_stream(
    client: &mut FlipperClient,
    command_id: u32,
    mut has_next: bool,
) -> Result<()> {
    while has_next {
        let response = read_response(&mut *client.transport)?;
        check_response(&response, command_id)?;
        has_next = response.has_next;
    }
    Ok(())
}

/// Stream a device file into a caller-owned writer while retaining only the
/// current protobuf frame in memory. When an expected MD5 is supplied, the
/// stream is rejected before the caller can commit its temporary file.
pub fn storage_read_to_writer<W, F>(
    client: &mut FlipperClient,
    path: &str,
    writer: &mut W,
    expected_md5: Option<&str>,
    on_progress: F,
    cancelled: impl Fn() -> bool,
) -> Result<StorageStreamSummary>
where
    W: Write,
    F: Fn(u64, u64),
{
    storage_read_to_writer_exact(
        client,
        path,
        writer,
        None,
        expected_md5,
        on_progress,
        cancelled,
    )
}

/// Stream a device file only when its current stat size equals
/// `expected_size`, and reject/drain any frame that would exceed that bound
/// before writing its bytes.
pub fn storage_read_to_writer_exact<W, F>(
    client: &mut FlipperClient,
    path: &str,
    writer: &mut W,
    expected_size: Option<u64>,
    expected_md5: Option<&str>,
    on_progress: F,
    cancelled: impl Fn() -> bool,
) -> Result<StorageStreamSummary>
where
    W: Write,
    F: Fn(u64, u64),
{
    let total_size = storage_stat(client, path)?.size as u64;
    if let Some(expected) = expected_size {
        ensure_integrity("size", &expected.to_string(), &total_size.to_string())?;
    }
    on_progress(0, total_size);

    let id = client.next_command_id();
    let req = pb::Main {
        command_id: id,
        command_status: 0,
        has_next: false,
        content: Some(Content::StorageReadRequest(pb_storage::ReadRequest {
            path: path.to_string(),
        })),
    };
    write_message(&mut *client.transport, &req)?;

    let mut bytes_written = 0u64;
    let mut hasher = Md5::new();
    loop {
        if cancelled() {
            drain_read_stream(client, id, true)?;
            return Err(FlipperError::TransferCancelled);
        }

        let msg = read_response(&mut *client.transport)?;
        check_response(&msg, id)?;
        let has_next = msg.has_next;
        match msg.content {
            Some(Content::StorageReadResponse(r)) if r.file.is_some() => {
                let file = r.file.expect("guarded above");
                let next_size = bytes_written.saturating_add(file.data.len() as u64);
                if next_size > total_size {
                    drain_read_stream(client, id, has_next)?;
                    return Err(FlipperError::IntegrityMismatch {
                        algorithm: "size",
                        expected: total_size.to_string(),
                        actual: next_size.to_string(),
                    });
                }
                if let Err(source) = writer.write_all(&file.data) {
                    drain_read_stream(client, id, has_next)?;
                    return Err(FlipperError::LocalIo {
                        action: "writing downloaded data",
                        source,
                    });
                }
                hasher.update(&file.data);
                bytes_written = next_size;
                on_progress(bytes_written.min(total_size), total_size);
            }
            _ => {
                drain_read_stream(client, id, has_next)?;
                return Err(FlipperError::UnexpectedResponse);
            }
        }
        if !has_next {
            break;
        }
    }

    ensure_integrity("size", &total_size.to_string(), &bytes_written.to_string())?;
    let md5 = md5_hex(hasher);
    if let Some(expected) = expected_md5.filter(|hash| !hash.is_empty()) {
        ensure_integrity("md5", expected, &md5)?;
    }
    Ok(StorageStreamSummary {
        bytes: bytes_written,
        md5,
    })
}

/// Write data to a file on the Flipper.
/// Large files are split into transport-specific chunks, each sent as a
/// separate protobuf frame with the same command_id. BLE follows the official
/// mobile app's 512-byte storage chunks; serial keeps larger 8 KiB chunks.
///
/// `on_progress(bytes_sent, total_bytes)` is called after each chunk is written
/// to the transport, so the caller can report progress upstream.
/// `cancelled` is checked between chunks — if set, the transfer aborts early.
pub fn storage_write<F>(
    client: &mut FlipperClient,
    path: &str,
    data: &[u8],
    on_progress: F,
    cancelled: impl Fn() -> bool,
) -> Result<()>
where
    F: Fn(usize, usize),
{
    let mut reader = Cursor::new(data);
    storage_write_from_reader(
        client,
        path,
        &mut reader,
        data.len() as u64,
        |sent, total| on_progress(sent as usize, total as usize),
        cancelled,
        || Ok(()),
    )?;
    Ok(())
}

fn storage_write_frame(
    client: &mut FlipperClient,
    command_id: u32,
    path: &str,
    data: &[u8],
    has_next: bool,
) -> Result<()> {
    let frame = pb::Main {
        command_id,
        command_status: 0,
        has_next,
        content: Some(Content::StorageWriteRequest(pb_storage::WriteRequest {
            path: path.to_string(),
            file: Some(pb_storage::File {
                r#type: 0,
                name: String::new(),
                size: 0,
                data: data.to_vec(),
                md5sum: String::new(),
            }),
        })),
    };
    write_message(&mut *client.transport, &frame)
}

fn abort_storage_write(client: &mut FlipperClient, command_id: u32, path: &str) -> Result<()> {
    storage_write_frame(client, command_id, path, &[], false)?;
    read_matching_response(client, command_id)?;
    storage_delete(client, path, false)
}

fn cleanup_started_write<T>(
    client: &mut FlipperClient,
    command_id: u32,
    path: &str,
    started: bool,
    error: FlipperError,
) -> Result<T> {
    if started {
        abort_storage_write(client, command_id, path)?;
    }
    Err(error)
}

/// Stream a known-length reader to the device with one transport-sized buffer.
/// Reader errors, early EOF, extra bytes, and cancellation close and remove a
/// partially-started device write without buffering the source file.
pub fn storage_write_from_reader<R, F>(
    client: &mut FlipperClient,
    path: &str,
    reader: &mut R,
    total_bytes: u64,
    on_progress: F,
    cancelled: impl Fn() -> bool,
    before_commit: impl Fn() -> Result<()>,
) -> Result<StorageStreamSummary>
where
    R: Read,
    F: Fn(u64, u64),
{
    let id = client.next_command_id();
    let kind = client.kind();
    let chunk_size = write_chunk_size(kind);
    diag::log_event(
        "StorageWriteStart",
        format!(
            "path={} bytes={} chunk_size={} transport={:?}",
            path, total_bytes, chunk_size, kind
        ),
    );
    on_progress(0, total_bytes);

    let mut buffer = vec![0u8; chunk_size];
    let mut bytes_sent = 0u64;
    let mut started = false;
    let mut hasher = Md5::new();

    while bytes_sent < total_bytes {
        if cancelled() {
            return cleanup_started_write(
                client,
                id,
                path,
                started,
                FlipperError::TransferCancelled,
            );
        }

        let wanted = (total_bytes - bytes_sent).min(chunk_size as u64) as usize;
        let mut filled = 0usize;
        while filled < wanted {
            match reader.read(&mut buffer[filled..wanted]) {
                Ok(0) => {
                    return cleanup_started_write(
                        client,
                        id,
                        path,
                        started,
                        FlipperError::IntegrityMismatch {
                            algorithm: "size",
                            expected: total_bytes.to_string(),
                            actual: (bytes_sent + filled as u64).to_string(),
                        },
                    )
                }
                Ok(read) => filled += read,
                Err(source) => {
                    return cleanup_started_write(
                        client,
                        id,
                        path,
                        started,
                        FlipperError::LocalIo {
                            action: "reading upload source",
                            source,
                        },
                    )
                }
            }
        }

        let is_last = bytes_sent + filled as u64 == total_bytes;
        if is_last {
            let mut extra = [0u8; 1];
            match reader.read(&mut extra) {
                Ok(0) => {}
                Ok(read) => {
                    return cleanup_started_write(
                        client,
                        id,
                        path,
                        started,
                        FlipperError::IntegrityMismatch {
                            algorithm: "size",
                            expected: total_bytes.to_string(),
                            actual: (total_bytes + read as u64).to_string(),
                        },
                    )
                }
                Err(source) => {
                    return cleanup_started_write(
                        client,
                        id,
                        path,
                        started,
                        FlipperError::LocalIo {
                            action: "validating upload source length",
                            source,
                        },
                    )
                }
            }
            if cancelled() {
                return cleanup_started_write(
                    client,
                    id,
                    path,
                    started,
                    FlipperError::TransferCancelled,
                );
            }
            if let Err(error) = before_commit() {
                return cleanup_started_write(client, id, path, started, error);
            }
        }

        storage_write_frame(client, id, path, &buffer[..filled], !is_last)?;
        started = true;
        hasher.update(&buffer[..filled]);
        bytes_sent += filled as u64;
        on_progress(bytes_sent, total_bytes);
    }

    if total_bytes == 0 {
        let mut extra = [0u8; 1];
        match reader.read(&mut extra) {
            Ok(0) => {}
            Ok(read) => {
                return Err(FlipperError::IntegrityMismatch {
                    algorithm: "size",
                    expected: "0".into(),
                    actual: read.to_string(),
                })
            }
            Err(source) => {
                return Err(FlipperError::LocalIo {
                    action: "validating empty upload source",
                    source,
                })
            }
        }
        if cancelled() {
            return Err(FlipperError::TransferCancelled);
        }
        before_commit()?;
        storage_write_frame(client, id, path, &[], false)?;
        on_progress(0, 0);
    }

    // Device responds once with Empty after receiving all chunks
    diag::log_event(
        "StorageWriteAwaitAck",
        format!("command_id={} bytes={}", id, bytes_sent),
    );
    if kind == TransportKind::Ble {
        client.transport.set_timeout(BLE_WRITE_ACK_TIMEOUT)?;
    }
    let ack_result = read_matching_response(client, id);
    if kind == TransportKind::Ble {
        let restore_result = client.transport.set_timeout(NORMAL_RPC_TIMEOUT);
        restore_result?;
    }
    ack_result?;
    diag::log_event(
        "StorageWriteComplete",
        format!("command_id={} bytes={}", id, bytes_sent),
    );
    Ok(StorageStreamSummary {
        bytes: bytes_sent,
        md5: md5_hex(hasher),
    })
}

pub fn storage_md5sum(client: &mut FlipperClient, path: &str) -> Result<String> {
    let response = send_single(
        client,
        Content::StorageMd5sumRequest(pb_storage::Md5sumRequest {
            path: path.to_string(),
        }),
    )?;
    match response.content {
        Some(Content::StorageMd5sumResponse(response)) => Ok(response.md5sum),
        _ => Err(FlipperError::UnexpectedResponse),
    }
}

/// Rename or move a file/directory on the Flipper.
pub fn storage_rename(client: &mut FlipperClient, old_path: &str, new_path: &str) -> Result<()> {
    send_single(
        client,
        Content::StorageRenameRequest(pb_storage::RenameRequest {
            old_path: old_path.to_string(),
            new_path: new_path.to_string(),
        }),
    )?;
    Ok(())
}

/// Create a directory on the Flipper.
pub fn storage_mkdir(client: &mut FlipperClient, path: &str) -> Result<()> {
    send_single(
        client,
        Content::StorageMkdirRequest(pb_storage::MkdirRequest {
            path: path.to_string(),
        }),
    )?;
    Ok(())
}

/// Delete a file or directory on the Flipper.
pub fn storage_delete(client: &mut FlipperClient, path: &str, recursive: bool) -> Result<()> {
    send_single(
        client,
        Content::StorageDeleteRequest(pb_storage::DeleteRequest {
            path: path.to_string(),
            recursive,
        }),
    )?;
    Ok(())
}

/// Recursively sum the size of all files under `path`. Useful for reporting
/// usage of the `/int` namespace, which on modern Flipper firmware is aliased
/// onto the SD card (so `storage_info("/int")` returns the SD card's total/free,
/// not the internal namespace's actual footprint).
pub fn storage_du(client: &mut FlipperClient, path: &str) -> Result<u64> {
    let mut queue: Vec<String> = vec![path.to_string()];
    let mut total: u64 = 0;
    while let Some(dir) = queue.pop() {
        // A missing `/int` (pre-alias firmware, or SD ejected) should surface
        // as zero usage, not a hard error.
        let entries = match storage_list(client, &dir) {
            Ok(v) => v,
            Err(FlipperError::Rpc { .. }) => continue,
            Err(e) => return Err(e),
        };
        for e in entries {
            // FileType::DIR = 1 in the protobuf.
            if e.r#type == 1 {
                let sub = crate::flipper::library_walk::join_path(&dir, &e.name)?;
                queue.push(sub);
            } else {
                total = total.saturating_add(e.size as u64);
            }
        }
    }
    Ok(total)
}

/// Get storage space info (total/free bytes) for a storage path (e.g. "/ext" or "/int").
pub fn storage_info(client: &mut FlipperClient, path: &str) -> Result<(u64, u64)> {
    let resp = send_single(
        client,
        Content::StorageInfoRequest(pb_storage::InfoRequest {
            path: path.to_string(),
        }),
    )?;
    match resp.content {
        Some(Content::StorageInfoResponse(r)) => Ok((r.total_space, r.free_space)),
        _ => Err(FlipperError::UnexpectedResponse),
    }
}

/// Get the modification timestamp of a file (Unix epoch seconds).
pub fn storage_timestamp(client: &mut FlipperClient, path: &str) -> Result<u32> {
    let resp = send_single(
        client,
        Content::StorageTimestampRequest(pb_storage::TimestampRequest {
            path: path.to_string(),
        }),
    )?;
    match resp.content {
        Some(Content::StorageTimestampResponse(r)) => Ok(r.timestamp),
        _ => Err(FlipperError::UnexpectedResponse),
    }
}

/// Extract a .tar archive on the Flipper's filesystem.
pub fn storage_tar_extract(
    client: &mut FlipperClient,
    tar_path: &str,
    out_path: &str,
) -> Result<()> {
    send_single(
        client,
        Content::StorageTarExtractRequest(pb_storage::TarExtractRequest {
            tar_path: tar_path.to_string(),
            out_path: out_path.to_string(),
        }),
    )?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::flipper::framing::read_varint;
    use crate::flipper::transport::{Transport, TransportKind};
    use prost::Message;
    use std::collections::VecDeque;
    use std::io;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    pub(crate) struct RecordingTransport {
        kind: TransportKind,
        writes: Arc<Mutex<Vec<u8>>>,
        reads: VecDeque<u8>,
        timeout_when_empty: bool,
    }

    impl RecordingTransport {
        fn new(kind: TransportKind, response_command_id: u32) -> (Self, Arc<Mutex<Vec<u8>>>) {
            Self::with_responses(kind, vec![Self::ok_response(response_command_id)])
        }

        pub(crate) fn with_responses(
            kind: TransportKind,
            responses: Vec<pb::Main>,
        ) -> (Self, Arc<Mutex<Vec<u8>>>) {
            let writes = Arc::new(Mutex::new(Vec::new()));
            let mut framed = Vec::new();
            for response in responses {
                let encoded = response.encode_to_vec();
                framed.extend_from_slice(&encode_varint(encoded.len() as u64));
                framed.extend_from_slice(&encoded);
            }

            (
                Self {
                    kind,
                    writes: Arc::clone(&writes),
                    reads: framed.into(),
                    timeout_when_empty: false,
                },
                writes,
            )
        }

        pub(crate) fn ok_response(response_command_id: u32) -> pb::Main {
            pb::Main {
                command_id: response_command_id,
                command_status: 0,
                has_next: false,
                content: Some(Content::Empty(pb::Empty {})),
            }
        }

        pub(crate) fn stat_response(response_command_id: u32, size: u32) -> pb::Main {
            pb::Main {
                command_id: response_command_id,
                command_status: 0,
                has_next: false,
                content: Some(Content::StorageStatResponse(pb_storage::StatResponse {
                    file: Some(pb_storage::File {
                        r#type: 0,
                        name: String::new(),
                        size,
                        data: Vec::new(),
                        md5sum: String::new(),
                    }),
                })),
            }
        }

        pub(crate) fn read_response(
            response_command_id: u32,
            data: Vec<u8>,
            has_next: bool,
        ) -> pb::Main {
            pb::Main {
                command_id: response_command_id,
                command_status: 0,
                has_next,
                content: Some(Content::StorageReadResponse(pb_storage::ReadResponse {
                    file: Some(pb_storage::File {
                        r#type: 0,
                        name: String::new(),
                        size: data.len() as u32,
                        data,
                        md5sum: String::new(),
                    }),
                })),
            }
        }

        fn list_response(response_command_id: u32, names: &[&str], has_next: bool) -> pb::Main {
            pb::Main {
                command_id: response_command_id,
                command_status: 0,
                has_next,
                content: Some(Content::StorageListResponse(pb_storage::ListResponse {
                    file: names
                        .iter()
                        .map(|name| pb_storage::File {
                            r#type: 0,
                            name: (*name).into(),
                            size: 1,
                            data: Vec::new(),
                            md5sum: String::new(),
                        })
                        .collect(),
                })),
            }
        }

        fn timeout(kind: TransportKind) -> (Self, Arc<Mutex<Vec<u8>>>) {
            let writes = Arc::new(Mutex::new(Vec::new()));
            (
                Self {
                    kind,
                    writes: Arc::clone(&writes),
                    reads: VecDeque::new(),
                    timeout_when_empty: true,
                },
                writes,
            )
        }
    }

    impl Transport for RecordingTransport {
        fn read_exact(&mut self, buf: &mut [u8]) -> io::Result<()> {
            for slot in buf {
                *slot = self.reads.pop_front().ok_or_else(|| {
                    if self.timeout_when_empty {
                        io::Error::new(io::ErrorKind::TimedOut, "BLE read timeout")
                    } else {
                        io::Error::new(io::ErrorKind::UnexpectedEof, "no response bytes")
                    }
                })?;
            }
            Ok(())
        }

        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let take = buf.len().min(self.reads.len());
            for slot in &mut buf[..take] {
                *slot = self.reads.pop_front().unwrap();
            }
            Ok(take)
        }

        fn write_all(&mut self, buf: &[u8]) -> io::Result<()> {
            self.writes.lock().unwrap().extend_from_slice(buf);
            Ok(())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }

        fn set_timeout(&mut self, _dur: Duration) -> io::Result<()> {
            Ok(())
        }

        fn unread(&mut self, bytes: &[u8]) {
            for b in bytes.iter().rev() {
                self.reads.push_front(*b);
            }
        }

        fn kind(&self) -> TransportKind {
            self.kind
        }
    }

    fn encode_varint(mut value: u64) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            let byte = (value & 0x7f) as u8;
            value >>= 7;
            if value == 0 {
                out.push(byte);
                break;
            }
            out.push(byte | 0x80);
        }
        out
    }

    pub(crate) fn decode_written_messages(bytes: &[u8]) -> Vec<pb::Main> {
        struct CursorTransport {
            bytes: VecDeque<u8>,
        }

        impl Transport for CursorTransport {
            fn read_exact(&mut self, buf: &mut [u8]) -> io::Result<()> {
                for slot in buf {
                    *slot = self
                        .bytes
                        .pop_front()
                        .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "no bytes"))?;
                }
                Ok(())
            }

            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                let take = buf.len().min(self.bytes.len());
                for slot in &mut buf[..take] {
                    *slot = self.bytes.pop_front().unwrap();
                }
                Ok(take)
            }

            fn write_all(&mut self, _buf: &[u8]) -> io::Result<()> {
                Ok(())
            }

            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }

            fn set_timeout(&mut self, _dur: Duration) -> io::Result<()> {
                Ok(())
            }

            fn unread(&mut self, bytes: &[u8]) {
                for b in bytes.iter().rev() {
                    self.bytes.push_front(*b);
                }
            }

            fn kind(&self) -> TransportKind {
                TransportKind::Serial
            }
        }

        let mut t = CursorTransport {
            bytes: bytes.iter().copied().collect(),
        };
        let mut messages = Vec::new();
        while !t.bytes.is_empty() {
            let len = read_varint(&mut t).unwrap() as usize;
            let mut body = vec![0; len];
            t.read_exact(&mut body).unwrap();
            messages.push(pb::Main::decode(body.as_slice()).unwrap());
        }
        messages
    }

    fn digest(bytes: &[u8]) -> String {
        let mut hasher = Md5::new();
        hasher.update(bytes);
        md5_hex(hasher)
    }

    fn read_responses(data: &[u8], chunk_size: usize) -> Vec<pb::Main> {
        let mut responses = vec![RecordingTransport::stat_response(1, data.len() as u32)];
        if data.is_empty() {
            responses.push(RecordingTransport::read_response(2, Vec::new(), false));
            return responses;
        }
        let chunks = data.chunks(chunk_size).collect::<Vec<_>>();
        for (index, chunk) in chunks.iter().enumerate() {
            responses.push(RecordingTransport::read_response(
                2,
                chunk.to_vec(),
                index + 1 != chunks.len(),
            ));
        }
        responses
    }

    struct FailingReader {
        data: Vec<u8>,
        position: usize,
        fail_at: usize,
    }

    impl Read for FailingReader {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            if self.position >= self.fail_at {
                return Err(io::Error::other("reader failed"));
            }
            let available = self
                .fail_at
                .saturating_sub(self.position)
                .min(self.data.len().saturating_sub(self.position));
            let take = available.min(buffer.len());
            buffer[..take].copy_from_slice(&self.data[self.position..self.position + take]);
            self.position += take;
            Ok(take)
        }
    }

    struct FailingWriter {
        written: Vec<u8>,
        fail_at: usize,
    }

    impl Write for FailingWriter {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            if self.written.len() >= self.fail_at {
                return Err(io::Error::other("writer failed"));
            }
            let take = data.len().min(self.fail_at - self.written.len());
            self.written.extend_from_slice(&data[..take]);
            Ok(take)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn streaming_upload_covers_empty_exact_boundary_boundary_plus_one_and_multi_chunk() {
        for size in [
            0,
            SERIAL_WRITE_CHUNK_SIZE,
            SERIAL_WRITE_CHUNK_SIZE + 1,
            3 * SERIAL_WRITE_CHUNK_SIZE + 17,
        ] {
            let (transport, writes) = RecordingTransport::new(TransportKind::Serial, 1);
            let mut client = FlipperClient::new(Box::new(transport));
            let data = vec![0x5a; size];
            let mut reader = Cursor::new(data.as_slice());
            let progress = Arc::new(Mutex::new(Vec::new()));
            let progress_callback = Arc::clone(&progress);

            let summary = storage_write_from_reader(
                &mut client,
                "/ext/test.bin",
                &mut reader,
                size as u64,
                |sent, total| progress_callback.lock().unwrap().push((sent, total)),
                || false,
                || Ok(()),
            )
            .unwrap();

            assert_eq!(summary.bytes, size as u64);
            assert_eq!(summary.md5, digest(&data));
            let frames = decode_written_messages(&writes.lock().unwrap());
            let expected_frames = if size == 0 {
                1
            } else {
                size.div_ceil(SERIAL_WRITE_CHUNK_SIZE)
            };
            assert_eq!(frames.len(), expected_frames, "size={size}");
            for (index, frame) in frames.iter().enumerate() {
                let Some(Content::StorageWriteRequest(request)) = &frame.content else {
                    panic!("expected write frame");
                };
                assert!(request.file.as_ref().unwrap().data.len() <= SERIAL_WRITE_CHUNK_SIZE);
                assert_eq!(frame.has_next, index + 1 != frames.len());
            }
            let progress = progress.lock().unwrap();
            assert_eq!(progress.first(), Some(&(0, size as u64)));
            assert_eq!(progress.last(), Some(&(size as u64, size as u64)));
            assert!(progress.windows(2).all(|pair| pair[0].0 <= pair[1].0));
        }
    }

    #[test]
    fn streaming_download_covers_empty_exact_boundary_boundary_plus_one_and_multi_chunk() {
        for size in [
            0,
            SERIAL_WRITE_CHUNK_SIZE,
            SERIAL_WRITE_CHUNK_SIZE + 1,
            3 * SERIAL_WRITE_CHUNK_SIZE + 17,
        ] {
            let data = vec![0x6b; size];
            let responses = read_responses(&data, SERIAL_WRITE_CHUNK_SIZE);
            let (transport, _) =
                RecordingTransport::with_responses(TransportKind::Serial, responses);
            let mut client = FlipperClient::new(Box::new(transport));
            let mut output = Vec::new();
            let progress = Arc::new(Mutex::new(Vec::new()));
            let progress_callback = Arc::clone(&progress);

            let summary = storage_read_to_writer(
                &mut client,
                "/ext/test.bin",
                &mut output,
                Some(&digest(&data)),
                |received, total| progress_callback.lock().unwrap().push((received, total)),
                || false,
            )
            .unwrap();

            assert_eq!(output, data);
            assert_eq!(summary.bytes, size as u64);
            assert_eq!(summary.md5, digest(&output));
            let progress = progress.lock().unwrap();
            assert_eq!(progress.first(), Some(&(0, size as u64)));
            assert_eq!(progress.last(), Some(&(size as u64, size as u64)));
            assert!(progress.windows(2).all(|pair| pair[0].0 <= pair[1].0));
        }
    }

    #[test]
    fn bounded_listing_rejects_and_drains_before_retaining_excess_entries() {
        let responses = vec![
            RecordingTransport::list_response(1, &["a", "b"], true),
            RecordingTransport::list_response(1, &["c"], false),
            RecordingTransport::stat_response(2, 9),
        ];
        let (transport, _) = RecordingTransport::with_responses(TransportKind::Serial, responses);
        let mut client = FlipperClient::new(Box::new(transport));

        assert!(matches!(
            storage_list_bounded(&mut client, "/ext", 1),
            Err(FlipperError::InvalidInput(_))
        ));
        assert_eq!(storage_stat(&mut client, "/ext/next").unwrap().size, 9);
    }

    #[test]
    fn streamed_download_rejects_declared_size_overflow_before_writer_io() {
        let responses = vec![
            RecordingTransport::stat_response(1, 3),
            RecordingTransport::read_response(2, vec![1, 2, 3, 4], false),
        ];
        let (transport, _) = RecordingTransport::with_responses(TransportKind::Serial, responses);
        let mut client = FlipperClient::new(Box::new(transport));
        let mut output = Vec::new();

        assert!(matches!(
            storage_read_to_writer_exact(
                &mut client,
                "/ext/test.bin",
                &mut output,
                Some(3),
                None,
                |_, _| {},
                || false,
            ),
            Err(FlipperError::IntegrityMismatch {
                algorithm: "size",
                ..
            })
        ));
        assert!(output.is_empty());
    }

    #[test]
    fn streaming_upload_cancellation_and_reader_failure_abort_partial_device_file() {
        for reader_fails in [false, true] {
            let responses = vec![
                RecordingTransport::ok_response(1),
                RecordingTransport::ok_response(2),
            ];
            let (transport, writes) =
                RecordingTransport::with_responses(TransportKind::Serial, responses);
            let mut client = FlipperClient::new(Box::new(transport));
            let data = vec![0x7c; SERIAL_WRITE_CHUNK_SIZE * 2];
            let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let cancel_after_first = Arc::clone(&cancelled);

            let error = if reader_fails {
                let mut reader = FailingReader {
                    data,
                    position: 0,
                    fail_at: SERIAL_WRITE_CHUNK_SIZE,
                };
                storage_write_from_reader(
                    &mut client,
                    "/ext/test.bin",
                    &mut reader,
                    (SERIAL_WRITE_CHUNK_SIZE * 2) as u64,
                    |_, _| {},
                    || false,
                    || Ok(()),
                )
                .unwrap_err()
            } else {
                let mut reader = Cursor::new(data);
                storage_write_from_reader(
                    &mut client,
                    "/ext/test.bin",
                    &mut reader,
                    (SERIAL_WRITE_CHUNK_SIZE * 2) as u64,
                    |sent, _| {
                        if sent > 0 {
                            cancel_after_first.store(true, std::sync::atomic::Ordering::Release);
                        }
                    },
                    || cancelled.load(std::sync::atomic::Ordering::Acquire),
                    || Ok(()),
                )
                .unwrap_err()
            };

            assert!(matches!(
                error,
                FlipperError::LocalIo { .. } | FlipperError::TransferCancelled
            ));
            let frames = decode_written_messages(&writes.lock().unwrap());
            assert!(matches!(
                &frames[0].content,
                Some(Content::StorageWriteRequest(_))
            ));
            assert!(matches!(
                &frames[1].content,
                Some(Content::StorageWriteRequest(_))
            ));
            assert!(!frames[1].has_next);
            assert!(matches!(
                &frames[2].content,
                Some(Content::StorageDeleteRequest(_))
            ));
        }
    }

    #[test]
    fn streaming_upload_commit_barrier_failure_aborts_partial_device_file() {
        let responses = vec![
            RecordingTransport::ok_response(1),
            RecordingTransport::ok_response(2),
        ];
        let (transport, writes) =
            RecordingTransport::with_responses(TransportKind::Serial, responses);
        let mut client = FlipperClient::new(Box::new(transport));
        let data = vec![0x4d; SERIAL_WRITE_CHUNK_SIZE * 2];
        let mut reader = Cursor::new(data);

        let error = storage_write_from_reader(
            &mut client,
            "/ext/test.bin",
            &mut reader,
            (SERIAL_WRITE_CHUNK_SIZE * 2) as u64,
            |_, _| {},
            || false,
            || Err(FlipperError::TransferCancelled),
        )
        .unwrap_err();

        assert!(matches!(error, FlipperError::TransferCancelled));
        let frames = decode_written_messages(&writes.lock().unwrap());
        assert_eq!(frames.len(), 3);
        let Some(Content::StorageWriteRequest(first)) = &frames[0].content else {
            panic!("expected initial upload frame");
        };
        assert_eq!(
            first.file.as_ref().unwrap().data.len(),
            SERIAL_WRITE_CHUNK_SIZE
        );
        assert!(frames[0].has_next);
        let Some(Content::StorageWriteRequest(abort)) = &frames[1].content else {
            panic!("expected terminal abort frame");
        };
        assert!(abort.file.as_ref().unwrap().data.is_empty());
        assert!(!frames[1].has_next);
        assert!(matches!(
            &frames[2].content,
            Some(Content::StorageDeleteRequest(_))
        ));
    }

    #[test]
    fn streaming_download_writer_failure_and_cancel_drain_the_response_stream() {
        for writer_fails in [false, true] {
            let data = vec![0x3d; SERIAL_WRITE_CHUNK_SIZE * 2];
            let mut responses = read_responses(&data, SERIAL_WRITE_CHUNK_SIZE);
            responses.push(RecordingTransport::stat_response(3, 9));
            let (transport, _) =
                RecordingTransport::with_responses(TransportKind::Serial, responses);
            let mut client = FlipperClient::new(Box::new(transport));
            let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let cancel_after_first = Arc::clone(&cancelled);

            let error = if writer_fails {
                let mut writer = FailingWriter {
                    written: Vec::new(),
                    fail_at: SERIAL_WRITE_CHUNK_SIZE,
                };
                storage_read_to_writer(
                    &mut client,
                    "/ext/test.bin",
                    &mut writer,
                    None,
                    |_, _| {},
                    || false,
                )
                .unwrap_err()
            } else {
                let mut writer = Vec::new();
                storage_read_to_writer(
                    &mut client,
                    "/ext/test.bin",
                    &mut writer,
                    None,
                    |received, _| {
                        if received > 0 {
                            cancel_after_first.store(true, std::sync::atomic::Ordering::Release);
                        }
                    },
                    || cancelled.load(std::sync::atomic::Ordering::Acquire),
                )
                .unwrap_err()
            };
            assert!(matches!(
                error,
                FlipperError::LocalIo { .. } | FlipperError::TransferCancelled
            ));
            assert_eq!(storage_stat(&mut client, "/ext/next.bin").unwrap().size, 9);
        }
    }

    #[test]
    fn streaming_integrity_rejects_hash_size_and_source_length_mismatch() {
        let data = b"integrity".to_vec();
        let (transport, _) = RecordingTransport::with_responses(
            TransportKind::Serial,
            read_responses(&data, SERIAL_WRITE_CHUNK_SIZE),
        );
        let mut client = FlipperClient::new(Box::new(transport));
        let mut output = Vec::new();
        assert!(matches!(
            storage_read_to_writer(
                &mut client,
                "/ext/test.bin",
                &mut output,
                Some("00000000000000000000000000000000"),
                |_, _| {},
                || false,
            ),
            Err(FlipperError::IntegrityMismatch {
                algorithm: "md5",
                ..
            })
        ));

        let responses = vec![
            RecordingTransport::stat_response(1, 99),
            RecordingTransport::read_response(2, data.clone(), false),
        ];
        let (transport, _) = RecordingTransport::with_responses(TransportKind::Serial, responses);
        let mut client = FlipperClient::new(Box::new(transport));
        assert!(matches!(
            storage_read_to_writer(
                &mut client,
                "/ext/test.bin",
                &mut Vec::new(),
                None,
                |_, _| {},
                || false,
            ),
            Err(FlipperError::IntegrityMismatch {
                algorithm: "size",
                ..
            })
        ));

        let (transport, _) = RecordingTransport::new(TransportKind::Serial, 1);
        let mut client = FlipperClient::new(Box::new(transport));
        let mut extra = Cursor::new(vec![1u8; SERIAL_WRITE_CHUNK_SIZE + 1]);
        assert!(matches!(
            storage_write_from_reader(
                &mut client,
                "/ext/test.bin",
                &mut extra,
                SERIAL_WRITE_CHUNK_SIZE as u64,
                |_, _| {},
                || false,
                || Ok(()),
            ),
            Err(FlipperError::IntegrityMismatch {
                algorithm: "size",
                ..
            })
        ));
    }

    #[test]
    fn ble_storage_write_uses_512_byte_payload_chunks() {
        let (transport, writes) = RecordingTransport::new(TransportKind::Ble, 1);
        let mut client = FlipperClient::new(Box::new(transport));
        let data = vec![0x42; 80 * 1024];

        storage_write(
            &mut client,
            "/ext/apps/ACAB/app.fap",
            &data,
            |_, _| {},
            || false,
        )
        .unwrap();

        let written = writes.lock().unwrap().clone();
        let frames = decode_written_messages(&written);
        assert_eq!(frames.len(), 160); // 80 * 1024 / 512
        for (i, frame) in frames.iter().enumerate() {
            assert_eq!(frame.command_id, 1);
            assert_eq!(frame.has_next, i + 1 != frames.len());
            let Some(Content::StorageWriteRequest(req)) = &frame.content else {
                panic!("expected StorageWriteRequest");
            };
            assert_eq!(req.file.as_ref().unwrap().data.len(), BLE_WRITE_CHUNK_SIZE);
        }
    }

    #[test]
    fn serial_storage_write_keeps_8k_payload_chunks() {
        let (transport, writes) = RecordingTransport::new(TransportKind::Serial, 1);
        let mut client = FlipperClient::new(Box::new(transport));
        let data = vec![0x42; 80 * 1024];

        storage_write(
            &mut client,
            "/ext/apps/ACAB/app.fap",
            &data,
            |_, _| {},
            || false,
        )
        .unwrap();

        let written = writes.lock().unwrap().clone();
        let frames = decode_written_messages(&written);
        assert_eq!(frames.len(), 10); // 80 * 1024 / 8192
        for (i, frame) in frames.iter().enumerate() {
            assert_eq!(frame.command_id, 1);
            assert_eq!(frame.has_next, i + 1 != frames.len());
            let Some(Content::StorageWriteRequest(req)) = &frame.content else {
                panic!("expected StorageWriteRequest");
            };
            assert_eq!(
                req.file.as_ref().unwrap().data.len(),
                SERIAL_WRITE_CHUNK_SIZE
            );
        }
    }

    #[test]
    fn storage_write_final_ack_timeout_is_error_after_chunks() {
        let (transport, writes) = RecordingTransport::timeout(TransportKind::Ble);
        let mut client = FlipperClient::new(Box::new(transport));
        let data = vec![0x42; 1024];
        let progress = Arc::new(Mutex::new(Vec::new()));
        let progress_for_callback = Arc::clone(&progress);

        let err = storage_write(
            &mut client,
            "/ext/apps/ACAB/app.fap",
            &data,
            |sent, total| progress_for_callback.lock().unwrap().push((sent, total)),
            || false,
        )
        .unwrap_err();

        assert!(matches!(err, FlipperError::Io(ref io) if io.kind() == io::ErrorKind::TimedOut));

        let written = writes.lock().unwrap().clone();
        let frames = decode_written_messages(&written);
        assert_eq!(frames.len(), 2); // BLE uses 512-byte storage chunks.
        assert_eq!(progress.lock().unwrap().last(), Some(&(1024, 1024)));
    }

    #[test]
    fn storage_write_ignores_foreign_response_before_matching_ack() {
        let responses = vec![
            RecordingTransport::ok_response(99),
            RecordingTransport::ok_response(1),
        ];
        let (transport, writes) = RecordingTransport::with_responses(TransportKind::Ble, responses);
        let mut client = FlipperClient::new(Box::new(transport));
        let data = vec![0x42; 512];

        storage_write(
            &mut client,
            "/ext/apps/ACAB/app.fap",
            &data,
            |_, _| {},
            || false,
        )
        .unwrap();

        let written = writes.lock().unwrap().clone();
        let frames = decode_written_messages(&written);
        assert_eq!(frames.len(), 1);
    }
}
