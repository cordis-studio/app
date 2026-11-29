import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Stage the reviewed maintenance helper and a private nonsecret plan."""
import base64
import hashlib
import json
from pathlib import Path
import re
import shlex
import subprocess

ROOT = Path(__file__).resolve().parent
candidates = json.loads((ROOT / 'candidates.json').read_text())
files = json.loads((ROOT / 'files-config-plan.json').read_text())['directory']
assert candidates['status'] == 'candidates_created'
assert re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[0-9a-f]{32}', files)
source = (ROOT / 'manual-cutover-v2.py').read_bytes()
assert hashlib.sha256(source).hexdigest() == CTRL['manualSha256']
proxy = json.loads((ROOT / 'provenance.json').read_text())['entries']
old_hashes = proxy['predecessor']['packageFilesSha256']
new_hashes = proxy['candidate']['packageFilesSha256']
rollback_hashes = proxy['rollback']['packageFilesSha256']
media = json.loads((ROOT / 'media-current.json').read_text())
payload = {'directory': files, 'run': candidates['run'], 'maintenanceCid': candidates['maintenanceCid'],
           'finalCid': candidates['finalCid'], 'rollbackCid': candidates['rollbackCid'], 'rollbackImage': candidates['rollbackImage'], 'image': candidates['image'],
           'oldProxyFiles': old_hashes, 'newProxyFiles': new_hashes, 'rollbackProxyFiles': rollback_hashes,
           'mediaFiles': media['files'],
           'code': base64.b64encode(source).decode(), 'codeSha256': hashlib.sha256(source).hexdigest()}
remote = r'''# CORDISS_CONTROL_REQUIRED
import json as _control_json,sys as _control_sys
CTRL=_control_json.loads(_control_sys.argv.pop())

import base64,hashlib,json,os,re,runpy,stat,sys
p=json.load(sys.stdin);root=p['directory'];assert re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[0-9a-f]{32}',root)
s=os.lstat(root);assert stat.S_ISDIR(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o700
code=base64.b64decode(p['code'],validate=True);assert len(code)<128*1024 and hashlib.sha256(code).hexdigest()==p['codeSha256']
path=root+'/manual-cutover-v2.py';fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o500)
try:
 os.fchmod(fd,0o500);view=memoryview(code)
 while view:
  n=os.write(fd,view);assert n>0;view=view[n:]
 os.fsync(fd)
finally:os.close(fd)
module=runpy.run_path(path,init_globals={'_CORDISS_CONTROL':CTRL},run_name='cutover_stage')
module['verify_volume']()
facts={'data':module['source_identity'](('/run/cordiss-volume-'+CTRL['volumeId']+'/state')),'storage':module['source_identity'](CTRL['storageSource'])}
assert facts['data']['fsType']=='ext4' and facts['storage']['fsType']=='fuse.cfs'
backup=module['source_identity'](('/run/cordiss-volume-'+CTRL['volumeId']+'/cordiss-snapshots'))
assert backup['fsType']=='ext4' and backup['device']==facts['data']['device'] and backup['mountId']==facts['data']['mountId']
old=module['inspect'](module['OLD']);state=old['State']
assert state['Running'] and state.get('Health',{}).get('Status')=='healthy' and state['Pid']>0
plan={'version':1,'directory':root,'run':p['run'],'maintenanceCid':p['maintenanceCid'],'finalCid':p['finalCid'],'rollbackCid':p['rollbackCid'],'rollbackImage':p['rollbackImage'],
      'image':p['image'],'sourceFacts':facts,'backupFacts':backup,'oldProxyFiles':p['oldProxyFiles'],'newProxyFiles':p['newProxyFiles'],'rollbackProxyFiles':p['rollbackProxyFiles'],
      'mediaFiles':p['mediaFiles'],
      'oldPid':state['Pid'],'oldStartedAt':state['StartedAt']}
data=(json.dumps(plan,sort_keys=True,separators=(',',':'))+'\n').encode()
fd=os.open(root+'/cutover-plan-v2.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
try:
 os.fchmod(fd,0o600);view=memoryview(data)
 while view:
  n=os.write(fd,view);assert n>0;view=view[n:]
 os.fsync(fd)
finally:os.close(fd)
fd=os.open(root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
try:os.fsync(fd)
finally:os.close(fd)
print(json.dumps({'status':'cutover_plan_staged'}))
'''
command = 'sudo -n /usr/bin/python3 -I -S -B -c ' + shlex.quote(remote)
result = subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                         '-o', 'ConnectTimeout=8', '-o', 'LogLevel=ERROR', CTRL['sshAlias'], command],
                        input=json.dumps(payload).encode(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                        timeout=25, check=False)
try:
    outcome = json.loads(result.stdout)
except ValueError:
    outcome = {'status': 'cutover_stage_unknown'}
print(json.dumps(outcome))
raise SystemExit(0 if result.returncode == 0 and outcome.get('status') == 'cutover_plan_staged' else 1)
