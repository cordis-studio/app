"""Plan bounded cleanup using only this release tool's private receipts."""
from __future__ import annotations
import os
from pathlib import Path
import re
import stat
import time

from core import ReleaseError, read_json, require, write_json
from nas import owned_file

RUN = re.compile(r'release-[a-f0-9]{32}')
TOKEN = re.compile(r'[a-f0-9]{32}')
CID = re.compile(r'[a-f0-9]{64}')
IMAGE = re.compile(r'sha256:[a-f0-9]{64}')
REVISION = re.compile(r'(?:[a-f0-9]{40}|[a-f0-9]{64})')
TAG = re.compile(r'cordiss-full-source-[a-f0-9]{32}:candidate')
MIN_AGE_SECONDS = 3600
KEEP_FINISHED = 2
KEEP_PREPARED = 2


def private_directory(path):
    path = Path(path)
    s = path.lstat()
    require(stat.S_ISDIR(s.st_mode) and s.st_uid == os.getuid() and
            stat.S_IMODE(s.st_mode) == 0o700 and not path.is_symlink(), 'retention_history_unverified')
    return path


def record(directory, volume):
    """Reject incomplete or inconsistent receipts instead of guessing ownership."""
    try:
        private_directory(directory)
        result_path = owned_file(directory / 'result.json')
        result = read_json(result_path)
        runtime = read_json(owned_file(directory / 'runtime.json'))
        if not isinstance(result, dict) or not isinstance(runtime, dict) or runtime.get('volumeId') != volume:
            return None
        private_directory(directory / 'candidate-fixed')
        receipt = read_json(owned_file(directory / 'candidate-fixed/target-release-image.json'))
        if not isinstance(receipt, dict):
            return None
        image, revision, status = result.get('image', ''), result.get('sourceCommit', ''), result.get('status')
        if not (status in ('finished', 'target_prepared') and IMAGE.fullmatch(image) and
                REVISION.fullmatch(revision) and receipt.get('method') == 'full-source' and
                receipt.get('targetConfigId') == image and receipt.get('gitCommit') == revision):
            return None
        candidate = None
        if status == 'finished':
            candidate = read_json(owned_file(directory / 'candidates.json'))
            if not (isinstance(candidate, dict) and result.get('servicesSwitched') is True and result.get('latestRecordUpdated') is True and
                    result.get('nextBaseRelease') == str(directory) and candidate.get('status') == 'candidates_created' and
                    candidate.get('image') == image and candidate.get('volume') == volume and
                    TOKEN.fullmatch(candidate.get('run', '')) and IMAGE.fullmatch(candidate.get('rollbackImage', '')) and
                    all(CID.fullmatch(candidate.get(k, '')) for k in ('finalCid', 'maintenanceCid', 'rollbackCid', 'oldCid'))):
                return None
        elif result.get('servicesSwitched') is not False:
            return None
        tag = None
        try:
            loaded = read_json(owned_file(directory / 'image-load-receipt.json'))
            intent = read_json(owned_file(directory / 'image-load-intent.json'))
            if (isinstance(loaded, dict) and isinstance(intent, dict) and loaded.get('status') == 'candidate_loaded' and
                    loaded.get('image') == image and TAG.fullmatch(loaded.get('tag', '')) and
                    intent.get('status') == 'load_outcome_unknown' and intent.get('tag') == loaded['tag'] and
                    intent.get('image') == receipt.get('localImageId')):
                tag = loaded['tag']
        except (OSError, ValueError, ReleaseError, TypeError):
            pass
        return {'path': str(directory), 'status': status, 'image': image, 'revision': revision,
                'timestamp': result_path.stat().st_mtime, 'candidate': candidate, 'tag': tag}
    except (OSError, ValueError, ReleaseError, TypeError):
        return None


def plan_records(records, previous, *, now=None):
    now = time.time() if now is None else now
    current_cids = {previous[k] for k in ('finalCid', 'maintenanceCid', 'rollbackCid', 'oldCid')}
    protected_images = {previous['image'], previous['rollbackImage']}
    finished = sorted((r for r in records if r['status'] == 'finished'), key=lambda x: x['timestamp'], reverse=True)
    prepared = sorted((r for r in records if r['status'] == 'target_prepared'), key=lambda x: x['timestamp'], reverse=True)
    kept = finished[:KEEP_FINISHED]
    for item in kept:
        candidate = item['candidate']
        protected_images.update((item['image'], candidate['rollbackImage']))
        current_cids.update(candidate[k] for k in ('finalCid', 'maintenanceCid', 'rollbackCid', 'oldCid'))
    for item in prepared[:KEEP_PREPARED]:
        protected_images.add(item['image'])
    protected_images.update(item['image'] for item in records if item['timestamp'] > now - MIN_AGE_SECONDS)
    containers = []
    seen_containers = set()
    kept_paths = {x['path'] for x in kept}
    for item in reversed(finished):
        if item['path'] in kept_paths or item['timestamp'] > now - MIN_AGE_SECONDS:
            continue
        candidate = item['candidate']
        for role, key, image in (('maint', 'maintenanceCid', candidate['image']),
                                 ('final', 'finalCid', candidate['image']),
                                 ('rollback', 'rollbackCid', candidate['rollbackImage'])):
            if candidate[key] not in current_cids and candidate[key] not in seen_containers:
                containers.append({'id': candidate[key], 'run': candidate['run'], 'role': role, 'image': image})
                seen_containers.add(candidate[key])
    images = []
    seen = set()
    for item in sorted(records, key=lambda x: x['timestamp']):
        if (item['tag'] and item['image'] not in protected_images and item['image'] not in seen and
                item['timestamp'] <= now - MIN_AGE_SECONDS):
            images.append({'id': item['image'], 'tag': item['tag'], 'revision': item['revision']})
            seen.add(item['image'])
    return {'protectedContainers': sorted(current_cids), 'protectedImages': sorted(protected_images),
            'containers': containers[:12], 'images': images[:8]}


def cleanup(adapter, profile, root):
    runs = private_directory(profile['runsRoot'])
    directories = [p for p in runs.iterdir() if RUN.fullmatch(p.name)]
    require(len(directories) <= 10000, 'retention_history_unverified')
    records = [value for p in directories if (value := record(p, adapter.host['volumeId'])) is not None]
    previous = adapter.previous
    plan = plan_records(records, previous)
    if not plan['containers'] and not plan['images']:
        return {'status': 'nothing_eligible', 'removedContainers': 0, 'removedImages': 0}
    payload = {'version': 1, 'dockerCli': adapter.host['dockerCli'], 'liveCid': adapter.live_cid,
               'liveImage': adapter.live_image, 'rollbackCid': previous['rollbackCid'],
               'rollbackImage': previous['rollbackImage'], **plan}
    write_json(root / 'retention-intent.json', payload, exclusive=True)
    script = Path(__file__).with_name('control') / 'retention-remote.py'
    require(script.is_file() and not script.is_symlink(), 'retention_control_unverified')
    code = script.read_text()
    compile(code, str(script), 'exec')
    result = adapter.ssh_json(code, payload, timeout=180)
    require(result.get('status') in ('cleanup_complete', 'cleanup_skipped_busy'), 'retention_unverified')
    write_json(root / 'retention-receipt.json', result, exclusive=True)
    return result


def verify_live(adapter):
    code = r'''
import fcntl,json,os,stat,subprocess,sys
p=json.load(sys.stdin);b=[p['cli'],'--config','/data/cordiss/ops/.empty-docker-config','--host','unix:///run/docker.sock']
fd=os.open('/data/cordiss/ops/nas-supervisor.lock',os.O_RDWR|os.O_NOFOLLOW|os.O_CLOEXEC)
try:
 s=os.fstat(fd);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o600
 fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
 def inspect(cid):return json.loads(subprocess.check_output(b+['inspect',cid],stderr=subprocess.DEVNULL,timeout=10))[0]
 live,rollback=inspect(p['live']),inspect(p['rollback'])
 assert not os.path.lexists('/data/cordiss/ops/nas-maintenance.gate') and live['Image']==p['image'] and live['State']['Running'] and live['State'].get('Health',{}).get('Status')=='healthy'
 assert rollback['Image']==p['rollbackImage'] and rollback['State']['Status'] in ('created','exited') and not rollback['State']['Running']
 print(json.dumps({'status':'protected_release_verified'}))
finally:os.close(fd)
'''
    result = adapter.ssh_json(code, {'cli': adapter.host['dockerCli'], 'live': adapter.live_cid,
        'image': adapter.live_image, 'rollback': adapter.previous['rollbackCid'],
        'rollbackImage': adapter.previous['rollbackImage']}, timeout=30)
    require(result.get('status') == 'protected_release_verified', 'live_baseline_changed')
