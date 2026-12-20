use super::*;
use crate::commands::recovery::tests::{test_dir, valid_manifest, write_fixture};
use std::cell::Cell;

const TARGET: &str = "/ext/card.nfc";

#[derive(Default)]
struct Fake {
    // None represents a directory. No entry represents an absent path.
    fs: BTreeMap<String, Option<Vec<u8>>>,
    fault: &'static str,
}

impl Fake {
    fn new() -> Self {
        Self {
            fs: BTreeMap::from([("/ext".into(), None)]),
            ..Default::default()
        }
    }

    fn put(&mut self, path: &str, data: &[u8]) {
        self.fs.insert(path.into(), Some(data.to_vec()));
    }

    fn preview(&mut self, manifest: &BackupManifest) -> RestorePreview {
        build_restore_preview(1, manifest, self, &|| false, |_, _| {}).unwrap()
    }
}

impl PreviewDevice for Fake {
    fn inspect(&mut self, path: &DevicePath) -> Result<Option<DeviceSnapshot>> {
        Ok(self.fs.get(path.as_str()).map(|item| match item {
            None => DeviceSnapshot {
                kind: BackupEntryKind::Directory,
                size: 0,
                md5: None,
            },
            Some(data) => DeviceSnapshot {
                kind: BackupEntryKind::File,
                size: data.len() as u64,
                md5: Some(format!("{:x}", md5::Md5::digest(data))),
            },
        }))
    }
}

impl RestoreDevice for Fake {
    fn mkdir(&mut self, path: &DevicePath) -> Result<()> {
        assert!(self.fs.insert(path.to_string(), None).is_none());
        Ok(())
    }

    fn upload(
        &mut self,
        path: &DevicePath,
        reader: &mut dyn Read,
        size: u64,
        _: &dyn Fn() -> bool,
    ) -> Result<()> {
        assert!(path.ends_with(".tmp"));
        let mut bytes = vec![];
        reader.read_to_end(&mut bytes).unwrap();
        assert_eq!(size, bytes.len() as u64);
        if self.fault == "corrupt" {
            bytes.push(0);
        }
        self.put(path, &bytes);
        match self.fault {
            "race" => self.put(TARGET, b"external edit"),
            "cancel" => return Err(FlipperError::TransferCancelled),
            _ => {}
        }
        Ok(())
    }

    fn rename(&mut self, from: &DevicePath, to: &DevicePath) -> Result<()> {
        if self.fault == "reject" && from.ends_with(".tmp") {
            return Err(invalid("rename failed"));
        }
        let bytes = self.fs.remove(from.as_str()).unwrap();
        assert!(self.fs.insert(to.to_string(), bytes).is_none());
        if self.fault == "bad_publish" && from.ends_with(".tmp") {
            self.put(to, b"damaged");
        }
        if self.fault == "lost_ack" && from.ends_with(".tmp") {
            return Err(invalid("timeout"));
        }
        Ok(())
    }

    fn remove(&mut self, path: &DevicePath) -> Result<()> {
        assert!(path.ends_with(".tmp") || path.ends_with(".old"));
        self.fs.remove(path.as_str()).unwrap();
        Ok(())
    }
}

fn confirmed() -> Confirmation {
    Confirmation {
        preview_id: 1,
        confirmed: true,
        allow_overwrites: true,
    }
}

#[test]
fn confirmation_requires_same_session_explicit_overwrites_and_single_use() {
    let manifest = valid_manifest(b"new");
    let mut device = Fake::new();
    device.put(TARGET, b"old");
    let preview = device.preview(&manifest);
    let mut receipt = Some((1, fingerprint(&manifest, &preview).unwrap()));
    for confirmation in [
        Confirmation {
            confirmed: false,
            ..confirmed()
        },
        Confirmation {
            allow_overwrites: false,
            ..confirmed()
        },
        Confirmation {
            preview_id: 2,
            ..confirmed()
        },
    ] {
        assert!(authorize(&mut receipt.clone(), &confirmation, &manifest, &preview).is_err());
    }
    assert!(authorize(&mut None, &confirmed(), &manifest, &preview).is_err());
    authorize(&mut receipt, &confirmed(), &manifest, &preview).unwrap();
    assert!(authorize(&mut receipt, &confirmed(), &manifest, &preview).is_err());
}

#[test]
fn changed_backup_or_device_invalidates_same_action_and_conflicts_block_writes() {
    let manifest = valid_manifest(b"new");
    let mut device = Fake::new();
    device.put(TARGET, b"old");
    let preview = device.preview(&manifest);
    let receipt = Some((1, fingerprint(&manifest, &preview).unwrap()));
    device.put(TARGET, b"alt");
    let changed = device.preview(&manifest);
    assert_eq!(preview.overwrite_count, changed.overwrite_count);
    assert!(authorize(&mut receipt.clone(), &confirmed(), &manifest, &changed).is_err());
    assert!(authorize(
        &mut receipt.clone(),
        &confirmed(),
        &valid_manifest(b"alt"),
        &preview
    )
    .is_err());
    device.fs.insert(TARGET.into(), None);
    let conflict = device.preview(&manifest);
    assert!(authorize(
        &mut Some((1, fingerprint(&manifest, &conflict).unwrap())),
        &confirmed(),
        &manifest,
        &conflict
    )
    .is_err());
}

#[test]
fn missing_parents_are_reviewed_created_in_order_and_skipped_on_repeat() {
    let root = test_dir("restore-nested");
    let mut manifest = valid_manifest(b"");
    manifest.entries.remove(0);
    let target = DevicePath::try_from("/ext/a/b/empty").unwrap();
    manifest.entries[0].relative_path = relative_path_for_device(&target);
    manifest.entries[0].device_path = target.clone();
    manifest.roots = vec![target.clone()];
    write_fixture(&root, &manifest, b"");
    let mut manifest = verify_backup_files(&root, &|| false, |_, _| {}).unwrap();
    include_parents(&mut manifest).unwrap();
    let mut device = Fake::new();
    let preview = device.preview(&manifest);
    assert_eq!(preview.create_count, 3);
    let report = apply(
        &mut device,
        &root,
        &manifest,
        &preview,
        &|| false,
        |_, _| {},
    );
    assert_eq!(
        report.outcomes,
        [
            Outcome::Unchanged,
            Outcome::Created,
            Outcome::Created,
            Outcome::Created
        ]
    );
    assert_eq!(device.fs[target.as_str()], Some(vec![]));
    assert_eq!(device.preview(&manifest).skip_count, 4);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn staged_replacements_handle_corruption_late_edits_cancellation_and_rename_failures() {
    let root = test_dir("restore-replace");
    let manifest = valid_manifest(b"new");
    write_fixture(&root, &manifest, b"new");
    for fault in [
        "",
        "corrupt",
        "race",
        "cancel",
        "reject",
        "lost_ack",
        "bad_publish",
    ] {
        let mut device = Fake::new();
        device.fault = fault;
        device.put(TARGET, b"old");
        let preview = device.preview(&manifest);
        let report = apply(
            &mut device,
            &root,
            &manifest,
            &preview,
            &|| false,
            |_, _| {},
        );
        assert_eq!(report.error.is_none(), fault.is_empty());
        let expected = match fault {
            "" | "lost_ack" => "new",
            "race" => "external edit",
            "bad_publish" => "damaged",
            _ => "old",
        };
        assert_eq!(
            device.fs[TARGET].as_deref(),
            Some(expected.as_bytes()),
            "{fault}"
        );
        if matches!(fault, "lost_ack" | "bad_publish") {
            let (path, backup) = device
                .fs
                .iter()
                .find(|(path, _)| path.ends_with(".old"))
                .unwrap();
            assert_eq!(backup.as_deref(), Some(b"old".as_slice()));
            assert!(report.error.unwrap().contains(path));
        } else {
            assert_eq!(device.fs.len(), 2, "{fault}");
        }
        assert_eq!(
            report.outcomes[1],
            match fault {
                "" => Outcome::Replaced,
                "cancel" => Outcome::Cancelled,
                _ => Outcome::Failed,
            }
        );
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn cancellation_keeps_completed_files_and_marks_unattempted_entries() {
    let root = test_dir("restore-cancel");
    let mut manifest = valid_manifest(b"new");
    write_fixture(&root, &manifest, b"new");
    for name in ["/ext/next", "/ext/other"] {
        let mut dir = manifest.entries[0].clone();
        dir.device_path = DevicePath::try_from(name).unwrap();
        dir.relative_path = relative_path_for_device(&dir.device_path);
        manifest.entries.push(dir);
    }
    let mut device = Fake::new();
    let preview = device.preview(&manifest);
    let stop = Cell::new(false);
    let report = apply(
        &mut device,
        &root,
        &manifest,
        &preview,
        &|| stop.get(),
        |done, _| stop.set(done == 2),
    );
    assert_eq!(
        report.outcomes,
        [
            Outcome::Unchanged,
            Outcome::Created,
            Outcome::Cancelled,
            Outcome::NotRun
        ]
    );
    assert_eq!(device.fs.len(), 2);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn verify_rejects_forged_device_digest_and_stream_rechecks_local_payload() {
    let root = test_dir("restore-changed");
    let mut manifest = valid_manifest(b"new");
    manifest.entries[1].device_md5 = Some("0".repeat(32));
    write_fixture(&root, &manifest, b"new");
    assert!(matches!(
        verify_backup_files(&root, &|| false, |_, _| {}),
        Err(FlipperError::IntegrityMismatch {
            algorithm: "md5",
            ..
        })
    ));
    let manifest = valid_manifest(b"new");
    let mut device = Fake::new();
    let preview = device.preview(&manifest);
    std::fs::write(root.join(&manifest.entries[1].relative_path), b"bad").unwrap();
    let report = apply(
        &mut device,
        &root,
        &manifest,
        &preview,
        &|| false,
        |_, _| {},
    );
    assert_eq!(report.outcomes[1], Outcome::Failed);
    assert_eq!(device.fs.len(), 1);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn rejects_aliases_case_collisions_and_missing_volumes() {
    for name in ["/any/test", "/ext/CARD.NFC", "/ext/trailing."] {
        let mut manifest = valid_manifest(b"test");
        let mut file = manifest.entries[1].clone();
        file.device_path = DevicePath::try_from(name).unwrap();
        manifest.entries.push(file);
        assert!(include_parents(&mut manifest).is_err());
    }
    let manifest = valid_manifest(b"test");
    let preview = Fake::default().preview(&manifest);
    assert_eq!(preview.actions[0].action, RestoreActionKind::TypeConflict);
}

#[test]
fn real_storage_rpcs_stage_verify_swap_and_stop_on_transport_loss() {
    use crate::flipper::storage::tests::{decode_written_messages, RecordingTransport};
    use crate::flipper::transport::TransportKind;
    use crate::{pb, pb::main::Content, pb_storage};

    let missing = |id| pb::Main {
        command_status: STORAGE_NOT_EXIST_STATUS,
        ..RecordingTransport::ok_response(id)
    };
    let digest = |id, bytes: &[u8]| pb::Main {
        content: Some(Content::StorageMd5sumResponse(pb_storage::Md5sumResponse {
            md5sum: format!("{:x}", md5::Md5::digest(bytes)),
        })),
        ..RecordingTransport::ok_response(id)
    };

    let root = test_dir("restore-rpc");
    let contents = vec![42; 8200];
    let manifest = valid_manifest(&contents);
    write_fixture(&root, &manifest, &contents);
    let mut device = Fake::new();
    device.put(TARGET, b"old");
    let preview = device.preview(&manifest);
    for kind in [TransportKind::Serial, TransportKind::Ble] {
        for disconnect in [true, false] {
            let mut replies = vec![
                missing(1),
                RecordingTransport::ok_response(2),
                RecordingTransport::stat_response(3, contents.len() as u32),
                digest(4, &contents),
                missing(5),
                RecordingTransport::stat_response(6, 3),
                digest(7, b"old"),
                RecordingTransport::ok_response(8),
            ];
            if !disconnect {
                replies.push(RecordingTransport::ok_response(9));
                replies.push(RecordingTransport::stat_response(10, contents.len() as u32));
                replies.push(digest(11, &contents));
                replies.push(RecordingTransport::ok_response(12));
            }
            let (wire, writes) = RecordingTransport::with_responses(kind, replies);
            let mut client = FlipperClient::new(Box::new(wire));
            let mut adapter = FlipperRestoreDevice {
                client: &mut client,
                fatal: None,
            };
            let report = apply(
                &mut adapter,
                &root,
                &manifest,
                &preview,
                &|| false,
                |_, _| {},
            );
            let frames = decode_written_messages(&writes.lock().unwrap());
            let mut uploaded = Vec::new();
            let mut staged = String::new();
            let mut original = String::new();
            for frame in &frames {
                match (frame.command_id, frame.content.as_ref().unwrap()) {
                    (1, Content::StorageStatRequest(r)) => {
                        assert!(r.path.ends_with(".tmp"));
                        staged.clone_from(&r.path);
                    }
                    (2, Content::StorageWriteRequest(r)) => {
                        assert_eq!(r.path, staged);
                        uploaded.extend_from_slice(&r.file.as_ref().unwrap().data);
                    }
                    (3, Content::StorageStatRequest(r)) => assert_eq!(r.path, staged),
                    (4, Content::StorageMd5sumRequest(r)) => assert_eq!(r.path, staged),
                    (5, Content::StorageStatRequest(r)) => {
                        assert!(r.path.ends_with(".old"));
                        original.clone_from(&r.path);
                    }
                    (6, Content::StorageStatRequest(r)) => assert_eq!(r.path, TARGET),
                    (7, Content::StorageMd5sumRequest(r)) => assert_eq!(r.path, TARGET),
                    (8, Content::StorageRenameRequest(r)) => {
                        assert_eq!(r.old_path, TARGET);
                        assert_eq!(r.new_path, original);
                    }
                    (9, Content::StorageRenameRequest(r)) => {
                        assert_eq!(r.old_path, staged);
                        assert_eq!(r.new_path, TARGET);
                    }
                    (10, Content::StorageStatRequest(r)) => assert_eq!(r.path, TARGET),
                    (11, Content::StorageMd5sumRequest(r)) => assert_eq!(r.path, TARGET),
                    (12, Content::StorageDeleteRequest(r)) => {
                        assert_eq!(r.path, original);
                        assert!(!r.recursive);
                    }
                    _ => panic!("unexpected RPC during restore"),
                }
            }
            assert_eq!(uploaded, contents);
            assert_eq!(adapter.fatal.is_some(), disconnect);
            if disconnect {
                assert_eq!(frames.last().unwrap().command_id, 9);
                assert!(report.error.unwrap().contains(&original));
                assert_eq!(report.outcomes[1], Outcome::Failed);
            } else {
                assert_eq!(frames.last().unwrap().command_id, 12);
                assert_eq!(report.outcomes[1], Outcome::Replaced);
            }
        }
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn streamed_backup_round_trips_through_the_verified_restore_plan() {
    use crate::flipper::storage::tests::RecordingTransport;
    use crate::flipper::transport::TransportKind;
    use crate::{pb, pb::main::Content, pb_storage};

    let bytes = b"round trip";
    let size = bytes.len() as u32;
    let (wire, _) = RecordingTransport::with_responses(
        TransportKind::Serial,
        vec![
            RecordingTransport::stat_response(1, size),
            pb::Main {
                content: Some(Content::StorageMd5sumResponse(pb_storage::Md5sumResponse {
                    md5sum: format!("{:x}", md5::Md5::digest(bytes)),
                })),
                ..RecordingTransport::ok_response(2)
            },
            RecordingTransport::stat_response(3, size),
            RecordingTransport::read_response(4, bytes[..4].to_vec(), true),
            RecordingTransport::read_response(4, bytes[4..].to_vec(), false),
        ],
    );
    let root = test_dir("restore-roundtrip");
    let destination = root.join("bundle");
    let registry = Arc::new(crate::operation::OperationRegistry::default());
    let id = registry.mint_id(OperationName::Backup).unwrap();
    let lease = registry.begin_with_id(OperationName::Backup, id).unwrap();
    let summary = create_backup(
        &mut FlipperClient::new(Box::new(wire)),
        vec![DevicePath::try_from(TARGET).unwrap()],
        destination.clone(),
        OwnedBackupDirectory::allocate(&destination, id).unwrap(),
        id,
        lease,
        Channel::new(|_| Ok(())),
    )
    .unwrap();
    let mut manifest = verify_backup_files(&destination, &|| false, |_, _| {}).unwrap();
    assert_eq!(manifest.backup_id, summary.backup_id);
    include_parents(&mut manifest).unwrap();
    let mut device = Fake::new();
    let preview = device.preview(&manifest);
    let mut receipt = Some((1, fingerprint(&manifest, &preview).unwrap()));
    authorize(&mut receipt, &confirmed(), &manifest, &preview).unwrap();
    let report = apply(
        &mut device,
        &destination,
        &manifest,
        &preview,
        &|| false,
        |_, _| {},
    );
    assert_eq!(report.outcomes, [Outcome::Unchanged, Outcome::Created]);
    assert_eq!(device.fs[TARGET].as_deref(), Some(bytes.as_slice()));
    std::fs::remove_dir_all(root).unwrap();
}
