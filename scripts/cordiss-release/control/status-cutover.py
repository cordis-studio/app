import sys as _control_sys
from pathlib import Path as _ControlPath
_control_sys.path.insert(0, str(_ControlPath(__file__).resolve().parent))
from control_runtime import CTRL, install_ssh_wrapper
install_ssh_wrapper()
#!/usr/bin/env python3
"""Read only the known containers, gate, timers, and cutover phase."""
import json
from pathlib import Path
import shlex
import subprocess

ROOT = Path(__file__).resolve().parent
candidate = json.loads((ROOT / 'candidates.json').read_text())
stage = json.loads((ROOT / 'files-config-plan.json').read_text())['directory']
payload = {'run': candidate['run'], 'stage': stage, 'maintenance': candidate['maintenanceCid'], 'final': candidate['finalCid']}
remote = r'''# CORDISS_CONTROL_REQUIRED
import json as _control_json,sys as _control_sys
CTRL=_control_json.loads(_control_sys.argv.pop())

import json,os,subprocess,sys
p=json.load(sys.stdin);cli=CTRL['dockerCli'];cfg='/data/cordiss/ops/.empty-docker-config';base=[cli,'--config',cfg,'--host','unix:///run/docker.sock']
ids={'old':CTRL['oldCid'],'gateway':CTRL['gatewayCid'],'maintenance':p['maintenance'],'final':p['final']};out={}
for name,cid in ids.items():
 r=subprocess.run(base+['inspect',cid],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=8)
 if r.returncode:out[name]={'status':'unavailable'};continue
 x=json.loads(r.stdout)[0];s=x['State'];out[name]={'status':s['Status'],'running':s['Running'],'healthy':s.get('Health',{}).get('Status')=='healthy'}
gate='/data/cordiss/ops/nas-maintenance.gate'
try:
 with open(gate,'rb') as f:g=json.load(f)
 out['gate']='ours' if g.get('run')==p['run'] and g.get('purpose')=='single-gallery-speed' else 'other'
except FileNotFoundError:out['gate']='absent'
except Exception:out['gate']='unknown'
try:
 with open(p['stage']+'/cutover-status.json','rb') as f:s=json.load(f)
 phases={'gate_created','gateway_stop_intent','gateway_stopped','old_stop_intent','old_stopped','backup_copy_intent','backup_ready','maintenance_start_intent','maintenance_ready','maintenance_stop_intent','final_start_intent','final_ready','supervisor_updated','gateway_start_intent','gateway_ready','finished','old_restored','restore_candidate_stop_intent','restore_candidate_stopped','restore_start_intent','restore_gateway_intent'}
 out['phase']=s.get('phase') if s.get('run')==p['run'] and s.get('phase') in phases else 'unknown'
except FileNotFoundError:out['phase']='not_started'
except Exception:out['phase']='unknown'
for key,name in [('watchdogTimer','cordiss-nas-watchdog.timer'),('volumeTimer','cordiss-data-volume.timer'),('uiTimer','cordiss-nas-ui-overlay.timer')]:
 r=subprocess.run(['/bin/systemctl','show','--property=ActiveState','--value',name],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=5)
 state=r.stdout.decode().strip();out[key]=state if state in ('active','inactive','failed','activating','deactivating') else 'unknown'
print(json.dumps(out,sort_keys=True))
'''
command = 'sudo -n /usr/bin/python3 -I -S -B -c ' + shlex.quote(remote)
result = subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                         '-o', 'ConnectTimeout=8', '-o', 'LogLevel=ERROR', CTRL['sshAlias'], command],
                        input=json.dumps(payload).encode(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                        timeout=30, check=False)
try:
    value = json.loads(result.stdout)
except ValueError:
    value = {'status': 'cutover_status_unknown'}
print(json.dumps(value, sort_keys=True))
raise SystemExit(0 if result.returncode == 0 else 1)
