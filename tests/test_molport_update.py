"""Monthly MolPort feed ingestion: column mapping, price bands and idempotency."""

import gzip
import importlib.util
import sqlite3
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "update_molport_db.py"


def load_script():
    """Import the maintenance script without running its FTP entry point."""
    spec = importlib.util.spec_from_file_location("update_molport_db", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


update_molport_db = load_script()

# The published feed is a 20-column TSV. Only the four columns the database
# needs are asserted here; the rest stand in for the real layout, including the
# IUPAC name, whose spaces previously misaligned whitespace-split parsing.
HEADER = [
    "SMILES", "SMILES_CANONICAL", "MOLPORTID", "STANDARD_INCHI", "INCHIKEY",
    "IUPAC", "PUBCHEM_EXT_SUBSTANCE_URL", "VERIFIED_AMOUNT_MG",
    "UNVERIFIED_AMOUNT_MG", "IS_SC", "IS_BB", "COMPOUND_STATE", "QC_METHOD",
    "BEST_LEAD_TIME", "PRICERANGE_1MG", "PRICERANGE_5MG", "PRICERANGE_50MG",
    "PRICERANGE_100MG", "PRICERANGE_250MG", "PRICERANGE_1G",
]


def row(molport_id, inchikey, canonical, band, kekule="C1=CC=CC=C1"):
    values = dict.fromkeys(HEADER, "null")
    values.update({
        "SMILES": kekule, "SMILES_CANONICAL": canonical, "MOLPORTID": molport_id,
        "INCHIKEY": inchikey, "PRICERANGE_1MG": band,
        # A real IUPAC name contains spaces and must not split the record.
        "IUPAC": "4-amino-3-({[(tert-butoxy)carbonyl]amino}methyl)benzoic acid",
    })
    return [values[name] for name in HEADER]


class FeedFixture:
    """A temporary database and a writer for synthetic feed files."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.connection = sqlite3.connect(self.root / "molport.db")
        self.addCleanup(self.connection.close)
        self.connection.execute(
            "CREATE TABLE compounds (MOLPORTID TEXT, INCHIKEY TEXT,"
            " SMILES_CANONICAL TEXT, PRICE_1MG REAL)")
        self.connection.commit()

    def feed(self, rows, *, header=HEADER, name="lmiis_added_smiles.txt.gz"):
        path = self.root / name
        with gzip.open(path, "wt", newline="") as stream:
            stream.write("\t".join(header) + "\n")
            for item in rows:
                stream.write("\t".join(item) + "\n")
        return path

    def stored(self):
        return {
            molport_id: (inchikey, canonical, price)
            for molport_id, inchikey, canonical, price in self.connection.execute(
                "SELECT MOLPORTID, INCHIKEY, SMILES_CANONICAL, PRICE_1MG FROM compounds")
        }


class MolportFeedTests(FeedFixture, unittest.TestCase):

    def test_identifiers_and_prices_come_from_their_named_columns(self):
        """The catalogue ID is read, never inferred from the shorter SMILES."""
        update_molport_db.process_additions(self.connection, self.feed([
            row("Molport-000-000-888", "AFUINDSZAZZUIP-UHFFFAOYSA-N", "c1ccccc1", "250 - 500"),
            row("MolPort-000-002-112", "NKTRJOFXPSASPC-VIFPVBQESA-N", "CCO", "< 50"),
            row("000-005-814", "KEROTHRUZYBWCY-UHFFFAOYSA-N", "CCC", "> 1000"),
        ]))
        self.connection.commit()
        self.assertEqual(self.stored(), {
            # Spellings are normalised to the form the database is keyed by.
            "Molport-000-000-888": ("AFUINDSZAZZUIP-UHFFFAOYSA-N", "c1ccccc1", 375.0),
            "Molport-000-002-112": ("NKTRJOFXPSASPC-VIFPVBQESA-N", "CCO", 25.0),
            "Molport-000-005-814": ("KEROTHRUZYBWCY-UHFFFAOYSA-N", "CCC", 1500.0),
        })

    def test_every_published_band_maps_to_the_price_the_database_stores(self):
        bands = ["< 50", "50 - 100", "100 - 250", "250 - 500", "500 - 1000", "> 1000", "null"]
        update_molport_db.process_additions(self.connection, self.feed([
            row(f"Molport-000-000-{index:03d}", f"KEY{index}", "CCO", band)
            for index, band in enumerate(bands)
        ]))
        self.connection.commit()
        self.assertEqual(
            [price for _, _, price in self.stored().values()],
            [25.0, 75.0, 175.0, 375.0, 750.0, 1500.0, None])

    def test_rerunning_a_feed_refreshes_rows_instead_of_duplicating_them(self):
        feed = self.feed([row("Molport-000-000-888", "KEY", "CCO", "50 - 100")])
        update_molport_db.process_additions(self.connection, feed)
        update_molport_db.process_additions(self.connection, feed)
        self.connection.commit()
        self.assertEqual(
            self.connection.execute("SELECT count(*) FROM compounds").fetchone()[0], 1)
        # A later feed revises the price already on record.
        update_molport_db.process_additions(self.connection, self.feed(
            [row("Molport-000-000-888", "KEY", "CCO", "> 1000")], name="second.txt.gz"))
        self.connection.commit()
        self.assertEqual(self.stored()["Molport-000-000-888"][2], 1500.0)

    def test_a_band_the_feed_omits_keeps_the_price_already_on_record(self):
        self.connection.execute(
            "INSERT INTO compounds VALUES ('Molport-000-000-888','OLD','OLD',75.0)")
        update_molport_db.process_additions(self.connection, self.feed([
            row("Molport-000-000-888", "NEW-KEY", "CCO", "null")]))
        self.connection.commit()
        self.assertEqual(self.stored()["Molport-000-000-888"], ("NEW-KEY", "CCO", 75.0))

    def test_unknown_bands_and_malformed_identifiers_are_never_stored(self):
        update_molport_db.process_additions(self.connection, self.feed([
            row("Molport-000-000-888", "KEY1", "CCO", "2000 - 5000"),
            row("c1ccccc1", "KEY2", "CCO", "50 - 100"),
            row("null", "KEY3", "CCO", "50 - 100"),
        ]))
        self.connection.commit()
        stored = self.stored()
        # An unrecognised band leaves the compound unpriced rather than guessed.
        self.assertEqual(stored["Molport-000-000-888"], ("KEY1", "CCO", None))
        # A SMILES can no longer be fabricated into a catalogue ID.
        self.assertEqual(set(stored), {"Molport-000-000-888"})

    def test_a_feed_missing_a_required_column_is_refused(self):
        header = [name for name in HEADER if name != "PRICERANGE_1MG"]
        path = self.root / "short.txt.gz"
        with gzip.open(path, "wt", newline="") as stream:
            stream.write("\t".join(header) + "\n")
        with self.assertRaisesRegex(ValueError, "PRICERANGE_1MG"):
            update_molport_db.process_additions(self.connection, path)

    def test_removals_delete_the_identifiers_additions_store(self):
        update_molport_db.process_additions(self.connection, self.feed([
            row("Molport-000-000-888", "KEY1", "CCO", "50 - 100"),
            row("Molport-000-002-112", "KEY2", "CCC", "50 - 100"),
        ]))
        path = self.root / "lmiis_removed.txt.gz"
        with gzip.open(path, "wt") as stream:
            # Both published spellings resolve to the stored form.
            stream.write("000-000-888\nMolPort-000-002-112\n")
        update_molport_db.process_removals(self.connection, path)
        self.connection.commit()
        self.assertEqual(self.stored(), {})


if __name__ == "__main__":
    unittest.main()


class UniqueIndexTests(FeedFixture, unittest.TestCase):
    """The partial unique index the upsert in process_additions targets."""

    def index_sql(self):
        row = self.connection.execute(
            "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
            (update_molport_db.UNIQUE_INDEX_NAME,),
        ).fetchone()
        return row[0] if row else None

    def test_additions_create_the_index_when_it_is_missing(self):
        self.assertIsNone(self.index_sql())
        update_molport_db.process_additions(self.connection, self.feed([
            row("Molport-000-000-001", "AFUINDSZAZZUIP-UHFFFAOYSA-N", "c1ccccc1", "< 50"),
        ]))
        self.connection.commit()
        self.assertIn("UNIQUE", self.index_sql().upper())

    def test_ensuring_the_index_twice_is_a_no_op(self):
        self.assertTrue(update_molport_db.ensure_unique_index(self.connection))
        self.assertFalse(update_molport_db.ensure_unique_index(self.connection))

    def test_a_duplicate_catalogue_identifier_is_rejected(self):
        update_molport_db.ensure_unique_index(self.connection)
        self.connection.execute(
            "INSERT INTO compounds VALUES ('Molport-000-000-001', 'IK-A', 'c1ccccc1', 25.0)")
        with self.assertRaises(sqlite3.IntegrityError):
            self.connection.execute(
                "INSERT INTO compounds VALUES ('Molport-000-000-001', 'IK-A', 'c1ccccc1', 25.0)")

    def test_molprice_rows_are_exempt_from_the_constraint(self):
        update_molport_db.ensure_unique_index(self.connection)
        self.connection.executemany(
            "INSERT INTO compounds VALUES ('MolPrice', ?, ?, ?)",
            [("IK-B", "CCO", 7.5), ("IK-C", "CCC", 3.0), ("IK-D", "CCCC", 1.25)],
        )
        self.connection.commit()
        self.assertEqual(self.connection.execute(
            "SELECT count(*) FROM compounds WHERE MOLPORTID = 'MolPrice'"
        ).fetchone()[0], 3)

    def test_existing_duplicates_abort_with_an_explanation(self):
        self.connection.executemany(
            "INSERT INTO compounds VALUES ('Molport-000-000-001', ?, ?, ?)",
            [("IK-A", "c1ccccc1", 25.0), ("IK-A", "c1ccccc1", 75.0)],
        )
        self.connection.commit()
        with self.assertRaises(ValueError) as caught:
            update_molport_db.ensure_unique_index(self.connection)
        self.assertIn("more than one row", str(caught.exception))
        self.assertIsNone(self.index_sql())

    def test_upsert_refreshes_a_compound_without_duplicating_it(self):
        update_molport_db.process_additions(self.connection, self.feed([
            row("Molport-000-000-001", "IK-OLD", "c1ccccc1", "< 50"),
        ]))
        update_molport_db.process_additions(self.connection, self.feed([
            row("Molport-000-000-001", "IK-NEW", "CCO", "250 - 500"),
        ]))
        self.connection.commit()
        self.assertEqual(self.stored(), {
            "Molport-000-000-001": ("IK-NEW", "CCO", 375.0),
        })

    def test_upsert_keeps_a_stored_price_when_the_feed_sends_null(self):
        update_molport_db.process_additions(self.connection, self.feed([
            row("Molport-000-000-001", "IK-A", "c1ccccc1", "250 - 500"),
        ]))
        update_molport_db.process_additions(self.connection, self.feed([
            row("Molport-000-000-001", "IK-A", "c1ccccc1", "null"),
        ]))
        self.connection.commit()
        self.assertEqual(self.stored()["Molport-000-000-001"][2], 375.0)

    def test_the_index_predicate_and_the_upsert_predicate_match(self):
        # ON CONFLICT can target a partial index only if its WHERE clause is
        # repeated exactly, so both must come from the same string.
        self.assertIn(update_molport_db.LISTED_ONLY, update_molport_db.UNIQUE_INDEX_SQL)
        self.assertIn(update_molport_db.LISTED_ONLY, update_molport_db.UPSERT_SQL)


class ConnectionTests(unittest.TestCase):
    """The updater must not change how the read-only readers reach the file."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / "molport.db"

    def test_the_updater_never_leaves_the_database_in_wal_mode(self):
        # The served copies are mounted read-only, and a read-only connection
        # to a WAL database cannot create its -shm sidecar.
        seeded = sqlite3.connect(self.path)
        seeded.execute("PRAGMA journal_mode=WAL")
        seeded.execute("CREATE TABLE compounds (MOLPORTID TEXT, PRICE_1MG REAL)")
        seeded.commit()
        seeded.close()

        connection = update_molport_db.connect_for_update(self.path)
        self.addCleanup(connection.close)
        self.assertEqual(
            connection.execute("PRAGMA journal_mode").fetchone()[0], "delete")

    def test_a_busy_timeout_is_set(self):
        sqlite3.connect(self.path).close()
        connection = update_molport_db.connect_for_update(self.path)
        self.addCleanup(connection.close)
        self.assertGreater(
            connection.execute("PRAGMA busy_timeout").fetchone()[0], 0)


class BackfillTests(FeedFixture, unittest.TestCase):
    """insert_missing_additions: add what is absent, never overwrite."""

    def test_a_compound_already_on_record_keeps_its_newer_price(self):
        update_molport_db.process_additions(self.connection, self.feed([
            row("Molport-000-000-001", "IK-A", "c1ccccc1", "250 - 500"),
        ]))
        result = update_molport_db.insert_missing_additions(self.connection, self.feed([
            row("Molport-000-000-001", "IK-A", "c1ccccc1", "< 50"),
        ], name="older.txt.gz"))
        self.connection.commit()
        self.assertEqual(self.stored()["Molport-000-000-001"][2], 375.0)
        self.assertEqual((result["inserted"], result["skipped"]), (0, 1))

    def test_a_compound_not_on_record_is_added_with_its_price(self):
        result = update_molport_db.insert_missing_additions(self.connection, self.feed([
            row("Molport-000-000-002", "IK-B", "CCO", "100 - 250"),
        ]))
        self.connection.commit()
        self.assertEqual(self.stored(), {"Molport-000-000-002": ("IK-B", "CCO", 175.0)})
        self.assertEqual(result["inserted"], 1)

    def test_an_unpriced_feed_row_is_never_added(self):
        result = update_molport_db.insert_missing_additions(self.connection, self.feed([
            row("Molport-000-000-003", "IK-C", "CCC", "null"),
        ]))
        self.connection.commit()
        self.assertEqual(self.stored(), {})
        self.assertEqual(result["unpriced"], 1)

    def test_newest_feed_wins_when_passed_first(self):
        # Several deltas are passed newest first, so the newest price lands and
        # the older one finds the compound already on record.
        newer = self.feed([row("Molport-000-000-004", "IK-D", "CCCC", "500 - 1000")],
                          name="newer.txt.gz")
        older = self.feed([row("Molport-000-000-004", "IK-D", "CCCC", "< 50")],
                          name="older.txt.gz")
        update_molport_db.insert_missing_additions(self.connection, newer)
        update_molport_db.insert_missing_additions(self.connection, older)
        self.connection.commit()
        self.assertEqual(self.stored()["Molport-000-000-004"][2], 750.0)

    def test_molprice_rows_are_not_mistaken_for_a_listing(self):
        self.connection.execute(
            "INSERT INTO compounds VALUES ('MolPrice', 'IK-E', 'CCCCC', 2.5)")
        self.connection.commit()
        update_molport_db.insert_missing_additions(self.connection, self.feed([
            row("Molport-000-000-005", "IK-E", "CCCCC", "< 50"),
        ]))
        self.connection.commit()
        stored = self.stored()
        # The prediction stays; the real listing is added alongside it, and
        # pricing precedence prefers the listing.
        self.assertEqual(stored["MolPrice"][2], 2.5)
        self.assertEqual(stored["Molport-000-000-005"][2], 25.0)

    def test_rerunning_a_backfill_adds_nothing_further(self):
        feed_path = self.feed([row("Molport-000-000-006", "IK-F", "CCCCCC", "> 1000")])
        update_molport_db.insert_missing_additions(self.connection, feed_path)
        second = update_molport_db.insert_missing_additions(self.connection, feed_path)
        self.connection.commit()
        self.assertEqual((second["inserted"], second["skipped"]), (0, 1))
        self.assertEqual(len(self.stored()), 1)
