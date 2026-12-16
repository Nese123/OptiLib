"""Reconcile database/molport.db against a full MolPort catalogue export.

The monthly feed (scripts/update_molport_db.py) only ever carries the compounds
that changed, so the database drifts from MolPort's actual catalogue: compounds
MolPort stocks go missing, prices go stale, and -- before the feed parser was
fixed -- unpriced rows carrying a fabricated identifier accumulated.

Given a full priced export (the iis_smiles-*.txt.gz files, same 20-column
layout as the monthly feed), this brings the database back in step:

  1. refresh PRICE_1MG for compounds whose catalogue price has changed
  2. insert the priced catalogue compounds the database lacks
  3. delete every remaining unpriced row

The order matters: refreshing first rescues the unpriced rows the catalogue can
price, which step 3 would otherwise delete.

Compounds the catalogue no longer lists keep their rows and prices, and MolPrice
prediction rows are left untouched.

The work happens on a copy, which replaces the database only once every
post-condition holds. Running the script twice is a no-op.
"""

import argparse
import csv
import glob
import gzip
import importlib.util
import os
import shutil
import sqlite3
import sys
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DB_PATH = ROOT / "database" / "molport.db"
CATALOGUE_DIR = ROOT / "SMILES"
CATALOGUE_GLOB = "iis_smiles-*.txt.gz"

# Price source marker used in place of a catalogue identifier. Keep in step with
# MOLPRICE_SOURCE in webapp/core/pricing.py.
MOLPRICE_SOURCE = "MolPrice"
# A real catalogue identifier, as SQL. Every identifier in the database and in
# the catalogue is this exact shape (verified), so rows failing it are the
# fabricated ones the old feed parser wrote.
WELL_FORMED = (
    "MOLPORTID GLOB 'Molport-[0-9][0-9][0-9]-[0-9][0-9][0-9]-[0-9][0-9][0-9]'"
)


def load_feed_helpers():
    """Reuse the feed parser's band mapping and identifier rules.

    scripts/ is not a package, and update_molport_db keeps its FTP work behind
    an entry-point guard, so importing it by path starts no network session.
    """
    path = ROOT / "scripts" / "update_molport_db.py"
    spec = importlib.util.spec_from_file_location("update_molport_db", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


feed = load_feed_helpers()


def catalogue_files(folder):
    paths = sorted(glob.glob(str(Path(folder) / CATALOGUE_GLOB)))
    if not paths:
        raise ValueError(
            f"No catalogue files matching {CATALOGUE_GLOB} in {folder}."
        )
    return [Path(p) for p in paths]


def load_catalogue(staging, paths, quiet=False):
    """Stream the export into a staging table keyed by catalogue identifier."""
    staging.execute("PRAGMA journal_mode=OFF")
    staging.execute("PRAGMA synchronous=OFF")
    staging.execute("PRAGMA cache_size=-200000")
    staging.execute(
        "CREATE TABLE cat (id TEXT, ik TEXT, smiles TEXT, price REAL)"
    )

    stats = {"rows": 0, "rejected": 0}
    unknown_bands = set()
    started = time.time()

    def records():
        for path in paths:
            if not quiet:
                print(f"  reading {path.name}...", flush=True)
            with gzip.open(path, "rt", encoding="utf-8", newline="") as handle:
                # Tab-separated with a header. IUPAC names contain spaces, so
                # splitting on generic whitespace misaligns every later column,
                # and SMILES use quotes and backslashes that must stay literal.
                reader = csv.reader(handle, delimiter="\t", quoting=csv.QUOTE_NONE)
                header = next(reader, None)
                if header is None:
                    raise ValueError(f"{path.name} is empty.")
                header = [name.strip().upper() for name in header]
                missing = [
                    name for name in feed.REQUIRED_COLUMNS if name not in header
                ]
                if missing:
                    raise ValueError(
                        f"{path.name} is missing required column(s): "
                        f"{', '.join(missing)}. Found: {', '.join(header)}"
                    )
                column = {
                    name: header.index(name) for name in feed.REQUIRED_COLUMNS
                }
                for row in reader:
                    if len(row) != len(header):
                        stats["rejected"] += 1
                        continue
                    molport_id = feed.normalise_molport_id(
                        row[column["MOLPORTID"]]
                    )
                    if not feed.MOLPORT_ID.match(molport_id):
                        stats["rejected"] += 1
                        continue
                    stats["rows"] += 1
                    yield (
                        molport_id,
                        row[column["INCHIKEY"]].strip() or None,
                        row[column["SMILES_CANONICAL"]].strip() or None,
                        feed.parse_price(
                            row[column["PRICERANGE_1MG"]], unknown_bands
                        ),
                    )

    staging.executemany("INSERT INTO cat VALUES (?, ?, ?, ?)", records())
    staging.commit()

    if unknown_bands:
        # Guessing at a new band would silently misprice compounds, and leaving
        # them unpriced would feed them to the delete below.
        raise ValueError(
            "Catalogue uses unrecognised price band(s): "
            f"{', '.join(sorted(unknown_bands))}. Extend PRICE_BANDS in "
            "scripts/update_molport_db.py before syncing."
        )
    if not stats["rows"]:
        raise ValueError("Catalogue holds no usable rows.")

    staging.execute("CREATE INDEX cat_id ON cat(id)")
    staging.commit()
    duplicates = staging.execute(
        "SELECT count(*) FROM (SELECT id FROM cat GROUP BY id HAVING count(*) > 1)"
    ).fetchone()[0]
    if duplicates:
        raise ValueError(
            f"Catalogue lists {duplicates} identifier(s) more than once; "
            "cannot decide which price is current."
        )
    if not quiet:
        print(
            f"  loaded {stats['rows']:,} catalogue rows in "
            f"{time.time() - started:.0f}s"
            + (f", rejected {stats['rejected']:,}" if stats["rejected"] else ""),
            flush=True,
        )
    return stats


def survey(staging):
    """Count what the sync would change, without changing anything."""
    one = lambda sql: staging.execute(sql).fetchone()[0]
    return {
        "rows": one("SELECT count(*) FROM mp.compounds"),
        "unpriced": one("SELECT count(*) FROM mp.compounds WHERE PRICE_1MG IS NULL"),
        "malformed": one(
            f"SELECT count(*) FROM mp.compounds WHERE NOT {WELL_FORMED} "
            f"AND MOLPORTID <> '{MOLPRICE_SOURCE}'"
        ),
        "molprice": one(
            f"SELECT count(*) FROM mp.compounds WHERE MOLPORTID = '{MOLPRICE_SOURCE}'"
        ),
        "stale": one(
            "SELECT count(*) FROM mp.compounds m JOIN cat c ON c.id = m.MOLPORTID "
            "WHERE c.price IS NOT NULL "
            "AND (m.PRICE_1MG IS NULL OR m.PRICE_1MG <> c.price)"
        ),
        "rescued": one(
            "SELECT count(*) FROM mp.compounds m JOIN cat c ON c.id = m.MOLPORTID "
            "WHERE m.PRICE_1MG IS NULL AND c.price IS NOT NULL"
        ),
        "missing": one(
            "SELECT count(*) FROM cat c WHERE c.price IS NOT NULL AND NOT EXISTS "
            "(SELECT 1 FROM mp.compounds m WHERE m.MOLPORTID = c.id)"
        ),
        # Priced only: an unpriced de-listed row is exactly what the prune is
        # for, so counting it here would make the "kept" check contradictory.
        "delisted": one(
            f"SELECT count(*) FROM mp.compounds m WHERE {WELL_FORMED} "
            "AND m.PRICE_1MG IS NOT NULL "
            "AND NOT EXISTS (SELECT 1 FROM cat c WHERE c.id = m.MOLPORTID)"
        ),
        "priced_molecules": one(
            "SELECT count(DISTINCT INCHIKEY) FROM mp.compounds "
            "WHERE INCHIKEY IS NOT NULL AND PRICE_1MG IS NOT NULL"
        ),
    }


def price_changes(staging, limit=12):
    return staging.execute(
        "SELECT m.PRICE_1MG, c.price, count(*) FROM mp.compounds m "
        "JOIN cat c ON c.id = m.MOLPORTID WHERE c.price IS NOT NULL "
        "AND (m.PRICE_1MG IS NULL OR m.PRICE_1MG <> c.price) "
        "GROUP BY 1, 2 ORDER BY 3 DESC LIMIT ?",
        (limit,),
    ).fetchall()


def report(before, changes, refresh_prices):
    print("\nCurrent state of the database")
    print(f"  rows                                   {before['rows']:>12,}")
    print(f"  unpriced rows                          {before['unpriced']:>12,}")
    print(f"  ... of which fabricated identifiers    {before['malformed']:>12,}")
    print(f"  MolPrice prediction rows               {before['molprice']:>12,}")
    print(f"  prices disagreeing with the catalogue  {before['stale']:>12,}")
    print(f"  catalogue compounds not in the database{before['missing']:>12,}")
    print(f"  priced compounds no longer listed     {before['delisted']:>12,}")
    print(f"  distinct molecules priced              {before['priced_molecules']:>12,}")

    print("\nWhat the sync would do")
    if refresh_prices:
        print(f"  refresh prices                         {before['stale']:>12,}")
        # Refreshing first gives a price to the unpriced rows the catalogue
        # still lists, so the prune below leaves them alone.
        deleted = before["unpriced"] - before["rescued"]
        print(f"  ... rescuing unpriced rows             {before['rescued']:>12,}")
    else:
        print("  refresh prices                              (skipped)")
        deleted = before["unpriced"]
    print(f"  insert missing priced compounds        {before['missing']:>12,}")
    print(f"  delete unpriced rows                   {deleted:>12,}")
    print(
        f"  rows afterwards                        "
        f"{before['rows'] - deleted + before['missing']:>12,}"
    )

    if refresh_prices and changes:
        print("\n  Largest price corrections (old -> new, compounds)")
        for old, new, count in changes:
            shown = "unpriced" if old is None else f"{old:g}"
            direction = "+" if old is None or new > old else "-"
            print(f"    {shown:>10} -> {new:<8g} {direction} {count:>10,}")
    print()


def apply_sync(staging, before, refresh_prices):
    """Refresh, insert, then prune -- as one transaction across both files."""
    applied = {"refreshed": 0, "inserted": 0, "deleted": 0}
    staging.execute("BEGIN IMMEDIATE")
    try:
        if refresh_prices:
            cursor = staging.execute(
                "UPDATE mp.compounds SET PRICE_1MG = "
                "(SELECT c.price FROM cat c WHERE c.id = mp.compounds.MOLPORTID) "
                "WHERE EXISTS (SELECT 1 FROM cat c WHERE c.id = mp.compounds.MOLPORTID "
                "AND c.price IS NOT NULL AND (mp.compounds.PRICE_1MG IS NULL "
                "OR mp.compounds.PRICE_1MG <> c.price))"
            )
            applied["refreshed"] = cursor.rowcount
        cursor = staging.execute(
            "INSERT INTO mp.compounds (MOLPORTID, INCHIKEY, SMILES_CANONICAL, PRICE_1MG) "
            "SELECT c.id, c.ik, c.smiles, c.price FROM cat c "
            "WHERE c.price IS NOT NULL AND NOT EXISTS "
            "(SELECT 1 FROM mp.compounds m WHERE m.MOLPORTID = c.id)"
        )
        applied["inserted"] = cursor.rowcount
        cursor = staging.execute(
            "DELETE FROM mp.compounds WHERE PRICE_1MG IS NULL"
        )
        applied["deleted"] = cursor.rowcount
        staging.execute("COMMIT")
    except Exception:
        staging.execute("ROLLBACK")
        raise
    return applied


def verify(staging, before, applied, refresh_prices):
    """Post-conditions. Any failure leaves the live database untouched."""
    after = survey(staging)
    expected_rows = before["rows"] - applied["deleted"] + applied["inserted"]
    checks = [
        ("no unpriced rows remain", after["unpriced"], 0),
        ("no fabricated identifiers remain", after["malformed"], 0),
        ("MolPrice rows untouched", after["molprice"], before["molprice"]),
        ("row count adds up", after["rows"], expected_rows),
        ("every missing compound was inserted", applied["inserted"], before["missing"]),
        (
            "compounds the catalogue no longer lists were kept",
            after["delisted"],
            before["delisted"],
        ),
    ]
    if refresh_prices:
        checks.append(("no price disagrees with the catalogue", after["stale"], 0))
        checks.append(("every stale price was refreshed", applied["refreshed"], before["stale"]))

    failures = [
        f"{name}: expected {want:,}, got {got:,}"
        for name, got, want in checks
        if got != want
    ]
    if failures:
        raise AssertionError(
            "Post-conditions failed; the database was not replaced:\n  "
            + "\n  ".join(failures)
        )
    integrity = staging.execute("PRAGMA mp.quick_check(1)").fetchone()[0]
    if integrity != "ok":
        raise AssertionError(f"Integrity check on the synced copy returned: {integrity}")
    return after


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--catalogue", type=Path, default=CATALOGUE_DIR,
                        help=f"folder holding {CATALOGUE_GLOB} (default: {CATALOGUE_DIR})")
    parser.add_argument("--database", type=Path, default=DB_PATH,
                        help=f"database to sync (default: {DB_PATH})")
    parser.add_argument("--dry-run", action="store_true",
                        help="report what would change and exit")
    parser.add_argument("--no-refresh-prices", dest="refresh_prices",
                        action="store_false",
                        help="add and prune only; leave existing prices alone")
    parser.add_argument("--no-vacuum", dest="vacuum", action="store_false",
                        help="skip reclaiming the space the prune frees")
    parser.add_argument("--no-keep-backup", dest="keep_backup",
                        action="store_false",
                        help="remove molport.db.bak once the swap succeeds")
    parser.add_argument("--quiet", action="store_true",
                        help="suppress per-file progress")
    args = parser.parse_args(argv)

    database = args.database.resolve()
    if not database.exists():
        parser.error(f"No database at {database}")
    paths = catalogue_files(args.catalogue)
    print(f"Catalogue: {len(paths)} file(s) in {args.catalogue}")
    print(f"Database : {database}")

    # The copy must land on the same filesystem as the database so the final
    # swap is an atomic rename.
    work_dir = database.parent
    staging_path = work_dir / f".molport-staging-{uuid.uuid4().hex}.db"
    copy_path = work_dir / f".molport-sync-{uuid.uuid4().hex}.db"

    staging = None
    try:
        staging = sqlite3.connect(staging_path)
        load_catalogue(staging, paths, quiet=args.quiet)

        # Survey against the live file, read-only, before touching anything.
        staging.execute(
            "ATTACH DATABASE ? AS mp", (database.as_uri() + "?mode=ro",)
        )
        before = survey(staging)
        changes = price_changes(staging) if args.refresh_prices else []
        report(before, changes, args.refresh_prices)
        staging.execute("DETACH DATABASE mp")

        if args.dry_run:
            print("Dry run: nothing was changed.")
            return 0
        if not (before["stale"] or before["missing"] or before["unpriced"]):
            print("Database is already in step with the catalogue; nothing to do.")
            return 0

        print(f"Copying the database to {copy_path.name}...", flush=True)
        shutil.copy2(database, copy_path)

        staging.execute("ATTACH DATABASE ? AS mp", (str(copy_path),))
        print("Applying...", flush=True)
        applied = apply_sync(staging, before, args.refresh_prices)
        print(
            f"  refreshed {applied['refreshed']:,}, inserted {applied['inserted']:,}, "
            f"deleted {applied['deleted']:,}",
            flush=True,
        )
        after = verify(staging, before, applied, args.refresh_prices)
        staging.execute("DETACH DATABASE mp")
        staging.close()
        staging = None

        if args.vacuum:
            print("Vacuuming...", flush=True)
            with sqlite3.connect(copy_path) as copy:
                copy.execute("VACUUM")

        backup = database.with_suffix(database.suffix + ".bak")
        print(f"Swapping in the synced database (backup: {backup.name})...")
        os.replace(database, backup)
        os.replace(copy_path, database)
        if not args.keep_backup:
            backup.unlink(missing_ok=True)

        print("\nDone.")
        print(f"  rows                      {before['rows']:>12,} -> {after['rows']:,}")
        print(f"  unpriced rows             {before['unpriced']:>12,} -> {after['unpriced']:,}")
        print(f"  fabricated identifiers    {before['malformed']:>12,} -> {after['malformed']:,}")
        print(
            f"  distinct molecules priced {before['priced_molecules']:>12,} -> "
            f"{after['priced_molecules']:,}"
        )
        return 0
    finally:
        if staging is not None:
            staging.close()
        staging_path.unlink(missing_ok=True)
        if copy_path.exists():
            # Either the sync failed or the swap never happened; the live
            # database is the untouched original either way.
            copy_path.unlink()


if __name__ == "__main__":
    sys.exit(main())
