"""Offline installer tests. No network, container, provider or Codex config is touched.
Run: python3 -m unittest discover -s integrations/antigravity/test -p '*_test.py'
"""
import base64, hashlib, importlib.util, io, json, os, re, shlex, shutil, subprocess as sp, sys, tarfile, tempfile, time, unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

SRC = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('antigravity_install', SRC / 'install.py')
install = importlib.util.module_from_spec(spec)
spec.loader.exec_module(install)


def git(repo, *a):
    return sp.run(['git', '-C', str(repo), *a], check=True, capture_output=True, text=True).stdout.strip()


def script(path, body):
    path.write_text('#!/bin/sh\n' + body)
    path.chmod(0o755)


class InstallerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='antigravity install test '))  # space exercises quoting
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        t = self.tmp
        # Fake gateway source repo: a pinned gateway commit, then the integration files.
        repo = self.repo = t / 'fork'
        (repo / 'src').mkdir(parents=True)
        (repo / 'src/index.js').write_text('export {}\n')
        git(repo.parent, 'init', '-q', str(repo))
        for k, v in (('user.name', 't'), ('user.email', 't@example.invalid'), ('commit.gpgsign', 'false')):
            git(repo, 'config', k, v)
        git(repo, 'add', '.')
        git(repo, 'commit', '-qm', 'gateway')
        commit, tree = git(repo, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'HEAD^{tree}')
        here = repo / 'integrations/antigravity'
        shutil.copytree(SRC, here, ignore=shutil.ignore_patterns('test', '__pycache__'))
        git(repo, 'add', '.')
        git(repo, 'commit', '-qm', 'integration')
        # Fake npm package with bundled dependencies.
        tgz = self.tgz = t / 'pkg.tgz'
        with tarfile.open(tgz, 'w:gz') as tf:
            for name, data in (('package/package.json', b'{}'), ('package/node_modules/dep/index.js', b'1\n')):
                info = tarfile.TarInfo(name)
                info.size = len(data)
                tf.addfile(info, io.BytesIO(data))
        data = tgz.read_bytes()
        release = t / 'expect'
        (release / 'src').mkdir(parents=True)
        (release / 'src/index.js').write_text('export {}\n')
        (release / 'node_modules/dep').mkdir(parents=True)
        (release / 'node_modules/dep/index.js').write_bytes(b'1\n')
        count, digest = install.manifest(release)
        self.kernel = t / 'vmlinux'
        self.kernel.write_bytes(b'kernel')
        bin_ = t / 'bin'
        bin_.mkdir()
        if shutil.which('zstd'):  # keep zstd visible after PATH is narrowed below
            (bin_ / 'zstd').symlink_to(shutil.which('zstd'))
        self.agy = bin_ / 'agy'
        script(self.agy, 'exit 0\n')
        script(bin_ / 'node', 'echo v24.1.0\n')
        state = t / 'image-present'
        script(bin_ / 'container', f'''case "$1 $2" in
"--version ") echo "container CLI version 1.7.1 (build: release)";;
"image inspect") [ -e "{state}" ] && echo '[{{"id":"abc"}}]' || exit 1;;
"image pull") echo "$@" > "{state}";;
esac
''')
        self.codex_log = t / 'codex.log'
        self.codex_list = 0
        (t / 'list-output').write_text('[]')
        script(bin_ / 'codex', f'[ "$2" = list ] && {{ cat "{t}/list-output"; exit $(cat "{t}/list-status"); }}; printf "%s\\n" "$@" > "{self.codex_log}"\n')
        self.state = state
        pins = json.loads(json.dumps(install.PINS))
        pins['gateway'].update(commit=commit, tree=tree, files=count, manifest_sha256=digest)
        pins['npm'].update(sha512=base64.b64encode(hashlib.sha512(data).digest()).decode(), sha256=hashlib.sha256(data).hexdigest())
        pins['kernel']['sha256'] = hashlib.sha256(b'kernel').hexdigest()
        pins['agy']['sha256'] = install.sha256(self.agy)
        pins['container']['image_id'] = 'abc'
        for p in (mock.patch.object(install, 'PINS', pins), mock.patch.object(install, 'HERE', here),
                  mock.patch.object(install, 'verify_signature', lambda p: None),
                  mock.patch.dict(os.environ, {'PATH': f'{bin_}:/usr/bin:/bin'})):
            p.start()
            self.addCleanup(p.stop)
        self.prefix = t / 'prefix with space'
        self.pins = pins

    def run_install(self, *extra, kernel=None):
        (self.tmp / 'list-status').write_text(str(self.codex_list))
        argv = ['--prefix', str(self.prefix), '--npm-tarball', str(self.tgz), '--kernel', str(kernel or self.kernel), '--agy', str(self.agy), *extra]
        out = io.StringIO()
        with redirect_stdout(out):
            install.main(argv, source=str(self.repo))
        return out.getvalue()

    def current(self):
        return os.readlink(self.prefix / 'current')

    def staging_left(self):
        return [p for p in (self.prefix / 'versions').iterdir() if p.name.startswith('.staging-')]

    def test_install_upgrade_and_failed_upgrade(self):
        out = self.run_install()
        first = self.current()
        v = self.prefix / first
        self.assertTrue(first.startswith('versions/1.9.0-'))
        self.assertIn('pull --platform linux/arm64 docker.io/library/node@sha256:', self.state.read_text())
        launch = (v / 'launch').read_text()
        self.assertIn(f"PATH=/usr/bin:/bin {sys.executable} -I -u", launch.replace("'", ''))
        self.assertTrue(os.access(v / 'launch', os.X_OK))
        for f in install.FILES + ['vmlinux', 'release/src/index.js', 'release/node_modules/dep/index.js']:
            self.assertTrue((v / f).is_file(), f)
        info = json.loads((v / 'install.json').read_text())
        self.assertEqual(info['integration_commit'], git(self.repo, 'rev-parse', 'HEAD'))
        self.assertEqual(info['agy'], os.path.realpath(self.agy))
        self.assertIn("codex mcp add antigravity -- ", out)
        self.assertIn(f"'{self.prefix}/current/serve.mjs'", out)
        self.assertFalse(self.codex_log.exists())
        # A failed upgrade keeps the previous version current and leaves no staging directory.
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'integration change')
        bad = self.tmp / 'bad-kernel'
        bad.write_bytes(b'other')
        with self.assertRaises(SystemExit):
            self.run_install(kernel=bad)
        self.assertEqual(self.current(), first)
        self.assertEqual(self.staging_left(), [])
        self.run_install()
        self.assertNotEqual(self.current(), first)
        self.assertTrue((self.prefix / first / 'launch').is_file(), 'previous version kept for rollback')
        with self.assertRaises(SystemExit):
            self.run_install()  # same revision is never overwritten

    def test_register(self):
        self.run_install('--register')
        args = self.codex_log.read_text().splitlines()
        self.assertEqual(args[:4], ['mcp', 'add', 'antigravity', '--'])
        self.assertEqual(args[5], f'{self.prefix}/current/serve.mjs')

    def test_register_leaves_existing_registration(self):
        self.run_install()
        first = self.current()
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'integration change')
        (self.tmp / 'list-output').write_text(json.dumps([{'name': 'antigravity', 'transport': {'command': '/other/node', 'args': ['other.mjs']}}]))
        with self.assertRaises(SystemExit):
            self.run_install('--register')
        self.assertFalse(self.codex_log.exists())
        self.assertEqual(self.current(), first)

    def test_unreadable_registrations_change_nothing(self):
        self.run_install()
        first = self.current()
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'integration change')
        for status, output in ((1, '[{"name": "antigravity"'), (0, 'not json'), (0, '{"name": "antigravity"}')):
            with self.subTest(status=status, output=output):
                self.codex_list = status
                (self.tmp / 'list-output').write_text(output)
                with self.assertRaises(SystemExit):
                    self.run_install('--register')
                self.assertFalse(self.codex_log.exists(), 'no add or remove')
                self.assertEqual(self.current(), first)
                self.assertEqual([p.name for p in (self.prefix / 'versions').iterdir()], [first.split('/')[1]])

    def test_legacy_registration_hint(self):
        (self.tmp / 'list-output').write_text(json.dumps([{'name': 'railyard-neon', 'transport': {'command': 'node', 'args': []}}]))
        self.assertIn('codex mcp remove railyard-neon', self.run_install('--register'))

    def test_matching_registration_is_kept(self):
        node = os.path.realpath(self.tmp / 'bin/node')
        (self.tmp / 'list-output').write_text(json.dumps([{'name': 'antigravity', 'transport': {'command': node, 'args': [f'{self.prefix}/current/serve.mjs']}}]))
        self.run_install('--register')
        self.assertFalse(self.codex_log.exists(), 'no second codex mcp add')
        self.assertTrue((self.prefix / 'current').exists())

    def test_failed_registration_keeps_current(self):
        self.run_install()
        first = self.current()
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'integration change')
        script(self.tmp / 'bin/codex', '[ "$2" = list ] && {{ echo "[]"; exit 0; }}; exit 3\n'.replace('{{', '{').replace('}}', '}'))
        with self.assertRaises(SystemExit):
            self.run_install('--register')
        self.assertEqual(self.current(), first)
        self.assertEqual(sorted(p.name for p in (self.prefix / 'versions').iterdir()), [first.split('/')[1]])
        script(self.tmp / 'bin/codex', f'[ "$2" = list ] && {{ echo "[]"; exit 0; }}; printf "%s\\n" "$@" > "{self.codex_log}"\n')
        self.run_install('--register')  # a retry after fixing Codex installs and registers
        self.assertNotEqual(self.current(), first)
        self.assertTrue(self.codex_log.exists())
        self.assertEqual([p.name for p in self.prefix.iterdir() if p.name.startswith('.current')], [])

    def test_homebrew_wrapper_resolves_to_signed_binary(self):
        cask = self.tmp / 'cask'
        (cask / '.homebrew-command-wrappers').mkdir(parents=True)
        shutil.copy(self.agy, cask / 'antigravity')
        script(cask / '.homebrew-command-wrappers/agy', 'exec antigravity "$@"\n')
        argv = ['--prefix', str(self.prefix), '--npm-tarball', str(self.tgz), '--kernel', str(self.kernel), '--agy', str(cask / '.homebrew-command-wrappers/agy')]
        (self.tmp / 'list-status').write_text('0')
        with redirect_stdout(io.StringIO()):
            install.main(argv, source=str(self.repo))
        info = json.loads((self.prefix / 'current/install.json').read_text())
        self.assertEqual(info['agy'], os.path.realpath(cask / 'antigravity'))

    def test_rejects_wrong_npm_package_and_dirty_checkout(self):
        self.tgz.write_bytes(self.tgz.read_bytes() + b'x')
        with self.assertRaises(SystemExit):
            self.run_install()
        self.assertFalse((self.prefix / 'current').exists())
        (self.repo / 'src/index.js').write_text('changed\n')
        with self.assertRaises(SystemExit):
            self.run_install()

    @unittest.skipUnless(sys.version_info >= (3, 14) or shutil.which('zstd'), 'needs zstd support')
    def test_kernel_from_archive(self):
        archive = self.tmp / 'kata.tar.zst'
        member = self.pins['kernel']['archive_member']
        tar = self.tmp / 'kata.tar'
        with tarfile.open(tar, 'w') as tf:
            tf.add(self.kernel, './' + member)
        sp.run(['zstd', '-q', '-o', str(archive), str(tar)], check=True) if shutil.which('zstd') else archive.write_bytes(__import__('compression.zstd').zstd.compress(tar.read_bytes()))
        self.pins['kernel']['archive_sha256'] = install.sha256(archive)
        self.run_install(kernel=archive)
        self.assertEqual((self.prefix / 'current/vmlinux').read_bytes(), b'kernel')

    def test_extract_rejects_unsafe_members(self):
        for name, kind in (('../escape', tarfile.REGTYPE), ('/abs', tarfile.REGTYPE), ('link', tarfile.SYMTYPE)):
            buf = io.BytesIO()
            with tarfile.open(fileobj=buf, mode='w') as tf:
                info = tarfile.TarInfo(name)
                info.type = kind
                info.linkname = '/etc/passwd' if kind == tarfile.SYMTYPE else ''
                tf.addfile(info, io.BytesIO(b''))
            buf.seek(0)
            with tarfile.open(fileobj=buf) as tf, self.assertRaises(SystemExit):
                install.extract(tf, self.tmp / 'out')


class LaunchTest(unittest.TestCase):
    """Runs the rendered launch with stand-ins for the container CLI and the worker."""

    def launch(self, agy_body='while read -r l; do :; done\n', run_body='while read -r l; do :; done; : > "$T/eof"',
               inspect_body='echo "Error: container not found: $2" >&2; exit 1'):
        t = Path(tempfile.mkdtemp(prefix='antigravity-launch-'))
        self.addCleanup(shutil.rmtree, t, ignore_errors=True)
        v = t / 'version'
        v.mkdir()
        for f in ('backend.py', 'vm/control.mjs', 'vm/lane.mjs'):
            (v / f).parent.mkdir(exist_ok=True)
            shutil.copy(SRC / f, v / f)
        # The real profile only allows the signed agy binary to run, so the stand-in needs a permissive one.
        (v / 'official.sb').write_text('(version 1)\n(allow default)\n')
        (v / 'launch').write_text((SRC / 'launch.in').read_text().replace('@PYTHON@', shlex.quote(sys.executable)))
        (v / 'launch').chmod(0o700)
        (v / 'vmlinux').write_bytes(b'kernel')
        agy, container = t / 'agy', t / 'container'
        script(agy, agy_body)
        script(container, f'''T="{t}"
case "$1" in
image) echo '[{{"id":"abc"}}]';;
run) : > "$T/started"; {run_body};;
delete) echo "$3" >> "$T/deleted";;
inspect) {inspect_body};;
esac
''')
        pins = json.loads((SRC / 'pins.json').read_text())
        pins['agy']['sha256'] = install.sha256(agy)
        pins['kernel']['sha256'] = hashlib.sha256(b'kernel').hexdigest()
        pins['container']['image_id'] = 'abc'
        (v / 'pins.json').write_text(json.dumps(pins))
        (v / 'install.json').write_text(json.dumps({'agy': str(agy), 'container': str(container)}))
        p = sp.Popen([str(v / 'launch')], stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, env={'HOME': str(t)})
        started = time.monotonic()
        _, err = p.communicate(b'{"jsonrpc":"2.0","id":1,"method":"ping"}\n', timeout=60)
        self.assertLess(time.monotonic() - started, 20, 'teardown fits the adapter limit')
        self.assertTrue((t / 'started').exists(), err)
        return p.returncode, t, err

    def test_end_of_input_exits_zero(self):
        code, t, err = self.launch()
        self.assertEqual(code, 0, err)
        self.assertTrue((t / 'eof').exists(), 'controller saw a clean end of input')
        self.assertFalse((t / 'deleted').exists(), 'a clean exit leaves VM removal to --rm')

    def test_controller_failure_exits_nonzero(self):
        code, t, err = self.launch(run_body='while read -r l; do :; done; exit 7')
        self.assertNotEqual(code, 0, err)
        self.assertRegex((t / 'deleted').read_text(), r'^antigravity-mcp-[0-9a-f]{12}\n$')

    def test_worker_failure_exits_nonzero(self):
        code, t, err = self.launch(agy_body='while read -r l; do :; done; exit 5\n')
        self.assertNotEqual(code, 0, err)
        self.assertTrue((t / 'eof').exists(), 'controller still exited normally')

    def test_forced_stop_mid_frame_exits_nonzero(self):
        # The controller stalls inside a frame and ignores end of input.
        code, t, err = self.launch(run_body='printf \'{"acp":\'; while :; do sleep 1; done')
        self.assertNotEqual(code, 0, err)
        self.assertTrue((t / 'deleted').exists(), 'killed container CLI is followed by VM removal')

    def test_unconfirmed_vm_removal_exits_nonzero(self):
        code, _, err = self.launch(run_body='while read -r l; do :; done; exit 7', inspect_body='echo "[]"')
        self.assertNotEqual(code, 0, err)
        self.assertIn(b'may still be running', err)


WORKER = r"""
import json, sys
MODELS = {'model-a': ['low', 'medium', 'high', 'xhigh'], 'model-b': ['low', 'high']}
GROUPED, LOG = @ARGS@
sessions, n = {}, 0
def out(v): sys.stdout.write(json.dumps(v) + '\n'); sys.stdout.flush()
def config(sid):
    model, effort = sessions[sid]
    models = [{'value': k, 'name': k.upper()} for k in MODELS]
    return [{'id': 'mode', 'type': 'select', 'currentValue': 'default', 'options': [{'value': 'default', 'name': 'Default'}, {'value': 'yolo', 'name': 'Yolo'}]},
            {'id': 'model', 'type': 'select', 'currentValue': model, 'options': [{'group': 'g', 'name': 'G', 'options': models}] if GROUPED else models},
            {'id': 'thought_level', 'type': 'select', 'currentValue': effort, 'options': [{'value': e, 'name': e} for e in MODELS[model]]}]
for line in sys.stdin:
    v = json.loads(line)
    open(LOG, 'a').write(line)
    m, p = v.get('method'), v.get('params', {})
    if m == 'session/new':
        n += 1
        sid = f's{n}'
        sessions[sid] = ['model-a', 'high']
        out({'jsonrpc': '2.0', 'id': v['id'], 'result': {'sessionId': sid, 'configOptions': config(sid)}})
        for target in (sid, 'ghost'):
            out({'jsonrpc': '2.0', 'method': 'session/update', 'params': {'sessionId': target, 'update': {'sessionUpdate': 'agent_message_chunk', 'content': {'type': 'text', 'text': target}}}})
    elif m == 'session/set_config_option':
        state = sessions[p['sessionId']]
        if p['configId'] == 'model':
            state[0] = p['value']
            state[1] = state[1] if state[1] in MODELS[state[0]] else MODELS[state[0]][0]
        else:
            state[1] = p['value']
        out({'jsonrpc': '2.0', 'id': v['id'], 'result': {'configOptions': config(p['sessionId'])}})
    elif m == 'session/close':
        sessions.pop(p['sessionId'])
        out({'jsonrpc': '2.0', 'id': v['id'], 'result': {}})
    elif 'id' in v and m:
        out({'jsonrpc': '2.0', 'id': v['id'], 'result': {'stopReason': 'end_turn'} if m == 'session/prompt' else {}})
"""

CONTROLLER = r"""
import json, sys
if sys.argv[1] == 'image':
    print(json.dumps([{'id': 'abc'}])); sys.exit()
if sys.argv[1] in ('delete', 'inspect'):
    sys.exit(print('Error: container not found', file=sys.stderr) or 1)
STEPS, LOG = @ARGS@
def recv(want):
    for line in sys.stdin:
        v = json.loads(line).get('acp')
        open(LOG, 'a').write(json.dumps(v) + '\n')
        if v and v.get('id') == want and 'method' not in v:
            return v
    sys.exit(3)
for i, (method, params) in enumerate(STEPS, 1):
    sys.stdout.write(json.dumps({'acp': {'jsonrpc': '2.0', 'id': i, 'method': method, 'params': params}}) + '\n'); sys.stdout.flush()
    recv(i)
"""

NEW = ('session/new', {'cwd': '/public', 'mcpServers': []})


def setting(sid, config_id, value):
    return ('session/set_config_option', {'sessionId': sid, 'configId': config_id, 'value': value})


class ConfigPolicyTest(unittest.TestCase):
    """The real launch and backend relay ACP between stand-ins for the Gateway controller and the agy worker."""

    def relay(self, *steps, grouped=False):
        t = Path(tempfile.mkdtemp(prefix='antigravity-policy-'))
        self.addCleanup(shutil.rmtree, t, ignore_errors=True)
        v = t / 'version'
        (v / 'vm').mkdir(parents=True)
        shutil.copy(SRC / 'backend.py', v)
        (v / 'official.sb').write_text('(version 1)\n(allow default)\n')  # the real profile only runs the signed agy
        (v / 'launch').write_text((SRC / 'launch.in').read_text().replace('@PYTHON@', shlex.quote(sys.executable)))
        (v / 'launch').chmod(0o700)
        (v / 'vmlinux').write_bytes(b'kernel')
        agy, container = t / 'agy', t / 'container'
        for path, body, args in ((agy, WORKER, (grouped, str(t / 'worker.log'))), (container, CONTROLLER, (list(steps), str(t / 'controller.log')))):
            path.write_text(f'#!{sys.executable}\n' + body.replace('@ARGS@', repr(args)))
            path.chmod(0o755)
        pins = json.loads((SRC / 'pins.json').read_text())
        pins['agy']['sha256'] = install.sha256(agy)
        pins['kernel']['sha256'] = hashlib.sha256(b'kernel').hexdigest()
        pins['container']['image_id'] = 'abc'
        (v / 'pins.json').write_text(json.dumps(pins))
        (v / 'install.json').write_text(json.dumps({'agy': str(agy), 'container': str(container)}))
        p = sp.Popen([str(v / 'launch')], stdin=sp.PIPE, stdout=sp.DEVNULL, stderr=sp.PIPE, env={'HOME': str(t)})
        try:
            p.wait(timeout=60)
        finally:
            p.stdin.close()
            err = p.stderr.read()
            p.stderr.close()
        logs = [[json.loads(x) for x in (t / f).read_text().splitlines()] if (t / f).exists() else [] for f in ('worker.log', 'controller.log')]
        return p.returncode, err, *logs

    def sent(self, worker_log):
        return [(x.get('method'), {k: x['params'][k] for k in ('sessionId', 'configId', 'value') if k in x['params']}) for x in worker_log]

    def test_model_switch_then_effort_from_new_model(self):
        for grouped in (False, True):
            with self.subTest(grouped=grouped):
                code, err, worker, controller = self.relay(
                    NEW, setting('s1', 'model', 'model-b'), setting('s1', 'thought_level', 'low'),
                    ('session/prompt', {'sessionId': 's1', 'prompt': [{'type': 'text', 'text': 'hi'}]}), ('session/close', {'sessionId': 's1'}), grouped=grouped)
                self.assertEqual(code, 0, err)
                self.assertIn(('session/set_config_option', {'sessionId': 's1', 'configId': 'model', 'value': 'model-b'}), self.sent(worker))
                self.assertIn(('session/set_config_option', {'sessionId': 's1', 'configId': 'thought_level', 'value': 'low'}), self.sent(worker))
                updates = [x['params']['sessionId'] for x in controller if x.get('method') == 'session/update']
                self.assertEqual(updates, ['s1'], 'update for a session that is not open was dropped')

    def assertRejected(self, *steps, last):
        code, err, worker, _ = self.relay(*steps)
        self.assertNotEqual(code, 0, err)
        method, params = last
        self.assertNotIn((method, {k: params[k] for k in ('sessionId', 'configId', 'value') if k in params}), self.sent(worker))

    def test_effort_not_offered_by_new_model_is_rejected(self):
        bad = setting('s1', 'thought_level', 'xhigh')
        self.assertRejected(NEW, setting('s1', 'model', 'model-b'), bad, last=bad)

    def test_unadvertised_model_is_rejected(self):
        bad = setting('s1', 'model', 'model-z')
        self.assertRejected(NEW, bad, last=bad)

    def test_mode_change_is_rejected(self):
        bad = setting('s1', 'mode', 'yolo')
        self.assertRejected(NEW, bad, last=bad)

    def test_extra_fields_are_rejected(self):
        bad = ('session/set_config_option', {'sessionId': 's1', 'configId': 'model', 'value': 'model-b', 'extra': 1})
        code, err, worker, _ = self.relay(NEW, bad)
        self.assertNotEqual(code, 0, err)
        self.assertEqual([m for m, _ in self.sent(worker)], ['session/new'])

    def test_settings_are_per_session(self):
        # s1 switches to model-b, so xhigh is no longer offered there, while s2 still offers it.
        code, err, worker, _ = self.relay(NEW, NEW, setting('s1', 'model', 'model-b'), setting('s2', 'thought_level', 'xhigh'))
        self.assertEqual(code, 0, err)
        bad = setting('s1', 'thought_level', 'xhigh')
        self.assertRejected(NEW, NEW, setting('s1', 'model', 'model-b'), bad, last=bad)

    def test_unknown_or_closed_session_is_rejected(self):
        bad = setting('s2', 'model', 'model-b')
        self.assertRejected(NEW, bad, last=bad)
        bad = setting('s1', 'model', 'model-b')
        self.assertRejected(NEW, ('session/close', {'sessionId': 's1'}), bad, last=bad)
        prompt = ('session/prompt', {'sessionId': 's1', 'prompt': []})
        self.assertRejected(NEW, ('session/close', {'sessionId': 's1'}), prompt, last=prompt)


class TrackedFilesTest(unittest.TestCase):
    def test_no_local_paths_or_inline_pins(self):
        for p in SRC.rglob('*'):
            if p.is_file() and '__pycache__' not in p.parts:
                text = p.read_text()
                for bad in ('/Us' + 'ers/', '/opt/' + 'homebrew', 'Cask' + 'room'):
                    self.assertNotIn(bad, text, p)
        backend = (SRC / 'backend.py').read_text()
        self.assertIsNone(re.search(r'[0-9a-f]{64}', backend), 'digests belong in pins.json')
        self.assertEqual(set(re.findall(r'@[A-Z]+@', (SRC / 'official.sb').read_text())), {'@HOME@', '@AGY@', '@LIVE@'})

    def test_pinned_commit_in_fork_checkout(self):
        g = install.PINS['gateway']
        try:
            tree = git(SRC, 'rev-parse', g['commit'] + '^{tree}')
        except sp.CalledProcessError:
            self.skipTest('pinned commit not present in this checkout')
        self.assertEqual(tree, g['tree'])
        self.assertEqual(len(git(SRC, 'ls-tree', '-r', '--full-tree', '--name-only', g['commit']).splitlines()), 155)


if __name__ == '__main__':
    unittest.main()
