import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Compare the independent grant and TLS-key copies without outputting either."""
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess

ROOT = Path(__file__).resolve().parent
BASE = Path(CTRL['backupRoot'])
candidate = json.loads((ROOT / 'candidates.json').read_text())
stage = json.loads((ROOT / 'files-config-plan.json').read_text())['directory']
plans = list(BASE.glob('internal-tls-*/plan.json'))
assert len(plans) == 1
tls = json.loads(plans[0].read_text())
pairs = [(BASE / 'credentials.json', '/data/cordiss/egress-private-yCbPQJv3/credentials.json'),
         (Path(tls['privateKey']), tls['remoteDirectory'] + '/key.pem')]
ssh = ['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8',
       '-o', 'LogLevel=ERROR', CTRL['sshAlias']]
remote = r'''
import hashlib,hmac,os,stat,sys
path=sys.argv[1];key=sys.stdin.buffer.read(33);assert len(key)==32
fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
try:
 s=os.fstat(fd);assert stat.S_ISREG(s.st_mode) and s.st_uid==1000 and stat.S_IMODE(s.st_mode)==0o600 and s.st_nlink==1 and 0<s.st_size<16384
 mac=hmac.new(key,digestmod=hashlib.sha256)
 while True:
  b=os.read(fd,16384)
  if not b:break
  mac.update(b)
 a=os.fstat(fd);assert (s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns)==(a.st_dev,a.st_ino,a.st_size,a.st_mtime_ns,a.st_ctime_ns)
 sys.stdout.buffer.write(mac.digest())
finally:os.close(fd)
'''
try:
    for local, target in pairs:
        info = local.stat()
        assert info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1
        key = os.urandom(32)
        with local.open('rb') as stream:
            before = os.fstat(stream.fileno())
            mac = hmac.new(key, digestmod=hashlib.sha256)
            for block in iter(lambda: stream.read(16384), b''):
                mac.update(block)
            after = os.fstat(stream.fileno())
        assert (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) == (
            after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns)
        command = 'sudo -n /usr/bin/python3 -I -S -B -c ' + shlex.quote(remote) + ' ' + shlex.quote(target)
        result = subprocess.run(ssh + [command], input=key, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=20, check=False)
        assert result.returncode == 0 and len(result.stdout) == 32 and hmac.compare_digest(mac.digest(), result.stdout)
    marker = r'''
import fcntl,json,os,re,stat,sys,time

def private(path):
 fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
 try:
  s=os.fstat(fd);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o600 and s.st_nlink==1 and s.st_size<1048576
  data=b''
  while len(data)<=1048576:
   b=os.read(fd,65536)
   if not b:break
   data+=b
  assert len(data)==s.st_size
  return json.loads(data)
 finally:os.close(fd)
def context(stage,run,phase):
 gate=private('/data/cordiss/ops/nas-maintenance.gate');state=private(stage+'/cutover-status.json')
 assert gate.get('run')==run and gate.get('purpose')=='single-gallery-speed'
 assert state.get('run')==run and state.get('phase')==phase
def acquire():
 fd=os.open('/data/cordiss/ops/nas-supervisor.lock',os.O_RDWR|os.O_NOFOLLOW|os.O_CLOEXEC)
 info=os.fstat(fd);assert stat.S_ISREG(info.st_mode) and info.st_uid==0 and stat.S_IMODE(info.st_mode)==0o600
 fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
 return fd

root,run=sys.argv[1:];assert re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[0-9a-f]{32}',root) and re.fullmatch(r'[0-9a-f]{32}',run)
held=acquire();context(root,run,'backup_ready')
fd=os.open(root+'/private-copies-verified.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
try:os.write(fd,(json.dumps({'version':1,'run':run})+'\n').encode());os.fsync(fd)
finally:os.close(fd)
fd=os.open(root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
try:os.fsync(fd)
finally:os.close(fd)
os.close(held)
print(json.dumps({'status':'private_copies_verified'}))
'''
    command = ('sudo -n /usr/bin/python3 -I -S -B -c ' + shlex.quote(marker) + ' ' +
               shlex.quote(stage) + ' ' + shlex.quote(candidate['run']))
    result = subprocess.run(ssh + [command], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20, check=False)
    assert result.returncode == 0 and json.loads(result.stdout) == {'status': 'private_copies_verified'}
    print(json.dumps({'status': 'private_copies_verified'}))
except (OSError, ValueError, AssertionError, subprocess.TimeoutExpired):
    print(json.dumps({'status': 'private_copies_unverified'}))
    raise SystemExit(1)
