"""Full-catalogue reconciliation: price refresh, additions and pruning."""

import contextlib

import gzip
import importlib.util
import io
import sqlite3
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "sync_molport_catalogue.py"


def load_script():
    """Import the migration without running its entry point."""
    spec = importlib.util.spec_from_file_location("sync_molport_catalogue", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


sync = load_script()

# The export is the same 20-column TSV as the monthly feed. Only the four
# columns the database needs are asserted; the rest stand in for the real
# layout, IUPAC included, whose spaces must not split a record.
HEADER = [
    "SMILES", "SMILES_CANONICAL", "MOLPORTID", "STANDARD_INCHI", "INCHIKEY",
    "IUPAC", "PUBCHEM_EXT_SUBSTANCE_URL", "VERIFIED_AMOUNT_MG",
    "UNVERIFIED_AMOUNT_MG", "IS_SC", "IS_BB", "COMPOUND_STATE", "QC_METHOD",
    "BEST_LEAD_TIME", "PRICERANGE_1MG", "PRICERANGE_5MG", "PRICERANGE_50MG",
    "PRICERANGE_100MG", "PRICERANGE_250MG", "PRICERANGE_1G",
]

FABRICATED = "Molport-CC(=O)Oc1ccccc1C(O)=O"

# (identifier, InChIKey, price) as the database holds it before the sync.
DATABASE_ROWS = [
    ("Molport-000-000-001", "IK-STALE", 75.0),       # catalogue now says 175.0
    ("Molport-000-000-002", "IK-SAME", 25.0),        # already current
    ("Molport-000-000-003", "IK-RESCUE", None),      # catalogue can price it
    (FABRICATED, "IK-FABRICATED", None),             # old parser's damage
    ("Molport-000-000-004", "IK-ORPHAN", None),      # unpriced and de-listed
    ("Molport-000-000-005", "IK-DELISTED", 750.0),   # priced but de-listed
    ("MolPrice", "IK-PREDICTED", 7.5),               # prediction, no listing
    ("MolPrice", "IK-SHADOWED", 3.0),                # prediction, now listed
]

# (identifier, InChIKey, published band) in the catalogue export.
CATALOGUE_ROWS = [
    ("Molport-000-000-001", "IK-STALE", "100 - 250"),
    ("Molport-000-000-002", "IK-SAME", "< 50"),
    ("Molport-000-000-003", "IK-RESCUE", "250 - 500"),
    ("Molport-000-000-006", "IK-NEW", "500 - 1000"),
    ("Molport-000-000-007", "IK-NEW-UNPRICED", "null"),
    ("Molport-000-000-008", "IK-SHADOWED", "< 50"),
]


def catalogue_row(molport_id, inchikey, band):
    values = dict.fromkeys(HEADER, "null")
    values.update({
        "SMILES": "C1=CC=CC=C1",
        "SMILES_CANONICAL": f"smiles-of-{inchikey}",
        "MOLPORTID": molport_id,
        "INCHIKEY": inchikey,
        "PRICERANGE_1MG": band,
        "IUPAC": "4-amino-3-({[(tert-butoxy)carbonyl]amino}methyl)benzoic acid",
    })
    return [values[name] for name in HEADER]


class SyncCatalogueTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)

        self.db_dir = root / "database"
        self.db_dir.mkdir()
        self.database = self.db_dir / "molport.db"
        with contextlib.closing(sqlite3.connect(self.database)) as db:
            db.execute(
                "CREATE TABLE compounds (MOLPORTID TEXT, INCHIKEY TEXT, "
                "SMILES_CANONICAL TEXT, PRICE_1MG REAL)"
            )
            db.executemany(
                "INSERT INTO compounds VALUES (?, ?, ?, ?)",
                [(i, k, f"smiles-of-{k}", p) for i, k, p in DATABASE_ROWS],
            )
            db.commit()

        self.catalogue = root / "SMILES"
        self.catalogue.mkdir()
        self.write_catalogue(CATALOGUE_ROWS)

    def write_catalogue(self, rows, name="iis_smiles-000-000-000--000-499-999.txt.gz"):
        path = self.catalogue / name
        with gzip.open(path, "wt", encoding="utf-8", newline="") as handle:
            # Written by hand rather than through csv.writer: the real export
            # quotes nothing and escapes nothing, which is what the reader is
            # configured for.
            handle.write("\t".join(HEADER) + "\r\n")
            for molport_id, inchikey, band in rows:
                handle.write(
                    "\t".join(catalogue_row(molport_id, inchikey, band)) + "\r\n"
                )
        return path

    def run_sync(self, *extra):
        argv = ["--catalogue", str(self.catalogue), "--database", str(self.database),
                "--no-vacuum", "--quiet", *extra]
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            code = sync.main(argv)
        self.assertEqual(code, 0, buffer.getvalue())
        return buffer.getvalue()

    def rows(self):
        with contextlib.closing(sqlite3.connect(self.database)) as db:
            return {
                (i, k): (s, p) for i, k, s, p in db.execute(
                    "SELECT MOLPORTID, INCHIKEY, SMILES_CANONICAL, PRICE_1MG "
                    "FROM compounds"
                )
            }

    def test_stale_price_is_refreshed_to_the_catalogue_value(self):
        self.run_sync()
        self.assertEqual(self.rows()[("Molport-000-000-001", "IK-STALE")][1], 175.0)

    def test_current_price_is_left_alone(self):
        self.run_sync()
        self.assertEqual(self.rows()[("Molport-000-000-002", "IK-SAME")][1], 25.0)

    def test_missing_catalogue_compound_is_inserted_with_every_column(self):
        self.run_sync()
        self.assertEqual(
            self.rows()[("Molport-000-000-006", "IK-NEW")],
            ("smiles-of-IK-NEW", 750.0),
        )

    def test_unpriced_catalogue_compound_is_not_inserted(self):
        self.run_sync()
        self.assertNotIn(
            ("Molport-000-000-007", "IK-NEW-UNPRICED"), self.rows()
        )

    def test_fabricated_and_orphan_unpriced_rows_are_deleted(self):
        self.run_sync()
        rows = self.rows()
        self.assertNotIn((FABRICATED, "IK-FABRICATED"), rows)
        self.assertNotIn(("Molport-000-000-004", "IK-ORPHAN"), rows)
        with contextlib.closing(sqlite3.connect(self.database)) as db:
            unpriced = db.execute(
                "SELECT count(*) FROM compounds WHERE PRICE_1MG IS NULL"
            ).fetchone()[0]
        self.assertEqual(unpriced, 0)

    def test_unpriced_row_the_catalogue_prices_is_kept_not_deleted(self):
        # Regression on ordering: pruning before the refresh would drop this.
        self.run_sync()
        self.assertEqual(self.rows()[("Molport-000-000-003", "IK-RESCUE")][1], 375.0)

    def test_molprice_rows_survive_including_a_shadowed_one(self):
        self.run_sync()
        rows = self.rows()
        self.assertEqual(rows[("MolPrice", "IK-PREDICTED")][1], 7.5)
        self.assertEqual(rows[("MolPrice", "IK-SHADOWED")][1], 3.0)
        # ... alongside the real listing that now covers the same molecule.
        self.assertEqual(rows[("Molport-000-000-008", "IK-SHADOWED")][1], 25.0)

    def test_delisted_compound_keeps_its_row_and_price(self):
        self.run_sync()
        self.assertEqual(self.rows()[("Molport-000-000-005", "IK-DELISTED")][1], 750.0)

    def test_running_twice_changes_nothing(self):
        self.run_sync()
        first = self.rows()
        output = self.run_sync()
        self.assertEqual(self.rows(), first)
        self.assertIn("already in step", output)

    def test_dry_run_changes_nothing(self):
        before = self.rows()
        self.run_sync("--dry-run")
        self.assertEqual(self.rows(), before)

    def test_no_refresh_prices_leaves_prices_alone_but_still_adds(self):
        self.run_sync("--no-refresh-prices")
        rows = self.rows()
        self.assertEqual(rows[("Molport-000-000-001", "IK-STALE")][1], 75.0)
        self.assertIn(("Molport-000-000-006", "IK-NEW"), rows)

    def test_unknown_price_band_aborts_without_touching_the_database(self):
        before = self.rows()
        self.write_catalogue(CATALOGUE_ROWS + [
            ("Molport-000-000-009", "IK-ODD", "42 - 99"),
        ])
        with self.assertRaises(ValueError) as caught:
            with contextlib.redirect_stdout(io.StringIO()):
                sync.main(["--catalogue", str(self.catalogue),
                           "--database", str(self.database), "--quiet"])
        self.assertIn("42 - 99", str(caught.exception))
        self.assertEqual(self.rows(), before)

    def test_duplicate_catalogue_identifier_aborts(self):
        before = self.rows()
        self.write_catalogue(CATALOGUE_ROWS + [
            ("Molport-000-000-001", "IK-STALE", "< 50"),
        ])
        with self.assertRaises(ValueError) as caught:
            with contextlib.redirect_stdout(io.StringIO()):
                sync.main(["--catalogue", str(self.catalogue),
                           "--database", str(self.database), "--quiet"])
        self.assertIn("more than once", str(caught.exception))
        self.assertEqual(self.rows(), before)

    def test_missing_required_column_aborts(self):
        path = self.catalogue / "iis_smiles-000-000-000--000-499-999.txt.gz"
        with gzip.open(path, "wt", encoding="utf-8", newline="") as handle:
            handle.write("SMILES\tMOLPORTID\n")
        before = self.rows()
        with self.assertRaises(ValueError) as caught:
            with contextlib.redirect_stdout(io.StringIO()):
                sync.main(["--catalogue", str(self.catalogue),
                           "--database", str(self.database), "--quiet"])
        self.assertIn("INCHIKEY", str(caught.exception))
        self.assertEqual(self.rows(), before)

    def test_failed_post_condition_leaves_the_database_untouched(self):
        before = self.rows()
        real = sync.apply_sync

        def understate(*args, **kwargs):
            applied = real(*args, **kwargs)
            applied["inserted"] -= 1  # the row count can no longer add up
            return applied

        sync.apply_sync = understate
        self.addCleanup(setattr, sync, "apply_sync", real)
        with self.assertRaises(AssertionError) as caught:
            with contextlib.redirect_stdout(io.StringIO()):
                sync.main(["--catalogue", str(self.catalogue),
                           "--database", str(self.database), "--quiet"])
        self.assertIn("not replaced", str(caught.exception))
        self.assertEqual(self.rows(), before)

    def test_no_leftover_working_files(self):
        self.run_sync()
        leftovers = sorted(p.name for p in self.db_dir.glob(".molport-*"))
        self.assertEqual(leftovers, [])


if __name__ == "__main__":
    unittest.main()
