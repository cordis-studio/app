import datetime
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest

from core import ReleaseError, write_json
from release_profile import acquire_operation_lock
from retention import plan_records, record

spec = importlib.util.spec_from_file_location('retention_remote', Path(__file__).with_name('control') / 'retention-remote.py')
remote = importlib.util.module_from_spec(spec)
spec.loader.exec_module(remote)


def cid(number):
    return format(number, '064x')


def image(number):
    return 'sha256:' + cid(number)


def token(number):
    return format(number, '032x')


def revision(number):
    return format(number, '040x')


def created(timestamp):
    return datetime.datetime.fromtimestamp(timestamp, datetime.timezone.utc).isoformat().replace('+00:00', 'Z')


class FakeDocker:
    def __init__(self):
        self.items = {}
        self.deleted = []

    def inspect(self, kind, identity):
        return self.items.get((kind, identity))

    def users(self, identity):
        return [x for (kind, _), x in self.items.items() if kind == 'container' and x.get('Image') == identity]

    def remove_container(self, identity):
        self.deleted.append(('container', identity))
        self.items.pop(('container', identity))
        return True

    def remove_image(self, identity):
        self.deleted.append(('image', identity))
        self.items.pop(('image', identity))
        return True

    def free_bytes(self):
        return 1000 + len(self.deleted)


class RetentionTests(unittest.TestCase):
    def candidate(self, number):
        return {'run': token(number), 'image': image(number), 'rollbackImage': image(number + 100),
                'finalCid': cid(number * 10 + 1), 'maintenanceCid': cid(number * 10 + 2),
                'rollbackCid': cid(number * 10 + 3), 'oldCid': cid(number * 10 + 4)}

    def test_plan_keeps_current_rollback_recent_releases_and_recent_preparations(self):
        now = 2_000_000_000
        records = []
        for number in range(1, 5):
            candidate = self.candidate(number)
            records.append({'path': str(number), 'status': 'finished', 'timestamp': now - number * 7200,
                'candidate': candidate, 'image': candidate['image'], 'revision': revision(number),
                'tag': 'cordiss-full-source-' + token(number) + ':candidate'})
        for number, age in ((20, 100), (21, 7200), (22, 14400)):
            records.append({'path': str(number), 'status': 'target_prepared', 'timestamp': now - age,
                'candidate': None, 'image': image(number), 'revision': revision(number),
                'tag': 'cordiss-full-source-' + token(number) + ':candidate'})
        plan = plan_records(records, self.candidate(1), now=now)
        self.assertIn(image(1), plan['protectedImages'])
        self.assertIn(image(101), plan['protectedImages'])
        self.assertIn(image(2), plan['protectedImages'])
        self.assertIn(image(20), plan['protectedImages'])
        self.assertIn(image(21), plan['protectedImages'])
        self.assertIn(image(22), [x['id'] for x in plan['images']])
        self.assertNotIn(self.candidate(1)['rollbackCid'], [x['id'] for x in plan['containers']])
        self.assertIn(self.candidate(4)['finalCid'], [x['id'] for x in plan['containers']])
        self.assertNotIn(self.candidate(2)['finalCid'], [x['id'] for x in plan['containers']])

    def test_receipt_must_match_successful_tool_owned_run(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp) / ('release-' + token(1))
            directory.mkdir(mode=0o700)
            (directory / 'candidate-fixed').mkdir(mode=0o700)
            candidate = {**self.candidate(1), 'status': 'candidates_created', 'volume': token(7)}
            value = {'status': 'finished', 'servicesSwitched': True, 'latestRecordUpdated': True,
                     'nextBaseRelease': str(directory), 'sourceCommit': revision(1), 'image': image(1)}
            receipt = {'method': 'full-source', 'gitCommit': revision(1), 'targetConfigId': image(1)}
            write_json(directory / 'result.json', value, exclusive=True)
            write_json(directory / 'runtime.json', {'volumeId': token(7)}, exclusive=True)
            write_json(directory / 'candidates.json', candidate, exclusive=True)
            write_json(directory / 'candidate-fixed/target-release-image.json', receipt, exclusive=True)
            self.assertIsNotNone(record(directory, token(7)))
            self.assertIsNone(record(directory, token(8)))
            write_json(directory / 'candidate-fixed/target-release-image.json', {**receipt, 'gitCommit': revision(2)})
            self.assertIsNone(record(directory, token(7)))

    def test_operation_lock_excludes_a_second_release(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'profile.json'
            first = acquire_operation_lock(path)
            try:
                with self.assertRaisesRegex(ReleaseError, 'release_already_running'):
                    acquire_operation_lock(path)
            finally:
                os.close(first)
            second = acquire_operation_lock(path)
            os.close(second)

    def test_prepared_image_requires_matching_load_intent_and_receipt(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp) / ('release-' + token(2))
            directory.mkdir(mode=0o700)
            (directory / 'candidate-fixed').mkdir(mode=0o700)
            tag = 'cordiss-full-source-' + token(2) + ':candidate'
            write_json(directory / 'runtime.json', {'volumeId': token(7)}, exclusive=True)
            write_json(directory / 'result.json', {'status': 'target_prepared', 'servicesSwitched': False,
                'image': image(2), 'sourceCommit': revision(2)}, exclusive=True)
            write_json(directory / 'candidate-fixed/target-release-image.json', {'method': 'full-source',
                'targetConfigId': image(2), 'localImageId': image(3), 'gitCommit': revision(2)}, exclusive=True)
            write_json(directory / 'image-load-receipt.json', {'status': 'candidate_loaded',
                'image': image(2), 'tag': tag}, exclusive=True)
            write_json(directory / 'image-load-intent.json', {'status': 'load_outcome_unknown',
                'image': image(3), 'tag': tag}, exclusive=True)
            self.assertEqual(record(directory, token(7))['tag'], tag)
            write_json(directory / 'image-load-intent.json', {'status': 'load_outcome_unknown',
                'image': image(3), 'tag': 'other:tag'})
            self.assertIsNone(record(directory, token(7))['tag'])

    def payload_and_engine(self):
        now = 2_000_000_000
        engine = FakeDocker()
        def protected(number, status, img):
            return {'Id': cid(number), 'Image': img, 'State': {'Status': status, 'Running': status == 'running',
                'Pid': 123 if status == 'running' else 0, 'StartedAt': 'fixture', 'Health': {'Status': 'healthy'}}}
        engine.items['container', cid(1)] = protected(1, 'running', image(1))
        engine.items['container', cid(2)] = protected(2, 'created', image(2))
        payload = {'version': 1, 'liveCid': cid(1), 'rollbackCid': cid(2), 'liveImage': image(1),
                   'rollbackImage': image(2), 'protectedContainers': [cid(1), cid(2)],
                   'protectedImages': [image(1), image(2)], 'containers': [], 'images': []}
        return now, engine, payload

    def old_container(self, number, run, role, img, now):
        return {'Id': cid(number), 'Image': img, 'Name': '/cordiss-speed-' + role + '-' + run,
                'Created': created(now - 7200), 'Config': {'Labels': {'io.cordiss.nas.deployment': 'single-gallery-speed-' + run}},
                'State': {'Status': 'exited', 'Running': False, 'Pid': 0},
                'HostConfig': {'ReadonlyRootfs': True, 'RestartPolicy': {'Name': 'no'}}, 'Mounts': [{'Type': 'bind'}]}

    def test_cleanup_removes_only_exact_unreferenced_old_candidates(self):
        now, engine, payload = self.payload_and_engine()
        run, tag = token(5), 'cordiss-full-source-' + token(6) + ':candidate'
        item = {'id': cid(5), 'run': run, 'role': 'final', 'image': image(5)}
        engine.items['container', cid(5)] = self.old_container(5, run, 'final', image(5), now)
        engine.items['image', image(5)] = {'Id': image(5), 'RepoTags': [tag], 'RepoDigests': [],
            'Created': created(now - 7200), 'Config': {'Labels': {'io.cordiss.git-revision': revision(5)}}}
        payload['containers'] = [item, {'id': cid(1), 'run': run, 'role': 'final', 'image': image(1)}]
        payload['images'] = [{'id': image(5), 'tag': tag, 'revision': revision(5)},
                             {'id': image(2), 'tag': tag, 'revision': revision(5)}]
        result = remote.clean(payload, engine, now=now)
        self.assertEqual((result['removedContainers'], result['removedImages']), (1, 1))
        self.assertEqual(engine.deleted, [('container', cid(5)), ('image', image(5))])
        self.assertIsNotNone(engine.inspect('container', cid(1)))
        self.assertIsNotNone(engine.inspect('container', cid(2)))

    def test_foreign_volume_running_recent_and_retagged_objects_are_retained(self):
        now, engine, payload = self.payload_and_engine()
        run = token(8)
        for number in range(10, 14):
            engine.items['container', cid(number)] = self.old_container(number, run, 'maint', image(number), now)
            payload['containers'].append({'id': cid(number), 'run': run, 'role': 'maint', 'image': image(number)})
        engine.items['container', cid(10)]['Mounts'] = [{'Type': 'volume'}]
        engine.items['container', cid(11)]['Config']['Labels'] = {}
        engine.items['container', cid(12)]['State'] = {'Status': 'running', 'Running': True, 'Pid': 99}
        engine.items['container', cid(13)]['Created'] = created(now - 10)
        tag = 'cordiss-full-source-' + token(9) + ':candidate'
        engine.items['image', image(99)] = {'Id': image(99), 'RepoTags': [tag, 'user:kept'], 'RepoDigests': [],
            'Created': created(now - 7200), 'Config': {'Labels': {'io.cordiss.git-revision': revision(9)}}}
        payload['images'] = [{'id': image(99), 'tag': tag, 'revision': revision(9)}]
        result = remote.clean(payload, engine, now=now)
        self.assertEqual((result['removedContainers'], result['removedImages']), (0, 0))
        self.assertEqual(result['skipped'], 5)
        self.assertEqual(engine.deleted, [])

    def test_missing_or_changed_rollback_aborts_before_cleanup(self):
        now, engine, payload = self.payload_and_engine()
        engine.items.pop(('container', cid(2)))
        with self.assertRaisesRegex(RuntimeError, 'protected_release_changed'):
            remote.clean(payload, engine, now=now)
        self.assertEqual(engine.deleted, [])

    def test_image_used_by_unrelated_container_is_not_removed(self):
        now, engine, payload = self.payload_and_engine()
        tag = 'cordiss-full-source-' + token(10) + ':candidate'
        engine.items['image', image(10)] = {'Id': image(10), 'RepoTags': [tag], 'RepoDigests': [],
            'Created': created(now - 7200), 'Config': {'Labels': {'io.cordiss.git-revision': revision(10)}}}
        engine.items['container', cid(88)] = {'Id': cid(88), 'Image': image(10)}
        payload['images'] = [{'id': image(10), 'tag': tag, 'revision': revision(10)}]
        result = remote.clean(payload, engine, now=now)
        self.assertEqual(result['removedImages'], 0)
        self.assertIsNotNone(engine.inspect('image', image(10)))


if __name__ == '__main__':
    unittest.main()
