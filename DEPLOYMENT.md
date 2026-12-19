# Deploy OptiLib on a server

This guide assumes a dedicated Ubuntu 24.04 server with sudo access and a domain
name. Docker runs the web app and computation service; Nginx handles HTTPS.
Python 3.12 and the application dependencies are installed inside the images.

Replace `optilib.example.com` with your domain and `YOUR_REPOSITORY_URL` with your
OptiLib repository URL. Run commands on the server, from the repository directory
after step 2.

## 1. Prepare the server

- Use at least 4 CPUs and 8 GB RAM.
- Allow at least 32 GiB of runtime storage **in addition to** the databases,
  Docker images, and logs. A 100 GB SSD is a starting point; check database sizes
  and allow extra space for backups and database maintenance.
- Point your domain's DNS A record to the server's public IPv4 address. If you
  publish an AAAA record, IPv6 must also reach this server.
- Allow inbound TCP ports 80 and 443 in the server and hosting-provider firewalls.
  Keep your SSH port accessible. Do not expose port 5000 publicly.

Install the host tools:

```bash
sudo apt update
sudo apt install -y git curl nginx certbot openssl nano
```

Install Docker Engine and its Compose plugin using the
[official Ubuntu instructions](https://docs.docker.com/engine/install/ubuntu/#install-using-the-apt-repository).
Then check the installation:

```bash
sudo systemctl enable --now docker nginx
sudo docker compose version
sudo docker run --rm hello-world
```

Use Compose 2.24 or newer. The commands below use `sudo docker`, so Docker group
membership is not required.

## 2. Copy the application and databases

```bash
git clone YOUR_REPOSITORY_URL OptiLib
cd OptiLib
mkdir -p database
```

Copy your prepared databases to these paths on the server:

```text
OptiLib/database/chembl_37.db
OptiLib/database/molport.db
```

These databases are not included in Git. Use consistent copies made while the
source databases are closed, or use SQLite backups. The ChEMBL database must
include OptiLib's selectivity table and scoring metadata; see the maintenance
section below if it needs rebuilding.

Check that the price prediction model is also present before building:

```bash
ls -lh database/chembl_37.db database/molport.db
ls -lh MolPrice/models/Numpy/MP_Morgan_hybrid.pkl
```

## 3. Configure the application

```bash
cp .env.example .env
chmod 600 .env
openssl rand -hex 32
nano .env
```

Paste the generated value into `SECRET_KEY` and set:

```dotenv
SECRET_KEY=PASTE_THE_GENERATED_VALUE_HERE
OPTILIB_ENV=production
SESSION_COOKIE_SECURE=true
TRUSTED_HOSTS=optilib.example.com
RUNTIME_HOST_PATH=/var/lib/optilib/runtime
OPTILIB_ACCEL_REDIRECT=true
```

Use only a hostname for `TRUSTED_HOSTS`, without `https://`, a port, or a path.
Leave the remaining limits at their defaults initially. MolPort FTP credentials
are needed only if you run the optional database updater. Keep `.env` private.

## 4. Build the images and prepare storage

```bash
sudo install -d -o 10001 -g 10001 -m 755 /var/lib/optilib/runtime
sudo chown -R 10001:10001 database
sudo chmod 755 database
sudo chmod 644 database/chembl_37.db database/molport.db
sudo docker compose build
```

The containers run as UID/GID 10001. They need read access to the source databases
and write access to runtime storage. The maintenance container also needs write
access to the database directory.

If ChEMBL needs a selectivity rebuild, run the maintenance command below now.
Then prepare the databases for read-only mounts:

```bash
sudo docker compose --profile maintenance run --rm --no-deps molport-updater \
  python scripts/prepare_readonly_databases.py
```

This builds the indexed ChEMBL target lookup, checkpoints SQLite WAL files, and
switches to DELETE journaling. Run it only while all database readers, writers,
and maintenance jobs are stopped. It does not rebuild selectivity scores.

## 5. Start the application

```bash
sudo docker compose up -d computation optilib
sudo docker compose ps
curl -i -H 'Host: optilib.example.com' http://127.0.0.1:5000/health
```

Allow a minute for startup. The health request should return `200 OK` with all
checks set to `true`. If it returns `503`, inspect the failed checks and logs:

```bash
sudo docker compose logs --tail=100 optilib computation
```

The app listens on `127.0.0.1:5000`. Complete HTTPS setup before using it in a
browser because production session cookies require HTTPS.

The interactive example result linked from the home page and the optimizer
(**View Example Results**) needs no setup step. A prebuilt copy ships with the
code (`webapp/public/example_seed.tar.xz`), and the computation worker installs it
into `<runtime>/example` when it starts on a server that has no example yet.

After a ChEMBL or MolPort update, rebuild the example on the server so it matches
the new data. The script runs a 40-kinase panel
(`webapp/static/example_results_targets.xlsx`) through the real pipeline with the
default settings and publishes the result to `<runtime>/example`. It uses its own
temporary runtime, so it does not occupy the public computation slots, but it
needs the same CPU and memory as a user job:

```bash
sudo docker compose run --rm --no-deps computation python scripts/build_example_results.py
```

An example built on the server is never replaced by the packaged copy. A packaged
example installed earlier is replaced automatically when a newer image ships a
different seed. To refresh the packaged copy itself, run the script locally with
the release databases and `--write-seed`, then commit the updated archive
(`--seed-only` packages the already published local example without rebuilding).

## 6. Obtain an HTTPS certificate

First, create a temporary HTTP site so Certbot can verify your domain:

```bash
sudo install -d -m 755 /var/www/certbot
sudo tee /etc/nginx/sites-available/optilib-acme > /dev/null <<'EOF'
server {
    listen 80;
    listen [::]:80;
    server_name optilib.example.com;
    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }
    location / {
        return 404;
    }
}
EOF
sudo ln -s /etc/nginx/sites-available/optilib-acme /etc/nginx/sites-enabled/optilib-acme
sudo nginx -t
sudo systemctl reload nginx
sudo certbot certonly --webroot -w /var/www/certbot -d optilib.example.com
```

Follow Certbot's prompts. DNS must resolve to this server and port 80 must be
reachable. This uses Certbot's
[webroot verification](https://eff-certbot.readthedocs.io/en/stable/using.html#webroot),
which also supports renewal while Nginx stays running.

## 7. Enable the production Nginx configuration

The supplied file replaces the entire Nginx configuration. These commands assume
this server hosts only OptiLib. If it hosts other sites, merge the configuration
with the existing setup instead.

```bash
sudo install -d -m 755 /var/www/optilib/static
sudo cp -a webapp/static/. /var/www/optilib/static/
sudo cp /etc/nginx/nginx.conf /etc/nginx/nginx.conf.before-optilib
sudo cp nginx/nginx.conf /etc/nginx/nginx.conf
sudo nano /etc/nginx/nginx.conf
```

In the copied configuration:

- Replace every `optilib.example.com` with your domain, including both
  certificate paths. Use the paths Certbot printed if they differ.
- If you published an AAAA record, add IPv6 listeners alongside the HTTP and
  HTTPS listeners (`listen [::]:80;` and `listen [::]:443 ssl http2;`). Add
  `default_server` to the IPv6 listener in the default HTTP server block.
- If you changed `RUNTIME_HOST_PATH`, update the internal artifact alias to
  `<RUNTIME_HOST_PATH>/sessions/`. Nginx needs read and directory traversal access.
  Keep the `internal;` directive: exports require session authorization.

Test and load it:

```bash
sudo nginx -t
sudo systemctl reload nginx
```

Only reload after the configuration test succeeds. Set up automatic certificate
renewal and reload Nginx after successful renewals:

```bash
sudo install -d /etc/letsencrypt/renewal-hooks/deploy
sudo tee /etc/letsencrypt/renewal-hooks/deploy/reload-nginx > /dev/null <<'EOF'
#!/bin/sh
nginx -t && systemctl reload nginx
EOF
sudo chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
sudo systemctl enable --now certbot.timer
sudo certbot renew --dry-run
```

## 8. Check the public website

```bash
curl -I http://optilib.example.com
curl -i https://optilib.example.com/health
```

HTTP should redirect to HTTPS, and `/health` should return `200 OK`. Open
`https://optilib.example.com` in a browser and test an upload, matrix creation,
optimization, solution selection, and both CSV and XLSX downloads. Copy the
private results link from the optimizer, open it in a private window and check that
it shows the job status and reopens the session. Open **View Example Results** and
select another Pareto point. Check from another machine that port 5000 is
inaccessible.

Monitor `/health`, Docker logs, and host disk/memory usage. Docker restarts exited
services, but an unhealthy status alone does not trigger a restart. Test your
expected job sizes on the server before opening it to public use.

## Allowing more concurrent jobs

By default the server runs two small jobs or one large job at a time, which suits
the 4 CPU / 8 GB minimum. A job is large when its matrix has more than
`SMALL_JOB_MATRIX_CELLS` cells (10 million by default), and matrix builds are
always large. Each job is single-threaded and may use at most 2 GiB (small) or
4 GiB (large) of memory before it is stopped. Uploads, selections and exports are
small jobs and use these slots too.

On a larger server, raise these settings in `.env`:

| Setting | Meaning | Default |
| --- | --- | --- |
| `MAX_CONCURRENT_JOBS` | Jobs running at once, across all users | `2` |
| `WORKER_MEMORY_GIB` | Memory shared by running jobs, in GiB (at least 4) | `4` |
| `COMPUTATION_MEM_LIMIT` | Memory limit of the computation container | `5g` |
| `COMPUTATION_CPUS` | CPU limit of the computation container | `3.0` |

Size them together:

- `WORKER_MEMORY_GIB` should be `2 × MAX_CONCURRENT_JOBS` so that every slot can
  hold a small job.
- `COMPUTATION_MEM_LIMIT` should be about 1 GiB above `WORKER_MEMORY_GIB`, for the
  supervisor.
- `COMPUTATION_CPUS` should be at least `MAX_CONCURRENT_JOBS`. Extra jobs beyond
  the CPU count do not finish sooner; they slow every running job down.
- Leave the host about 3 GB for the web container, Nginx and the operating
  system's file cache of the databases.

For example, on an 8 CPU / 16 GB server:

```dotenv
MAX_CONCURRENT_JOBS=5
WORKER_MEMORY_GIB=10
COMPUTATION_MEM_LIMIT=11g
COMPUTATION_CPUS=6.0
```

Each running job also reserves 1 GiB of runtime storage (4 GiB for exports and
matrix builds). Make sure `MAX_RUNTIME_STORAGE_BYTES` and the disk have room for
them in addition to stored results.

Apply the change by recreating both services, because both read these settings:

```bash
sudo docker compose up -d computation optilib
sudo docker compose logs computation | grep -i "computation container"
```

The second command prints a warning if the container limits are too small for the
configured jobs. No output means the sizes are consistent.

Users on the same network address, such as one office, can run small jobs side by
side but only one large job at a time.

## Updating the application

Sessions, uploads and finished results survive restarts, so private results
links keep working (sessions with data are kept for `RESULT_TTL_SECONDS`, 7 days
by default, after their last visit). Computations still running during a restart
are cancelled, so tell users before restarting. Keep a tested previous image and
matching database backup for rollback. Keep `SECRET_KEY` unchanged across
releases: changing it invalidates every results link.

From the repository directory, deploy a tested release:

```bash
git pull --ff-only
sudo docker compose build
sudo docker compose stop optilib computation
sudo cp -a webapp/static/. /var/www/optilib/static/
sudo docker compose up -d computation optilib
curl -i https://optilib.example.com/health
```

Review release-specific database or configuration changes before restarting.
Keep one web process and one computation supervisor per runtime directory.

## Database maintenance (only when needed)

Back up the source databases and stop all readers and writers before maintenance:

```bash
sudo docker compose stop optilib computation
```

For a MolPort update, set the FTP credentials in `.env`, then run:

```bash
sudo docker compose --profile maintenance run --rm --no-deps molport-updater
```

For a legacy ChEMBL selectivity table, rebuild it using the current scoring
version, `blended_boundary_average_v2`. Missing scoring metadata also requires a
rebuild; do not fix it by relabeling old scores. The following row count applies
to the existing prepared ChEMBL 37 dataset, not arbitrary ChEMBL releases:

```bash
sudo docker compose --profile maintenance run --rm --no-deps molport-updater \
  python -u scripts/build_selectivity_table.py \
  --db-path database/chembl_37.db \
  --expected-row-count 2251098 \
  --batch-size 25000
```

Allow additional disk space for staging, indexes, and the retained previous table.
The builder validates row counts and compound-target keys before replacing the
active table. It prints the retained staging file and rollback table names; keep
them until the new build is accepted. A different source dataset needs separate
preparation and validation.

After successful maintenance, prepare the databases again and restart. Preparation
also rebuilds the indexed ChEMBL target lookup for names, gene symbols, UniProt
accessions, EC numbers, and ChEMBL IDs. Run it after replacing or updating ChEMBL
so the lookup reflects the current source data. Databases without this lookup
remain supported through the original identifier query.

```bash
sudo docker compose --profile maintenance run --rm --no-deps molport-updater \
  python scripts/prepare_readonly_databases.py
sudo docker compose up -d computation optilib
curl -i https://optilib.example.com/health
sudo docker compose run --rm --no-deps computation python scripts/build_example_results.py
```

Back up source databases and private configuration regularly. Session outputs in
`/var/lib/optilib/runtime` are temporary and do not need backups; the example
result in its `example` folder is restored from the packaged copy when missing, or
can be rebuilt with the script above. Keep maintenance
logs outside that directory and configure host log rotation.

### Automatic monthly MolPort updates

`scripts/molport_monthly_update.sh` runs the MolPort steps above without
supervision: it stops `optilib` and `computation`, copies `molport.db` to
`/var/backups/optilib` (keeping the two newest copies), applies the MolPort
delta, prepares the databases, restarts, waits for `/health` and rebuilds the
example. It restarts the services even if a step fails, and then exits non-zero.
It does not rebuild images or touch ChEMBL.

Computations running at the scheduled time are cancelled, as with a manual
restart. Check beforehand that the backup directory has room for one more copy of
`molport.db`. Set the FTP credentials in `.env`, then install the systemd timer,
which runs at 03:00 on the 15th of each month:

```bash
sudo sed "s|/path/to/OptiLib|$PWD|g" systemd/optilib-molport-update.service \
  | sudo tee /etc/systemd/system/optilib-molport-update.service > /dev/null
sudo cp systemd/optilib-molport-update.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now optilib-molport-update.timer
systemctl list-timers optilib-molport-update.timer
```

To run it once now, or to read the log of the last run:

```bash
sudo systemctl start optilib-molport-update.service
journalctl -u optilib-molport-update.service -n 200
```

`systemctl status optilib-molport-update.service` shows whether the last run
failed. Add an `OnFailure=` unit if you want to be notified. MolPort publishes
changes as monthly deltas and the updater always applies the newest one, so a
month that fails or is skipped is not caught up by the next run. After one,
reconcile against a full MolPort catalogue export with
`scripts/sync_molport_catalogue.py` during a maintenance window.
