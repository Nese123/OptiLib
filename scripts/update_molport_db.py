import os
import sys
import csv
import ftplib
import sqlite3
import gzip
import shutil
import tempfile
from pathlib import Path

import re

FTP_HOST = "ftp.molport.com"
DB_PATH = Path(__file__).resolve().parent.parent / "database" / "molport.db"

# MolPort publishes price bands rather than exact prices. The database stores
# the midpoint of each band, and these six values are the only real prices it
# holds, so the mapping must stay in step with the published band vocabulary.
PRICE_BANDS = {
    "< 50": 25.0,
    "50 - 100": 75.0,
    "100 - 250": 175.0,
    "250 - 500": 375.0,
    "500 - 1000": 750.0,
    "> 1000": 1500.0,
}
# Columns read out of lmiis_added_smiles.txt.gz, located by header name.
REQUIRED_COLUMNS = ("MOLPORTID", "INCHIKEY", "SMILES_CANONICAL", "PRICERANGE_1MG")
# Catalogue IDs look like Molport-000-000-274. Anything else is rejected rather
# than stored: fabricated identifiers cannot be matched by a later removal.
MOLPORT_ID = re.compile(r"^Molport-\d{3}(?:-\d{3})+$")
# Price source marker used in place of a catalogue identifier. Keep in step with
# MOLPRICE_SOURCE in webapp/core/pricing.py.
MOLPRICE_SOURCE = "MolPrice"
# Every MolPrice row carries that one marker instead of its own identifier, so a
# plain UNIQUE constraint is impossible; a partial index exempts them while still
# making a duplicate catalogue identifier an error. ON CONFLICT can target a
# partial index only by repeating its predicate exactly, so both the index and
# the upsert below are built from this one string.
UNIQUE_INDEX_NAME = "idx_molportid_listed"
LISTED_ONLY = f"MOLPORTID != '{MOLPRICE_SOURCE}'"
UNIQUE_INDEX_SQL = (
    f"CREATE UNIQUE INDEX {UNIQUE_INDEX_NAME} ON compounds(MOLPORTID) "
    f"WHERE {LISTED_ONLY}"
)
# A feed row either adds a compound or refreshes the one already on record. A
# band the feed omits leaves any price already stored untouched.
UPSERT_SQL = f"""
    INSERT INTO compounds (MOLPORTID, INCHIKEY, SMILES_CANONICAL, PRICE_1MG)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(MOLPORTID) WHERE {LISTED_ONLY}
    DO UPDATE SET INCHIKEY = excluded.INCHIKEY,
                  SMILES_CANONICAL = excluded.SMILES_CANONICAL,
                  PRICE_1MG = COALESCE(excluded.PRICE_1MG, PRICE_1MG)
"""


def normalise_molport_id(molport_id):
    """Return the 'Molport-000-000-274' spelling the database is keyed by."""
    molport_id = molport_id.strip()
    if molport_id[:1].isdigit():
        return f"Molport-{molport_id}"
    if molport_id.lower().startswith("molport-"):
        return "Molport-" + molport_id[len("molport-"):]
    return molport_id


def connect_for_update(db_path):
    """Open the database for writing without changing how readers reach it.

    The served copies are mounted read-only (see docker-compose.yml), and a
    read-only connection to a WAL database has to create its -shm sidecar, so
    it fails with "attempt to write a readonly database". journal_mode is
    persistent, so switching to WAL here would break every price lookup in the
    app containers from the next monthly run onwards;
    scripts/prepare_readonly_databases.py sets DELETE for the same reason.
    """
    conn = sqlite3.connect(str(db_path), timeout=120.0)
    conn.execute("PRAGMA journal_mode=DELETE;")
    conn.execute("PRAGMA busy_timeout = 60000;")
    return conn


def ensure_unique_index(db_conn):
    """Create the constraint the upsert targets, if it is not there yet.

    Without it a duplicate catalogue identifier is silently storable -- which is
    how 'INSERT OR IGNORE' came to ignore nothing -- and ON CONFLICT has no
    constraint to name, so process_additions could not even be prepared.
    """
    present = db_conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?",
        (UNIQUE_INDEX_NAME,),
    ).fetchone()
    if present:
        return False

    duplicates = db_conn.execute(
        f"SELECT count(*) FROM (SELECT MOLPORTID FROM compounds WHERE {LISTED_ONLY} "
        "GROUP BY MOLPORTID HAVING count(*) > 1)"
    ).fetchone()[0]
    if duplicates:
        # Creating the index would fail anyway; say why, rather than letting
        # SQLite report a bare constraint violation.
        raise ValueError(
            f"Cannot create {UNIQUE_INDEX_NAME}: {duplicates} catalogue "
            "identifier(s) appear on more than one row. Remove the duplicates "
            "first (scripts/sync_molport_catalogue.py reconciles the table "
            "against a full catalogue export)."
        )
    print(f"Creating {UNIQUE_INDEX_NAME} to keep catalogue identifiers unique...")
    db_conn.execute(UNIQUE_INDEX_SQL)
    return True


def parse_price(band, unknown_bands):
    """Map a published price band to the midpoint the database stores."""
    text = " ".join(band.split())
    if text.lower() in ("", "null", "n/a"):
        return None
    if text not in PRICE_BANDS:
        # A new band must not be guessed at: leave the compound unpriced and
        # report it, so the mapping above can be extended deliberately.
        unknown_bands.add(text)
        return None
    return PRICE_BANDS[text]

def get_ftp_connection():
    env_path = Path(__file__).resolve().parent.parent / ".env"
    if env_path.exists():
        with open(env_path, "r") as f:
            for line in f:
                if line.strip() and not line.startswith('#'):
                    key, val = line.strip().split('=', 1)
                    os.environ.setdefault(key.strip(), val.strip().strip("'\""))

    user = os.environ.get("MOLPORT_FTP_USER")
    passwd = os.environ.get("MOLPORT_FTP_PASS")
    ftp_host = os.environ.get("MOLPORT_FTP_HOST", "ftp.molport.com")
    ftp_port_str = os.environ.get("MOLPORT_FTP_PORT", "21")
    
    try:
        ftp_port = int(ftp_port_str)
    except ValueError:
        print(f"Error: MOLPORT_FTP_PORT must be an integer, got '{ftp_port_str}'", file=sys.stderr)
        sys.exit(1)
        
    if not user or not passwd:
        print("Error: MOLPORT_FTP_USER and MOLPORT_FTP_PASS environment variables are required.", file=sys.stderr)
        print("Please export them or add them to a .env file in the root directory before running the script:", file=sys.stderr)
        print("MOLPORT_FTP_USER='your_username'", file=sys.stderr)
        print("MOLPORT_FTP_PASS='your_password'", file=sys.stderr)
        print("MOLPORT_FTP_HOST='your_ftp_host' # optional, defaults to ftp.molport.com", file=sys.stderr)
        print("MOLPORT_FTP_PORT='21' # optional, defaults to 21", file=sys.stderr)
        sys.exit(1)
    
    print(f"Connecting to {ftp_host}:{ftp_port} (timeout=30s)...")
    try:
        ftp = ftplib.FTP()
        ftp.connect(ftp_host, ftp_port, timeout=30)
        ftp.login(user=user, passwd=passwd)
        ftp.set_pasv(True) # explicitly enable passive mode
        return ftp
    except ftplib.all_errors as e:
        print(f"FTP connection failed: {e}", file=sys.stderr)
        sys.exit(1)

def get_latest_ftp_dir(ftp):
    base_dir = "/FTP_PROFESSIONAL"
    try:
        ftp.cwd(base_dir)
    except ftplib.error_perm:
        print(f"Error: Could not change directory to {base_dir}")
        sys.exit(1)
    
    names = ftp.nlst()
    month_dirs = [n for n in names if re.match(r"^\d{4}-\d{2}$", n)]
    if not month_dirs:
        print(f"Error: No YYYY-MM directories found in {base_dir}")
        sys.exit(1)
    
    latest_month = sorted(month_dirs)[-1]
    full_dir = f"{base_dir}/{latest_month}/All Stock Compounds/Changed Since Previous Update"
    print(f"Identified latest update directory: {full_dir}")
    return full_dir

def download_file(ftp, filename, dest_dir, target_dir):
    try:
        ftp.cwd(target_dir)
    except ftplib.error_perm:
        print(f"Warning: Could not change directory to {target_dir}. Trying in current directory.")

    dest_path = Path(dest_dir) / filename
    print(f"Downloading {filename}...")
    try:
        with open(dest_path, 'wb') as fp:
            ftp.retrbinary(f"RETR {filename}", fp.write)
        return dest_path
    except ftplib.error_perm as e:
        print(f"Error downloading {filename}: {e}", file=sys.stderr)
        if dest_path.exists():
            dest_path.unlink()
        return None

def process_removals(db_conn, removed_file_gz):
    print(f"Processing removals from {removed_file_gz.name}...")
    ids_to_remove = []
    with gzip.open(removed_file_gz, 'rt', encoding='utf-8') as f:
        for line in f:
            molport_id = line.strip()
            if molport_id:
                # Format to match existing DB entries like "Molport-000-000-274"
                if molport_id[0].isdigit():
                    molport_id = f"Molport-{molport_id}"
                if molport_id.startswith("MolPort-"):
                    molport_id = "Molport-" + molport_id[8:]
                ids_to_remove.append((molport_id,))
    
    if ids_to_remove:
        cursor = db_conn.cursor()
        cursor.executemany("DELETE FROM compounds WHERE MOLPORTID = ?", ids_to_remove)
        print(f"Removed {cursor.rowcount} compounds from database (out of {len(ids_to_remove)} in file).")

def iter_feed_rows(added_file_gz, unknown_bands, counters):
    """Yield (identifier, InChIKey, SMILES, price) from an additions feed.

    The feed is a tab-separated table with a header. IUPAC names contain
    spaces, so splitting on generic whitespace misaligns every later column;
    SMILES use quotes and backslashes freely, so the reader must not interpret
    them either. Columns are located by name, never by position.
    """
    with gzip.open(added_file_gz, 'rt', encoding='utf-8', newline='') as f:
        reader = csv.reader(f, delimiter='\t', quoting=csv.QUOTE_NONE)
        header = next(reader, None)
        if header is None:
            print(f"{added_file_gz.name} is empty.")
            return
        header = [name.strip().upper() for name in header]
        missing = [name for name in REQUIRED_COLUMNS if name not in header]
        if missing:
            raise ValueError(
                f"Additions file is missing required column(s): {', '.join(missing)}. "
                f"Found: {', '.join(header)}"
            )
        column = {name: header.index(name) for name in REQUIRED_COLUMNS}

        for row in reader:
            if len(row) != len(header):
                counters["rejected"] += 1
                continue
            molport_id = normalise_molport_id(row[column["MOLPORTID"]])
            if not MOLPORT_ID.match(molport_id):
                counters["rejected"] += 1
                continue
            yield (
                molport_id,
                row[column["INCHIKEY"]].strip() or None,
                row[column["SMILES_CANONICAL"]].strip() or None,
                parse_price(row[column["PRICERANGE_1MG"]], unknown_bands),
            )


def report_feed_warnings(unknown_bands, counters):
    if unknown_bands:
        print(f"Warning: left unpriced, unrecognised price band(s): "
              f"{', '.join(sorted(unknown_bands))}", file=sys.stderr)
    if counters["rejected"]:
        print(f"Warning: rejected {counters['rejected']} row(s) with a malformed "
              f"catalogue ID or column count.", file=sys.stderr)


def process_additions(db_conn, added_file_gz):
    print(f"Processing additions from {added_file_gz.name}...")
    # The upsert below names this constraint, so guarantee it here rather than
    # leaving every caller to remember: without it the statement cannot even be
    # prepared. Creating it joins the caller's transaction, so a later failure
    # rolls it back along with everything else.
    ensure_unique_index(db_conn)
    cursor = db_conn.cursor()

    # The upsert reports the same row count whether it added or refreshed a
    # compound, so the split is taken from how far the table grew.
    rows_before = cursor.execute("SELECT count(*) FROM compounds").fetchone()[0]
    processed = 0
    unknown_bands, counters = set(), {"rejected": 0}
    for record in iter_feed_rows(added_file_gz, unknown_bands, counters):
        cursor.execute(UPSERT_SQL, record)
        processed += 1
        if processed % 10000 == 0:
            print(f"Processed {processed} added compounds...")

    report_feed_warnings(unknown_bands, counters)
    rows_after = cursor.execute("SELECT count(*) FROM compounds").fetchone()[0]
    inserted = rows_after - rows_before
    print(f"Total processed {processed} additions "
          f"({inserted} inserted, {processed - inserted} updated).")


def insert_missing_additions(db_conn, added_file_gz):
    """Add only the priced compounds the database does not already list.

    For backfilling from an older feed: a compound already on record keeps the
    price it has, so a historical delta can never overwrite a newer one. Pass
    several feeds newest first, so the newest price wins for a compound that
    appears in more than one.

    Unpriced rows are skipped outright -- the point is real price data, and an
    unpriced row would only be pruned again later.
    """
    print(f"Backfilling missing compounds from {added_file_gz.name}...")
    ensure_unique_index(db_conn)
    cursor = db_conn.cursor()

    inserted = skipped = unpriced = 0
    unknown_bands, counters = set(), {"rejected": 0}
    for molport_id, inchikey, smiles, price in iter_feed_rows(
            added_file_gz, unknown_bands, counters):
        if price is None:
            unpriced += 1
            continue
        cursor.execute(
            "INSERT INTO compounds (MOLPORTID, INCHIKEY, SMILES_CANONICAL, PRICE_1MG) "
            "SELECT ?, ?, ?, ? WHERE NOT EXISTS "
            "(SELECT 1 FROM compounds WHERE MOLPORTID = ?)",
            (molport_id, inchikey, smiles, price, molport_id),
        )
        if cursor.rowcount:
            inserted += 1
        else:
            skipped += 1
        if (inserted + skipped) % 20000 == 0:
            print(f"Examined {inserted + skipped} compounds...")

    report_feed_warnings(unknown_bands, counters)
    print(f"Backfill added {inserted} compound(s); {skipped} already on record"
          + (f"; {unpriced} unpriced in the feed" if unpriced else "") + ".")
    return {"inserted": inserted, "skipped": skipped, "unpriced": unpriced}


def main():
    if not DB_PATH.exists():
        print(f"Error: Database not found at {DB_PATH}", file=sys.stderr)
        sys.exit(1)
        
    temp_dir = tempfile.mkdtemp(prefix="molport_update_")
    try:
        ftp = get_ftp_connection()
        target_dir = get_latest_ftp_dir(ftp)
        
        removed_file = download_file(ftp, "lmiis_removed.txt.gz", temp_dir, target_dir)
        added_file = download_file(ftp, "lmiis_added_smiles.txt.gz", temp_dir, target_dir)
        
        ftp.quit()
        print("FTP connection closed.")
        
        print(f"Connecting to database {DB_PATH}...")
        conn = connect_for_update(DB_PATH)

        try:
            if removed_file and removed_file.exists():
                process_removals(conn, removed_file)
            else:
                print("No removals file to process.")
            
            if added_file and added_file.exists():
                process_additions(conn, added_file)
            else:
                print("No additions file to process.")
                
            print("Committing changes to database...")
            conn.commit()
            print("Database updated successfully.")
        except Exception as e:
            conn.rollback()
            print(f"Error during database update, transaction rolled back: {e}", file=sys.stderr)
            sys.exit(1)
        finally:
            conn.close()
            
    finally:
        shutil.rmtree(temp_dir)
        print("Cleaned up temporary files.")

if __name__ == "__main__":
    main()
