import http.server
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from delegatus_app import core


class CoreChecks(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)

    def package(self, root):
        for name in ('bin/cli.mjs', 'dist/runtime-host.mjs', 'dist/standalone/server.js'):
            file = root / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.touch()
        (root / 'package.json').write_text(json.dumps({'name': 'delegatus-cli', 'version': '2.0.0'}))
        return root

    def test_language_and_environment(self):
        for env, expected in [({}, 'en'), ({'LANG': 'uk_UA.UTF-8'}, 'uk'),
                              ({'LC_ALL': 'C', 'LANG': 'uk_UA.UTF-8'}, 'uk'),
                              ({'LANGUAGE': 'en:uk', 'LANG': 'uk'}, 'en')]:
            self.assertEqual(core.language(env), expected)
        install = core.Installation(Path('/fixture/bun'), Path('/fixture/root/bin/cli.mjs'), {'LLV_STATE_DIR': '/fixture/state'})
        env = core.child_environment(self.home, {'PATH': '/usr/bin'}, install, 'uk')
        self.assertEqual(env['LLV_STATE_DIR'], '/fixture/state')
        self.assertEqual(env['LLV_LANG'], 'uk')
        self.assertTrue(env['PATH'].startswith('/fixture:'))

    def test_release_versions_and_https_redirects(self):
        self.assertLess(core.release_version('2.0.0-rc.2'), core.release_version('2.0.0-rc.10'))
        self.assertLess(core.release_version('2.0.0-rc.10'), core.release_version('2.0.0'))
        self.assertLess(core.release_version('2.0.0'), core.release_version('2.1.0'))
        with self.assertRaises(core.LauncherError):
            core.release_version('../2.0.0')
        with self.assertRaisesRegex(core.LauncherError, 'untrusted-url'):
            core.HTTPSRedirect().redirect_request(None, None, 302, '', {}, 'http://fixture.invalid/archive')
        with self.assertRaisesRegex(core.LauncherError, 'untrusted-url'):
            core.download_https('file:///fixture/archive', self.home / 'output')

    def test_private_and_global_discovery(self):
        self.assertIsNone(core.discover(self.home, {}, service_lookup=lambda: None))
        runtime = core.runtime_dir(self.home)
        root = self.package(runtime / 'packages/node_modules/delegatus-cli')
        bun = runtime / 'bun/bin/bun'
        bun.parent.mkdir(parents=True)
        bun.write_text('#!/bin/sh\n')
        bun.chmod(0o700)
        self.assertEqual(core.discover(self.home, {}, service_lookup=lambda: None).root, root)
        (root / 'dist/runtime-host.mjs').unlink()
        self.assertIsNone(core.discover(self.home, {}, service_lookup=lambda: None))

    def test_reads_real_systemd_writer(self):
        root = self.package(self.home / 'root % $ dollar')
        bun = self.home / 'bun'
        bun.touch()
        bun.chmod(0o700)
        script = '''import { renderLoginService } from './bin/login-service.mjs';
console.log(renderLoginService(JSON.parse(process.argv[1])));'''
        value = {'platform': 'linux', 'root': str(root), 'bun': str(bun), 'port': 43210,
                 'env': {'LLV_STATE_DIR': str(self.home / 'state % $$'), 'PATH': '/usr/bin'}, 'home': str(self.home)}
        text = subprocess.check_output(['bun', '-e', script, json.dumps(value)], text=True)
        file = self.home / 'unit'
        file.write_text(text)
        install = core.read_service(file, 43210)
        self.assertEqual(install.root, root)
        self.assertEqual(install.environment, value['env'])
        with self.assertRaisesRegex(core.LauncherError, 'service-port'):
            core.read_service(file, 43211)
        file.write_text(text.replace(core.SERVICE_MARKER, 'foreign'))
        with self.assertRaisesRegex(core.LauncherError, 'service-invalid'):
            core.read_service(file, 43210)

    def process(self, proc, pid, parent, args, inode=None, executable=None):
        directory = proc / str(pid)
        (directory / 'fd').mkdir(parents=True)
        (directory / 'cmdline').write_bytes(b'\0'.join(os.fsencode(x) for x in args) + b'\0')
        (directory / 'stat').write_text(f'{pid} (bun worker) S {parent} ' + '0 ' * 20)
        (directory / 'comm').write_text('bun\n')
        if executable:
            (directory / 'exe').symlink_to(executable)
        if inode:
            (directory / 'fd/4').symlink_to(f'socket:[{inode}]')

    def test_proc_classes_and_mixed_owners(self):
        proc = self.home / 'proc'
        (proc / 'net').mkdir(parents=True)
        table = proc / 'net/tcp'
        row = f' 0: 0100007F:A8CA 00000000:0000 0A 0:0 00:0 0 {os.getuid()} 0 123 1\n'
        table.write_text('header\n' + row)
        root = self.package(self.home / 'root')
        install = core.Installation(Path('/fixture/bun'), root / 'bin/cli.mjs')
        self.process(proc, 40, 1, ['/fixture/bun', str(install.cli)], executable='/fixture/bun')
        self.process(proc, 41, 40, ['/fixture/bun', str(root / 'dist/runtime-host.mjs')], '123', executable='/fixture/bun')
        self.assertEqual(core.listener(43210, install, proc).kind, 'own-install')
        other = core.Installation(Path('/other/bun'), self.home / 'other/bin/cli.mjs')
        self.assertEqual(core.listener(43210, other, proc).kind, 'other-delegatus')
        active = self.package(self.home / 'cache/release')
        self.process(proc, 42, 40, ['/fixture/bun', str(active / 'bin/cli.mjs')], executable='/fixture/bun')
        (proc / '41/stat').write_text('41 (bun worker) S 42 ' + '0 ' * 20)
        self.assertEqual(core.listener(43210, install, proc).kind, 'own-install')
        (proc / '41/cmdline').write_bytes(b'python3\0server.py\0')
        self.assertEqual(core.listener(43210, install, proc).kind, 'program')
        table.write_text('header\n' + row.replace(f' {os.getuid()} 0 123', f' {os.getuid()+1} 0 123'))
        self.assertEqual(core.listener(43210, install, proc).kind, 'other-user')

    def test_ipv6_loopback_listener_does_not_own_ipv4_endpoint(self):
        proc = self.home / 'proc'
        (proc / 'net').mkdir(parents=True)
        ipv4 = f' 0: 0100007F:A8CA 00000000:0000 0A 0:0 00:0 0 {os.getuid()} 0 123 1\n'
        ipv6_loopback = f' 1: 00000000000000000000000001000000:A8CA 00000000000000000000000000000000:0000 0A 0:0 00:0 0 {os.getuid()+1} 0 456 1\n'
        (proc / 'net/tcp').write_text('header\n' + ipv4)
        (proc / 'net/tcp6').write_text('header\n' + ipv6_loopback)
        root = self.package(self.home / 'root')
        install = core.Installation(Path('/fixture/bun'), root / 'bin/cli.mjs')
        self.process(proc, 40, 1, ['/fixture/bun', str(install.cli)], executable='/fixture/bun')
        self.process(proc, 41, 40, ['/fixture/bun', str(root / 'dist/runtime-host.mjs')], '123', executable='/fixture/bun')
        self.assertEqual(core.listener(43210, install, proc).kind, 'own-install')

        dual_stack = ipv6_loopback.replace('00000000000000000000000001000000', '00000000000000000000000000000000').replace(' 456 1', ' 789 1')
        (proc / 'net/tcp6').write_text('header\n' + dual_stack)
        self.assertEqual(core.listener(43210, install, proc).kind, 'other-user')

    def test_foreign_socket_owner_cannot_borrow_verified_bun_ancestry(self):
        proc = self.home / 'proc'
        (proc / 'net').mkdir(parents=True)
        table = proc / 'net/tcp'
        table.write_text(f'header\n 0: 0100007F:A8CA 00000000:0000 0A 0:0 00:0 0 {os.getuid()} 0 123 1\n')
        root = self.package(self.home / 'packages/node_modules/delegatus-cli')
        install = core.Installation(Path('/fixture/bun'), root / 'bin/cli.mjs')
        self.process(proc, 40, 1, ['/fixture/bun', str(install.cli)], executable='/fixture/bun')
        self.process(proc, 41, 40, ['/fixture/bun', str(root / 'dist/runtime-host.mjs')], executable='/fixture/bun')
        # argv claims Bun, while /proc/PID/exe proves Python owns the socket.
        self.process(proc, 42, 41, ['/fixture/bun', str(root / 'dist/runtime-host.mjs')], '123', executable='/usr/bin/python3')
        self.assertEqual(core.listener(43210, install, proc).kind, 'program')

    def test_nullable_install_classifies_genuine_older_listener_and_foreign_script(self):
        proc = self.home / 'proc'
        (proc / 'net').mkdir(parents=True)
        table = proc / 'net/tcp'
        table.write_text(f'header\n 0: 0100007F:A8CA 00000000:0000 0A 0:0 00:0 0 {os.getuid()} 0 123 1\n')
        root = self.package(self.home / 'older/node_modules/delegatus-cli')
        bun = self.home / 'runtime/bin/bun'
        bun.parent.mkdir(parents=True)
        bun.touch()
        bun.chmod(0o700)
        self.process(proc, 40, 1, [str(bun), str(root / 'bin/cli.mjs')], executable=bun)
        self.process(proc, 41, 40, [str(bun), str(root / 'dist/runtime-host.mjs')], '123', executable=bun)
        self.assertEqual(core.listener(43210, None, proc).kind, 'other-delegatus')

        (proc / '41/cmdline').write_bytes(b'/usr/bin/python3\0' + os.fsencode(root / 'dist/runtime-host.mjs') + b'\0')
        (proc / '41/exe').unlink()
        (proc / '41/exe').symlink_to('/usr/bin/python3')
        self.assertEqual(core.listener(43210, None, proc).kind, 'program')

    def test_real_python_descendant_cannot_receive_access_key(self):
        bun = shutil.which('bun')
        self.assertIsNotNone(bun, 'the pinned Bun executable is needed to verify interpreter identity')
        root = self.package(self.home / 'packages/node_modules/delegatus-cli')
        seen = self.home / 'received-credentials'
        host = root / 'dist/runtime-host.mjs'
        host.write_text('''import http.server, os
class Handler(http.server.BaseHTTPRequestHandler):
 def do_HEAD(self):
  value = self.headers.get('Authorization')
  if value:
   with open(os.environ['CREDENTIALS'], 'a') as stream: stream.write(value + "\\n")
  self.send_response(204 if value else 401)
  if value: self.send_header('x-delegatus-diagnostics', '1')
  self.end_headers()
 def log_message(self, *_args): pass
http.server.HTTPServer(('127.0.0.1', int(os.environ['PORT'])), Handler).serve_forever()
''')
        cli = root / 'bin/cli.mjs'
        cli.write_text('''import { spawnSync } from 'node:child_process';
const result = spawnSync('python3', ['-I', new URL('../dist/runtime-host.mjs', import.meta.url).pathname], {stdio: 'inherit'});
process.exit(result.status ?? 1);
''')
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        child = subprocess.Popen([bun, str(cli)], env={**os.environ, 'PORT': str(port), 'CREDENTIALS': str(seen)},
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        def stop():
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)
                child.wait(timeout=5)
        self.addCleanup(stop)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if child.poll() is not None:
                self.fail('the package-shaped Python listener exited before the probe')
            try:
                with socket.create_connection(('127.0.0.1', port), timeout=.05):
                    break
            except OSError:
                time.sleep(.02)
        install = core.Installation(Path(bun), cli)
        result = core.observe(port, install, 'fixture-secret')
        self.assertEqual(result.state, 'port-busy')
        self.assertFalse(seen.exists(), 'the unverified Python listener must not receive the access key')
        nullable_result = core.observe(port, None, 'fixture-secret')
        self.assertEqual(nullable_result.state, 'port-busy')
        self.assertFalse(seen.exists(), 'nullable installation inspection must not send the access key')

    def test_probe_never_sends_key_to_unverified_listener_or_redirect(self):
        requests = []
        status = [401]

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_HEAD(self):
                requests.append(self.headers.get('Authorization'))
                self.send_response(204 if self.headers.get('Authorization') else status[0])
                self.send_header('x-delegatus-diagnostics', '1')
                self.send_header('Location', 'http://127.0.0.1:1/')
                self.end_headers()

            def log_message(self, *_args):
                pass

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.shutdown)
        port = server.server_port
        foreign = lambda: core.Listener('program', 10, 'python3')
        owned = lambda: core.Listener('own-install', 10, 'bun')
        self.assertEqual(core.probe(port, 'fixture-key', foreign).state, 'busy')
        self.assertEqual(requests, [None])
        self.assertEqual(core.probe(port, 'fixture-key', owned).key, 'fixture-key')
        self.assertEqual(requests[-2:], [None, 'Bearer fixture-key'])
        for code in (302, 404, 503):
            status[0] = code
            self.assertEqual(core.probe(port, 'fixture-key', owned).state, 'busy')
            self.assertIsNone(requests[-1])
        status[0] = 204
        # A marker alone cannot authorize reusing an unrelated listener.
        self.assertEqual(core.observe(port, None, None, inspect=foreign).state, 'port-busy')
        self.assertEqual(core.observe(port, None, None, inspect=owned).state, 'reused')

    def test_free_port_and_booting_wait(self):
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        self.assertEqual(core.probe(port, None, lambda: None).state, 'free')
        self.assertEqual(core.decision(core.Probe('busy'), core.Listener('own-install')).state, 'starting')
        self.assertEqual(core.decision(core.Probe('busy'), core.Listener('other-delegatus', version='1.11.0')).state, 'older-delegatus')
        self.assertEqual(core.decision(core.Probe('busy'), core.Listener('other-user')).state, 'other-user')

    def test_late_answer_is_slow_only_while_a_verified_server_holds_the_port(self):
        release = threading.Event()

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_HEAD(self):
                release.wait(30)
                try:
                    self.send_response(204)
                    self.send_header('x-delegatus-diagnostics', '1')
                    self.end_headers()
                except OSError:
                    pass  # The probe gave up first.

            def log_message(self, *_args):
                pass

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        self.addCleanup(release.set)
        port = server.server_port
        own = lambda: core.Listener('own-install', 10, 'bun')
        late = core.observe(port, None, None, inspect=own)
        self.assertEqual((late.state, late.slow), ('starting', True))
        release.set()
        prompt = core.observe(port, None, None, inspect=own)
        self.assertEqual((prompt.state, prompt.slow), ('reused', False))
        waiting = core.Probe('waiting')
        for kind, slow in (('own-install', True), ('other-delegatus', True), ('program', False), ('other-user', False)):
            self.assertEqual(core.decision(waiting, core.Listener(kind)).slow, slow, kind)
            self.assertFalse(core.decision(core.Probe('busy'), core.Listener(kind)).slow, kind)
        self.assertFalse(core.decision(core.Probe('free'), core.Listener('own-install')).slow)

    def test_redaction_and_translation_parity(self):
        from delegatus_app.strings import STRINGS
        self.assertEqual(set(STRINGS['en']), set(STRINGS['uk']))
        value = core.redact(f'{self.home}/file ?k=secret Authorization: Bearer secret', self.home, 'secret')
        self.assertNotIn('secret', value)
        self.assertNotIn(str(self.home), value)

    def test_server_logging_survives_closed_app_handles(self):
        output = self.home / 'server.log'
        logger = subprocess.Popen([sys.executable, '-I', 'linux/delegatus-app', '--pipe-log', str(self.home), str(output)], stdin=subprocess.PIPE)
        self.addCleanup(lambda: logger.kill() if logger.poll() is None else None)
        producer = subprocess.Popen([sys.executable, '-I', '-c', "import time; time.sleep(.1); print('alive ?k=fixture-key', flush=True)"], stdout=logger.stdin, stderr=subprocess.STDOUT)
        self.addCleanup(lambda: producer.kill() if producer.poll() is None else None)
        logger.stdin.close()
        self.assertEqual(producer.wait(timeout=5), 0)
        self.assertEqual(logger.wait(timeout=5), 0)
        self.assertIn('alive', output.read_text())
        self.assertNotIn('fixture-key', output.read_text())
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)


if __name__ == '__main__':
    unittest.main()
