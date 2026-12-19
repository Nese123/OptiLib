"""Results links, retention, eviction and the interactive example (NAR requirements)."""
import json
import os
import re
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from webapp.core.chembl import chembl_release
from webapp.public.config import Policy
from webapp.public.server import create_app
from webapp.public.tasks import execute

import test_public as public_tests

SECRET = 'k' * 64


def app_for(policy, csrf=True):
    app = create_app(policy)
    app.config.update(TESTING=True, WTF_CSRF_ENABLED=csrf)
    app.extensions['public_limiter'].enabled = False
    return app


class ResultsLinkTests(unittest.TestCase):
    def setUp(self):
        environment = patch.dict(os.environ, {
            'OPTILIB_ENV': 'development', 'SESSION_COOKIE_SECURE': 'false',
            'TRUSTED_HOSTS': '', 'SECRET_KEY': SECRET,
        })
        environment.start()
        self.addCleanup(environment.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.policy = Policy(self.tmp.name)
        self.policy.free_bytes = 1
        self.app = app_for(self.policy)
        self.runtime = self.app.extensions['runtime']
        self.runtime.heartbeat(True)
        self.client = self.app.test_client()
        page = self.client.get('/optimize')
        self.sid = page.headers['X-Optilib-Session']
        self.link = re.search(r'id="resultsLinkInput"[^>]*value="([^"]+)"', page.text).group(1)
        self.path = '/' + self.link.split('/', 3)[3]

    def give_data(self, sid=None, touched=None):
        with self.runtime.connect() as db:
            db.execute('UPDATE sessions SET state=? WHERE sid=?',
                       (json.dumps({'dataset': 'fixture/dataset', 'dataset_info': {'ready': True}}), sid or self.sid))
            if touched is not None:
                db.execute('UPDATE sessions SET touched=? WHERE sid=?', (touched, sid or self.sid))

    def form_token(self, client, path):
        page = client.get(path)
        self.assertEqual(page.status_code, 200, page.text)
        return re.search(r'name="csrf_token" value="([^"]+)"', page.text).group(1)

    def test_link_is_shown_at_submission_time_and_signed(self):
        self.assertTrue(self.path.startswith('/r/'))
        self.assertNotIn(self.sid, self.path)
        # A raw session ID is not a valid token.
        self.assertEqual(self.app.test_client().get('/r/' + self.sid).status_code, 404)

    def test_link_survives_restart_and_switches_session_only_on_post(self):
        self.give_data()
        restarted = app_for(self.policy)
        visitor = restarted.test_client()
        visitor.get('/optimize')
        with visitor.session_transaction() as session:
            own_sid = session['sid']
        self.assertNotEqual(own_sid, self.sid)

        status = visitor.get(self.path)
        self.assertEqual(status.status_code, 200)
        self.assertIn('Open This Session', status.text)
        with visitor.session_transaction() as session:
            self.assertEqual(session['sid'], own_sid)

        self.assertEqual(visitor.post(self.path).status_code, 400)
        with visitor.session_transaction() as session:
            self.assertEqual(session['sid'], own_sid)

        token = self.form_token(visitor, self.path)
        opened = visitor.post(self.path, data={'csrf_token': token})
        self.assertEqual(opened.status_code, 302)
        self.assertTrue(opened.headers['Location'].endswith('/optimize?view=results'))
        info = visitor.get('/api/dataset-info')
        self.assertEqual(info.headers['X-Optilib-Session'], self.sid)
        self.assertTrue(info.json['ready'])

    def test_reset_returns_link_to_the_new_session(self):
        # The page is not reloaded after Start over; it must replace the
        # rendered link, which now points at the retired session.
        csrf = re.search(r'name="csrf-token" content="([^"]+)"', self.client.get('/optimize').text).group(1)
        reset = self.client.post('/api/reset', headers={'X-CSRFToken': csrf})
        self.assertEqual(reset.status_code, 200, reset.json)
        new_sid = reset.headers['X-Optilib-Session']
        self.assertNotEqual(new_sid, self.sid)
        self.assertEqual(self.client.get(self.path).status_code, 404)
        new_path = '/' + reset.json['results_url'].split('/', 3)[3]
        self.assertNotEqual(new_path, self.path)
        self.give_data(new_sid)
        status = self.client.get(new_path)
        self.assertEqual(status.status_code, 200)
        self.assertIn('Open This Session', status.text)

    def test_start_new_optimization_switches_to_an_empty_session(self):
        self.give_data()
        job = self.runtime.admit(self.sid, 'ip', 'optimization', {'max_gen': 10}, reserve=1)
        status = self.client.get(self.path)
        self.assertIn('formaction="/new"', status.text)
        self.assertEqual(self.client.post('/new').status_code, 400)
        token = self.form_token(self.client, self.path)
        started = self.client.post('/new', data={'csrf_token': token})
        self.assertEqual(started.status_code, 302)
        self.assertTrue(started.headers['Location'].endswith('/optimize'))
        info = self.client.get('/api/dataset-info')
        self.assertNotEqual(info.headers['X-Optilib-Session'], self.sid)
        self.assertFalse(info.json.get('ready'))
        # The previous session and its computation are left alone.
        self.assertIsNotNone(self.runtime.lookup(self.sid))
        self.assertEqual(self.runtime.job(job)['status'], 'reserved')
        self.assertIn('Optimization: Queued', self.client.get(self.path).text)

    def test_tampered_retired_and_expired_links(self):
        visitor = self.app.test_client()
        self.assertEqual(visitor.get('/r/not-a-token').status_code, 404)
        self.assertIn('expired', visitor.get('/r/not-a-token').text)
        self.runtime.retire(self.sid)
        expired = visitor.get(self.path)
        self.assertEqual(expired.status_code, 404)
        self.assertNotIn('Open This Session', expired.text)

    def test_status_page_reports_running_and_finished_jobs(self):
        self.assertIn('No computation started yet', self.app.test_client().get(self.path).text)
        self.give_data()
        job = self.runtime.admit(self.sid, 'ip', 'optimization', {'max_gen': 10}, reserve=1)
        self.assertIn('Optimization: Queued', self.app.test_client().get(self.path).text)
        with self.runtime.connect() as db:
            db.execute("UPDATE jobs SET status='running',started=?,progress=? WHERE id=?",
                       (time.time() - 125, json.dumps({'generation': 2, 'max_gen': 10}), job))
        running = self.app.test_client().get(self.path).text
        self.assertIn('Optimization: Running', running)
        self.assertRegex(running, r'Generation 2 of up to 10 · 2:0[5-9] elapsed')
        self.assertTrue(self.runtime.complete(job, {}, {'status': 'complete'}))
        self.assertIn('Optimization: Finished', self.app.test_client().get(self.path).text)
        status = self.client.get('/api/status').json
        self.assertEqual(status['status'], 'complete')
        self.assertAlmostEqual(status['elapsed_seconds'], 125, delta=5)

    def finish(self, job, changes=None):
        with self.runtime.connect() as db:
            db.execute("UPDATE jobs SET status='running',started=? WHERE id=?", (time.time(), job))
        self.assertTrue(self.runtime.complete(job, changes or {}, {'status': 'complete'}))

    def test_link_outlives_a_long_job_that_fails(self):
        # The visitor started a run and closed the tab; the run outlasted the
        # retention period before it was stopped (timeout, restart, Stop).
        self.give_data()
        job = self.runtime.admit(self.sid, 'ip', 'optimization', {'max_gen': 10}, reserve=1)
        with self.runtime.connect() as db:
            db.execute("UPDATE jobs SET status='running',started=? WHERE id=?", (time.time(), job))
        self.give_data(touched=time.time() - self.policy.result_ttl - 10)
        self.assertIn('Optimization: Running', self.app.test_client().get(self.path).text)
        self.runtime.fail(job, 'Optimization timed out.')
        status = self.app.test_client().get(self.path)
        self.assertEqual(status.status_code, 200)
        self.assertIn('Optimization: Stopped', status.text)
        self.assertIn('Optimization timed out.', status.text)

    def test_optimization_started_from_the_example_is_retained(self):
        with self.runtime.connect() as db:
            db.execute('UPDATE sessions SET state=? WHERE sid=?',
                       (json.dumps({'dataset': 'fixture/dataset', 'dataset_info': {'ready': True}, 'example': True}), self.sid))
            row = db.execute('SELECT * FROM sessions WHERE sid=?', (self.sid,)).fetchone()
        self.assertEqual(self.runtime.ttl(row), self.policy.ttl)
        job = self.runtime.admit(self.sid, 'ip', 'optimization', {'max_gen': 10}, reserve=1)
        self.assertNotIn('example', self.runtime.state(self.sid))
        self.assertNotIn('example', self.runtime.job(job)['spec']['snapshot'])
        with self.runtime.connect() as db:
            row = db.execute('SELECT * FROM sessions WHERE sid=?', (self.sid,)).fetchone()
        self.assertEqual(self.runtime.ttl(row), self.policy.result_ttl)
        # Claiming the copy does not invalidate the job that is now running.
        self.finish(job, {'solutions': f'{job}/solutions'})
        # Finished hours later, the result is still reachable through the link.
        with self.runtime.connect() as db:
            db.execute('UPDATE sessions SET touched=? WHERE sid=?', (time.time() - self.policy.ttl - 10, self.sid))
        self.assertIn('Optimization: Finished', self.app.test_client().get(self.path).text)

    def test_status_page_ignores_a_reset_optimization(self):
        self.give_data()
        self.finish(self.runtime.admit(self.sid, 'ip', 'chembl', {}, reserve=1),
                    {'dataset_info': {'ready': True, 'num_drugs': 3, 'num_targets': 2}})
        time.sleep(0.01)
        self.finish(self.runtime.admit(self.sid, 'ip', 'optimization', {'max_gen': 10}, reserve=1))
        self.assertIn('Optimization: Finished', self.app.test_client().get(self.path).text)
        csrf = re.search(r'name="csrf-token" content="([^"]+)"', self.client.get('/optimize').text).group(1)
        self.assertEqual(self.client.post('/api/reset-opt', headers={'X-CSRFToken': csrf}).status_code, 200)
        self.assertEqual(self.client.get('/api/status').json['status'], 'idle')
        status = self.app.test_client().get(self.path).text
        self.assertNotIn('Optimization: Finished', status)
        self.assertIn('Selectivity Matrix: Ready', status)

    def test_sessions_with_data_are_retained_beyond_idle_ttl(self):
        self.give_data(touched=time.time() - self.policy.ttl - 10)
        self.runtime.cleanup()
        self.assertEqual(self.client.get('/api/dataset-info').headers['X-Optilib-Session'], self.sid)
        self.assertEqual(self.app.test_client().get(self.path).status_code, 200)

        self.give_data(touched=time.time() - self.policy.result_ttl - 10)
        self.assertEqual(self.app.test_client().get(self.path).status_code, 404)
        self.runtime.cleanup()
        with self.runtime.connect() as db:
            self.assertIsNone(db.execute('SELECT 1 FROM sessions WHERE sid=?', (self.sid,)).fetchone())

    def test_empty_sessions_keep_the_short_ttl(self):
        with self.runtime.connect() as db:
            db.execute('UPDATE sessions SET touched=? WHERE sid=?', (time.time() - self.policy.ttl - 10, self.sid))
        self.runtime.cleanup()
        with self.runtime.connect() as db:
            self.assertIsNone(db.execute('SELECT 1 FROM sessions WHERE sid=?', (self.sid,)).fetchone())

    def test_capacity_evicts_least_recently_used_idle_session(self):
        self.give_data(touched=time.time() - self.policy.ttl - 10)
        self.policy.sessions = 1
        newcomer = self.app.test_client().get('/optimize')
        self.assertEqual(newcomer.status_code, 200)
        self.assertNotEqual(newcomer.headers['X-Optilib-Session'], self.sid)
        with self.runtime.connect() as db:
            self.assertEqual(db.execute('SELECT retired FROM sessions WHERE sid=?', (self.sid,)).fetchone()[0], 1)
        # Recently active sessions are never evicted for capacity.
        self.assertEqual(self.app.test_client().get('/optimize').status_code, 503)

    def test_storage_pressure_evicts_idle_retained_sessions_first(self):
        self.give_data(touched=time.time() - self.policy.ttl - 10)
        directory = self.runtime.directory(self.sid)
        directory.mkdir(parents=True, exist_ok=True)
        (directory / '.optilib-session').touch()
        (directory / 'data.bin').write_bytes(b'x' * 1000)
        active = self.app.test_client()
        active_sid = active.get('/optimize').headers['X-Optilib-Session']
        self.give_data(active_sid)
        self.policy.total_bytes = 1000
        self.runtime.cleanup()
        self.assertFalse(directory.exists())
        with self.runtime.connect() as db:
            self.assertIsNotNone(db.execute('SELECT 1 FROM sessions WHERE sid=? AND retired=0', (active_sid,)).fetchone())

    def test_license_csp_and_footer(self):
        licence = self.client.get('/license')
        self.assertEqual(licence.status_code, 200)
        self.assertIn('MIT License', licence.text)
        licence.close()
        for page in ('/', '/optimize'):
            response = self.client.get(page)
            self.assertIn('/license', response.text)
            self.assertNotIn('All rights reserved', response.text)
            self.assertNotIn('googleapis', response.text)
            self.assertNotIn('cdn.plot.ly', response.text)
            csp = response.headers['Content-Security-Policy']
            self.assertNotIn('https:', csp)

    def test_chembl_release_is_read_from_the_database_or_file_name(self):
        directory = Path(self.tmp.name)
        named = directory / 'chembl_36.db'
        with sqlite3.connect(named) as db:
            db.execute('CREATE TABLE version(name TEXT, creation_date TEXT, comments TEXT)')
            db.execute("INSERT INTO version VALUES ('RDKit 2022.09.4',NULL,NULL),('ChEMBL_35',NULL,NULL)")
        # The database's own version table wins over the file name.
        self.assertEqual(chembl_release(named), '35')
        self.assertEqual(chembl_release(directory / 'missing' / 'chembl_34.db'), '34')
        self.assertIsNone(chembl_release(directory / 'missing' / 'custom.db'))

        with patch.object(self.policy, 'chembl', named):
            footer = app_for(self.policy).test_client().get('/').text
        self.assertIn('ChEMBL 35</a>', footer)
        self.assertIn('10.1093/nar/gkad1004', footer)


class ExampleResultTests(unittest.TestCase):
    setUp = public_tests.PublicTests.setUp
    perform = public_tests.PublicTests.perform
    upload = public_tests.PublicTests.upload
    dataset = public_tests.PublicTests.dataset

    def run_in(self, client, response):
        self.assertEqual(response.status_code, 202, response.json)
        job_id = response.json['job_id']
        with self.runtime.connect() as db:
            db.execute("UPDATE jobs SET status='running',started=? WHERE id=?", (time.time(), job_id))
        with patch.object(self.policy, 'chembl', Path(self.tmp.name) / 'missing.db'):
            execute(self.runtime, self.runtime.job(job_id))
        self.assertEqual(client.get('/api/jobs/' + job_id).json['status'], 'complete')

    def test_missing_example_is_reported(self):
        visitor = self.app.test_client()
        self.assertEqual(visitor.get('/example').status_code, 404)
        self.assertEqual(visitor.post('/example').status_code, 404)
        self.assertNotIn('href="/example"', visitor.get('/').text)

    def test_each_visitor_gets_an_independent_interactive_copy(self):
        self.dataset()
        self.perform(self.client.post('/api/run', json={'pop_size': 5, 'max_gen': 10, 'allowed_miss_pct': 0}))
        expected = self.client.get('/api/pareto-data').json
        self.runtime.export_example(self.sid)
        self.assertIn('href="/example"', self.app.test_client().get('/').text)

        clones = []
        for _ in range(2):
            visitor = self.app.test_client()
            visitor.get('/optimize')
            opened = visitor.post('/example')
            self.assertEqual(opened.status_code, 302)
            self.assertTrue(opened.headers['Location'].endswith('/optimize?view=results'))
            status = visitor.get('/api/status')
            self.assertEqual(status.json['status'], 'complete')
            self.assertTrue(status.json['history'])
            self.assertEqual(visitor.get('/api/pipeline-status').json['status'], 'complete')
            self.assertEqual(visitor.get('/api/pareto-data').json['points'], expected['points'])
            self.assertEqual(visitor.get('/api/results').status_code, 200)
            self.assertEqual(visitor.get('/api/heatmap-data').status_code, 200)
            download = visitor.get('/api/download/library')
            self.assertEqual(download.status_code, 200)
            download.close()
            clones.append((visitor, status.headers['X-Optilib-Session']))

        (first, first_sid), (second, second_sid) = clones
        self.assertNotEqual(first_sid, second_sid)
        with self.runtime.connect() as db:
            first_jobs = {r[0] for r in db.execute('SELECT id FROM jobs WHERE sid=?', (first_sid,))}
            second_jobs = {r[0] for r in db.execute('SELECT id FROM jobs WHERE sid=?', (second_sid,))}
        self.assertTrue(first_jobs)
        self.assertFalse(first_jobs & second_jobs)

        # Selecting another Pareto point changes only that visitor's copy.
        before = self.runtime.state(second_sid)['selection']
        self.run_in(first, first.post('/api/select-solution', json={'index': 0}))
        self.assertNotEqual(self.runtime.state(first_sid)['selection'], before)
        self.assertEqual(self.runtime.state(second_sid)['selection'], before)

        # Example copies expire like empty sessions until the visitor adds data.
        state = self.runtime.state(first_sid)
        self.assertTrue(state['example'])
        with self.runtime.connect() as db:
            row = db.execute('SELECT * FROM sessions WHERE sid=?', (first_sid,)).fetchone()
        self.assertEqual(self.runtime.ttl(row), self.policy.ttl)

    def test_packaged_example_seeds_a_new_server_without_replacing_its_own_build(self):
        self.dataset()
        self.perform(self.client.post('/api/run', json={'pop_size': 5, 'max_gen': 10, 'allowed_miss_pct': 0}))
        expected = self.client.get('/api/pareto-data').json
        self.runtime.export_example(self.sid)
        seed = self.runtime.pack_example(Path(self.tmp.name) / 'seed.tar.xz')

        # A new server with an empty runtime gets a working example from the seed.
        fresh_policy = Policy(Path(self.tmp.name) / 'fresh')
        fresh_policy.free_bytes = 1
        fresh = app_for(fresh_policy, csrf=False)
        fresh_runtime = fresh.extensions['runtime']
        fresh_runtime.heartbeat(True)
        self.assertFalse(fresh_runtime.has_example())
        self.assertTrue(fresh_runtime.install_example_seed(seed))
        self.assertFalse(fresh_runtime.install_example_seed(seed))
        visitor = fresh.test_client()
        visitor.get('/optimize')
        self.assertEqual(visitor.post('/example').status_code, 302)
        self.assertEqual(visitor.get('/api/pareto-data').json['points'], expected['points'])

        # A changed seed replaces an example that came from an older seed ...
        older = (fresh_runtime.example_root / '.seed')
        older.write_text('older seed')
        self.assertTrue(fresh_runtime.install_example_seed(seed))
        self.assertNotEqual(older.read_text(), 'older seed')

        # ... but never one built on the server with the script.
        self.runtime.export_example(self.sid, fresh_policy.root)
        self.assertFalse(fresh_runtime.install_example_seed(seed))
        self.assertFalse((fresh_runtime.example_root / '.seed').exists())
        self.assertFalse(fresh_runtime.install_example_seed(Path(self.tmp.name) / 'missing.tar.xz'))


if __name__ == '__main__':
    unittest.main()
