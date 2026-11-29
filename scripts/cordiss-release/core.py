"""Private release receipts and checkpoint-aware cutover."""
from __future__ import annotations
import hashlib,json,os,re,stat,time
from pathlib import Path
SAFE_CHECKPOINTS={'gate_created','gateway_stopped','old_stopped','backup_ready','maintenance_ready','final_ready','restore_candidate_stopped'}

class ReleaseError(Exception):
 def __init__(self,code,detail=None):self.code=code;self.detail=detail;super().__init__(code)

def require(condition,code,detail=None):
 if not condition:raise ReleaseError(code,detail)

def digest(path):
 h=hashlib.sha256()
 with Path(path).open('rb') as f:
  for part in iter(lambda:f.read(1024*1024),b''):h.update(part)
 return h.hexdigest()

def regular(path,*,max_bytes=64*1024*1024,allow_empty=False):
 s=path.lstat();require(stat.S_ISREG(s.st_mode) and s.st_nlink==1 and (allow_empty or s.st_size>0) and s.st_size<max_bytes,'unsafe_input')
 require(not path.is_symlink(),'unsafe_input');return s

def read_json(path,limit=4*1024*1024):
 p=Path(path);s=regular(p,max_bytes=limit);data=p.read_bytes();require(len(data)==s.st_size,'input_changed')
 try:return json.loads(data)
 except (ValueError,UnicodeError):raise ReleaseError('invalid_json') from None

def write_json(path,value,exclusive=False):
 flags=os.O_WRONLY|os.O_CREAT|os.O_NOFOLLOW|os.O_CLOEXEC|(os.O_EXCL if exclusive else os.O_TRUNC)
 fd=os.open(path,flags,0o600)
 with os.fdopen(fd,'w') as f:json.dump(value,f,sort_keys=True);f.write('\n');f.flush();os.fsync(f.fileno())

class Journal:
 def __init__(self,path):
  self.path=path;self.start=time.monotonic();self.fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
 def add(self,step,state,elapsed=None,code=None):
  record={'step':step,'state':state,'wallTimeUnixMs':time.time_ns()//1_000_000,'sinceStartSeconds':round(time.monotonic()-self.start,3)}
  if elapsed is not None:record['durationSeconds']=round(elapsed,3)
  if code is not None:record['code']=code
  try:
   data=(json.dumps(record,sort_keys=True)+'\n').encode();view=memoryview(data)
   while view:
    n=os.write(self.fd,view);require(n>0,'journal_failed');view=view[n:]
   os.fsync(self.fd)
  except OSError:raise ReleaseError('journal_failed') from None
 def close(self):os.close(self.fd)

def run_step(journal,name,fn):
 journal.add(name,'started');start=time.monotonic()
 try:
  value=fn();journal.add(name,'passed',time.monotonic()-start);return value
 except ReleaseError as e:
  try:journal.add(name,'failed',time.monotonic()-start,e.code)
  except ReleaseError:pass
  raise
 except Exception:
  try:journal.add(name,'failed',time.monotonic()-start,'operation_unknown')
  except ReleaseError:pass
  raise ReleaseError('operation_unknown') from None

def cutover(adapter,journal):
 steps=[('stop-backup','backup_ready'),('private-copies','private_copies_verified'),('independent-backup','independent_backup_verified'),
        ('start-maintenance','maintenance_ready'),('verify-maintenance','quick_policy_verified'),('verify-managed','managed_plugins_verified'),('verify-gallery-maintenance','gallery_runtime_verified'),
        ('start-final','final_ready'),('verify-final','quick_policy_verified'),('finish','finished')]
 for name,expected in steps:
  try:
   if name=='verify-gallery-maintenance' and getattr(adapter,'include_gallery',True) is False:
    journal.add(name,'skipped');continue
   def invoke_checked():
    value=adapter.invoke(name)
    if name=='finish' and value.get('status')=='finished_attention':return value
    reason=value.get('reason');reason=reason if isinstance(reason,str) and re.fullmatch(r'[a-z][a-z0-9_]{0,79}',reason) else None
    require(value.get('status')==expected,reason or ('operation_unknown' if value.get('status')=='operation_unknown' else 'step_failed'))
    return value
   result=run_step(journal,name,invoke_checked)
   if name=='finish' and result.get('status')=='finished_attention':return {'status':'finished_attention','failedStep':'finish'}
  except ReleaseError as error:
   try:state=adapter.inspect()
   except Exception:state={}
   if state.get('gate')=='ours' and state.get('phase') in SAFE_CHECKPOINTS:
    # A full local disk can break the journal after the service has stopped.
    # Do not let another failed journal write prevent the one safe recovery
    # attempt after the gate and checkpoint have been independently checked.
    started=time.monotonic()
    try:journal.add('restore-old','started')
    except Exception:pass
    try:restored=adapter.invoke('restore-old')
    except Exception:restored={}
    try:journal.add('restore-old','passed' if restored.get('status')=='old_restored' else 'failed',time.monotonic()-started)
    except Exception:pass
    if restored.get('status')=='old_restored':return {'status':'old_restored','failedStep':name,'reason':error.code}
    return {'status':'recovery_unverified','failedStep':name,'reason':error.code}
   if (error.code!='operation_unknown' and state.get('gate')=='absent' and state.get('old',{}).get('healthy')
       and state.get('gateway',{}).get('running') and state.get('watchdogTimer')=='active' and state.get('volumeTimer')=='active'):
    return {'status':'old_running','failedStep':name,'reason':error.code}
   return {'status':'manual_review_needed','failedStep':name,'reason':error.code}
 return {'status':'finished'}
