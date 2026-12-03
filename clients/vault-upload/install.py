#!/usr/bin/env python3
"""Build and register the local macOS upload assistant. No private key material is used."""
import argparse
import base64
import json
import os
from pathlib import Path
import platform
import plistlib
import shutil
import re
import time
import ssl
import subprocess
import tempfile
from urllib.parse import urlsplit
from urllib.request import build_opener, ProxyHandler, HTTPSHandler

SOURCE = Path(__file__).resolve().parent
SERVICE = 'io.cordiss.VaultUpload.v2'
OLD_SERVICE = 'io.cordiss.VaultUpload.v1'
APP_NAME = 'CordisS Vault Upload 2.app'
EXE = 'CordisSVaultUpload'

def build(app, origin, ca_der=b'', *, fixture=None):
    u = urlsplit(origin)
    if (u.path or u.query or u.fragment or u.username or u.password or not u.hostname or
        not (u.scheme == 'https' if fixture is None else u.scheme == 'http' and u.hostname == '127.0.0.1')):
        raise ValueError('Expected one HTTPS site origin (test builds require loopback HTTP)')
    service = SERVICE if fixture is None else SERVICE + '.fixture.' + fixture['nonce']
    resources = app / 'Contents/Resources'
    binary = app / 'Contents/MacOS' / EXE
    resources.mkdir(parents=True)
    binary.parent.mkdir()
    (resources/'engine.html').write_text('<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; base-uri &#39;none&#39;; form-action &#39;none&#39;"><title>CordisS</title>')
    (app/'Contents/Info.plist').write_bytes(plistlib.dumps({
        'CFBundleIdentifier': service, 'CFBundleName': 'CordisS Vault Upload', 'CFBundleExecutable': EXE,
        'CFBundleDisplayName': 'CordisS Vault Upload',
        'NSLocalNetworkUsageDescription': '连接你的 CordisS 站点，将你授权的文件加密上传到私密空间。',
        'CFBundleVersion': '2', 'CFBundleShortVersionString': '2.0', 'CFBundlePackageType': 'APPL',
        'LSMinimumSystemVersion': '13.3', 'LSUIElement': True,
    }))
    with tempfile.TemporaryDirectory(prefix='cordiss-vault-compile-') as tmp:
        tmp = Path(tmp)
        subprocess.run(['node',str(SOURCE/'bundle.mjs'),str(tmp/'runtime.js')],check=True)
        runtime = base64.b64encode((tmp/'runtime.js').read_bytes()).decode()
        # Embed constants and all executable JS in the signed binary, not a user-editable config.
        values = {'origin': origin, 'service': service, 'ca': base64.b64encode(ca_der).decode(), 'runtime': runtime}
        declarations = ['import Foundation']
        for key,value in values.items():
            encoded=base64.b64encode(value.encode()).decode()
            declarations.append('private let '+key+'String = String(data:Data(base64Encoded:"'+encoded+'")!,encoding:.utf8)!')
        declarations += ['let dropService = serviceString','let dropOrigin = URL(string:originString)!',
                         'let dropCA64 = caString','let dropRuntime = String(data:Data(base64Encoded:runtimeString)!,encoding:.utf8)!']
        flags=[]
        files=sorted(SOURCE.glob('*.swift'))
        if fixture is not None:
            flags=['-D','VAULT_DROP_FIXTURE']
            files.append(SOURCE/'tests/FixtureConsent.swift')
            encoded=base64.b64encode(json.dumps(fixture).encode()).decode()
            declarations.append('let fixtureData = Data(base64Encoded:"'+encoded+'")!')
        source=tmp/'Generated.swift';source.write_text('\n'.join(declarations))
        subprocess.run(['xcrun','swiftc','-O','-swift-version','5','-target',platform.machine()+'-apple-macosx13.3',
                        *flags,*(str(f) for f in files),str(source),'-o',str(binary)],check=True)
    subprocess.run(['codesign','--force','--sign','-','--options','runtime','--timestamp=none',str(app)],check=True)
    subprocess.run(['codesign','--verify','--strict',str(app)],check=True)
    return service

def service_plist(app, service):
    return plistlib.dumps({'Label':service,'ProgramArguments':[str(app/'Contents/MacOS'/EXE),'--agent'],
                           'AssociatedBundleIdentifiers':[service], 'MachServices':{service:True},'LimitLoadToSessionType':'Aqua',
                           'StandardOutPath':'/dev/null','StandardErrorPath':'/dev/null','Umask':0o077})

def retire_previous(domain, binary, plist):
    if not plist.is_file():
        return
    # The public CLI already uses v2. Existing v1 processes retain their
    # signed XPC connection and their open source file until they are done.
    for _ in range(25):
        service=subprocess.run(['launchctl','print',domain+'/'+OLD_SERVICE],capture_output=True,text=True)
        match=re.search(r'^\s*pid = (\d+)\s*$',service.stdout,re.M)
        references=subprocess.run(['/usr/sbin/lsof','-t',str(binary)],capture_output=True,text=True)
        if references.returncode not in (0,1) or references.stderr.strip():
            break
        clients=set(references.stdout.split())
        if match: clients.discard(match.group(1))
        if not clients:
            if service.returncode==0:
                subprocess.run(['launchctl','bootout',domain+'/'+OLD_SERVICE],check=True)
            parked=plist.with_suffix('.plist.retired')
            if not parked.exists(): plist.rename(parked)
            return
        time.sleep(0.4)
    print('Previous helper is draining. Re-run --upgrade after active uploads finish.')

def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--origin',required=True)
    ap.add_argument('--ca',type=Path,help='Trusted public LAN root CA PEM')
    ap.add_argument('--build-only',type=Path,metavar='OUTPUT.app')
    ap.add_argument('--upgrade', action='store_true',help='Switch an existing v1 CLI after v2 is healthy; let active uploads finish.')
    args=ap.parse_args()
    origin=args.origin.rstrip('/')
    der=b''
    if args.ca:
        pem=args.ca.read_text().strip()
        if not pem.startswith('-----BEGIN CERTIFICATE-----') or pem.count('-----BEGIN')!=1 or not pem.endswith('-----END CERTIFICATE-----'):
            raise ValueError('Expected exactly one public CA certificate')
        der=ssl.PEM_cert_to_DER_cert(pem)
    if args.build_only:
        build(args.build_only.absolute(),origin,der)
        return
    if urlsplit(origin).scheme!='https':raise ValueError('HTTPS required')
    opener=build_opener(ProxyHandler({}),HTTPSHandler(context=ssl.create_default_context(cafile=args.ca)))
    with opener.open(origin+'/v1/status',timeout=8) as r:
        if r.geturl()!=origin+'/v1/status' or json.load(r).get('status')!='ok':raise ValueError('CordisS site verification failed')
    apps=Path.home()/'Applications'
    app=apps/APP_NAME
    cli=Path.home()/'.local/bin/cordiss-vault-upload'
    plist=Path.home()/'Library/LaunchAgents'/(SERVICE+'.plist')
    for path in (apps,cli.parent,plist.parent):path.mkdir(mode=0o700,parents=True,exist_ok=True)
    binary=app/'Contents/MacOS'/EXE
    old_binary=apps/'CordisS Vault Upload.app'/'Contents/MacOS'/EXE
    old_plist=plist.parent/(OLD_SERVICE+'.plist')
    target=cli.readlink() if cli.is_symlink() else None
    if os.path.lexists(cli) and target!=binary and not (args.upgrade and target==old_binary):
        raise SystemExit('The CLI already exists. Only an explicit upgrade of the recognized v1 installation can replace it.')
    domain='gui/'+str(os.getuid())
    if app.exists() or plist.exists():
        if not (args.upgrade and binary.is_file() and plist.is_file() and plist.read_bytes()==service_plist(app,SERVICE)):
            raise SystemExit('An installation already exists; verify it before continuing.')
        subprocess.run(['codesign','--verify','--strict',str(app)],check=True)
    else:
        with tempfile.TemporaryDirectory(prefix='.cordiss-build-',dir=apps) as tmp:
            candidate=Path(tmp)/APP_NAME
            build(candidate,origin,der)
            candidate.rename(app)
        try:
            with plist.open('xb') as f:f.write(service_plist(app,SERVICE))
            plist.chmod(0o600)
            subprocess.run(['launchctl','bootstrap',domain,str(plist)],check=True)
        except BaseException:
            plist.unlink(missing_ok=True)
            shutil.rmtree(app)
            raise
    # Probe the candidate through its own pinned XPC service before replacing the CLI.
    result=subprocess.run([str(binary),'health'],capture_output=True,timeout=60)
    if result.returncode or json.loads(result.stdout)!={'ready':True,'origin':origin,'protocol':2}:
        raise SystemExit('Check Local Network permission and NAS connectivity, then re-run with --upgrade.')
    if target!=binary:
        with tempfile.TemporaryDirectory(dir=cli.parent) as tmp:
            link=Path(tmp)/'cli'
            link.symlink_to(binary)
            if (target is None and os.path.lexists(cli)) or (target is not None and (not cli.is_symlink() or cli.readlink()!=target)):
                raise SystemExit('The CLI changed during installation.')
            os.replace(link,cli)
    print('Installed',cli,flush=True)
    if args.upgrade: retire_previous(domain,old_binary,old_plist)

if __name__=='__main__':main()
