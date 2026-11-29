#!/usr/bin/env python3
"""Detached cutover worker: never replay an uncertain operation."""
from __future__ import annotations
import importlib.util,json,os,subprocess,sys
from pathlib import Path
spec=importlib.util.spec_from_file_location('cordiss_release_core',Path(__file__).with_name('core.py'))
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
Journal,cutover,read_json,write_json=module.Journal,module.cutover,module.read_json,module.write_json

class Scripts:
 def __init__(self,root,context):self.root=root;self.include_gallery=context['acceptance']=='gallery-v1'
 def invoke(self,step):
  commands={'stop-backup':('invoke-cutover-v2.py','stop-backup'),'private-copies':('verify-private-copies.py',),
   'independent-backup':('copy-backup-delta.py',),'start-maintenance':('invoke-cutover-v2.py','start-maintenance'),
   'verify-maintenance':('run-quick-accept.py','maintenance'),'verify-managed':('verify-managed.py',),'verify-gallery-maintenance':('accept-gallery-maintenance.py',),
   'start-final':('invoke-cutover-v2.py','start-final'),'verify-final':('run-quick-accept.py','verify'),
   'finish':('invoke-cutover-v2.py','finish'),'restore-old':('invoke-cutover-v2.py','restore-old')}
  try:
   p=subprocess.run([sys.executable,'-I','-S','-B',str(self.root/commands[step][0]),*commands[step][1:]],cwd=self.root,
    stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=480)
   value=json.loads(p.stdout)
   if isinstance(value,dict) and (p.returncode==0 or value.get('status') in ('blocked','finished_attention')):return value
  except (OSError,ValueError,subprocess.TimeoutExpired):pass
  return {'status':'operation_unknown'}
 def inspect(self):
  try:
   p=subprocess.run([sys.executable,'-I','-S','-B',str(self.root/'status-cutover.py')],cwd=self.root,
    stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=40)
   return json.loads(p.stdout) if p.returncode==0 else {}
  except (OSError,ValueError,subprocess.TimeoutExpired):return {}

def main():
 root=Path(sys.argv[1]);context=read_json(root/'worker-context.json');journal=Journal(root/'cutover-events.jsonl')
 try:
  write_json(root/'worker-intent.json',{'version':1,'status':'started'},exclusive=True)
  result=cutover(Scripts(root,context),journal)
  write_json(root/'cutover-result.json',result,exclusive=True);return 0 if result['status']=='finished' else 1
 except Exception:
  try:write_json(root/'cutover-result.json',{'status':'manual_review_needed','failedStep':'worker','reason':'operation_unknown'},exclusive=True)
  except Exception:pass
  return 1
 finally:journal.close()

if __name__=='__main__':raise SystemExit(main())
