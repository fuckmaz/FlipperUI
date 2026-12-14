//! Path / extension / exclusion helpers shared by every per-library scanner.
//!
//! Each `flipper/<lib>.rs` (nfc, rfid, infrared, subghz, badusb, apps) used to
//! carry near-identical copies of these. Centralising them here means a fix to
//! the path-rebuild or exclusion semantics lands in one place — and adding the
//! next library doesn't grow the duplication count.

use crate::commands::path::DevicePath;
use crate::error::Result;

/// Metadata discovered once by the cooperative directory index and reused by
/// prewalk plus every library parser.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IndexedFile {
    pub path: String,
    pub root: String,
    pub size: u32,
    pub md5: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IndexedDirectory {
    pub path: String,
    pub entry_count: u32,
    pub largest_file: Option<IndexedFile>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DirectoryIndex {
    pub directories: Vec<IndexedDirectory>,
    pub files: Vec<IndexedFile>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CacheIntegrity {
    TimestampAndSize,
    TimestampSizeAndMd5,
}

/// One freshness rule shared by all six libraries. MD5 is deliberately
/// selective: when the device advertises a digest for an integrity-sensitive
/// file it must match; firmware that omits list digests falls back to the
/// timestamp+size contract instead of forcing a full read on every scan.
pub fn cache_is_fresh(
    cached_mtime: Option<u32>,
    cached_size: u32,
    cached_md5: Option<&str>,
    current_mtime: Option<u32>,
    file: &IndexedFile,
    integrity: CacheIntegrity,
) -> bool {
    let metadata_matches =
        current_mtime.is_some() && cached_mtime == current_mtime && cached_size == file.size;
    if !metadata_matches {
        return false;
    }
    match (integrity, file.md5.as_deref()) {
        (CacheIntegrity::TimestampSizeAndMd5, Some(current_md5)) => cached_md5 == Some(current_md5),
        _ => true,
    }
}

/// Progress callback fired after each parsed file. `scanned` ≤ `total`.
/// Re-exported under the same alias each scanner already used so call sites
/// don't need to change.
/// True if `path` is `excluded` itself or sits underneath an `excluded`
/// entry. Trailing slashes on entries are tolerated.
pub fn is_excluded(path: &str, excluded: &[String]) -> bool {
    excluded.iter().any(|ex| {
        let ex = ex.trim_end_matches('/');
        path == ex || path.starts_with(&format!("{ex}/"))
    })
}

/// Case-insensitive extension match. `ext_with_dot` must include the leading
/// dot (e.g. `".nfc"`, `".rfid"`).
pub fn has_extension_ci(name: &str, ext_with_dot: &str) -> bool {
    name.len() >= ext_with_dot.len()
        && name[name.len() - ext_with_dot.len()..].eq_ignore_ascii_case(ext_with_dot)
}

/// Validate a child name returned by StorageList before rebuilding a path.
///
/// The device should return plain names, not paths. Rejecting separators and
/// dot segments keeps a malformed response from escaping the scanned root or
/// writing outside the selected local download directory.
pub fn validate_child_name(child: &str) -> Result<()> {
    crate::commands::path::validate_child_name(child)
}

/// Concatenate `parent` and `child` with exactly one `/` between them.
pub fn join_path(parent: &str, child: &str) -> Result<String> {
    DevicePath::try_from(parent)?
        .join_child(child)
        .map(DevicePath::into_string)
}

/// Extend an already-validated device path with one device-provided basename.
pub fn join_device_path(parent: &DevicePath, child: &str) -> Result<DevicePath> {
    parent.join_child(child)
}

/// Last path segment, mirroring POSIX `basename`. Falls back to the whole
/// string when there is no `/`.
pub fn file_basename(path: &str) -> &str {
    path.rsplit_once('/').map(|(_, b)| b).unwrap_or(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excluded_self_and_descendants() {
        let excluded = vec!["/ext/foo".to_string()];
        assert!(is_excluded("/ext/foo", &excluded));
        assert!(is_excluded("/ext/foo/bar", &excluded));
        assert!(!is_excluded("/ext/foobar", &excluded));
        assert!(!is_excluded("/ext/other", &excluded));
    }

    #[test]
    fn extension_match_is_case_insensitive() {
        assert!(has_extension_ci("a.nfc", ".nfc"));
        assert!(has_extension_ci("A.NFC", ".nfc"));
        assert!(has_extension_ci("file.RFID", ".rfid"));
        assert!(!has_extension_ci("a.nf", ".nfc"));
        assert!(!has_extension_ci("nfc", ".nfc"));
    }

    #[test]
    fn join_path_handles_trailing_slash() {
        assert_eq!(join_path("/ext/nfc", "x.nfc").unwrap(), "/ext/nfc/x.nfc");
        assert_eq!(join_path("/ext/nfc/", "x.nfc").unwrap(), "/ext/nfc/x.nfc");
    }

    #[test]
    fn typed_join_keeps_the_parent_validated() {
        let parent = DevicePath::try_from("/ext//nfc").unwrap();
        assert_eq!(
            join_device_path(&parent, "x.nfc").unwrap().as_str(),
            "/ext/nfc/x.nfc"
        );
    }

    #[test]
    fn child_name_rejects_path_segments() {
        for name in ["", ".", "..", "../x", "a/b", "a\\b"] {
            assert!(validate_child_name(name).is_err(), "should reject {name:?}");
        }
        assert!(validate_child_name("foo..bar").is_ok());
    }

    #[test]
    fn basename_strips_directory() {
        assert_eq!(file_basename("/ext/nfc/x.nfc"), "x.nfc");
        assert_eq!(file_basename("x.nfc"), "x.nfc");
    }

    #[test]
    fn freshness_requires_timestamp_and_size_for_every_library() {
        let file = IndexedFile {
            path: "/ext/nfc/card.nfc".into(),
            root: "/ext/nfc".into(),
            size: 42,
            md5: None,
        };
        assert!(cache_is_fresh(
            Some(7),
            42,
            None,
            Some(7),
            &file,
            CacheIntegrity::TimestampAndSize,
        ));
        assert!(!cache_is_fresh(
            Some(7),
            41,
            None,
            Some(7),
            &file,
            CacheIntegrity::TimestampAndSize,
        ));
        assert!(!cache_is_fresh(
            Some(6),
            42,
            None,
            Some(7),
            &file,
            CacheIntegrity::TimestampAndSize,
        ));
    }

    #[test]
    fn md5_policy_is_selective_and_deterministic() {
        let mut file = IndexedFile {
            path: "/ext/apps/demo.fap".into(),
            root: "/ext/apps".into(),
            size: 99,
            md5: Some("new-digest".into()),
        };
        assert!(!cache_is_fresh(
            Some(10),
            99,
            Some("old-digest"),
            Some(10),
            &file,
            CacheIntegrity::TimestampSizeAndMd5,
        ));
        assert!(cache_is_fresh(
            Some(10),
            99,
            Some("new-digest"),
            Some(10),
            &file,
            CacheIntegrity::TimestampSizeAndMd5,
        ));
        file.md5 = None;
        assert!(cache_is_fresh(
            Some(10),
            99,
            None,
            Some(10),
            &file,
            CacheIntegrity::TimestampSizeAndMd5,
        ));
    }
}
