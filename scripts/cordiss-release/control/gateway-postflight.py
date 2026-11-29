import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Clarify gateway health and overlay timer semantics after cutover."""
import json,shlex,ssl,subprocess,urllib.request
remote=r'''# CORDISS_CONTROL_REQUIRED
import json as _control_json,sys as _control_sys
CTRL=_control_json.loads(_control_sys.argv.pop())

import json,subprocess
b=[CTRL['dockerCli'],'--config','/data/cordiss/ops/.empty-docker-config','--host','unix:///run/docker.sock']
cid=CTRL['gatewayCid']
x=json.loads(subprocess.check_output(b+['inspect',cid],stderr=subprocess.DEVNULL,timeout=8))[0]
health=x['State'].get('Health');config=x.get('Config',{}).get('Healthcheck')
state=health.get('Status') if isinstance(health,dict) else 'not_configured'
if state not in ('healthy','unhealthy','starting','not_configured'):state='unknown'
def unit(name):
 r=subprocess.run(['/bin/systemctl','show','--property=ActiveState','--property=UnitFileState',name],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=5)
 if r.returncode:return {'active':'unknown','enabled':'unknown'}
 v=dict(line.split('=',1) for line in r.stdout.decode().splitlines() if '=' in line)
 return {'active':v.get('ActiveState','unknown'),'enabled':v.get('UnitFileState','unknown')}
print(json.dumps({'gatewayRunning':x['State']['Running'],'gatewayHealthcheckConfigured':bool(config),
 'gatewayHealthStatus':state,'overlayTimer':unit('cordiss-nas-ui-overlay.timer'),
 'watchdogTimer':unit('cordiss-nas-watchdog.timer'),'volumeTimer':unit('cordiss-data-volume.timer')}))
'''
cmd='sudo -n /usr/bin/python3 -I -S -B -c '+shlex.quote(remote)
try:
 r=subprocess.run(['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','LogLevel=ERROR',CTRL['sshAlias'],cmd],
  stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=25)
 value=json.loads(r.stdout);assert r.returncode==0
 opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=CTRL['caFile'])))
 with opener.open((CTRL['origin']+'/v1/status'),timeout=8) as response:value['httpsStatusOk']=response.status==200
 value['status']='gateway_postflight_complete';print(json.dumps(value,sort_keys=True))
except Exception:print(json.dumps({'status':'gateway_postflight_unverified'}));raise SystemExit(1)
