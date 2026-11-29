import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Prepare, but do not publish, the final candidate's watchdog config."""
import json
from pathlib import Path
import shlex
import subprocess

root = Path(__file__).resolve().parent
candidate = json.loads((root / 'candidates.json').read_text())
files = json.loads((root / 'files-config-plan.json').read_text())['directory']
assert candidate['status'] == 'candidates_created'
payload = {'directory': files, 'run': candidate['run'], 'finalCid': candidate['finalCid'], 'oldCid': candidate['oldCid'], 'image': candidate['image']}
remote = r'''# CORDISS_CONTROL_REQUIRED
import json as _control_json,sys as _control_sys
CTRL=_control_json.loads(_control_sys.argv.pop())

import json,os,re,runpy,stat,subprocess,sys
p=json.load(sys.stdin);assert re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[0-9a-f]{32}',p['directory'])
assert re.fullmatch(r'[0-9a-f]{32}',p['run']) and re.fullmatch(r'[0-9a-f]{64}',p['finalCid']) and re.fullmatch(r'sha256:[0-9a-f]{64}',p['image'])
old=p['oldCid'];assert re.fullmatch(r'[0-9a-f]{64}',old);path='/data/cordiss/ops/supervisor.json'
fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
try:
 s=os.fstat(fd);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o600 and s.st_size<65536
 raw=os.read(fd,s.st_size+1);assert len(raw)==s.st_size
finally:os.close(fd)
old_config=json.loads(raw);assert old_config['containerId']==old
new=dict(old_config);new.update({'containerId':p['finalCid'],'containerName':'cordiss-speed-final-'+p['run'],
 'imageId':p['image'],'deploymentLabel':'single-gallery-speed-'+p['run']})
module=runpy.run_path('/data/cordiss/ops/supervisor.py',run_name='supervisor_review')
assert module['validate_config'](new)==new
c=CTRL['dockerCli'];f='/data/cordiss/ops/.empty-docker-config'
x=json.loads(subprocess.run([c,'--config',f,'--host','unix:///run/docker.sock','container','inspect',p['finalCid']],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,check=True,timeout=10).stdout)[0]
view={'Id':x['Id'],'Name':x['Name'],'Image':x['Image'],'Owner':x['Config']['Labels'].get('io.cordiss.nas.deployment'),
 'Restart':x['HostConfig']['RestartPolicy']['Name'],'Mounts':x['Mounts']}
assert x['State']['Status']=='created' and module['owns_container'](view,new)
for name,data in [('supervisor-old.json',raw),('supervisor-new.json',(json.dumps(new,sort_keys=True,separators=(',',':'))+'\n').encode())]:
 fd=os.open(p['directory']+'/'+name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
 try:
  os.fchmod(fd,0o600);view=memoryview(data)
  while view:
   n=os.write(fd,view);assert n>0;view=view[n:]
  os.fsync(fd)
 finally:os.close(fd)
fd=os.open(p['directory'],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
try:os.fsync(fd)
finally:os.close(fd)
print(json.dumps({'status':'supervisor_configs_staged'}))
'''
command = 'sudo -n /usr/bin/python3 -I -S -B -c ' + shlex.quote(remote)
result = subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                         '-o', 'ConnectTimeout=8', '-o', 'LogLevel=ERROR', CTRL['sshAlias'], command],
                        input=json.dumps(payload).encode(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                        timeout=25, check=False)
try:
    outcome = json.loads(result.stdout)
except ValueError:
    outcome = {'status': 'supervisor_config_unknown'}
print(json.dumps(outcome))
raise SystemExit(0 if result.returncode == 0 and outcome.get('status') == 'supervisor_configs_staged' else 1)
