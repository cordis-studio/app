"""Register or discard only this integration test's unique local agent."""
import json,os,plistlib,re,shutil,subprocess,sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from install import build, service_plist, SERVICE

root=Path(sys.argv[2]).resolve()
c=json.loads((root/'fixture.json').read_text())
assert c['dir']==str(root) and re.fullmatch(r'[a-f0-9]{32}',c['nonce']) and root.stat().st_uid==os.getuid()
service=SERVICE+'.fixture.'+c['nonce']
domain='gui/'+str(os.getuid())
app=root/'Fixture.app'
if sys.argv[1]=='start':
    assert build(app,c['origin'],fixture=c)==service
    plist=root/'agent.plist';plist.write_bytes(service_plist(app,service));plist.chmod(0o600)
    subprocess.run(['launchctl','bootstrap',domain,str(plist)],check=True)
elif sys.argv[1]=='stop':
    subprocess.run(['launchctl','bootout',domain+'/'+service],check=False,stderr=subprocess.DEVNULL)
    cache=Path.home()/'Library/Application Support'/(service+'.tickets')
    if cache.exists():shutil.rmtree(cache)
else:raise ValueError('unknown action')
