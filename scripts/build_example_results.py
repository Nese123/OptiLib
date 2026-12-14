"""Build the interactive example result shown at /example.

Runs a panel of 40 human protein kinases (webapp/static/example_results_targets.xlsx)
through the real public pipeline: upload, ChEMBL selectivity matrix and optimization with the
default settings. Jobs execute in this process against a throwaway runtime, so
the live worker and its sessions are untouched. The finished session is then
published atomically to <OPTILIB_RUNTIME>/example.

A prebuilt copy ships with the code (webapp/public/example_seed.tar.xz) and the
worker installs it on startup when the server has no example yet, so a new
server does not need this script. Run it on the server after a ChEMBL or MolPort
update so the example matches the new data; an example built here always takes
precedence over the packaged one:

    docker compose run --rm --no-deps computation python scripts/build_example_results.py

To refresh the packaged copy, build with the release databases and add
--write-seed, then commit the updated archive. --seed-only packages the example
that is already published without rebuilding it.
"""
import argparse
import os
import shutil
import sys
import time
import uuid
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT_ROOT))

# The builder drives the app through Flask's test client over plain HTTP.
os.environ['OPTILIB_ENV'] = 'development'
os.environ['SESSION_COOKIE_SECURE'] = 'false'
os.environ['TRUSTED_HOSTS'] = ''

from webapp.public.config import Policy  # noqa: E402
from webapp.public.runtime import EXAMPLE_SEED, Runtime  # noqa: E402
from webapp.public.server import create_app  # noqa: E402
from webapp.public.tasks import execute  # noqa: E402

# Deliberately different from example_targets.xlsx, which the optimizer's
# "Load Example Targets" button loads, so the example shows another use case.
EXAMPLE_TARGETS = PROJECT_ROOT / 'webapp' / 'static' / 'example_results_targets.xlsx'
DEFAULT_SETTINGS = {
    'weight_mean': 0.5, 'allowed_miss_pct': 0.10, 'mutation_multiplier': 1.0,
    'pop_size': 100, 'max_gen': 1000, 'ftol': 0.0025, 'term_period': 30, 'max_price': None,
}


def run_job(client, runtime, response, label):
    if response.status_code != 202:
        raise RuntimeError(f'{label} was refused: {response.get_json()}')
    job_id = response.get_json()['job_id']
    with runtime.connect() as db:
        db.execute("UPDATE jobs SET status='running',started=? WHERE id=?", (time.time(), job_id))
    started = time.monotonic()
    print(f'{label}…', flush=True)
    execute(runtime, runtime.job(job_id))
    job = client.get(f'/api/jobs/{job_id}').get_json()
    if job['status'] != 'complete':
        raise RuntimeError(f"{label} failed: {job.get('error')}")
    print(f'{label}: done in {time.monotonic() - started:.0f} s', flush=True)
    return job['result']


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--targets', type=Path, default=EXAMPLE_TARGETS, help='Target list (.xlsx or .csv)')
    parser.add_argument('--write-seed', action='store_true',
                        help=f'Also package the result as {EXAMPLE_SEED.relative_to(PROJECT_ROOT)}')
    parser.add_argument('--seed-only', action='store_true',
                        help='Package the already published example without rebuilding it')
    args = parser.parse_args()

    live = Policy()
    if args.seed_only:
        write_seed(live)
        return
    build_root = live.root / f'example-build-{uuid.uuid4()}'
    try:
        policy = Policy(build_root)
        app = create_app(policy)
        app.config.update(TESTING=True, WTF_CSRF_ENABLED=False)
        app.extensions['public_limiter'].enabled = False
        runtime: Runtime = app.extensions['runtime']
        client = app.test_client()
        client.get('/optimize')
        with client.session_transaction() as session:
            sid = session['sid']

        runtime.heartbeat(True)
        with args.targets.open('rb') as stream:
            upload = run_job(client, runtime, client.post('/api/upload-targets', data={
                'files[]': (stream, args.targets.name)}), 'Resolving example targets')
        if not upload['chembl_ids']:
            raise RuntimeError('No example target matched the ChEMBL database.')
        print(f"Matched {len(upload['matched'])} of {upload['total']} targets", flush=True)

        runtime.heartbeat(True)
        dataset = run_job(client, runtime, client.post('/api/build-matrix', json={
            'chembl_ids': upload['chembl_ids'], 'matched_count': len(upload['matched']),
            'selectivity_threshold': 0.5, 'remove_targets': True,
        }), 'Building the selectivity matrix')
        print(f"Matrix: {dataset['num_drugs']:,} compounds × {dataset['num_targets']:,} targets", flush=True)

        runtime.heartbeat(True)
        run_job(client, runtime, client.post('/api/run', json=DEFAULT_SETTINGS), 'Optimizing')

        published = runtime.export_example(sid, live.root)
        print(f'Published the example result to {published}')
    finally:
        shutil.rmtree(build_root, ignore_errors=True)
    if args.write_seed:
        write_seed(live)


def write_seed(policy):
    archive = Runtime(policy).pack_example(EXAMPLE_SEED)
    print(f'Packaged the example result as {archive} ({archive.stat().st_size / 1e6:.1f} MB)')


if __name__ == '__main__':
    main()
