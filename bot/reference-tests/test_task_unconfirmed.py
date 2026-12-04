# -*- coding: utf-8 -*-
"""状態「未確認」(2026-12-04)の /todo 保存のテスト。合成データのみ。

一時ディレクトリの置き場は test_task_tags.py と同じ(SCREENING_TEST_DIR、既定 ~/.iyakusai/task-screening/test-tmp)。
"""

from __future__ import annotations

import os
import shutil
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from iyakusai_bot import task_domain as D  # noqa: E402
from iyakusai_bot import task_store as S  # noqa: E402

G, CH, USER, BOT = 9001, 9101, 9201, 9999
A = 9301

OLD_SCHEMA = S._SCHEMA.replace(S._NEW_STATUS_CHECK, S._OLD_STATUS_CHECK)
OLD_INSERT = (f"INSERT INTO tasks(guild_id, channel_id, {S._TASK_COLUMNS}) "
              "VALUES (?,?,?,?,'',?,NULL,?,'','','','',1,?,1,?,1)")


def tmpdir() -> Path:
    base = Path(os.environ.get("SCREENING_TEST_DIR", Path.home() / ".iyakusai/task-screening/test-tmp"))
    base.mkdir(mode=0o700, parents=True, exist_ok=True)
    return Path(tempfile.mkdtemp(dir=base))


class UnconfirmedMigrationTests(unittest.TestCase):
    """12/04 以前の DB(状態の制約に未確認が無い)への追加と、旧コードとの両立。"""

    def setUp(self):
        self.dir = tmpdir()
        self.dir.chmod(0o700)
        db = self.dir / S.DB_NAME
        con = sqlite3.connect(db)
        con.executescript(OLD_SCHEMA + S._SCHEMA_V2 + S._SCHEMA_PARENT + S._SCHEMA_HELPERS)
        con.execute("INSERT INTO meta(key, value) VALUES ('schema_version', '2')")
        for n, status in ((1, "todo"), (2, "done"), (3, "in_progress")):
            at = f"2026-12-01T10:0{n}:00+00:00"
            con.execute(OLD_INSERT, (G, CH, n, f"既存{n}", A, status, at, at))
            con.execute("INSERT INTO task_tags(task_id, tag) VALUES (?, 'kaijo')", (n,))
            con.execute("INSERT INTO history(task_id, guild_id, channel_id, version, action, actor_id, at, source, "
                        "operation_id, changes) VALUES (?,?,?,1,'created',1,?,'web',NULL,'[]')", (n, G, CH, at))
        con.execute("UPDATE tasks SET parent_id=1 WHERE number=3")
        con.execute("INSERT INTO task_helpers(task_id, user_id, position) VALUES (1, ?, 0)", (USER,))
        con.commit()
        con.close()
        db.chmod(0o600)
        self.db = db

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_store_without_unconfirmed_is_not_opened(self):
        with self.assertRaises(S.TaskStoreUnavailable):
            S.TaskStore.open(self.dir)

    def test_allow_once_keeps_rows_and_links(self):
        self.assertTrue(S.allow_unconfirmed_status(self.db))
        self.assertFalse(S.allow_unconfirmed_status(self.db))                         # 2 回目は何もしない
        store = S.TaskStore.open(self.dir)
        views = {v.task.number: v.task for v in store.list_tasks(D.Scope(G))}
        self.assertEqual({n: (t.title, t.status, t.tags) for n, t in views.items()},
                         {1: ("既存1", "todo", ("kaijo",)), 2: ("既存2", "done", ("kaijo",)),
                          3: ("既存3", "in_progress", ("kaijo",))})
        self.assertEqual(views[3].parent, 1)
        self.assertEqual(views[1].helpers, (USER,))
        con = sqlite3.connect(self.db)
        names = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE tbl_name='tasks' AND type='index'")}
        self.assertTrue({"tasks_by_guild_number", "tasks_by_parent"} <= names)
        self.assertIsNone(con.execute("PRAGMA foreign_key_check").fetchone())
        self.assertEqual(con.execute("PRAGMA integrity_check").fetchone(), ("ok",))
        self.assertEqual(con.execute("SELECT COUNT(*) FROM history").fetchone(), (3,))
        con.close()
        # 状態を未確認にでき、履歴が残る
        store.update(D.Actor(USER, "unc-op-0001", "web"), D.Scope(G), 1, 1, {"status": "unconfirmed"})
        self.assertEqual(store.get_task(D.Scope(G), 1).task.status, "unconfirmed")

    def test_old_code_still_writes_after_allow(self):
        S.allow_unconfirmed_status(self.db)
        con = sqlite3.connect(self.db)
        at = "2026-12-04T10:00:00+00:00"
        con.execute(OLD_INSERT, (G, CH, 4, "旧コードの作成", A, "todo", at, at))
        con.commit()
        with self.assertRaises(sqlite3.IntegrityError):                                # 知らない状態は今も入らない
            con.execute(OLD_INSERT, (G, CH, 5, "変な状態", A, "maybe", at, at))
        con.close()

    def test_refuses_without_helpers_or_schema_2(self):
        con = sqlite3.connect(self.db)
        con.execute("UPDATE meta SET value='1' WHERE key='schema_version'")
        con.commit()
        con.close()
        with self.assertRaises(S.TaskStoreUnavailable):
            S.allow_unconfirmed_status(self.db)
        con = sqlite3.connect(self.db)
        self.assertIn(S._OLD_STATUS_CHECK, con.execute("SELECT sql FROM sqlite_master WHERE name='tasks'").fetchone()[0])
        con.close()


class UnconfirmedStoreTests(unittest.TestCase):
    def setUp(self):
        self.dir = tmpdir()
        self.store = S.TaskStore.open(self.dir)
        self.scope = D.Scope(G, CH)

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_create_unconfirmed_and_order(self):
        bot = D.Actor(BOT, "scr-auto-00000001", "screening")
        made = self.store.create(bot, self.scope, title="AI の起票", tags=["kaijo"], status="unconfirmed")
        self.assertEqual(made.view.task.status, "unconfirmed")
        self.store.create(D.Actor(USER, "unc-op-0002", "web"), self.scope, title="人の起票", tags=["kaijo"])
        statuses = [v.task.status for v in self.store.list_tasks(D.Scope(G))]
        self.assertEqual(statuses, ["todo", "unconfirmed"])
        self.assertEqual([v.task.number for v in self.store.list_tasks(D.Scope(G), status="unconfirmed")], [1])
        entries, _ = self.store.history(D.Scope(G), 1)
        self.assertIn(D.FieldChange("status", None, "unconfirmed"), entries[0].changes)
        # 同じ操作 ID の再送は二重にならない
        again = self.store.create(bot, self.scope, title="AI の起票", tags=["kaijo"], status="unconfirmed")
        self.assertTrue(again.replayed)

    def test_create_status_is_limited(self):
        for bad in ("done", "in_progress", "maybe"):
            with self.assertRaises(D.TaskError):
                self.store.create(D.Actor(USER, f"unc-op-{bad}", "web"), self.scope, title="x", tags=["kaijo"], status=bad)

    def test_unconfirmed_counts_as_open(self):
        self.assertFalse(D.is_overdue("2000-01-01", "done", "2026-12-04"))
        self.assertTrue(D.is_overdue("2000-01-01", "unconfirmed", "2026-12-04"))
        self.assertEqual(D.STATUS_LABELS["unconfirmed"], "未確認")
        self.assertEqual(D.clean_status("unconfirmed"), "unconfirmed")


if __name__ == "__main__":
    unittest.main()
