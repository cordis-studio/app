import copy
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

from nas_recovery_config import validate_config
import nas_boot_recovery
import nas_local_photo_reconcile as photo
import nas_photo_boot_guard as guard


EXAMPLE = json.loads((Path(__file__).parent / 'nas-recovery.example.json').read_text())


class ConfigTests(unittest.TestCase):
    def test_examples_drive_volume_and_mount_configuration(self):
        config = validate_config(copy.deepcopy(EXAMPLE))
        nas_boot_recovery.configure(config)
        self.assertEqual(nas_boot_recovery.POOL, '/mnt/example-pool')
        self.assertEqual(nas_boot_recovery.DATA_ROOT, '/var/lib/docker')
        photo.configure(config)
        self.assertEqual(list(photo.ROOTS), ['album', 'backup'])
        self.assertEqual(photo.CONTAINER_ROOTS, {'album': '/roots/0', 'backup': '/roots/1'})
        expected = guard.pinned(config)
        self.assertIn('/opt/cordiss/photo-bridge/nas_recovery_config.py', expected)
        self.assertEqual(len(expected), 4)

    def test_rejects_unsafe_or_ambiguous_configuration(self):
        cases = [
            ('volume', 'id', 'not-a-volume-id'),
            ('volume', 'dockerDataRoot', '/'),
            ('volume', 'dockerRootName', '../escape'),
            ('volume', 'stateUid', True),
            ('volume', 'volumeService', '../docker.service'),
            ('photo', 'ipcPath', '/tmp/a,readonly'),
            ('photo', 'imageId', 'latest'),
            ('photo', 'serviceUid', 0),
            ('guard', 'scriptSha256', 'not-a-hash'),
        ]
        for section, key, value in cases:
            with self.subTest(section=section, key=key):
                config = copy.deepcopy(EXAMPLE)
                config[section][key] = value
                with self.assertRaises(ValueError):
                    validate_config(config)
        config = copy.deepcopy(EXAMPLE)
        config['photo']['roots'][1]['id'] = config['photo']['roots'][0]['id']
        with self.assertRaises(ValueError):
            validate_config(config)

    def test_missing_config_does_not_start_system_services(self):
        folder = Path(__file__).parent
        for script in ('nas_boot_recovery.py', 'nas_local_photo_reconcile.py', 'nas_photo_boot_guard.py'):
            with self.subTest(script=script):
                result = subprocess.run([sys.executable, str(folder / script)], capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0) if script != 'nas_photo_boot_guard.py' else self.assertIn('waiting_', result.stdout)

    def test_created_bridge_mounts_only_configured_roots(self):
        photo.configure(validate_config(copy.deepcopy(EXAMPLE)))
        calls = []
        container = object()
        with patch.object(photo, 'docker', side_effect=lambda *args, **kwargs: calls.append(args)), \
             patch.object(photo, 'inspect', return_value=container), \
             patch.object(photo, 'assert_owned'):
            self.assertIs(photo.create(), container)
        command = calls[0]
        mounts = [command[i + 1] for i, item in enumerate(command[:-1]) if item == '--mount']
        self.assertIn('type=bind,src=/mnt/example-pool/photos,dst=/roots/0', mounts)
        self.assertIn('type=bind,src=/mnt/example-pool/backup,dst=/roots/1', mounts)
        self.assertEqual(len(mounts), 5)
        self.assertIn('1000:1234', command)


if __name__ == '__main__':
    unittest.main()
