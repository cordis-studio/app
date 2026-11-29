import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Record current host identity privately and print only live status."""
import json,os,re,shlex,ssl,stat,subprocess,urllib.request
from pathlib import Path
ROOT=Path(__file__).resolve().parent;previous=ROOT/'base-image.json'
old=json.loads(previous.read_text())['targetConfigId']
remote=r'''# CORDISS_CONTROL_REQUIRED
import json as _control_json,sys as _control_sys
CTRL=_control_json.loads(_control_sys.argv.pop())

import json,os,re,stat,subprocess
ops='/data/cordiss/ops';fd=os.open(ops+'/supervisor.json',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
try:
 s=os.fstat(fd);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and stat.S_IMODE(s.st_mode)==0o600 and s.st_size<65536
 config=json.loads(os.read(fd,s.st_size+1))
finally:os.close(fd)
cid=config['containerId'];assert re.fullmatch(r'[0-9a-f]{64}',cid)
base=[CTRL['dockerCli'],'--config',ops+'/.empty-docker-config','--host','unix:///run/docker.sock']
item=json.loads(subprocess.check_output(base+['inspect',cid],stderr=subprocess.DEVNULL,timeout=8))[0]
gateway=json.loads(subprocess.check_output(base+['inspect',CTRL['gatewayCid']],stderr=subprocess.DEVNULL,timeout=8))[0]
assert item['Id']==cid and re.fullmatch(r'sha256:[0-9a-f]{64}',item['Image'])
state=item['State'];print(json.dumps({'cid':cid,'image':item['Image'],'running':state['Running'],
 'healthy':state.get('Health',{}).get('Status')=='healthy','gateway':gateway['State']['Running'],
 'gateAbsent':not os.path.lexists(ops+'/nas-maintenance.gate')}))
'''
try:
 cmd='sudo -n /usr/bin/python3 -I -S -B -c '+shlex.quote(remote)
 r=subprocess.run(['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','LogLevel=ERROR',CTRL['sshAlias'],cmd],
  stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=20)
 value=json.loads(r.stdout);assert r.returncode==0 and isinstance(value,dict)
 fd=os.open(ROOT/'current-private.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
 with os.fdopen(fd,'w') as out:json.dump(value,out,sort_keys=True);out.write('\n');out.flush();os.fsync(out.fileno())
 opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=CTRL['caFile'])))
 with opener.open((CTRL['origin']+'/v1/status'),timeout=8) as response:https=response.status==200
 print(json.dumps({'status':'host_observed','healthy':value['healthy'],'running':value['running'],'gatewayRunning':value['gateway'],
                   'httpsOk':https,'noMaintenanceGate':value['gateAbsent'],'sameImageAsLastVerifiedGallery':value['image']==old}))
except Exception:
 print(json.dumps({'status':'host_unverified'}));raise SystemExit(1)
