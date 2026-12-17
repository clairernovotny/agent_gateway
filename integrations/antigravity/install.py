#!/usr/bin/env python3
"""Install the antigravity MCP server: pinned ACP Gateway 1.9.0 with isolated Antigravity CLI workers. See README.md."""
import argparse, base64, hashlib, json, os, secrets, shlex, shutil, subprocess as sp, sys, tarfile, tempfile, time, urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
PINS = json.loads((HERE / 'pins.json').read_text())
FILES = ['backend.py', 'official.sb', 'pins.json', 'serve.mjs', 'vm/control.mjs', 'vm/lane.mjs']
NAME = 'antigravity'
LEGACY = 'railyard-neon'


def fail(msg):
    raise SystemExit(f'install: {msg}')


def run(*argv, **kw):
    return sp.run(argv, check=True, capture_output=True, text=True, timeout=600, **kw).stdout


def sha256(path):
    with open(path, 'rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def manifest(root):
    """Digest used for the reviewed 5,901-file release (see pins.json gateway.manifest_sha256)."""
    root = Path(root)
    if any(p.is_symlink() for p in root.rglob('*')):
        fail('release contains a symlink')
    items = sorted((p for p in root.rglob('*') if p.is_file()), key=lambda p: p.relative_to(root).as_posix().encode())
    lines = b''.join(sha256(p).encode() + b'  ' + p.relative_to(root).as_posix().encode() + b'\n' for p in items)
    return len(items), hashlib.sha256(lines).hexdigest()


def extract(tf, dest, strip='', only=None):
    """Extract regular files and directories only. Rejects links, devices and path escapes."""
    dest = Path(dest)
    for m in tf:
        name = m.name
        if only is not None and name != only and not name.startswith(only + '/'):
            continue
        if not name.startswith(strip):
            continue
        rel = name[len(strip):].strip('/')
        parts = rel.split('/')
        if name.startswith('/') or '..' in parts:
            fail(f'unsafe archive path {name!r}')
        if not rel:
            continue
        if m.isdir():
            (dest / rel).mkdir(parents=True, exist_ok=True)
        elif m.isreg():
            out = dest / rel
            out.parent.mkdir(parents=True, exist_ok=True)
            src = tf.extractfile(m)
            with open(out, 'xb') as f:
                shutil.copyfileobj(src, f)
        else:
            fail(f'refusing non-regular archive member {name!r}')


def fetch(url, dest):
    print(f'downloading {url}', file=sys.stderr)
    with urllib.request.urlopen(url, timeout=60) as r, open(dest, 'xb') as f:
        shutil.copyfileobj(r, f)
    return dest


def build_release(source, npm_tarball, dest, tmp):
    g = PINS['gateway']
    if run('git', '-C', source, 'rev-parse', g['commit'] + '^{tree}').strip() != g['tree']:
        fail('pinned gateway commit tree mismatch')
    archive = tmp / 'gateway.tar'
    with open(archive, 'xb') as f:
        sp.run(['git', '-C', source, 'archive', '--format=tar', g['commit']], stdout=f, check=True)
    with tarfile.open(archive) as tf:
        extract(tf, dest)
    tgz = Path(npm_tarball) if npm_tarball else fetch(PINS['npm']['url'], tmp / 'gateway.tgz')
    data = tgz.read_bytes()
    if base64.b64encode(hashlib.sha512(data).digest()).decode() != PINS['npm']['sha512'] or hashlib.sha256(data).hexdigest() != PINS['npm']['sha256']:
        fail(f'{tgz} does not match the reviewed npm package digest')
    with tarfile.open(tgz, 'r:gz') as tf:
        extract(tf, dest / 'node_modules', strip='package/node_modules/', only='package/node_modules')
    count, digest = manifest(dest)
    if (count, digest) != (g['files'], g['manifest_sha256']):
        fail(f'release manifest {count} files {digest} does not match the pin')


def place_kernel(src, dest, tmp):
    k = PINS['kernel']
    src = Path(src) if src else fetch(k['archive_url'], tmp / 'kata.tar.zst')
    digest = sha256(src)
    if digest == k['archive_sha256']:
        member = k['archive_member']
        try:
            tf, proc = tarfile.open(src, 'r|zst'), None
        except tarfile.CompressionError:  # Python < 3.14 has no zstd
            if not shutil.which('zstd'):
                fail('kernel archive needs Python 3.14+ or the zstd command')
            proc = sp.Popen(['zstd', '-dc', str(src)], stdout=sp.PIPE, stderr=sp.DEVNULL)
            tf = tarfile.open(fileobj=proc.stdout, mode='r|')
        with tf:
            for m in tf:
                if m.name.lstrip('./') == member:
                    if not m.isreg():
                        fail(f'{member} is not a regular file')
                    with open(dest, 'xb') as f:
                        shutil.copyfileobj(tf.extractfile(m), f)
                    break
        if proc:  # stopping early is expected; the extracted kernel digest is the check
            proc.stdout.close()
            proc.kill()
            proc.wait()
        if not dest.exists():
            fail(f'{member} not found in kernel archive')
    elif digest == k['sha256']:
        shutil.copyfile(src, dest)
    else:
        fail(f'{src} is neither the pinned kernel nor the pinned kernel archive')
    if sha256(dest) != k['sha256']:
        fail('extracted kernel digest mismatch')


def resolve_tools(args):
    if sys.version_info < tuple(PINS['python_min']):
        fail('Python 3.11 or newer is required')
    node = shutil.which(args.node or 'node') or fail('node not found, pass --node')
    node = os.path.realpath(node)  # version-manager shims often live in temporary directories
    if not run(node, '--version').startswith(f'v{PINS["node_major"]}.'):
        fail(f'{node} is not Node {PINS["node_major"]}, pass --node')
    container = shutil.which('container') or fail('Apple container CLI not found')
    if f'version {PINS["container"]["version"]} ' not in run(container, '--version'):
        fail(f'Apple container {PINS["container"]["version"]} is required')
    agy = os.path.realpath(shutil.which(args.agy or 'agy') or fail('agy not found, pass --agy'))
    if Path(agy).parent.name == '.homebrew-command-wrappers':  # Homebrew cask wrapper script next to the signed binary
        agy = str(Path(agy).parent.parent / 'antigravity')
    if sha256(agy) != PINS['agy']['sha256']:
        fail(f'{agy} is not the reviewed Antigravity CLI {PINS["agy"]["version"]}')
    verify_signature(agy)
    return {'python': sys.executable, 'node': node, 'container': container, 'agy': agy}


def verify_signature(path):
    sp.run(['codesign', '--verify', '--strict', '-R=' + PINS['agy']['requirement'], path], check=True)


def resolve_image(container):
    c = PINS['container']

    def image_id(ref):
        r = sp.run([container, 'image', 'inspect', ref], capture_output=True, text=True, timeout=60)
        return r.returncode == 0 and json.loads(r.stdout)[0]['id']

    if image_id(c['image']) != c['image_id']:
        sp.run([container, 'image', 'pull', '--platform', 'linux/arm64', c['image']], check=True)
    if image_id(c['image']) != c['image_id']:
        fail('image does not match the pinned index digest')
    return c['image']


def main(argv=None, source=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--prefix', type=Path, default=Path.home() / '.local/share/antigravity-mcp')
    p.add_argument('--kernel', help='pinned vmlinux or pinned kata-static archive (default: download archive)')
    p.add_argument('--npm-tarball', help='acp-gateway-daemon-1.9.0.tgz (default: download from npm)')
    p.add_argument('--node', help='Node 24 executable (default: node on PATH)')
    p.add_argument('--agy', help='Antigravity CLI (default: agy on PATH)')
    p.add_argument('--register', action='store_true', help=f'run codex mcp add {NAME} after installing')
    args = p.parse_args(argv)
    os.umask(0o077)
    source = source or run('git', '-C', HERE, 'rev-parse', '--show-toplevel').strip()
    if run('git', '-C', source, 'status', '--porcelain', '--untracked-files=no'):
        fail('fork checkout has uncommitted changes, commit or stash them first')
    head = run('git', '-C', source, 'rev-parse', 'HEAD').strip()
    if sp.run(['git', '-C', HERE, 'ls-files', '--error-unmatch', 'launch.in', *FILES], capture_output=True).returncode:
        fail('every integration file must be committed so install.json names its source')
    tools = resolve_tools(args)
    prefix = args.prefix.expanduser().absolute()
    serve = str(prefix / 'current' / 'serve.mjs')
    servers = registrations() if args.register else {}
    existing = servers.get(NAME)
    if existing and existing != (tools['node'], [serve]):
        fail(f'{NAME} is already registered to another command, leaving it unchanged. Remove it first with: codex mcp remove {NAME}')
    versions = prefix / 'versions'
    version = f'{PINS["gateway"]["version"]}-{PINS["gateway"]["commit"][:7]}-{head[:12]}'
    target = versions / version
    if target.exists():
        fail(f'{target} already exists, point current at it or remove it to reinstall')
    versions.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(dir=versions, prefix='.staging-'))
    try:
        tmp = stage / '.download'
        tmp.mkdir()
        build_release(source, args.npm_tarball, stage / 'release', tmp)
        place_kernel(args.kernel, stage / 'vmlinux', tmp)
        shutil.rmtree(tmp)
        for f in FILES:
            (stage / f).parent.mkdir(exist_ok=True)
            shutil.copyfile(HERE / f, stage / f)
        launch = stage / 'launch'
        launch.write_text((HERE / 'launch.in').read_text().replace('@PYTHON@', shlex.quote(tools['python'])))
        launch.chmod(0o700)
        resolve_image(tools['container'])
        info = {'version': version, 'gateway_commit': PINS['gateway']['commit'], 'gateway_tree': PINS['gateway']['tree'],
                'integration_commit': head, 'installed_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), **tools}
        (stage / 'install.json').write_text(json.dumps(info, indent=1) + '\n')
        stage.rename(target)
    finally:
        shutil.rmtree(stage, ignore_errors=True)
    cmd = ['codex', 'mcp', 'add', NAME, '--', tools['node'], serve]
    if args.register and not existing and sp.run(cmd).returncode != 0:
        shutil.rmtree(target)  # this attempt created it, so a retry can install it again
        fail('registration failed, current is unchanged')
    link = prefix / f'.current-{secrets.token_hex(8)}'  # private to this run, so concurrent installs cannot swap links
    try:
        link.symlink_to(Path('versions') / version)
        link.replace(prefix / 'current')
    finally:
        link.unlink(missing_ok=True)
    print(f'installed {target}\ncurrent -> versions/{version}')
    if not args.register:
        print('register with:\n  ' + shlex.join(cmd))
    elif LEGACY in servers:
        print(f'{LEGACY} from an earlier version is still registered. Remove it with: codex mcp remove {LEGACY}')
    return 0


def registrations():
    """Map each registered Codex MCP server name to (command, args). Stops when the list cannot be read."""
    r = sp.run(['codex', 'mcp', 'list', '--json'], capture_output=True, text=True)
    try:
        servers = json.loads(r.stdout)
        # Only a list of named entries counts as a listing, so {} or "" cannot pass for "nothing registered".
        if r.returncode or not isinstance(servers, list) or not all(isinstance(s, dict) and isinstance(s.get('name'), str) and s['name'] for s in servers):
            raise ValueError
        return {s['name']: ((s.get('transport') or {}).get('command'), (s.get('transport') or {}).get('args')) for s in servers}
    except (ValueError, KeyError, TypeError, AttributeError):
        fail('could not read Codex MCP registrations, nothing was changed')


if __name__ == '__main__':
    sys.exit(main())
