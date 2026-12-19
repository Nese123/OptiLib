"""Transactional admission, ownership and publication for disposable workers."""
import hashlib
import json
import os
import shutil
import sqlite3
import tarfile
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

from .config import GiB, LARGE_JOB_GIB, SMALL_JOB_GIB

ACTIVE = ('reserved', 'running', 'stopping')
# Prebuilt example result shipped with the code, so a new server has one
# without running scripts/build_example_results.py first.
EXAMPLE_SEED = Path(__file__).resolve().parent / 'example_seed.tar.xz'
# Present only in an example installed from the seed; holds the seed's hash.
EXAMPLE_SEED_MARKER = '.seed'


def _file_digest(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as stream:
        for block in iter(lambda: stream.read(1 << 20), b''):
            digest.update(block)
    return digest.hexdigest()


def _reproducible(info):
    info.uid = info.gid = 0
    info.uname = info.gname = ''
    info.mtime = 0
    return info


class Rejected(Exception):
    def __init__(self, message, status=503):
        super().__init__(message)
        self.status = status


def identifier(value):
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, AttributeError):
        raise Rejected('Not found', 404) from None


class Runtime:
    def __init__(self, policy):
        self.policy = policy
        self.root = policy.root
        self.root.mkdir(parents=True, exist_ok=True)
        (self.root / 'sessions').mkdir(exist_ok=True)
        self.path = self.root / 'jobs.sqlite'
        with self.connect() as db:
            db.executescript('''
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
                CREATE TABLE IF NOT EXISTS sessions(
                    sid TEXT PRIMARY KEY, epoch TEXT, touched REAL, revision INTEGER DEFAULT 0,
                    state TEXT DEFAULT '{}', retired INTEGER DEFAULT 0);
                CREATE TABLE IF NOT EXISTS jobs(
                    id TEXT PRIMARY KEY, sid TEXT, ip TEXT, kind TEXT, revision INTEGER,
                    status TEXT, created REAL, started REAL, stop_at REAL,
                    memory INTEGER, reserved_bytes INTEGER, spec TEXT,
                    progress TEXT DEFAULT '{}', result TEXT, error TEXT,
                    FOREIGN KEY(sid) REFERENCES sessions(sid));
                CREATE TABLE IF NOT EXISTS starts(ip TEXT,created REAL);
                CREATE INDEX IF NOT EXISTS starts_ip ON starts(ip,created);
                CREATE INDEX IF NOT EXISTS jobs_active ON jobs(status);
                CREATE INDEX IF NOT EXISTS jobs_session ON jobs(sid, created);
            ''')

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA foreign_keys=ON')
        try:
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    def start_epoch(self):
        epoch = str(uuid.uuid4())
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('INSERT OR REPLACE INTO meta VALUES (?,?)', ('epoch', epoch))
            # Sessions survive restarts so bookmarked results links stay valid;
            # only computations owned by the previous process are stopped.
            db.execute("UPDATE jobs SET status='stopping',stop_at=? WHERE status IN ('reserved','running')", (time.time(),))
        return epoch

    def directory(self, sid, job=None):
        path = self.root / 'sessions' / identifier(sid)
        if job:
            path /= identifier(job)
        return path

    def artifact(self, sid, reference):
        # References are generated internally and still checked at every boundary.
        base = self.directory(sid).resolve()
        path = (base / reference).resolve()
        if not path.is_relative_to(base) or path == base:
            raise Rejected('Invalid artifact', 404)
        return path

    def ttl(self, row):
        """Idle lifetime: sessions holding user data are kept for results links."""
        try:
            state = json.loads(row['state'] or '{}')
        except (TypeError, ValueError):
            state = {}
        if (state.get('uploads') or state.get('dataset')) and not state.get('example'):
            return self.policy.result_ttl
        return self.policy.ttl

    def _expired(self, db, row, now=None):
        now = time.time() if now is None else now
        if now - row['touched'] <= self.ttl(row):
            return False
        return db.execute(f"SELECT 1 FROM jobs WHERE sid=? AND status IN {ACTIVE}", (row['sid'],)).fetchone() is None

    def _evict_idle_session(self, db):
        """Free one session slot by retiring the least recently used idle session."""
        row = db.execute(f"SELECT sid FROM sessions WHERE retired=0 AND touched<? AND sid NOT IN "
                         f"(SELECT sid FROM jobs WHERE status IN {ACTIVE}) ORDER BY touched LIMIT 1",
                         (time.time() - self.policy.ttl,)).fetchone()
        if row is None:
            return False
        db.execute('UPDATE sessions SET retired=1 WHERE sid=?', (row['sid'],))
        return True

    def _create_session(self, db, epoch):
        count = db.execute('SELECT count(*) FROM sessions WHERE retired=0').fetchone()[0]
        if count >= self.policy.sessions and not self._evict_idle_session(db):
            raise Rejected('The server has reached its session capacity. Try again later.')
        sid = str(uuid.uuid4())
        db.execute('INSERT INTO sessions(sid,epoch,touched) VALUES (?,?,?)', (sid, epoch, time.time()))
        return sid

    def session(self, sid, epoch, *, fresh=False):
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = None if fresh else db.execute('SELECT * FROM sessions WHERE sid=? AND retired=0', (sid,)).fetchone()
            if row and self._expired(db, row):
                db.execute('UPDATE sessions SET retired=1 WHERE sid=?', (row['sid'],))
                row = None
            if row is None:
                sid = self._create_session(db, epoch)
                row = db.execute('SELECT * FROM sessions WHERE sid=?', (sid,)).fetchone()
            db.execute('UPDATE sessions SET touched=? WHERE sid=?', (time.time(), sid))
            result = dict(row)
            result['state'] = json.loads(row['state'])
            return result

    def lookup(self, sid):
        """Return a live session without creating or touching one."""
        try:
            sid = identifier(sid)
        except Rejected:
            return None
        with self.connect() as db:
            row = db.execute('SELECT * FROM sessions WHERE sid=? AND retired=0', (sid,)).fetchone()
            if row is None or self._expired(db, row):
                return None
            result = dict(row)
            result['state'] = json.loads(row['state'])
            return result

    @property
    def example_root(self):
        return self.root / 'example'

    def has_example(self):
        return (self.example_root / 'bundle.json').is_file()

    def export_example(self, sid, destination_root=None):
        """Publish a finished session as the shared example bundle.

        The bundle is staged next to its destination and swapped in with
        renames, so concurrent clones see either the old or the new example.
        """
        destination_root = Path(destination_root or self.root)
        state = self.state(sid)
        if not state.get('solutions') or not state.get('selection'):
            raise ValueError('The session has no optimization result to publish.')
        with self.connect() as db:
            rows = [dict(row) for row in db.execute(
                "SELECT id,kind,progress,result,spec FROM jobs WHERE sid=? AND status='complete' ORDER BY created", (sid,))]
        staging = destination_root / f'example-staging-{uuid.uuid4()}'
        staging.mkdir(parents=True)
        try:
            jobs = []
            for row in rows:
                source = self.directory(sid, row['id'])
                if source.is_dir():
                    shutil.copytree(source, staging / row['id'], symlinks=False)
                spec = json.loads(row['spec']) if row['spec'] else {}
                jobs.append({'id': row['id'], 'kind': row['kind'],
                             'progress': json.loads(row['progress']) if row['progress'] else {},
                             'result': json.loads(row['result']) if row['result'] else None,
                             'spec': {'payload': spec.get('payload', {}), 'snapshot': {}}})
            state.pop('opt_reset_at', None)
            state.pop('example', None)
            bundle = {'created': time.time(), 'state': state, 'jobs': jobs}
            (staging / 'bundle.json').write_text(json.dumps(bundle, allow_nan=False))
            self._swap_example(staging, destination_root)
        except BaseException:
            if staging.exists():
                shutil.rmtree(staging)
            raise
        return destination_root / 'example'

    @staticmethod
    def _swap_example(staging, destination_root):
        target = destination_root / 'example'
        previous = destination_root / f'example-previous-{uuid.uuid4()}'
        if target.exists():
            target.rename(previous)
        staging.rename(target)
        if previous.exists():
            shutil.rmtree(previous)

    def pack_example(self, archive=EXAMPLE_SEED):
        """Write the published example as a compressed seed for new deployments."""
        source = self.example_root
        if not (source / 'bundle.json').is_file():
            raise ValueError(f'No example result is published in {source}.')
        archive = Path(archive)
        partial = archive.with_name(f'{archive.name}.{uuid.uuid4()}.partial')
        try:
            with tarfile.open(partial, 'w:xz', preset=9) as tar:
                for path in sorted(source.rglob('*')):
                    relative = path.relative_to(source)
                    if path.is_symlink() or relative.as_posix() == EXAMPLE_SEED_MARKER:
                        continue
                    tar.add(path, arcname=relative.as_posix(), recursive=False, filter=_reproducible)
            os.replace(partial, archive)
        finally:
            partial.unlink(missing_ok=True)
        return archive

    def install_example_seed(self, archive=EXAMPLE_SEED):
        """Install the packaged example unless this server already has a better one.

        An example built on this server (no seed marker) is never replaced. One
        installed from an older seed is replaced when the packaged seed changes.
        Returns True when the seed was installed.
        """
        archive = Path(archive)
        if not archive.is_file():
            return False
        digest = _file_digest(archive)
        target = self.example_root
        if (target / 'bundle.json').is_file():
            try:
                if (target / EXAMPLE_SEED_MARKER).read_text().strip() == digest:
                    return False
            except FileNotFoundError:
                return False
        staging = self.root / f'example-staging-{uuid.uuid4()}'
        staging.mkdir(parents=True)
        try:
            with tarfile.open(archive, 'r:*') as tar:
                tar.extractall(staging, filter='data')
            json.loads((staging / 'bundle.json').read_text())
            (staging / EXAMPLE_SEED_MARKER).write_text(digest)
            self._swap_example(staging, self.root)
        except BaseException:
            shutil.rmtree(staging, ignore_errors=True)
            raise
        return True

    def clone_example(self, sid):
        """Copy the prebuilt example result into an empty session.

        Job identifiers are global keys, so every copy receives fresh job IDs and
        its artifact references are rewritten to match the renamed directories.
        """
        source = self.example_root
        try:
            bundle = json.loads((source / 'bundle.json').read_text())
        except (OSError, ValueError):
            raise Rejected('The example result is not available on this server.', 404) from None
        mapping = {identifier(job['id']): str(uuid.uuid4()) for job in bundle['jobs']}

        def remap(value):
            text = json.dumps(value, allow_nan=False)
            for old, new in mapping.items():
                text = text.replace(old, new)
            return json.loads(text)

        base = self.directory(sid)
        base.mkdir(parents=True, exist_ok=True)
        (base / '.optilib-session').touch()
        for old, new in mapping.items():
            if (source / old).is_dir():
                shutil.copytree(source / old, base / new, symlinks=False)
        state = remap(bundle['state'])
        state['example'] = True
        now = time.time()
        count = len(bundle['jobs'])
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if db.execute('SELECT 1 FROM sessions WHERE sid=? AND retired=0', (sid,)).fetchone() is None:
                raise Rejected('Session expired', 409)
            for position, job in enumerate(bundle['jobs']):
                created = now - (count - position)
                db.execute('INSERT INTO jobs(id,sid,ip,kind,revision,status,created,started,memory,reserved_bytes,spec,progress,result) '
                           'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
                           (mapping[identifier(job['id'])], sid, '', job['kind'], 0, 'complete', created, created, 0, 0,
                            json.dumps(remap(job.get('spec') or {'payload': {}, 'snapshot': {}}), allow_nan=False),
                            json.dumps(remap(job.get('progress') or {}), allow_nan=False),
                            json.dumps(remap(job.get('result')), allow_nan=False)))
            db.execute('UPDATE sessions SET state=?,revision=revision+1,touched=? WHERE sid=?',
                       (json.dumps(state, allow_nan=False), now, sid))
        return state

    def state(self, sid):
        with self.connect() as db:
            row = db.execute('SELECT * FROM sessions WHERE sid=?', (sid,)).fetchone()
            if not row:
                raise Rejected('Session expired', 404)
            return json.loads(row['state'])

    def retire(self, sid):
        with self.connect() as db:
            db.execute('UPDATE sessions SET retired=1 WHERE sid=?', (sid,))
            db.execute("UPDATE jobs SET status='stopping',stop_at=? WHERE sid=? AND status IN ('reserved','running')", (time.time(), sid))

    def usage(self, sid=None):
        base = self.directory(sid) if sid else self.root
        total = 0
        if base.exists():
            for root, dirs, files in os.walk(base, followlinks=False):
                for name in files:
                    try:
                        total += (Path(root) / name).lstat().st_size
                    except FileNotFoundError:
                        pass
        return total

    def admit(self, sid, ip, kind, payload, *, cells=0, reserve=None):
        large = cells > self.policy.small_cells or kind in ('chembl', 'affinity')
        memory = LARGE_JOB_GIB if large else SMALL_JOB_GIB
        reserve = reserve if reserve is not None else (4 * GiB if kind in ('chembl','affinity','export') else GiB)
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            session = db.execute('SELECT * FROM sessions WHERE sid=? AND retired=0', (sid,)).fetchone()
            if session is None:
                raise Rejected('Session expired', 409)
            heartbeat = db.execute("SELECT value FROM meta WHERE key='worker_heartbeat'").fetchone()
            if not heartbeat or time.time() - float(heartbeat[0]) > 10:
                raise Rejected('Computation service is unavailable. Please try again shortly.')
            active = db.execute("SELECT * FROM jobs WHERE status IN ('reserved','running','stopping')").fetchall()
            if kind == 'export':
                existing = next((row for row in active if row['sid'] == sid and row['kind'] == 'export'
                                 and json.loads(row['spec'])['payload'].get('key') == payload.get('key')),None)
                if existing is not None:
                    self.directory(sid,existing['id']).mkdir(parents=True,exist_ok=True)
                    return existing['id']
            if any(row['sid'] == sid for row in active):
                raise Rejected('A computation is already running in this session', 409)
            # People sharing one address (an office or campus network) may run
            # small jobs side by side; large jobs stay limited to one per address.
            if any(row['ip'] == ip and max(memory, row['memory']) >= LARGE_JOB_GIB for row in active):
                raise Rejected('A computation is already running for this network address', 429)
            if (len(active) >= self.policy.max_jobs
                    or sum(row['memory'] for row in active) + memory > self.policy.worker_memory):
                raise Rejected('The server is busy. Please try again shortly.')
            # Export, selection and upload polling do not consume optimization starts.
            if kind in ('optimization', 'chembl', 'affinity'):
                count = db.execute("SELECT count(*) FROM starts WHERE ip=? AND created>?", (ip, time.time()-3600)).fetchone()[0]
                if count >= self.policy.starts:
                    raise Rejected('Hourly computation limit reached. Please try again later.', 429)
            if self.usage(sid) + reserve > self.policy.session_bytes:
                raise Rejected('Session storage limit reached. Reset the session or remove files.', 413)
            reservations = sum(row['reserved_bytes'] for row in active)
            if self.usage() + reservations + reserve > self.policy.total_bytes or shutil.disk_usage(self.root).free - reservations - reserve < self.policy.free_bytes:
                raise Rejected('Insufficient temporary storage. Please try again later.')
            state = json.loads(session['state'])
            if kind in ('optimization','chembl','affinity'):
                db.execute('INSERT INTO starts VALUES (?,?)',(ip,time.time()))
                if state.pop('example', None):
                    # A computation the visitor starts turns a copied example into
                    # their own session, kept as long as its results link promises.
                    # The revision is unchanged: no artifact is replaced.
                    db.execute('UPDATE sessions SET state=? WHERE sid=?', (json.dumps(state, allow_nan=False), sid))
            job = str(uuid.uuid4())
            spec = {'payload': payload, 'snapshot': state}
            db.execute('INSERT INTO jobs(id,sid,ip,kind,revision,status,created,memory,reserved_bytes,spec) VALUES (?,?,?,?,?,?,?,?,?,?)',
                       (job, sid, ip, kind, session['revision'], 'reserved', time.time(), memory, reserve, json.dumps(spec, allow_nan=False)))
        path = self.directory(sid, job)
        path.mkdir(parents=True, exist_ok=True)
        (path.parent / '.optilib-session').touch()
        return job

    def job(self, job, sid=None):
        with self.connect() as db:
            row = db.execute('SELECT * FROM jobs WHERE id=?', (identifier(job),)).fetchone()
            if row is None or (sid is not None and row['sid'] != sid):
                raise Rejected('Job not found', 404)
            result = dict(row)
            for key in ('spec', 'progress', 'result'):
                result[key] = json.loads(result[key]) if result[key] else None
            return result

    def progress(self, job, values):
        with self.connect() as db:
            db.execute('UPDATE jobs SET progress=? WHERE id=?', (json.dumps(values, allow_nan=False), job))

    def complete(self, job, changes, response):
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT j.*,s.retired,s.revision AS current_revision,s.state FROM jobs j JOIN sessions s ON s.sid=j.sid WHERE j.id=?', (job,)).fetchone()
            if not row or row['retired'] or row['current_revision'] != row['revision'] or row['status'] not in ('running','stopping'):
                if row:
                    db.execute("UPDATE jobs SET status='cancelled',reserved_bytes=0 WHERE id=?", (job,))
                return False
            state = json.loads(row['state'])
            state.update(changes)
            if 'uploads' in changes or 'dataset' in changes:
                # New user data turns a copied example into the visitor's own session.
                state.pop('example', None)
            db.execute('UPDATE sessions SET state=?, revision=revision+1,touched=? WHERE sid=?', (json.dumps(state, allow_nan=False), time.time(), row['sid']))
            response = {**response, 'elapsed_seconds': max(0.0, time.time() - (row['started'] or row['created']))}
            db.execute("UPDATE jobs SET status='complete',result=?,reserved_bytes=0 WHERE id=?", (json.dumps(response, allow_nan=False), job))
            return True

    def fail(self, job, message='Computation failed. Please try again.', status='error'):
        with self.connect() as db:
            if db.execute('UPDATE jobs SET status=?,error=?,reserved_bytes=0 WHERE id=? AND status != ?',
                          (status, message, job, 'complete')).rowcount:
                # As in complete(): retention counts from the end of the job, so a
                # results link followed after a long run still shows its outcome
                # instead of reporting the session as expired.
                db.execute('UPDATE sessions SET touched=max(touched,?) WHERE sid=(SELECT sid FROM jobs WHERE id=?)',
                           (time.time(), job))

    def stop(self, sid):
        with self.connect() as db:
            db.execute("UPDATE jobs SET status='stopping',stop_at=? WHERE sid=? AND status IN ('running','reserved')", (time.time(), sid))

    def heartbeat(self, model_ok=None):
        with self.connect() as db:
            db.execute("INSERT OR REPLACE INTO meta VALUES ('worker_heartbeat',?)", (str(time.time()),))
            if model_ok is not None:
                db.execute("INSERT OR REPLACE INTO meta VALUES ('model_ok',?)", ('1' if model_ok else '0',))

    def _storage_pressure(self, used, freed=0):
        free = shutil.disk_usage(self.root).free + freed
        return used > .8 * self.policy.total_bytes or free < 2 * self.policy.free_bytes

    def cleanup(self):
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('DELETE FROM starts WHERE created<?',(time.time()-3600,))
            now = time.time()
            for row in db.execute('SELECT * FROM sessions WHERE retired=0').fetchall():
                if self._expired(db, row, now):
                    db.execute('UPDATE sessions SET retired=1 WHERE sid=?', (row['sid'],))
            # Retained results yield to new work: evict least recently used idle
            # sessions while runtime storage is close to its limits.
            used = self.usage()
            freed = 0
            if self._storage_pressure(used):
                candidates = db.execute(f"SELECT sid FROM sessions WHERE retired=0 AND touched<? AND sid NOT IN "
                                        f"(SELECT sid FROM jobs WHERE status IN {ACTIVE}) ORDER BY touched",
                                        (now - self.policy.ttl,)).fetchall()
                for row in candidates:
                    if not self._storage_pressure(used - freed, freed):
                        break
                    freed += self.usage(row['sid'])
                    db.execute('UPDATE sessions SET retired=1 WHERE sid=?', (row['sid'],))
            rows = db.execute("SELECT sid FROM sessions WHERE retired=1 AND sid NOT IN (SELECT sid FROM jobs WHERE status IN ('reserved','running','stopping'))").fetchall()
            for row in rows:
                directory = self.directory(row['sid'])
                if directory.is_symlink():
                    continue
                if (directory / '.optilib-session').is_file():
                    shutil.rmtree(directory)
                db.execute('DELETE FROM jobs WHERE sid=?', (row['sid'],))
                db.execute('DELETE FROM sessions WHERE sid=?', (row['sid'],))

    def prune_artifacts(self):
        with self.connect() as db:
            sessions = db.execute('SELECT sid,state,touched FROM sessions WHERE retired=0').fetchall()
            for session in sessions:
                active = db.execute("SELECT 1 FROM jobs WHERE sid=? AND status IN ('reserved','running','stopping')",(session['sid'],)).fetchone()
                if active:
                    continue
                state = json.loads(session['state'])
                references = [state.get(key) for key in ('uploads','dataset','solutions','selection')]
                references.extend(state.get('exports',{}).values())
                keep = {Path(ref).parts[0] for ref in references if isinstance(ref,str) and ref}
                directory = self.directory(session['sid'])
                if not (directory/'.optilib-session').is_file():
                    continue
                for candidate in directory.iterdir():
                    if candidate.is_symlink() or not candidate.is_dir() or candidate.name in keep:
                        continue
                    try:
                        identifier(candidate.name)
                    except Rejected:
                        continue
                    job = db.execute('SELECT status,created FROM jobs WHERE id=?',(candidate.name,)).fetchone()
                    # A missing record is an old job already purged below; its
                    # directory is unreferenced and must not leak forever.
                    if (job is None or job['status'] not in ACTIVE) and time.time()-candidate.stat().st_mtime>120:
                        shutil.rmtree(candidate)
                # Keep current artifact jobs and active tasks; old completed
                # status/history records must not grow forever in live sessions.
                old = db.execute("SELECT id FROM jobs WHERE sid=? AND created<? AND status NOT IN ('reserved','running','stopping')",(session['sid'],time.time()-self.ttl(session))).fetchall()
                for row in old:
                    if row['id'] not in keep:
                        db.execute('DELETE FROM jobs WHERE id=?',(row['id'],))
