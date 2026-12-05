"""Retain recent verified local release images without touching unrelated Docker data."""
from __future__ import annotations

import json
from pathlib import Path
import re
import subprocess
import time

from core import ReleaseError, read_json, require
from nas import owned_file
from retention import private_directory

CONTEXT = 'colima-cordiss-fullbuild'
RUN = re.compile(r'release-[a-f0-9]{32}')
TAG = re.compile(r'cordiss-full-source-[a-f0-9]{32}:candidate')
IMAGE = re.compile(r'sha256:[a-f0-9]{64}')
REVISION = re.compile(r'(?:[a-f0-9]{40}|[a-f0-9]{64})')
KEEP = 3
MIN_AGE_SECONDS = 3600
MAX_REMOVALS = 8


def records(runs, context):
    """Trust only private receipts that agree across build and target verification."""
    runs = private_directory(runs)
    directories = [p for p in runs.iterdir() if RUN.fullmatch(p.name)]
    require(len(directories) <= 10000, 'local_retention_history_unverified')
    complete, pending_images = [], set()
    for directory in directories:
        identity = None
        try:
            private_directory(directory)
            build = read_json(owned_file(directory / 'source-build.json'))
            if not isinstance(build, dict) or build.get('dockerContext') != context:
                continue
            identity, tag, revision = build.get('image', ''), build.get('tag', ''), build.get('commit', '')
            if not all(isinstance(value, str) for value in (identity, tag, revision)) or not (
                    IMAGE.fullmatch(identity) and TAG.fullmatch(tag) and REVISION.fullmatch(revision)):
                if isinstance(identity, str) and IMAGE.fullmatch(identity):
                    pending_images.add(identity)
                continue
            result_path = owned_file(directory / 'result.json')
            result = read_json(result_path)
            if not isinstance(result, dict):
                pending_images.add(identity)
                continue
            if not (result.get('status') == 'finished' and result.get('servicesSwitched') is True and
                    result.get('latestRecordUpdated') is True and result.get('nextBaseRelease') == str(directory) and
                    result.get('localImage') == identity and result.get('sourceCommit') == revision):
                pending_images.add(identity)
                continue
            private_directory(directory / 'candidate-fixed')
            receipt = read_json(owned_file(directory / 'candidate-fixed/target-release-image.json'))
            if not (isinstance(receipt, dict) and receipt.get('method') == 'full-source' and
                    receipt.get('localImageId') == identity and receipt.get('gitCommit') == revision):
                pending_images.add(identity)
                continue
            complete.append({'path': str(directory), 'id': identity, 'tag': tag,
                             'revision': revision, 'timestamp': result_path.stat().st_mtime})
        except (OSError, ValueError, TypeError, ReleaseError):
            # A new build or missing receipt must never make its image eligible.
            if isinstance(identity, str) and IMAGE.fullmatch(identity):
                pending_images.add(identity)
    return sorted(complete, key=lambda item: item['timestamp'], reverse=True), pending_images


class Docker:
    def __init__(self, context):
        self.base = ['docker', '--context', context]

    def run(self, *args):
        try:
            return subprocess.run([*self.base, *args], capture_output=True, text=True, timeout=30)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise ReleaseError('local_retention_docker_unavailable') from exc

    def inspect(self, tag):
        result = self.run('image', 'inspect', tag)
        if result.returncode:
            return None
        try:
            values = json.loads(result.stdout)
            return values[0] if isinstance(values, list) and len(values) == 1 else None
        except ValueError as exc:
            raise ReleaseError('local_retention_docker_unverified') from exc

    def users(self, image):
        result = self.run('container', 'ls', '--all', '--quiet', '--no-trunc', '--filter', 'ancestor=' + image)
        require(result.returncode == 0, 'local_retention_docker_unverified')
        return bool(result.stdout.strip())

    def remove(self, identity):
        # Removing only the tag can leave the same locally generated digest
        # and all of the image's layers behind.  The caller has already
        # verified that the image has no other references or container users.
        return self.run('image', 'rm', identity).returncode == 0


def cleanup(profile, *, engine=None, now=None):
    context = profile.get('dockerContext', CONTEXT)
    if context != CONTEXT or not profile.get('runsRoot'):
        return {'status': 'skipped_context', 'removedImages': 0}
    now = time.time() if now is None else now
    engine = engine or Docker(context)
    complete, protected = records(profile['runsRoot'], context)
    existing = []
    for item in complete:
        image = engine.inspect(item['tag'])
        labels = (image or {}).get('Config', {}).get('Labels') or {}
        if image and image.get('Id') == item['id'] and labels.get('io.cordiss.git-revision') == item['revision']:
            existing.append(item)
    distinct = []
    for item in existing:
        if item['id'] not in {saved['id'] for saved in distinct}:
            distinct.append(item)
    if len(distinct) < KEEP:
        return {'status': 'not_enough_verified_images', 'removedImages': 0}
    protected.update(item['id'] for item in distinct[:KEEP])
    protected.update(item['id'] for item in existing if item['path'] == profile.get('baseRelease'))
    removed, skipped = 0, 0
    for item in reversed(existing):
        if removed >= MAX_REMOVALS:
            break
        if item['id'] in protected or item['timestamp'] > now - MIN_AGE_SECONDS:
            continue
        image = engine.inspect(item['tag'])
        labels = (image or {}).get('Config', {}).get('Labels') or {}
        # Newer Docker versions report a locally generated digest even for an
        # image that has never been pushed.  Only accept the digest that names
        # this exact candidate repository and image ID; any other reference
        # could belong to a user and must prevent removal.
        own_digest = item['tag'].rsplit(':', 1)[0] + '@' + item['id']
        digests = (image or {}).get('RepoDigests') or []
        if not (image and image.get('Id') == item['id'] and image.get('RepoTags') == [item['tag']] and
                (not digests or digests == [own_digest]) and
                labels.get('io.cordiss.git-revision') == item['revision']):
            skipped += 1
            continue
        if engine.users(item['id']) or not engine.remove(item['id']):
            skipped += 1
        else:
            removed += 1
    return {'status': 'cleanup_complete', 'removedImages': removed, 'skipped': skipped}
