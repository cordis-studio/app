import os
from pathlib import Path
import tarfile
import tempfile
import unittest

from legacy_archives_mount import validate_manifest
from legacy_archives_relocate import inventory, verify_tree


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.snapshot = Path(self.temp.name) / 'snapshot'
        self.snapshot.mkdir(mode=0o700)
        (self.snapshot / 'data').mkdir()
        (self.snapshot / 'storage').mkdir()
        (self.snapshot / 'data' / 'record').write_bytes(b'fixture data')
        (self.snapshot / 'metadata.json').write_bytes(b'{}')
        self.archive = self.snapshot / 'backup.tar'
        with tarfile.open(self.archive, 'w:') as out:
            for name in ('data', 'storage', 'metadata.json'):
                out.add(self.snapshot / name, arcname=name)

    def tearDown(self):
        self.temp.cleanup()

    def test_archive_matches_independent_snapshot_and_detects_changes(self):
        signature = verify_tree(self.snapshot, self.archive, owner=os.getuid())
        self.assertEqual(signature, inventory(self.snapshot, owner=os.getuid())[1])
        (self.snapshot / 'data' / 'record').write_bytes(b'changed data')
        with self.assertRaisesRegex(RuntimeError, 'archive_'):
            verify_tree(self.snapshot, self.archive, owner=os.getuid())

    def test_unexpected_archive_members_are_rejected(self):
        with tarfile.open(self.archive, 'w:') as out:
            for name in ('data', 'storage', 'metadata.json'):
                out.add(self.snapshot / name, arcname=name)
            extra = tarfile.TarInfo('../escape')
            out.addfile(extra)
        with self.assertRaisesRegex(RuntimeError, 'archive_contents_invalid'):
            verify_tree(self.snapshot, self.archive, owner=os.getuid())

    def test_symlinked_snapshot_content_is_rejected(self):
        (self.snapshot / 'data' / 'link').symlink_to('/tmp')
        with self.assertRaisesRegex(RuntimeError, 'snapshot_entry_invalid'):
            inventory(self.snapshot, owner=os.getuid())

    def test_mount_manifest_requires_unique_known_names_and_exact_identifiers(self):
        entry = {'name': 'single-av-preview-' + 'a' * 32, 'sha256': 'b' * 64,
                 'size': 100, 'copyInode': 42}
        valid = {'version': 1, 'volumeId': 'c' * 32, 'transaction': 'd' * 32,
                 'archives': [entry]}
        self.assertEqual(validate_manifest(valid), valid)
        with self.assertRaisesRegex(RuntimeError, 'manifest_invalid'):
            validate_manifest({**valid, 'archives': [entry, entry]})
        with self.assertRaisesRegex(RuntimeError, 'manifest_invalid'):
            validate_manifest({**valid, 'archives': [{**entry, 'name': '../backup'}]})


if __name__ == '__main__':
    unittest.main()
