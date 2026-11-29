#!/usr/bin/env python3
"""Verify active managed plugin revisions in the guarded maintenance host."""
import json,pathlib,re,shlex,subprocess,sys
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from control_runtime import CTRL,install_ssh_wrapper
install_ssh_wrapper()

root=pathlib.Path(__file__).resolve().parent
candidate=json.loads((root/'candidates.json').read_text());stage=json.loads((root/'files-config-plan.json').read_text())['directory']
expected=json.loads((root/'managed-expected.json').read_text());run=candidate['run'];cid=candidate['maintenanceCid']
remote=r'''# CORDISS_CONTROL_REQUIRED
import json as _control_json,sys as _control_sys
CTRL=_control_json.loads(_control_sys.argv.pop())
import fcntl,json,os,re,stat,subprocess,sys,urllib.request
p=json.load(sys.stdin);assert re.fullmatch(r'/data/cordiss/ops/single-gallery-speed-[a-f0-9]{32}',p['stage']) and re.fullmatch(r'[a-f0-9]{32}',p['run']) and re.fullmatch(r'[a-f0-9]{64}',p['cid'])
def private(path):
 fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
 try:
  s=os.fstat(fd);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o600 and s.st_nlink==1 and s.st_size<1048576
  return json.loads(os.read(fd,s.st_size+1))
 finally:os.close(fd)
fd=os.open('/data/cordiss/ops/nas-supervisor.lock',os.O_RDWR|os.O_NOFOLLOW|os.O_CLOEXEC)
try:
 s=os.fstat(fd);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o600;fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
 def context():
  gate=private('/data/cordiss/ops/nas-maintenance.gate');state=private(p['stage']+'/cutover-status.json')
  assert gate.get('run')==p['run'] and gate.get('purpose')=='single-gallery-speed' and state.get('run')==p['run'] and state.get('phase')=='maintenance_ready'
 context();b=[CTRL['dockerCli'],'--config','/data/cordiss/ops/.empty-docker-config','--host','unix:///run/docker.sock']
 def inspect():return json.loads(subprocess.check_output(b+['inspect',p['cid']],stderr=subprocess.DEVNULL,timeout=10,pass_fds=(fd,)))[0]['State']
 before=inspect();assert before['Running'] and before['Pid']>0
 opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
 with opener.open('http://127.0.0.1:13080/_cordiss/plugins',timeout=15) as response:
  assert response.status==200;data=response.read(2*1024*1024+1);assert len(data)<=2*1024*1024;catalog=json.loads(data)
 active={item['manifest']['id']:item['revision'] for item in catalog['plugins']}
 for name,item in p['plugins'].items():
  assert re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*',name) and isinstance(item['enabled'],bool)
  if item['enabled']:assert item['hasBrowser'] and active.get(name)==item['revision']
  else:assert name not in active
 after=inspect();assert after['Running'] and (before['Pid'],before['StartedAt'])==(after['Pid'],after['StartedAt']);context()
 print(json.dumps({'status':'managed_plugins_verified','count':len(p['plugins'])}))
finally:os.close(fd)
'''
command='sudo -n /usr/bin/python3 -I -S -B -c '+shlex.quote(remote)
try:
 result=subprocess.run(['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','LogLevel=ERROR',CTRL['sshAlias'],command],
  input=json.dumps({'stage':stage,'run':run,'cid':cid,'plugins':expected['plugins']}).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=45)
 value=json.loads(result.stdout)
 if result.returncode==0 and value.get('status')=='managed_plugins_verified':print(json.dumps(value));raise SystemExit(0)
except (OSError,ValueError,subprocess.TimeoutExpired):pass
print(json.dumps({'status':'blocked','reason':'managed_plugins_unverified'}));raise SystemExit(1)
