#!/usr/bin/env python3
"""Build a complete committed Git tree and optionally deploy it to the NAS."""
from __future__ import annotations
import argparse,json,os,subprocess,sys,tempfile,time,uuid
from pathlib import Path
from core import Journal,ReleaseError,cutover,read_json,require,run_step,write_json
from release_profile import DEFAULT_PROFILE,acquire_operation_lock,load_profile,record_success
from source_build import build
from target_image import local_verify,target_verify,transfer
from nas import NasAdapter
from retention import cleanup as cleanup_old_candidates,verify_live as verify_retention_live
from local_retention import cleanup as cleanup_local_images

def parser():
 p=argparse.ArgumentParser(description='Build a complete committed CordisS source tree.')
 p.add_argument('--target',required=True,choices=('nas',))
 p.add_argument('--ref',default='HEAD',help='Git commit or ref to build, default HEAD.')
 p.add_argument('--profile',default=str(DEFAULT_PROFILE),help='Private target profile.')
 p.add_argument('--build-only',action='store_true',help='Build and verify locally; no NAS connection.')
 p.add_argument('--prepare-target',action='store_true',help='Load and verify the image on NAS without switching services.')
 p.add_argument('--execute',action='store_true',help='After verification, perform the guarded backup and cutover.')
 p.add_argument('--rollback-compatible',action='store_true',help='The previous image can read the persistent data after this release.')
 p.add_argument('--verify-current-static',action='store_true',help='Require all current static files to match exactly.')
 p.add_argument('--certificate-sha',help='Gateway certificate SHA-256 for a local build without a profile.')
 p.add_argument('--docker-context',help='Local Docker build context, overriding the private profile.')
 p.add_argument('--runtime-base',help='Optional cached runtime base image, overriding the private profile.')
 p.add_argument('--work-root',help='Private directory for build and release receipts.')
 p.add_argument('--status',help='Read local receipts without contacting the NAS.')
 return p

def status(root):
 final=root/'result.json';worker=root/'cutover-result.json';parent=read_json(final) if final.exists() else None;child=read_json(worker) if worker.exists() else None
 if parent is not None and parent.get('status') not in ('operation_unknown','failed'):value=dict(parent)
 elif child is not None:
  value=dict(child)
  if value.get('status')=='finished':value['status']='cutover_finished_postflight_unverified'
 else:value=dict(parent) if parent is not None else {'status':'in_progress_or_unverified'}
 if parent is not None:value['orchestratorStatus']=parent.get('status')
 if child is not None:value['workerStatus']=child.get('status')
 return {'runDirectory':str(root),**value}

def make_run(parent):
 if parent:
  directory=Path(parent).expanduser().resolve();directory.mkdir(parents=True,exist_ok=True,mode=0o700)
  root=directory/('release-'+uuid.uuid4().hex);root.mkdir(mode=0o700);return root
 return Path(tempfile.mkdtemp(prefix='cordiss-full-source-'))

def main(argv=None):
 args=parser().parse_args(argv)
 if args.status:
  try:value=status(Path(args.status).expanduser().resolve());print(json.dumps(value,sort_keys=True));return 0
  except (ReleaseError,OSError,ValueError):print(json.dumps({'status':'status_unverified'}));return 1
 if sum(bool(x) for x in (args.build_only,args.prepare_target,args.execute))!=1:parser().error('choose exactly one of --build-only, --prepare-target, or --execute')
 if args.execute and not args.rollback_compatible:parser().error('--execute requires reviewed rollback compatibility')
 profile_path=Path(args.profile).expanduser().absolute();profile={}
 try:
  if profile_path.exists():profile=load_profile(profile_path,require_base=not args.build_only)
  elif not args.build_only:raise ReleaseError('profile_missing')
  if args.certificate_sha:profile['certificateSha']=args.certificate_sha
  if args.docker_context:profile['dockerContext']=args.docker_context
  if args.runtime_base:profile['runtimeBase']=args.runtime_base;profile.pop('runtimeBaseId',None)
  if not args.build_only:require(profile.get('baseRelease') and profile.get('context') and profile.get('hostConfig'),'profile_missing')
 except (ReleaseError,OSError,ValueError,TypeError) as e:
  print(json.dumps({'status':'failed','reason':e.code if isinstance(e,ReleaseError) else 'profile_unverified'}));return 1
 root=make_run(args.work_root or profile.get('runsRoot'));journal=Journal(root/'events.jsonl');adapter=None;cutover_started=False;operation_lock=None;retention=None;local_retention=None
 try:
  repo=Path(__file__).resolve().parents[2]
  if not args.build_only:
   operation_lock=acquire_operation_lock(profile_path)
   base=Path(profile['baseRelease']);adapter=NasAdapter(root,{'base':base},journal,profile['context'],profile['hostConfig'])
   run_step(journal,'target-preflight',adapter.preflight)
   try:retention=run_step(journal,'cleanup-old-candidates',lambda:cleanup_old_candidates(adapter,profile,root))
   except ReleaseError as e:
    run_step(journal,'verify-after-cleanup-uncertainty',lambda:verify_retention_live(adapter))
    retention={'status':'cleanup_unverified','reason':e.code}
   try:local_retention=run_step(journal,'cleanup-old-local-images',lambda:cleanup_local_images(profile))
   except ReleaseError as e:local_retention={'status':'cleanup_unverified','reason':e.code}
   managed=run_step(journal,'inspect-managed-plugins',adapter.managed_baseline)
   profile['managedBaseline']=managed['plugins']
  built=build(repo,args.ref,root,profile,journal,run_step)
  verify_profile=profile if not args.build_only or args.verify_current_static else {}
  run_step(journal,'verify-local-image',lambda:local_verify(built,verify_profile,verify_profile.get('baseRelease'),root,args.verify_current_static))
  result={'status':'built_only','sourceCommit':built['commit'],'image':built['image'],'dirtyTrackedWorktreeIgnored':built['dirtyTrackedWorktree'],'staticCache':built['staticCache']}
  if not args.build_only:
   result['retention']=retention;result['localRetention']=local_retention
   run_step(journal,'load-target-image',lambda:transfer(adapter,built,root))
   verified=run_step(journal,'verify-target-image',lambda:target_verify(adapter,built,root))
   result['localImage']=built['image'];result['image']=built['targetImage'];result['status']='target_prepared';result['servicesSwitched']=False;result['managedPluginIds']=sorted(profile['managedBaseline']);result['managedChanged']=verified['managedChanged'];result['managedUnavailable']=verified['managedUnavailable']
   if args.execute:
    expected={name:{**value,'enabled':managed['enabled'][name]} for name,value in verified['managedRevisions'].items()}
    write_json(root/'managed-expected.json',{'version':1,'plugins':expected},exclusive=True)
    run_step(journal,'stage-cutover',adapter.stage)
    result['servicesSwitched']='unknown';cutover_started=True
    outcome=run_step(journal,'continuous-cutover',adapter.run_detached);result.update(outcome)
    if result['status']=='finished':
     try:
      run_step(journal,'postflight',adapter.postflight)
      run_step(journal,'update-latest-release',lambda:record_success(profile_path,base,root,profile['context']))
      result['latestRecordUpdated']=True;result['nextBaseRelease']=str(root);result['servicesSwitched']=True
     except ReleaseError as e:
      result.update({'status':'finished_attention','reason':e.code,'nextBaseRelease':str(root),'servicesSwitched':True})
  result['elapsedSeconds']=round(time.monotonic()-journal.start,3);write_json(root/'result.json',result,exclusive=True)
  if not args.build_only and result['status']=='finished':
   try:post_local_retention=run_step(journal,'cleanup-old-local-images-postflight',lambda:cleanup_local_images({**profile,'baseRelease':str(root)}))
   except ReleaseError as e:post_local_retention={'status':'cleanup_unverified','reason':e.code}
   try:write_json(root/'local-retention-postflight.json',post_local_retention,exclusive=True)
   except (OSError,ValueError,TypeError):pass
  journal.add('release','finished',code=result['status'])
  print(json.dumps({'runDirectory':str(root),**result},sort_keys=True));return 0 if result['status'] in ('built_only','target_prepared','finished') else 1
 except ReleaseError as e:
  try:journal.add('release','failed',code=e.code)
  except Exception:pass
  out={'status':'manual_review_needed' if cutover_started else 'failed','reason':e.code,'runDirectory':str(root)}
  if e.detail:out['detail']=e.detail
  try:write_json(root/'result.json',out,exclusive=True)
  except OSError:pass
  print(json.dumps(out,sort_keys=True));return 1
 except (OSError,ValueError,KeyError,TypeError,subprocess.TimeoutExpired):
  out={'status':'manual_review_needed' if cutover_started else 'failed','reason':'operation_unverified','runDirectory':str(root)}
  try:journal.add('release','failed',code='operation_unverified');write_json(root/'result.json',out,exclusive=True)
  except Exception:pass
  print(json.dumps(out,sort_keys=True));return 1
 finally:
  if adapter is not None:
   try:adapter.close()
   except Exception:pass
  if operation_lock is not None:os.close(operation_lock)
  journal.close()

if __name__=='__main__':raise SystemExit(main())
