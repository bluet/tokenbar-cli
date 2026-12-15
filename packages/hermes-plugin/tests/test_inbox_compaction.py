"""Inbox compaction (receive-core store.ts compact(), mirrored in receive.py InboxStore.compact).

Pins: a large log of handled messages shrinks while every unread / un-notified / declined message, its markers, every
unacked gap, the latest gap, store.ts sender and screened lines and the newest handled ids (the dedup window) survive; a
second instance holding the old byte offset reloads after the swap without losing what is appended next; a log
truncated in place, or rewritten in place with the same size, is reloaded from byte 0; every mutation holds the write
lock (an append during a compaction waits, and is never lost); a live lock holder (another pid or this pid) is never
robbed and a dead one's lock is taken over by an atomic rename that never removes a concurrent winner's lock; markers of
dropped or unknown ids are pruned; gaps and messages keep disk order; a gap_acked before its gap still acks it; a
corrupt log is refused and left byte for byte; a crash before the rename leaves the old log and no temp file; the file
stays 0600, a symlinked log is refused, and no .tmp / .lock / .reap file is left; a clean store is left as it was and a
forced rewrite is a fixed point; auto compaction runs only after a clean refresh, ``auto_compact={}`` turns it on; a
store.ts quarantine decision keeps a message out of unread() and unnotified(); a lone surrogate compacts cleanly; the
TOKENBAR_INBOX_* settings are on by default and fail safe to the defaults.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time

import pytest

from tbtest import receive_mod as rc

import hermes_plugins.tokenbar_test.settings as settings_mod  # noqa: E402

DEAD_PID = 2 ** 30

PEER = "bold-eagle-7@tokenbar.me"
OLD = "2026-10-01T00:00:00+00:00"
MUST_KEEP = ["m_unread", "m_unnotified", "m_declined", "m_new"]


def msg(id: str, **kw) -> dict:
    return {"id": id, "from": PEER, "body": f"body of {id} " + "x" * 200, "format": "text",
            "posted_at": OLD, "source": "stream", **kw}


def big(d) -> "rc.InboxStore":
    st = rc.InboxStore(d)
    for i in range(600):
        mid = f"m_h{i:04d}"
        st.append_message(msg(mid))
        st.mark_notified([mid])
        st.mark_read([mid])
    # Every handled line gets an old admission time so only the count bound keeps any.
    lines = [json.loads(x) for x in st.path.read_bytes().splitlines()]
    for rec in lines:
        if rec["t"] == "msg":
            rec["admitted_at"] = OLD
    tmp = st.path.with_name("rewrite.part")
    tmp.write_bytes(b"".join(json.dumps(r).encode() + b"\n" for r in lines))
    os.chmod(tmp, 0o600)
    os.replace(tmp, st.path)
    st = rc.InboxStore(d)
    # store.ts lines this build keeps but does not act on.
    st._append({"t": "sender", "from_id": "0190f000-0000-7000-8000-000000000001", "address": PEER})
    st._append({"t": "screened", "id": "m_h0599", "decision": "deliver"})
    st._append({"t": "screened", "id": "m_h0000", "decision": "deliver"})
    st.append_message(msg("m_unread"))
    st.mark_notified(["m_unread"])
    st.append_message(msg("m_unnotified"))
    st.mark_read(["m_unnotified"])
    st.append_message(msg("m_declined"))
    st.mark_notified(["m_declined"])
    st.mark_declined("m_declined", "paused")
    st.append_message(msg("m_new"))
    st.append_gap("gap_old", 1, OLD)
    st.mark_gap_acked("gap_old")
    st.append_gap("gap_open", 3, OLD)
    return st


def leftovers(d) -> list[str]:
    return [p.name for p in d.iterdir() if p.name.endswith((".tmp", ".lock")) or ".reap." in p.name]


@pytest.fixture(autouse=True)
def _reset_seams():
    yield
    rc._reap_hook = None
    rc._WRITE_LOCK_WAIT_OVERRIDE = None


def records(path) -> list[dict]:
    return [json.loads(x) for x in path.read_bytes().splitlines() if x]


def view(st) -> dict:
    return {"unread": [m["id"] for m in st.unread()], "unnotified": [m["id"] for m in st.unnotified()],
            "declined": st.declined_unread(), "gap": st.latest_gap(), "count": len(st._messages)}


def test_compaction_shrinks_and_keeps_every_pending_message_gap_and_the_dedup_window(tmp_path):
    d = tmp_path / "s"
    st = big(d)
    size = st.path.stat().st_size
    before = view(st)
    r = st.compact(keep_handled=50)
    assert r["compacted"] and r["dropped_messages"] == 550
    assert r["bytes_before"] == size and st.path.stat().st_size == r["bytes_after"] < size / 5
    for s in (st, rc.InboxStore(d)):
        now = view(s)
        assert now["unread"] == before["unread"] and now["unnotified"] == before["unnotified"]
        assert now["declined"] == [("m_declined", "paused")]
        assert now["gap"] == before["gap"] and now["gap"]["gap_id"] == "gap_open" and "acked_at" not in now["gap"]
        assert s.has_gap("gap_open")
        assert now["count"] == 50 + len(MUST_KEEP)
        assert not s.has("m_h0549") and s.has("m_h0550") and s.is_notified("m_h0599")
        assert not s.append_message(msg("m_h0599"))  # a redelivered recent id still deduplicates
    recs = records(st.path)
    assert {"t": "sender", "from_id": "0190f000-0000-7000-8000-000000000001", "address": PEER} in recs
    assert {"t": "screened", "id": "m_h0599", "decision": "deliver"} in recs
    assert not any(r.get("t") == "screened" and r["id"] == "m_h0000" for r in recs)  # its message went
    assert oct(st.path.stat().st_mode & 0o777) == "0o600"
    assert leftovers(d) == []


def test_a_handled_message_inside_the_retention_time_is_kept(tmp_path):
    d = tmp_path / "s"
    d.mkdir()
    times = {"m_old": OLD, "m_recent": "2026-10-10T23:00:00+00:00", "m_bad": "not a time"}
    lines = [{"t": "msg", **msg(mid), "admitted_at": at} for mid, at in times.items()]
    lines += [{"t": k, "id": mid} for k in ("notified", "read") for mid in times]
    (d / "inbox.jsonl").write_bytes(b"".join(json.dumps(r).encode() + b"\n" for r in lines))  # compaction reads the disk
    st = rc.InboxStore(d)
    now = rc._parse_iso(OLD) + 10 * 24 * 3600
    st.compact(keep_handled=0, keep_handled_for_s=24 * 3600, now=now)
    assert not st.has("m_old") and st.has("m_recent") and st.has("m_bad")


def test_another_instance_on_the_old_offset_reloads_and_keeps_new_appends(tmp_path):
    d = tmp_path / "s"
    writer = big(d)
    reader = rc.InboxStore(d)
    assert writer.compact(keep_handled=10)["compacted"]
    writer.append_message(msg("m_after_1"))
    reader.refresh()
    assert reader.has("m_after_1") and not reader.has("m_h0000")
    assert view(reader) == view(writer)
    reader.append_message(msg("m_after_2"))
    reader.mark_read(["m_unread"])
    writer.refresh()
    for s in (reader, writer, rc.InboxStore(d)):
        assert [m["id"] for m in s.unread()] == ["m_declined", "m_new", "m_after_1", "m_after_2"]


def test_a_log_truncated_in_place_is_reloaded_from_byte_zero(tmp_path):
    d = tmp_path / "s"
    w = rc.InboxStore(d)
    w.append_message(msg("m1"))
    w.append_message(msg("m2"))
    r = rc.InboxStore(d)
    first = w.path.read_bytes().split(b"\n")[0] + b"\n"
    with open(w.path, "r+b") as f:  # same inode, shorter
        f.truncate(0)
        f.write(first)
    r.refresh()
    assert r.has("m1") and not r.has("m2")


def test_an_append_from_another_thread_during_a_compaction_waits_for_it_and_is_kept(tmp_path):
    d = tmp_path / "s"
    st = big(d)
    other = rc.InboxStore(d)
    started = threading.Event()
    finished = threading.Event()
    errors: list[BaseException] = []
    sizes: list[int] = []

    def append() -> None:
        started.set()
        try:
            other.append_message(msg("m_late"))
            other.mark_read(["m_unread"])
        except BaseException as e:  # noqa: BLE001
            errors.append(e)
        finished.set()

    def during() -> None:
        sizes.append(st.path.stat().st_size)
        threading.Thread(target=append).start()
        started.wait(2)
        time.sleep(0.1)
        assert not finished.is_set()  # held off by the write lock
        assert st.path.stat().st_size == sizes[0]  # nothing written to the old log meanwhile
        assert other.compact()["reason"] == "busy"

    st.compact(keep_handled=5, _before_rename=during)
    assert finished.wait(5) and errors == []
    for s in (st, other, rc.InboxStore(d)):
        s.refresh()
        assert s.has("m_late")
        assert [m["id"] for m in s.unread()] == ["m_declined", "m_new", "m_late"]
    assert leftovers(d) == []


def test_a_live_lock_holder_is_never_robbed_whether_another_pid_or_this_one(tmp_path):
    d = tmp_path / "s"
    st = big(d)
    lock = d / "inbox.jsonl.lock"
    raw = st.path.read_bytes()
    rc._WRITE_LOCK_WAIT_OVERRIDE = 0.06
    for pid in (os.getppid(), os.getpid()):
        held = json.dumps({"pid": pid, "token": f"holder-{pid}", "at": "now"})
        lock.write_text(held)
        assert st.compact(keep_handled=0)["reason"] == "busy"
        with pytest.raises(rc.StoreBusy):
            st.append_message(msg("m_blocked"))
        with pytest.raises(rc.StoreBusy):
            st.mark_read(["m_unread"])
        assert lock.read_text() == held and st.path.read_bytes() == raw and not st.has("m_blocked")
    lock.unlink()
    assert st.append_message(msg("m_blocked"))
    assert leftovers(d) == []


def test_an_unreadable_lock_is_waited_out_for_the_grace_time_then_taken_over(tmp_path):
    d = tmp_path / "s"
    st = big(d)
    lock = d / "inbox.jsonl.lock"
    lock.write_bytes(b"")
    assert st.compact(keep_handled=0)["reason"] == "busy"
    old = time.time() - 120
    os.utime(lock, (old, old))
    assert st.compact(keep_handled=0)["compacted"]
    assert leftovers(d) == []


def test_a_dead_holders_lock_is_taken_over_by_rename_and_a_concurrent_winners_lock_survives(tmp_path):
    d = tmp_path / "s"
    st = big(d)
    lock = d / "inbox.jsonl.lock"
    dead = json.dumps({"pid": DEAD_PID, "token": "dead", "at": "2026-01-01T00:00:00Z"})
    lock.write_text(dead)
    assert st.compact(keep_handled=50)["compacted"] and leftovers(d) == []

    # Another contender took the dead lock over between this one's inspection and its rename: the winner's live lock
    # is moved, recognized as another file, put back; this compaction steps aside.
    lock.write_text(dead)
    winner = json.dumps({"pid": os.getppid(), "token": "winner", "at": "now"})
    raced: list[bool] = []

    def race() -> None:
        if raced:
            return
        raced.append(True)
        lock.unlink()
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.write(fd, winner.encode())
        os.close(fd)

    rc._reap_hook = race
    raw = st.path.read_bytes()
    assert st.compact(keep_handled=0)["reason"] == "busy"
    assert raced and lock.read_text() == winner and st.path.read_bytes() == raw
    assert not [p for p in d.iterdir() if ".reap." in p.name]

    # The rename lost to another contender (ENOENT): it tries again and gets the lock.
    lock.unlink()
    lock.write_text(dead)

    def lost() -> None:
        rc._reap_hook = None
        lock.unlink()

    rc._reap_hook = lost
    assert st.compact(keep_handled=0)["compacted"] and leftovers(d) == []


def test_a_store_ts_lock_file_and_this_one_are_the_same_lock(tmp_path):
    d = tmp_path / "s"
    st = big(d)
    rc._WRITE_LOCK_WAIT_OVERRIDE = 0.05
    (d / "inbox.jsonl.lock").write_text(json.dumps({"pid": os.getppid(), "token": "store-ts", "at": "now"}))
    with pytest.raises(rc.StoreBusy):
        st.append_message(msg("m_x"))


def test_refresh_reloads_when_the_bytes_before_its_offset_changed_in_place(tmp_path):
    d = tmp_path / "s"
    d.mkdir()
    line = lambda r: json.dumps(r).encode() + b"\n"  # noqa: E731
    path = d / "inbox.jsonl"
    path.write_bytes(line({"t": "msg", **msg("a1")}) + line({"t": "msg", **msg("a2")}) + line({"t": "read", "id": "a1"}))
    os.chmod(path, 0o600)
    r = rc.InboxStore(d)
    assert [m["id"] for m in r.unread()] == ["a2"]
    ino, size = path.stat().st_ino, path.stat().st_size
    with open(path, "r+b") as f:  # same inode, same size, still ending in a newline; one byte differs before the end
        f.write(line({"t": "msg", **msg("a1")}) + line({"t": "msg", **msg("a2")}) + line({"t": "read", "id": "a2"}))
    assert path.stat().st_ino == ino and path.stat().st_size == size
    r.refresh()
    assert [m["id"] for m in r.unread()] == ["a1"]


def test_markers_of_dropped_or_unknown_messages_are_pruned_and_never_come_back(tmp_path):
    d = tmp_path / "s"
    st = big(d)
    with open(st.path, "ab") as f:
        for rec in ({"t": "screened", "id": "ghost", "decision": "deliver"}, {"t": "notified", "id": "ghost"},
                    {"t": "read", "id": "ghost"}, {"t": "declined", "id": "ghost", "reason": "paused"}):
            f.write(json.dumps(rec).encode() + b"\n")
    st.compact(keep_handled=10)
    once = st.path.read_bytes()
    recs = records(st.path)
    kept = {r["id"] for r in recs if r["t"] == "msg"}
    assert b"ghost" not in once and "m_h0000" not in kept
    assert all(r["id"] in kept for r in recs if r["t"] in ("screened", "notified", "read", "declined"))
    st.compact(keep_handled=10, force=True)
    assert st.path.read_bytes() == once


def test_compaction_follows_disk_order_even_from_an_instance_that_never_refreshed(tmp_path):
    d = tmp_path / "s"
    stale = rc.InboxStore(d)
    a, b = rc.InboxStore(d), rc.InboxStore(d)
    a.append_message(msg("m1"))
    b.append_gap("g1", 1, OLD)
    b.append_message(msg("m2"))
    a.append_message(msg("m3"))
    a.append_gap("g2", 2, OLD)
    b.mark_gap_acked("g1")
    assert not stale._messages
    assert stale.compact(force=True)["compacted"]
    recs = records(stale.path)
    assert [r["id"] for r in recs if r["t"] == "msg"] == ["m1", "m2", "m3"]
    assert [r["gap_id"] for r in recs if r["t"] == "gap"] == ["g1", "g2"]
    for s in (stale, rc.InboxStore(d)):
        assert [m["id"] for m in s.unread()] == ["m1", "m2", "m3"]
        assert s.latest_gap()["gap_id"] == "g2" and "acked_at" not in s.latest_gap()


def test_a_gap_acked_before_its_gap_still_acks_it(tmp_path):
    d = tmp_path / "s"
    d.mkdir()
    at = "2026-10-02T00:00:00.000Z"
    (d / "inbox.jsonl").write_bytes(
        json.dumps({"t": "gap_acked", "gap_id": "gx", "at": at}).encode() + b"\n"
        + json.dumps({"t": "gap", "gap_id": "gx", "expired_count": 4, "expired_before": OLD,
                      "recorded_at": OLD}).encode() + b"\n")
    st = rc.InboxStore(d)
    assert st.latest_gap()["acked_at"] == at
    st.compact(force=True)
    assert [r["t"] for r in records(st.path)] == ["gap", "gap_acked"]
    assert rc.InboxStore(d).latest_gap()["acked_at"] == at


def test_a_symlinked_log_is_refused_and_its_target_untouched(tmp_path):
    d = tmp_path / "s"
    d.mkdir()
    target = tmp_path / "target.jsonl"
    target.write_bytes(json.dumps({"t": "msg", **msg("t1")}).encode() + b"\n")
    os.chmod(target, 0o644)
    raw = target.read_bytes()
    os.symlink(target, d / "inbox.jsonl")
    with pytest.raises(OSError):
        rc.InboxStore(d)
    assert target.read_bytes() == raw and oct(target.stat().st_mode & 0o777) == "0o644"


def test_the_torn_line_repair_waits_for_the_write_lock(tmp_path):
    d = tmp_path / "s"
    w = rc.InboxStore(d)
    w.append_message(msg("m1"))
    with open(w.path, "ab") as f:
        f.write(b'{"t":"msg","id":"m2","bo')
    lock = d / "inbox.jsonl.lock"
    lock.write_text(json.dumps({"pid": os.getppid(), "token": "writer", "at": "now"}))
    rc._WRITE_LOCK_WAIT_OVERRIDE = 0.04
    size = w.path.stat().st_size
    r = rc.InboxStore(d)
    assert r.has("m1") and w.path.stat().st_size == size  # never truncated while another writer holds the log
    lock.unlink()
    r2 = rc.InboxStore(d)
    assert not r2.has("m2") and w.path.read_bytes().endswith(b"\n") and w.path.stat().st_size < size
    assert oct(w.path.stat().st_mode & 0o777) == "0o600" and leftovers(d) == []


def test_a_store_ts_quarantine_decision_keeps_the_message_out_of_unread_and_unnotified(tmp_path):
    d = tmp_path / "s"
    st = rc.InboxStore(d)
    st.append_message(msg("m_ok"))
    st.append_message(msg("m_q"))
    st._append({"t": "screened", "id": "m_q", "decision": "quarantine", "label": "suspicious"})
    st.mark_declined("m_q", "paused")
    for s in (st, rc.InboxStore(d)):
        assert [m["id"] for m in s.unread()] == ["m_ok"]
        assert [m["id"] for m in s.unnotified()] == ["m_ok"]
        assert s.declined_unread() == []
        assert [m["id"] for m in s.from_sender(PEER, 10)[0]] == ["m_ok"]
        assert s.is_quarantined("m_q") and s.has("m_q")
    st.compact(force=True)  # the decision survives a compaction
    assert [m["id"] for m in rc.InboxStore(d).unread()] == ["m_ok"]


def test_a_lone_surrogate_written_by_store_ts_compacts_cleanly(tmp_path):
    d = tmp_path / "s"
    d.mkdir()
    # JSON.stringify("\ud800x") keeps the lone surrogate as the escape \ud800.
    line = b'{"t":"msg","id":"m_s","from":"' + PEER.encode() + b'","body":"\\ud800x","format":"text",' \
           b'"posted_at":"' + OLD.encode() + b'","admitted_at":"' + OLD.encode() + b'","source":"stream"}\n'
    (d / "inbox.jsonl").write_bytes(line + b'{"t":"notified","id":"m_s"}\n{"t":"notified","id":"m_s"}\n')
    st = rc.InboxStore(d)
    assert st.get("m_s")["body"] == "\ud800x"
    r = st.compact()
    assert r["compacted"]
    assert b"\\ud800" in st.path.read_bytes()
    assert rc.InboxStore(d).get("m_s")["body"] == "\ud800x"
    st.append_message(msg("m_s2", body="\udfff"))  # an append of one is safe too
    assert rc.InboxStore(d).get("m_s2")["body"] == "\udfff"


def test_a_corrupt_log_is_refused_and_left_byte_for_byte(tmp_path):
    d = tmp_path / "s"
    st = big(d)
    with open(st.path, "ab") as f:
        f.write(b"not json\n")
    raw = st.path.read_bytes()
    with pytest.raises(rc.StoreCorrupt):
        st.compact(keep_handled=0)
    assert st.path.read_bytes() == raw
    assert oct(st.path.stat().st_mode & 0o777) == "0o600" and leftovers(d) == []
    with pytest.raises(rc.StoreCorrupt):
        rc.InboxStore(d)


def test_a_crash_before_the_rename_leaves_the_old_log_and_no_temp_file(tmp_path):
    d = tmp_path / "s"
    st = big(d)
    raw = st.path.read_bytes()
    seen: list[str] = []

    def crash() -> None:
        seen.extend(p.name for p in d.iterdir() if p.name.endswith(".tmp"))
        raise RuntimeError("crash before rename")

    with pytest.raises(RuntimeError):
        st.compact(keep_handled=0, _before_rename=crash)
    assert len(seen) == 1 and re.fullmatch(rf"inbox\.jsonl\.compact\.{os.getpid()}\.[0-9a-f]{{16}}\.tmp", seen[0])
    assert st.path.read_bytes() == raw and leftovers(d) == []
    st.append_message(msg("m_next"))
    assert rc.InboxStore(d).has("m_next")


def test_a_clean_store_is_left_as_it_was_and_a_forced_rewrite_is_a_fixed_point(tmp_path):
    d = tmp_path / "s"
    st = rc.InboxStore(d)
    st.append_message(msg("a"))
    st.append_message(msg("b"))
    st.mark_notified(["a", "b"])
    st.mark_read(["a"])
    st.mark_declined("b", "paused")
    st.append_gap("g1", 2, OLD)
    st.mark_gap_acked("g1")
    before, raw = view(st), st.path.read_bytes()
    r = st.compact()
    assert r["compacted"] is False and r["reason"] == "clean"
    assert st.path.read_bytes() == raw and view(st) == before
    assert st.compact(force=True)["compacted"]
    once = st.path.read_bytes()
    st.compact(force=True)
    assert st.path.read_bytes() == once
    for s in (st, rc.InboxStore(d)):
        assert view(s) == before
    assert oct(st.path.stat().st_mode & 0o777) == "0o600" and leftovers(d) == []


def test_auto_compaction_only_after_a_clean_refresh_and_off_by_default(tmp_path):
    auto = {"max_bytes": 1 << 30, "max_redundant": 500, "keep_handled": 20}
    d = tmp_path / "a"
    big(d)
    size = (d / "inbox.jsonl").stat().st_size
    st = rc.InboxStore(d, auto_compact=auto)
    assert st.path.stat().st_size == size  # the constructor never compacts
    st.refresh()
    assert st.path.stat().st_size < size and len(st._messages) == 20 + len(MUST_KEEP)
    d2 = tmp_path / "b"
    big(d2)
    c = rc.InboxStore(d2, auto_compact=auto)
    with open(c.path, "ab") as f:
        f.write(b"not json\n")
    raw = c.path.read_bytes()
    with pytest.raises(rc.StoreCorrupt):
        c.refresh()
    assert c.path.read_bytes() == raw
    d3 = tmp_path / "c"
    big(d3)
    plain = rc.InboxStore(d3)
    n = plain.path.stat().st_size
    plain.refresh()
    assert plain.path.stat().st_size == n


def test_auto_compact_given_as_an_empty_dict_is_on_with_the_defaults(tmp_path):
    d = tmp_path / "s"
    big(d)
    size = (d / "inbox.jsonl").stat().st_size
    off = rc.InboxStore(d, auto_compact=None)
    assert not off.auto_compacting
    off.refresh()
    assert off.path.stat().st_size == size
    assert not rc.InboxStore(d, auto_compact=False).auto_compacting
    on = rc.InboxStore(d, auto_compact={})
    assert on.auto_compacting
    on.refresh()
    assert on.path.stat().st_size < size
    assert len(on._messages) == 200 + len(MUST_KEEP)  # the default count; every handled message is older than 24 h
    assert leftovers(d) == []


def test_the_inbox_compaction_settings_are_on_by_default_and_fail_safe(monkeypatch):
    f = settings_mod.inbox_auto_compact_from
    default = {"keep_handled": 200, "keep_handled_for_s": 24 * 3600.0}
    assert f() == default
    for off in (False, "0", "false", "off", "no", " OFF ", "False"):
        assert f(off) is None, off
    for on in (True, "1", "true", "on", "yes", "", "maybe", None):
        assert f(on) == default, on
    assert f(None, "50", "1.5") == {"keep_handled": 50, "keep_handled_for_s": 1.5 * 3600}
    assert f(None, 0, 0) == {"keep_handled": 0, "keep_handled_for_s": 0.0}
    for bad in ("-1", "1.5", "abc", "1e400", -3, 2.5, float("nan"), True, {}, [], "inf"):
        assert f(None, bad, None) == default, bad
    for bad in ("-1", "abc", "inf", float("inf"), float("nan"), -0.5, True, {}):
        assert f(None, None, bad) == default, bad

    envs = ("TOKENBAR_INBOX_COMPACT", "TOKENBAR_INBOX_KEEP_HANDLED", "TOKENBAR_INBOX_KEEP_HOURS")
    for e in envs:
        monkeypatch.delenv(e, raising=False)
    assert settings_mod.Settings.load({}).inbox_auto_compact == default
    monkeypatch.setenv("TOKENBAR_INBOX_COMPACT", "off")
    assert settings_mod.Settings.load({}).inbox_auto_compact is None
    monkeypatch.setenv("TOKENBAR_INBOX_COMPACT", "on")
    monkeypatch.setenv("TOKENBAR_INBOX_KEEP_HANDLED", "20")
    monkeypatch.setenv("TOKENBAR_INBOX_KEEP_HOURS", "2")
    assert settings_mod.Settings.load({}).inbox_auto_compact == {"keep_handled": 20, "keep_handled_for_s": 7200.0}
    monkeypatch.setenv("TOKENBAR_INBOX_KEEP_HANDLED", "lots")
    monkeypatch.setenv("TOKENBAR_INBOX_KEEP_HOURS", "-4")
    assert settings_mod.Settings.load({}).inbox_auto_compact == default
    for e in envs:
        monkeypatch.delenv(e)
    assert settings_mod.Settings.load({"inbox_compact": False}).inbox_auto_compact is None  # a YAML bare `off`
    keys = [e for _, e, _ in settings_mod.KEYS]
    assert all(e in keys for e in envs)


async def test_the_adapter_opens_its_inbox_with_auto_compaction_on(fake, make_harness):
    h = await make_harness()
    assert h.store.auto_compacting
    await h.adapter.disconnect()
    h2 = await make_harness(inbox_compact="off")
    assert not h2.store.auto_compacting
