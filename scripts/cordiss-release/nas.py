"""Device-specific preflight and guarded cutover."""
from __future__ import annotations
import hashlib,json,os,re,shlex,shutil,stat,subprocess,sys,time,uuid
from pathlib import Path
from core import ReleaseError,digest,read_json,require,write_json

SCRIPTS=('manual-cutover-v2.py','stage-directory.py','create-candidates.py','stage-cutover-plan-v2.py','invoke-cutover-v2.py','stage-supervisor-config.py','preflight-private-copies.py','session-continuity.py','status-cutover.py','stage-quick-accept.py','run-quick-accept.py','quick-accept-remote.py','verify-private-copies.py','prepare-delta-target.py','copy-backup-delta.py','audit-postcutover.py','accept-gallery-maintenance.py','preflight-live.py','current-host.py','gateway-postflight.py','preflight-sftp-policy.py','api-preflight.py')
PRIVATE=('sourcePublic','subject','photoBinding','provenance','mediaCurrent','loginFile')
EXPECTED_KEYS={'version','sshAlias','backupRoot','tlsPlan','caFile','loginFile','sourcePublic','subject','photoBinding','provenance','mediaCurrent','seedArchive','overlayPolicy','acceptance'}

def owned_file(path,private=True):
 p=Path(path);require(p.is_absolute() and not p.is_symlink(),'context_path_unverified')
 s=p.lstat();require(stat.S_ISREG(s.st_mode) and s.st_uid==os.getuid() and s.st_nlink==1,'context_path_unverified')
 require((stat.S_IMODE(s.st_mode)==0o600 if private else not s.st_mode&0o022),'context_permissions_unverified');return p

def copy_private(source,destination):
 source=owned_file(source);data=source.read_bytes();fd=os.open(destination,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
 with os.fdopen(fd,'wb') as out:out.write(data);out.flush();os.fsync(out.fileno())




class NasAdapter:
 def __init__(self,root,bundle,journal,context_path=None,host_config_path=None):
  require(context_path is not None and host_config_path is not None,'context_required');self.context=read_json(owned_file(context_path));self.host=read_json(owned_file(host_config_path))
  c=self.context;h=self.host;require(isinstance(c,dict) and set(c)==EXPECTED_KEYS and c['version']==1,'invalid_context')
  require(re.fullmatch(r'[A-Za-z0-9_.-]+',c['sshAlias']) and c['overlayPolicy']=='preserve' and c['acceptance'] in ('gallery-v1','basic'),'invalid_context')
  require(isinstance(h,dict) and set(h)=={'version','gatewayCid','volumeId','volumeStartSha','origin','dockerCli','storageSource','sftpPolicySource','preflightSource'} and h['version']==1,'invalid_host_config')
  require(isinstance(h['preflightSource'],str) and h['preflightSource'].startswith('/data/cordiss/ops/') and ',' not in h['preflightSource'],'invalid_host_config')
  for name in PRIVATE:owned_file(c[name])
  owned_file(c['tlsPlan']);owned_file(c['caFile'],private=False)
  backup=Path(c['backupRoot']);require(backup.is_absolute() and not backup.is_symlink(),'context_path_unverified')
  tls=Path(c['tlsPlan']);plans=list(backup.glob('internal-tls-*/plan.json'))
  require(len(plans)==1 and plans[0].resolve()==tls.resolve(),'context_path_unverified')
  directory=tls.parent;s=directory.lstat();require(stat.S_ISDIR(s.st_mode) and s.st_uid==os.getuid() and stat.S_IMODE(s.st_mode)==0o700,'context_permissions_unverified')
  require(c['seedArchive'] is None or isinstance(c['seedArchive'],str),'invalid_context')
  self.root=root;self.journal=journal;self.base=bundle['base'];self.previous=read_json(self.base/'candidates.json')
  self.prior_current=read_json(self.base/'current-private.json');self.old_cid=self.prior_current['cid'];self.live_cid=self.previous['finalCid']
  self.old_image=self.prior_current['image'];self.live_image=self.previous['image'];self.current=None;self.session_open=False
  require(re.fullmatch(r'[0-9a-f]{64}',self.old_cid) and re.fullmatch(r'[0-9a-f]{64}',self.live_cid) and self.old_cid!=self.live_cid,'previous_release_unverified')
  self.runid=uuid.uuid4().hex;self.control=Path(__file__).with_name('control')
  manual=self.control/'manual-cutover-v2.py';require(manual.is_file() and not manual.is_symlink(),'control_unverified')
  params={**h,'oldCid':self.live_cid,'manualSha256':digest(manual),'sshAlias':c['sshAlias'],'backupRoot':c['backupRoot'],'caFile':c['caFile'],'loginFile':c['loginFile']}
  write_json(root/'runtime.json',params,exclusive=True)
  self.install('control_runtime.py')
  for source,dest in [('sourcePublic','source-public.json'),('subject','file-subject.json'),('photoBinding','photo-source-binding.json'),('provenance','provenance.json'),('mediaCurrent','media-current.json')]:copy_private(c[source],root/dest)
  write_json(root/'previous-release.json',self.previous,exclusive=True);write_json(root/'base-image.json',{'targetConfigId':self.live_image},exclusive=True)
  copy_private(c['tlsPlan'],root/'tls-plan.json')
  preflight=self.base/'candidate-fixed/preflight.mjs';require(preflight.is_file(),'preflight_missing');shutil.copyfile(preflight,root/'preflight.mjs');os.chmod(root/'preflight.mjs',0o600)

 def install(self,name):
  source=Path(__file__).with_name('verify-managed.py') if name=='verify-managed.py' else self.control/name
  require(source.is_file() and not source.is_symlink(),'control_unverified');info=source.lstat()
  require(stat.S_ISREG(info.st_mode) and info.st_uid in (0,os.getuid()) and not info.st_mode&0o022 and info.st_size<256*1024,'control_unverified')
  path=self.root/name;require(not path.exists(),'transaction_already_started');content=source.read_text();compile(content,str(path),'exec');path.write_text(content);os.chmod(path,0o600)

 def run_script(self,name,*args,timeout=120,accepted=None):
  try:
   p=subprocess.run([sys.executable,'-I','-S','-B',str(self.root/name),*args],cwd=self.root,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=timeout)
   result=json.loads(p.stdout);require(isinstance(result,dict),'operation_unknown')
   if p.returncode!=0 and result.get('status') not in (accepted or ()):
    category=result.get('category');reason=result.get('reason')
    safe=category if category in ('layer_depth_limit','insufficient_space','unsupported_option','base_unavailable') else reason
    raise ReleaseError(safe if re.fullmatch(r'[a-z0-9_]+',str(safe or '')) else 'operation_unknown')
   return result
  except (OSError,ValueError,subprocess.TimeoutExpired):raise ReleaseError('operation_unknown') from None

 def ssh_json(self,code,payload,timeout=30):
  # Some NAS SSH implementations reset sessions with a long exec command.
  # Send the trusted control program and JSON input over stdin instead; the
  # remote command stays short and never interpolates caller data into a shell.
  require(isinstance(code,str) and len(code.encode())<=256*1024,'control_unverified')
  launcher="import io,json,sys; p=json.load(sys.stdin); sys.stdin=io.StringIO(json.dumps(p['input'])); exec(compile(p['code'],'<cordiss-control>','exec'))"
  cmd='sudo -n /usr/bin/python3 -I -S -B -c '+shlex.quote(launcher)
  try:
   r=subprocess.run(['ssh','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','LogLevel=ERROR',self.context['sshAlias'],cmd],
    input=json.dumps({'code':code,'input':payload}).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=timeout)
   require(r.returncode==0,'target_unverified');return json.loads(r.stdout)
  except (OSError,ValueError,subprocess.TimeoutExpired):raise ReleaseError('target_unverified') from None

 def preflight(self):
  self.install('current-host.py');result=self.run_script('current-host.py')
  require(result.get('status')=='host_observed' and result.get('sameImageAsLastVerifiedGallery') is True and all(result.get(k) is True for k in ('healthy','running','gatewayRunning','httpsOk','noMaintenanceGate')),'live_baseline_changed')
  self.current=read_json(self.root/'current-private.json');require(self.current['cid']==self.live_cid and self.current['image']==self.live_image,'live_baseline_changed')
  self.install('preflight-live.py');v=self.run_script('preflight-live.py')
  require(v.get('status')=='preflight_observed' and all(v.get(k) is True for k in ('hostHealthy','hostReadonlyRoot','dataMountMatches','storageMountMatches','taskSnapshotReadable','watchdogActive','volumeTimerActive','noMaintenanceGate','hostGenerationUnchanged')),'target_preflight_failed')
  require(not any(v.get('taskStatusCounts',{}).get(x,0) for x in ('queued','running','cancelling')) and not v.get('unstableTaskRecords') and not v.get('unreadableTaskRecords'),'active_or_unknown_tasks')
  self.install('gateway-postflight.py');g=self.run_script('gateway-postflight.py');timer=g.get('overlayTimer',{})
  require(g.get('httpsStatusOk') is True and g.get('gatewayRunning') is True and timer.get('active')=='inactive' and timer.get('enabled')=='disabled','ui_overlay_requires_review')
  self.install('preflight-sftp-policy.py');s=self.run_script('preflight-sftp-policy.py');require(s.get('status')=='sftp_policy_preflight_verified','sftp_policy_changed')
  code=r'''
import hashlib,json,os,subprocess,sys
p=json.load(sys.stdin);b=[p['dockerCli'],'--config','/data/cordiss/ops/.empty-docker-config','--host','unix:///run/docker.sock']
c=json.loads(subprocess.check_output(b+['container','inspect',p['cid']],stderr=subprocess.DEVNULL,timeout=10))[0]
assert c['Image']==p['image'] and c['State']['Running'] and c['HostConfig'].get('ReadonlyRootfs') is True
assert not any((m.get('Destination')=='/app' or (m.get('Destination') or '').startswith('/app/')) for m in c.get('Mounts',[]))
path='/proc/'+str(c['State']['Pid'])+'/root/app/scripts/google-only-release.json'
with open(path,'rb') as f:seal=hashlib.sha256(f.read()).hexdigest()
assert seal==p['seal'];print(json.dumps({'status':'live_image_verified'}))
'''
  receipt=read_json(self.base/'candidate-fixed/target-release-image.json')
  result=self.ssh_json(code,{'cid':self.live_cid,'image':self.live_image,'seal':receipt['manifestSha256'],'dockerCli':self.host['dockerCli']})
  require(result.get('status')=='live_image_verified','live_image_unverified');return {'status':'preflight_verified'}

 def managed_baseline(self):
  node=r'''import {lstat,readFile,readdir} from 'node:fs/promises';import {join} from 'node:path';import {readLocalPlugin} from '/app/packages/plugin-sdk/sdk/local-package.mjs';import {createLocalPluginCatalog} from '@cordiss/plugin-sdk/host/local';
const root='/data/plugin-manager',result={},enabled={},skipped=[];let policy={};try{const f='/app/scripts/release-managed-plugins.json',s=await lstat(f);if(!s.isFile()||s.isSymbolicLink()||s.uid!==0||(s.mode&0o022)!==0)throw Error('invalid');const x=JSON.parse(await readFile(f,'utf8'));if(x.version!==1||!x.plugins||typeof x.plugins!=='object')throw Error('invalid');policy=x.plugins}catch(e){if(e.code!=='ENOENT')throw e}
const cat=createLocalPluginCatalog({mountBackend:async()=>{}});let ids=[];try{ids=await readdir(root)}catch(e){if(e.code!=='ENOENT')throw e}
for(const id of ids){if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))continue;const dir=join(root,id);try{
 const stat=await lstat(dir);if(!stat.isDirectory()||stat.isSymbolicLink())continue;const recordPath=join(dir,'installed.json'),meta=await lstat(recordPath);if(!meta.isFile()||meta.isSymbolicLink()||meta.size>1048576)continue;
 const record=JSON.parse(await readFile(recordPath,'utf8'));if(typeof record.enabled!=='boolean'||record.packageRevision!==undefined&&!/^revision-[A-Za-z0-9]{6}$/.test(record.packageRevision))continue;
 const installed=join(dir,...(record.packageRevision?[record.packageRevision,'package']:['package']));const installedInfo=await lstat(installed);if(!installedInfo.isDirectory()||installedInfo.isSymbolicLink())continue;
 let source;for(const candidate of ['/app/plugins/'+id,'/app/packages/plugin-sdk/example','/app/examples/dashboard-plugin']){try{const value=await readLocalPlugin(candidate);if(value.manifest.id===id){source={path:candidate,manifest:value.manifest};break}}catch{}}
 if(!source)continue;const old=await readLocalPlugin(installed);if(old.manifest.id!==id)continue;
 const opts=m=>({trusted:true,permissions:m.permissions,scopes:m.routeScopes});const before=await cat.prepare(installed,opts(old.manifest)),bundled=await cat.prepare(source.path,opts(source.manifest));
 if(before.revision===bundled.revision||policy[id]===before.revision){result[id]=before.revision;enabled[id]=record.enabled}else skipped.push(id)
 }catch{skipped.push(id)}}await cat.dispose();console.log(JSON.stringify({status:'managed_baseline_verified',plugins:result,enabled,independentPackagesPreserved:skipped.length}));'''
  remote=r'''
import json,subprocess,sys
p=json.load(sys.stdin);b=[p['dockerCli'],'--config','/data/cordiss/ops/.empty-docker-config','--host','unix:///run/docker.sock']
def inspect():return json.loads(subprocess.check_output(b+['inspect',p['cid']],stderr=subprocess.DEVNULL,timeout=10))[0]
before=inspect();assert before['Image']==p['image'] and before['State']['Running']
r=subprocess.run(b+['exec','-i',p['cid'],'node','--input-type=module','-e',p['node']],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=90)
after=inspect();assert r.returncode==0 and after['Image']==p['image'] and (before['State']['Pid'],before['State']['StartedAt'])==(after['State']['Pid'],after['State']['StartedAt'])
v=json.loads(r.stdout);assert v.get('status')=='managed_baseline_verified';print(json.dumps(v))
'''
  result=self.ssh_json(remote,{'cid':self.live_cid,'image':self.live_image,'node':node,'dockerCli':self.host['dockerCli']},timeout=110)
  require(result.get('status')=='managed_baseline_verified' and isinstance(result.get('plugins'),dict) and isinstance(result.get('enabled'),dict) and set(result['plugins'])==set(result['enabled']) and all(type(x) is bool for x in result['enabled'].values()),'plugin_baseline_unverified')
  return result

 def seed_plan(self):
  check=subprocess.run(['/usr/bin/fdesetup','status'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=10)
  require(check.returncode==0 and b'FileVault is On' in check.stdout,'filevault_unverified')
  directory=Path(self.context['tlsPlan']).parent;seed=self.context['seedArchive']
  if seed is None:
   path=directory/('empty-release-seed-'+self.runid+'.tar')
   fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600);os.fsync(fd);os.close(fd)
  else:
   path=owned_file(seed);require(path.parent.resolve()==directory.resolve(),'seed_location_unverified')
   receipt=read_json(owned_file(path.with_suffix('.receipt.json')))
   require(receipt.get('archiveBytes')==path.stat().st_size and receipt.get('archiveSha256')==digest(path),'seed_unverified')
  s=path.lstat();before=(s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns);h=digest(path);a=path.lstat()
  require(before==(a.st_dev,a.st_ino,a.st_size,a.st_mtime_ns,a.st_ctime_ns),'seed_changed')
  plan={'version':1,'archive':str(path),'sha256':h,'bytes':s.st_size,'device':s.st_dev,'inode':s.st_ino,
        'mtimeNs':s.st_mtime_ns,'ctimeNs':s.st_ctime_ns,'role':'untrusted_delta_seed_only'}
  write_json(self.root/'delta-seed-plan.json',plan,exclusive=True)
  return {'status':'seed_prepared','fullTransfer':seed is None}


 def stage(self):
  names=('manual-cutover-v2.py','stage-directory.py','create-candidates.py','stage-cutover-plan-v2.py','invoke-cutover-v2.py','stage-supervisor-config.py',
   'preflight-private-copies.py','session-continuity.py','status-cutover.py','stage-quick-accept.py','run-quick-accept.py','quick-accept-remote.py',
   'verify-private-copies.py','prepare-delta-target.py','copy-backup-delta.py','audit-postcutover.py','accept-gallery-maintenance.py','verify-managed.py')
  for name in names:self.install(name)
  self.seed_plan()
  for script,expected in [('stage-directory.py','directory_created'),('create-candidates.py','candidates_created'),('stage-supervisor-config.py','supervisor_configs_staged'),
   ('stage-cutover-plan-v2.py','cutover_plan_staged'),('stage-quick-accept.py','quick_accept_staged'),('prepare-delta-target.py','untrusted_delta_target_prepared'),
   ('preflight-private-copies.py','private_copies_match')]:
   result=self.run_script(script,timeout=120);require(result.get('status')==expected,'stage_failed')
  result=self.run_script('session-continuity.py','begin',timeout=30);require(result.get('status')=='independent_session_started','session_preflight_failed');self.session_open=True
  session=read_json(self.root/'session-before.json');write_json(self.root/'session-private.json',{'principal':session['subject'],'cookie':session['cookie']},exclusive=True)
  try:
   self.install('api-preflight.py');v=self.run_script('api-preflight.py',timeout=45)
   require(v.get('status')=='api_preflight_complete' and v.get('taskListReadable') is True and v.get('sftpPolicyActive') is True,'api_preflight_failed')
   require(set(v.get('sftpChangedFields',[]))<={'revision'},'sftp_connection_changed')
   require(not any(v.get('taskCounts',{}).get(x,0) for x in ('queued','running','cancelling')),'active_or_unknown_tasks')
  finally:
   try:(self.root/'session-private.json').unlink()
   except FileNotFoundError:pass
  result=self.run_script('invoke-cutover-v2.py','check',timeout=60);require(result.get('status')=='precheck_passed','cutover_precheck_failed')
  return {'status':'staged'}

 def invoke(self,step):
  scripts={'stop-backup':('invoke-cutover-v2.py','stop-backup'),'private-copies':('verify-private-copies.py',),
   'independent-backup':('copy-backup-delta.py',),'start-maintenance':('invoke-cutover-v2.py','start-maintenance'),
   'verify-maintenance':('run-quick-accept.py','maintenance'),'verify-managed':('verify-managed.py',),'verify-gallery-maintenance':('accept-gallery-maintenance.py',),
   'start-final':('invoke-cutover-v2.py','start-final'),'verify-final':('run-quick-accept.py','verify'),
   'finish':('invoke-cutover-v2.py','finish'),'restore-old':('invoke-cutover-v2.py','restore-old')}
  parts=scripts[step]
  try:return self.run_script(parts[0],*parts[1:],timeout=480,accepted=('blocked','finished_attention'))
  except ReleaseError:return {'status':'operation_unknown'}

 def inspect(self):
  try:return self.run_script('status-cutover.py',timeout=40)
  except ReleaseError:return {}

 def run_detached(self):
  # The small worker shares the same checkpoint-aware core as the fixture and
  # remains alive if the invoking desktop process exits.
  write_json(self.root/'worker-context.json',{'version':1,'acceptance':self.context['acceptance']},exclusive=True)
  write_json(self.root/'worker-launch-intent.json',{'version':1,'status':'launch_outcome_unknown'},exclusive=True)
  logfile=os.open(self.root/'worker.log',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
  try:
   process=subprocess.Popen([sys.executable,'-I','-S','-B',str(Path(__file__).with_name('worker.py')),str(self.root)],
    cwd=self.root,stdin=subprocess.DEVNULL,stdout=logfile,stderr=logfile,start_new_session=True,close_fds=True)
  finally:os.close(logfile)
  self.worker_running=True
  write_json(self.root/'worker-receipt.json',{'version':1,'pid':process.pid},exclusive=True)
  end=time.monotonic()+900
  while time.monotonic()<end:
   if process.poll() is not None:
    self.worker_running=False
    try:return read_json(self.root/'cutover-result.json')
    except Exception:return {'status':'operation_unknown','failedStep':'worker'}
   time.sleep(1)
  return {'status':'operation_unknown','failedStep':'worker_timeout'}

 def postflight(self):
  gateway=self.run_script('gateway-postflight.py',timeout=40)
  require(gateway.get('httpsStatusOk') is True and gateway.get('gatewayRunning') is True,'https_unverified')
  for key in ('watchdogTimer','volumeTimer'):
   require(gateway.get(key,{}).get('active')=='active','watchdog_unverified')
  audit=self.run_script('audit-postcutover.py',timeout=40)
  require(audit.get('status')=='postcutover_readonly_audit_complete' and all(audit.get(k) is True for k in ('httpsStatusOk','existingSessionValid','originalPhotoSourceVisible','sortingPreferencesReadable','dataMountsMatchPrecutover')),'postflight_unverified')
  return {'status':'postflight_verified'}

 def close(self):
  if getattr(self,'worker_running',False):return
  if self.session_open and (self.root/'session-before.json').exists():
   try:self.run_script('session-continuity.py','discard',timeout=20)
   except ReleaseError:pass
