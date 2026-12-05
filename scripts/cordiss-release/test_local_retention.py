import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from core import ReleaseError, write_json
from local_retention import CONTEXT, cleanup
import release


def image(number):
    return 'sha256:' + format(number, '064x')


def tag(number):
    return 'cordiss-full-source-' + format(number, '032x') + ':candidate'


def revision(number):
    return format(number, '040x')


class FakeDocker:
    def __init__(self):
        self.images = {}
        self.in_use = set()
        self.removed = []

    def inspect(self, name):
        return self.images.get(name)

    def users(self, identity):
        return identity in self.in_use

    def remove(self, identity):
        self.removed.append(identity)
        names = [name for name, value in self.images.items() if value['Id'] == identity]
        for name in names:
            self.images.pop(name)
        return True


class LocalRetentionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.engine = FakeDocker()
        self.now = 2_000_000_000
        self.profile = {'dockerContext': CONTEXT, 'runsRoot': str(self.root)}

    def add_release(self, number, *, age=None, status='finished', identity=None):
        age = age if age is not None else (20 - number) * 7200
        identity = identity or image(number)
        directory = self.root / ('release-' + format(number, '032x'))
        directory.mkdir(mode=0o700)
        fixed = directory / 'candidate-fixed'
        fixed.mkdir(mode=0o700)
        write_json(directory / 'source-build.json', {'dockerContext': CONTEXT, 'image': identity,
            'tag': tag(number), 'commit': revision(number)}, exclusive=True)
        result = {'status': status, 'servicesSwitched': status == 'finished', 'latestRecordUpdated': True,
                  'nextBaseRelease': str(directory), 'sourceCommit': revision(number), 'localImage': identity}
        write_json(directory / 'result.json', result, exclusive=True)
        os.utime(directory / 'result.json', (self.now - age, self.now - age))
        write_json(fixed / 'target-release-image.json', {'method': 'full-source',
            'gitCommit': revision(number), 'localImageId': identity}, exclusive=True)
        self.engine.images[tag(number)] = {'Id': identity, 'RepoTags': [tag(number)], 'RepoDigests': [],
            'Config': {'Labels': {'io.cordiss.git-revision': revision(number)}}}
        return directory

    def clean(self):
        return cleanup(self.profile, engine=self.engine, now=self.now)

    def test_keeps_three_latest_and_skips_retagged_and_used_images(self):
        for number in range(1, 7):
            self.add_release(number)
        self.engine.images[tag(2)]['RepoTags'].append('user:keep')
        self.engine.in_use.add(image(3))
        result = self.clean()
        self.assertEqual(result['removedImages'], 1)
        self.assertEqual(self.engine.removed, [image(1)])
        self.assertTrue(all(tag(n) in self.engine.images for n in range(2, 7)))

    def test_keeps_recent_pending_and_base_images(self):
        first = self.add_release(1)
        for number in range(2, 7):
            self.add_release(number, age=100 if number == 2 else None)
        self.profile['baseRelease'] = str(first)
        self.add_release(7, status='target_prepared', identity=image(3))
        self.clean()
        self.assertEqual(self.engine.removed, [image(4)])

    def test_local_self_digest_is_removed_but_other_digests_are_kept(self):
        for number in range(1, 7):
            self.add_release(number)
        self.engine.images[tag(1)]['RepoDigests'] = [tag(1).rsplit(':', 1)[0] + '@' + image(1)]
        self.engine.images[tag(2)]['RepoDigests'] = ['other-repository@' + image(2)]
        self.engine.images[tag(3)]['RepoDigests'] = [tag(3).rsplit(':', 1)[0] + '@' + image(99)]
        result = self.clean()
        self.assertEqual(result['removedImages'], 1)
        self.assertEqual(self.engine.removed, [image(1)])
        self.assertTrue(all(tag(number) in self.engine.images for number in range(2, 7)))

    def test_fewer_than_three_available_images_does_not_cleanup(self):
        for number in range(1, 5):
            self.add_release(number)
        self.engine.images.pop(tag(3))
        self.engine.images.pop(tag(4))
        self.assertEqual(self.clean()['status'], 'not_enough_verified_images')
        self.assertEqual(self.engine.removed, [])

    def test_wrong_context_and_unverified_receipts_are_not_cleaned(self):
        for number in range(1, 5):
            self.add_release(number)
        self.profile['dockerContext'] = 'remote-docker'
        self.assertEqual(self.clean()['status'], 'skipped_context')
        self.profile['dockerContext'] = CONTEXT
        self.engine.images[tag(1)]['Config']['Labels']['io.cordiss.git-revision'] = revision(99)
        self.clean()
        self.assertEqual(self.engine.removed, [])

    def test_cleanup_failure_does_not_turn_a_successful_release_into_a_failure(self):
        profile_path = self.root / 'profile.json'
        profile_path.touch()
        profile = {**self.profile, 'baseRelease': str(self.root / 'old'),
                   'context': str(self.root / 'context'), 'hostConfig': str(self.root / 'host')}

        class FixtureAdapter:
            def preflight(self): return {}
            def managed_baseline(self): return {'plugins': {}, 'enabled': {}}
            def stage(self): return {}
            def run_detached(self): return {'status': 'finished'}
            def postflight(self): return {}
            def close(self): pass

        built = {'commit': revision(1), 'image': image(1), 'targetImage': image(2),
                 'dirtyTrackedWorktree': False, 'staticCache': {}}
        verified = {'managedChanged': [], 'managedUnavailable': [], 'managedRevisions': {}}
        output = io.StringIO()
        with patch.object(release, 'load_profile', return_value=profile), \
             patch.object(release, 'acquire_operation_lock', side_effect=lambda _: os.open(os.devnull, os.O_RDONLY)), \
             patch.object(release, 'NasAdapter', return_value=FixtureAdapter()), \
             patch.object(release, 'cleanup_old_candidates', return_value={'status': 'fixture'}), \
             patch.object(release, 'cleanup_local_images', side_effect=ReleaseError('fixture_failure')), \
             patch.object(release, 'build', return_value=built), \
             patch.object(release, 'local_verify', return_value={}), \
             patch.object(release, 'transfer', return_value={}), \
             patch.object(release, 'target_verify', return_value=verified), \
             patch.object(release, 'record_success', return_value={}), contextlib.redirect_stdout(output):
            status = release.main(['--target', 'nas', '--profile', str(profile_path),
                                   '--execute', '--rollback-compatible'])
        result = json.loads(output.getvalue())
        self.assertEqual(status, 0)
        self.assertEqual(result['status'], 'finished')
        self.assertEqual(result['localRetention']['status'], 'cleanup_unverified')
        postflight = json.loads((Path(result['runDirectory']) / 'local-retention-postflight.json').read_text())
        self.assertEqual(postflight['status'], 'cleanup_unverified')


if __name__ == '__main__':
    unittest.main()
