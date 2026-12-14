//! Pre-scan directory size/density walk.
//!
//! Runs before a real library scan to surface directories that are likely to
//! make the scan slow or hostile: the Flipper FatFS exposes a per-directory
//! entry-count ceiling around 254, and individual files past ~1 MiB read very
//! slowly over BLE. The frontend uses the flagged set to ask the user which
//! directories to exclude before kicking off the full scan.
//!
//! This module only issues `StorageList` calls — no file contents are read.

use serde::Serialize;

use crate::flipper::library_walk::{self, DirectoryIndex};

/// Directory direct-children cap on the Flipper FatFS. Stock firmware
/// degrades sharply once a directory crosses this; 254 is the common ceiling
/// reported on qFlipper and the Flipper Zero docs.
pub const MAX_DIR_ENTRIES: u32 = 254;
/// File-size threshold for flagging a directory because of an outsized child.
/// 1 MiB picks up the rare-but-painful BadUSB scripts, large `.fap`s, and
/// experimental Sub-GHz captures without flooding the modal with mundane files.
pub const LARGE_FILE_BYTES: u64 = 1_048_576;

/// One row in the prewalk result. A single directory may be flagged for one
/// or both reasons (entry count, or having a >1 MiB file inside it).
#[derive(Clone, Debug, Serialize)]
pub struct DirStat {
    pub path: String,
    pub entry_count: u32,
    /// Largest file directly inside this directory (None when the dir has no
    /// files, only subdirs).
    pub largest_file: Option<LargestFile>,
}

#[derive(Clone, Debug, Serialize)]
pub struct LargestFile {
    pub name: String,
    pub size: u64,
}

/// Convert the same directory index consumed by scans into prewalk rows.
pub fn from_index(index: DirectoryIndex) -> Vec<DirStat> {
    index
        .directories
        .into_iter()
        .map(|directory| DirStat {
            path: directory.path,
            entry_count: directory.entry_count,
            largest_file: directory.largest_file.map(|file| LargestFile {
                name: library_walk::file_basename(&file.path).to_string(),
                size: file.size as u64,
            }),
        })
        .collect()
}

/// Filter a full prewalk result down to the rows the modal cares about.
pub fn flagged(stats: Vec<DirStat>) -> Vec<DirStat> {
    stats
        .into_iter()
        .filter(|s| {
            s.entry_count >= MAX_DIR_ENTRIES
                || s.largest_file
                    .as_ref()
                    .is_some_and(|f| f.size > LARGE_FILE_BYTES)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(path: &str, entry_count: u32, largest_size: Option<u64>) -> DirStat {
        DirStat {
            path: path.to_string(),
            entry_count,
            largest_file: largest_size.map(|size| LargestFile {
                name: "x".to_string(),
                size,
            }),
        }
    }

    #[test]
    fn flagged_picks_dense_dirs() {
        let stats = vec![
            dir("/a", MAX_DIR_ENTRIES, None),
            dir("/b", MAX_DIR_ENTRIES - 1, None),
        ];
        let out = flagged(stats);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].path, "/a");
    }

    #[test]
    fn flagged_picks_large_file_dirs() {
        let stats = vec![
            dir("/a", 5, Some(LARGE_FILE_BYTES + 1)),
            dir("/b", 5, Some(LARGE_FILE_BYTES)),
            dir("/c", 5, None),
        ];
        let out = flagged(stats);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].path, "/a");
    }

    #[test]
    fn flagged_picks_dirs_meeting_either_condition() {
        let stats = vec![
            dir("/dense", MAX_DIR_ENTRIES + 10, Some(100)),
            dir("/heavy", 3, Some(LARGE_FILE_BYTES * 4)),
            dir("/quiet", 10, Some(1024)),
        ];
        let out = flagged(stats);
        assert_eq!(out.len(), 2);
        assert!(out.iter().any(|s| s.path == "/dense"));
        assert!(out.iter().any(|s| s.path == "/heavy"));
    }
}
