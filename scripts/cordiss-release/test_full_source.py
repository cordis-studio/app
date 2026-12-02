import ast,base64,hashlib,json,os,pathlib,runpy,shlex,subprocess,sys,tempfile,unittest
from unittest.mock import patch
from types import SimpleNamespace
from core import Journal,ReleaseError,cutover,write_json
from nas import NasAdapter
from release_profile import load_profile,record_success
from source_build import source_context,static_cache
from target_image import transfer

class FullSourceTests(unittest.TestCase):
 def test_ssh_control_program_uses_short_command_and_preserves_json_input(self):
  adapter=object.__new__(NasAdapter);adapter.context={'sshAlias':'fixture-host'}
  real_run=subprocess.run;seen=[]
  def local_ssh(args,**kwargs):
   command=shlex.split(args[-1]);self.assertEqual(command[:6],['sudo','-n','/usr/bin/python3','-I','-S','-B'])
   self.assertEqual(command[6],'-c');self.assertLess(len(args[-1]),512)
   seen.append(json.loads(kwargs['input']))
   return real_run([sys.executable,'-I','-S','-B','-c',command[7]],input=kwargs['input'],
                   stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=10)
  code="import json,sys\np=json.load(sys.stdin)\nprint(json.dumps({'payload':p,'main':__name__=='__main__'}))\n#"+'x'*16000
  payload={'name':'图库 \' ` $()','items':[1,{'nested':True}]}
  with patch('nas.subprocess.run',side_effect=local_ssh):result=adapter.ssh_json(code,payload)
  self.assertEqual(result,{'payload':payload,'main':True});self.assertEqual(seen[0]['code'],code)

 def test_ssh_control_failure_is_reported_without_accepting_output(self):
  adapter=object.__new__(NasAdapter);adapter.context={'sshAlias':'fixture-host'}
  with patch('nas.subprocess.run',return_value=SimpleNamespace(returncode=1,stdout=b'{"status":"ok"}')):
   with self.assertRaisesRegex(ReleaseError,'target_unverified'):adapter.ssh_json('print(1)',{})

 def test_cache_gateway_proof_is_scoped_and_conflicts_are_rejected(self):
  module=runpy.run_path(str(pathlib.Path(__file__).with_name('control')/'setup-cache-gateway.py'),run_name='cache_fixture')
  token=base64.urlsafe_b64encode(b'a'*32).decode().rstrip('=')
  config='location / {\n    proxy_pass http://cordiss_app;\n    proxy_set_header Host "nas.example:8443";\n}\n'
  rendered=module['render_config'](config,'nas.example:8443',token)
  self.assertEqual(rendered.count('proxy_set_header X-Cordiss-Proxy-Proof'),1)
  self.assertEqual(module['render_config'](rendered,'nas.example:8443',token),rendered)
  with self.assertRaisesRegex(ValueError,'unexpected_host'):module['render_config'](config,'other.example',token)
  with self.assertRaisesRegex(ValueError,'conflicting_proof'):
   module['render_config'](rendered,'nas.example:8443',base64.urlsafe_b64encode(b'b'*32).decode().rstrip('='))
  with self.assertRaisesRegex(ValueError,'unexpected_upstream'):
   module['render_config'](config.replace('http://cordiss_app','http://other'),'nas.example:8443',token)

 def test_target_image_stages_on_verified_encrypted_volume(self):
  with tempfile.TemporaryDirectory() as directory:
   root=pathlib.Path(directory);volume='d'*32
   class Adapter:
    host={'dockerCli':'/fixture/docker','volumeId':volume};live_cid='a'*64;live_image='sha256:'+'b'*64;runid='e'*32
    calls=0
    def ssh_json(self,code,payload,timeout):
     compile(code,'target-check','exec');self.calls+=1
     if self.calls==1:return {'status':'image_presence_checked','image':None}
     self_case.assertEqual(payload['stagingRoot'],'/run/cordiss-volume-'+volume)
     self_case.assertEqual(payload['volumeId'],volume)
     return {'status':'capacity_checked','sufficient':False}
   self_case=self
   info=[{'RootFS':{'Layers':[]},'Architecture':'arm64','Os':'linux','Config':{}}]
   def save(args,**kwargs):
    pathlib.Path(args[args.index('-o')+1]).write_bytes(b'fixture image');return SimpleNamespace(returncode=0)
   build={'dockerContext':'fixture','image':'sha256:'+'c'*64,'commit':'f'*40,'tag':'fixture'}
   with patch('target_image.subprocess.check_output',return_value=json.dumps(info).encode()),patch('target_image.subprocess.run',side_effect=save):
    with self.assertRaisesRegex(ReleaseError,'insufficient_target_space'):transfer(Adapter(),build,root)

 def test_git_archive_includes_new_scripts_without_a_whitelist(self):
  with tempfile.TemporaryDirectory() as directory:
   root=pathlib.Path(directory);repo=root/'repo';repo.mkdir();(repo/'scripts').mkdir();(repo/'src').mkdir();(repo/'test').mkdir()
   for name,data in {'package.json':'{}','package-lock.json':'{}','Dockerfile.nas':'FROM scratch\n','.dockerignore':'test\n',
                     'scripts/new-build-step.mjs':'export const ok = true\n','src/app.js':'export {}\n','test/example.test.js':'// fixture\n'}.items():(repo/name).write_text(data)
   def git(*args):subprocess.run(['git','-C',str(repo),*args],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True)
   git('init','-q');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@invalid','commit','-qm','fixture')
   out=root/'out';out.mkdir();commit,context,manifest,dirty=source_context(repo,'HEAD',out)
   self.assertTrue((context/'scripts/new-build-step.mjs').is_file());self.assertTrue((context/'test/example.test.js').is_file())
   self.assertIn('scripts/new-build-step.mjs',manifest);self.assertFalse(dirty);self.assertEqual(len(commit),40)
   self.assertEqual(static_cache(context,None,{})['status'],'not_configured')

 def test_fixed_control_scripts_are_copied_without_rewriting(self):
  with tempfile.TemporaryDirectory() as directory:
   root=pathlib.Path(directory);base=root/'base';base.mkdir();(base/'candidate-fixed').mkdir();(base/'candidate-fixed/preflight.mjs').write_text('fixture\n')
   write_json(base/'candidates.json',{'status':'candidates_created','image':'sha256:'+'1'*64,'finalCid':'a'*64},exclusive=True)
   write_json(base/'current-private.json',{'cid':'b'*64,'image':'sha256:'+'2'*64},exclusive=True)
   backup=root/'backup';backup.mkdir(mode=0o700);tls=backup/'internal-tls-fixture';tls.mkdir(mode=0o700)
   def private(name):
    path=root/name;write_json(path,{},exclusive=True);return str(path)
   plan=tls/'plan.json';write_json(plan,{},exclusive=True)
   context={'version':1,'sshAlias':'fixture','backupRoot':str(backup),'tlsPlan':str(plan),'caFile':private('ca'),'loginFile':private('login'),
    'sourcePublic':private('source'),'subject':private('subject'),'photoBinding':private('photo'),'provenance':private('provenance'),
    'mediaCurrent':private('media'),'seedArchive':None,'overlayPolicy':'preserve','acceptance':'basic'}
   host={'version':1,'gatewayCid':'c'*64,'volumeId':'d'*32,'volumeStartSha':'e'*64,'origin':'https://example.invalid',
    'dockerCli':'/data/cordiss/ops/docker','storageSource':'/fixture/storage','sftpPolicySource':'/fixture/policy','preflightSource':'/data/cordiss/ops/preflight'}
   cp=root/'context.json';hp=root/'host.json';write_json(cp,context,exclusive=True);write_json(hp,host,exclusive=True)
   run=root/'run';run.mkdir();journal=Journal(run/'events.jsonl');adapter=NasAdapter(run,{'base':base},journal,cp,hp)
   statuses={'stage-directory.py':'directory_created','create-candidates.py':'candidates_created','stage-supervisor-config.py':'supervisor_configs_staged',
    'stage-cutover-plan-v2.py':'cutover_plan_staged','stage-quick-accept.py':'quick_accept_staged','prepare-delta-target.py':'untrusted_delta_target_prepared',
    'preflight-private-copies.py':'private_copies_match','session-continuity.py':'independent_session_started','api-preflight.py':'api_preflight_complete','invoke-cutover-v2.py':'precheck_passed'}
   def fake(name,*args,**kwargs):
    if name=='session-continuity.py':write_json(run/'session-before.json',{'subject':'fixture','cookie':'fixture'},exclusive=True)
    if name=='api-preflight.py':return {'status':statuses[name],'taskListReadable':True,'sftpPolicyActive':True,'sftpChangedFields':[],'taskCounts':{}}
    return {'status':statuses[name]}
   adapter.seed_plan=lambda:None;adapter.run_script=fake;adapter.stage();count=0
   for file in run.glob('*.py'):
    original=adapter.control/file.name
    if original.exists():self.assertEqual(hashlib.sha256(file.read_bytes()).digest(),hashlib.sha256(original.read_bytes()).digest())
    for node in ast.walk(ast.parse(file.read_text())):
     if isinstance(node,ast.Constant) and isinstance(node.value,str) and 'CORDISS_CONTROL_REQUIRED' in node.value:
      compile(node.value,file.name+' remote','exec');count+=1
   self.assertGreater(count,5);journal.close()

 def test_record_failure_does_not_replace_last_success(self):
  with tempfile.TemporaryDirectory() as directory:
   root=pathlib.Path(directory);old=root/'old';new=root/'new'
   def baseline(path,image):
    path.mkdir();(path/'candidate-fixed').mkdir();write_json(path/'candidate-fixed/target-release-image.json',{'targetConfigId':image},exclusive=True)
    write_json(path/'candidates.json',{'status':'candidates_created','image':image},exclusive=True)
   baseline(old,'sha256:'+'1'*64);baseline(new,'sha256:'+'2'*64)
   for name in ('source-public.json','file-subject.json','photo-source-binding.json','provenance.json','media-current.json'):write_json(new/name,{},exclusive=True)
   context=root/'context';write_json(context,{'tlsPlan':str(root/'plan'),'seedArchive':None},exclusive=True);profile_dir=root/'profile';profile_dir.mkdir(mode=0o700);profile=profile_dir/'profile.json'
   write_json(profile,{'version':1,'baseRelease':str(old),'targetImage':'sha256:'+'1'*64,'context':str(context),'runsRoot':str(root/'runs')},exclusive=True)
   with patch('release_profile.os.replace',side_effect=OSError('fixture failure')):
    with self.assertRaises(OSError):record_success(profile,old,new,context)
   self.assertEqual(pathlib.Path(load_profile(profile)['baseRelease']).resolve(),old.resolve())
   record_success(profile,old,new,context);self.assertEqual(pathlib.Path(load_profile(profile)['baseRelease']).resolve(),new.resolve())

 def test_cutover_restores_once_if_managed_plugins_do_not_match(self):
  class Journal:
   def add(self,*args,**kwargs):pass
  class Adapter:
   include_gallery=False
   calls=[]
   def invoke(self,step):
    self.calls.append(step);return {'status':{'stop-backup':'backup_ready','private-copies':'private_copies_verified',
     'independent-backup':'independent_backup_verified','start-maintenance':'maintenance_ready',
     'verify-maintenance':'quick_policy_verified','verify-managed':'blocked','restore-old':'old_restored'}[step]}
   def inspect(self):return {'gate':'ours','phase':'maintenance_ready'}
  adapter=Adapter();result=cutover(adapter,Journal())
  self.assertEqual(result['status'],'old_restored');self.assertEqual(adapter.calls.count('restore-old'),1);self.assertNotIn('start-final',adapter.calls)

 def test_fixed_controller_rechecks_tasks_after_gateway_stop(self):
  control={'oldCid':'a'*64,'gatewayCid':'b'*64,'volumeId':'c'*32,'dockerCli':'/fixture/docker','storageSource':'/fixture/storage',
           'sftpPolicySource':'/fixture/policy','origin':'https://example.invalid','originHost':'example.invalid','manualSha256':'d'*64,'volumeStartSha':'e'*64}
  module=runpy.run_path(str(pathlib.Path(__file__).with_name('control')/'manual-cutover-v2.py'),init_globals={'_CORDISS_CONTROL':control},run_name='control_fixture')
  values=module['stop_and_backup'].__globals__
  with tempfile.TemporaryDirectory() as directory:
   root=pathlib.Path(directory);gate=root/'gate';events=[];phases=[]
   def status(_plan,value):phases.append(value['phase'])
   def docker(*args,**kwargs):events.append(args)
   def put(*args,**kwargs):gate.write_text('{}')
   def busy():raise module['Blocked']('active_tasks')
   with patch.dict(values,{'GATE':gate,'precheck':lambda _:None,'stop_timers':lambda:None,'locks':lambda:('held',),
    'release':lambda _:None,'verify_volume':lambda:None,'write_json':put,'status':status,'docker':docker,
    'dispatch_intent':lambda plan,prior,proposed:status(plan,{'phase':proposed}),'ensure_no_active_tasks':busy}):
    with self.assertRaisesRegex(module['Blocked'],'active_tasks'):module['stop_and_backup']({'run':'fixture'})
   self.assertEqual(events,[('stop','--time','20',control['gatewayCid'])]);self.assertEqual(phases[-1],'gateway_stopped')

if __name__=='__main__':unittest.main()
