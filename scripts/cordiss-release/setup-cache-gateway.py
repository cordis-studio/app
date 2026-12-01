#!/usr/bin/env python3
"""Safely configure the existing NAS TLS gateway to prove its cache transport."""
import argparse
import base64
import json
from pathlib import Path
import re
import subprocess
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--execute', action='store_true', help='apply the validated, reversible gateway configuration')
    args = parser.parse_args()
    profile = json.loads((Path.home() / '.config/cordiss-release/profile.json').read_text())
    context = json.loads(Path(profile['context']).read_text())
    host = json.loads(Path(profile['hostConfig']).read_text())
    candidates = json.loads((Path(profile['baseRelease']) / 'candidates.json').read_text())
    alias = context['sshAlias']
    if not isinstance(alias, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}', alias):
        raise ValueError('invalid_ssh_alias')
    ca = Path(context['caFile']).read_text()
    source = (Path(__file__).resolve().parent / 'control/setup-cache-gateway.py').read_text()
    if len(source.encode()) > 65536:
        raise ValueError('invalid_control_script')
    payload = {'sshAlias': alias, 'dockerCli': host['dockerCli'], 'gatewayCid': host['gatewayCid'],
               'liveCid': candidates['finalCid'], 'volumeId': host['volumeId'], 'origin': host['origin'],
               'caPem': ca, 'execute': args.execute}
    encoded = base64.b64encode(json.dumps(payload).encode()).decode('ascii')
    script = "import base64,io,sys\nsys.stdin=io.StringIO(base64.b64decode(" + repr(encoded) + ").decode('utf-8'))\n" + source
    result = subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8',
                             '-o', 'LogLevel=ERROR', alias, 'sudo -n /usr/bin/python3 -I -S -B -'], input=script.encode(),
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=90)
    try:
        value = json.loads(result.stdout)
    except (ValueError, UnicodeError):
        raise ValueError('gateway_result_unavailable') from None
    print(json.dumps(value, sort_keys=True))
    expected = {'configured', 'already_configured'} if args.execute else {'ready'}
    return 0 if result.returncode == 0 and value.get('status') in expected else 1


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(json.dumps({'status': 'not_configured', 'reason': str(error) if isinstance(error, ValueError) else type(error).__name__}))
        sys.exit(1)
