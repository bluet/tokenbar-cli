"""The largest legal message fits the Hermes receive limits (receive-core envelope-cap.test.ts; communication-layer §10).

A rejected envelope is fatal to the stream loop and is replayed on every reconnect, so the caps must admit the largest
message a conforming server sends: a 64 KiB body of U+0001 (JSON escapes each to 6 bytes), every other member at its
longest, and since Step 4B the sender's metadata (at most 4096 bytes as compact JSON) and a 32-character inbound_tag."""

from __future__ import annotations

import json

from tbtest import receive_mod

ME = "amber-fox-4729@tokenbar.me"


def _largest_message() -> dict:
    metadata = {"k": "a" * (4096 - len('{"k":""}'))}
    assert len(json.dumps(metadata, separators=(",", ":"), ensure_ascii=False).encode("utf-8")) == 4096
    return {"id": "msg_" + "M" * 24, "from_id": "0190f000-0000-7000-8000-000000000032", "from": "s" * 32 + "@tokenbar.me",
            "body": chr(1) * (64 * 1024), "format": "markdown", "kind": "message", "receipt_id": "rcpt_" + "M" * 24,
            "posted_at": "2026-12-11T10:00:00.000Z", "released_from_hold": True, "inbound_tag": "a" * 32,
            "metadata": metadata}


def test_the_largest_frame_with_metadata_and_a_tag_fits_the_envelope_cap_and_the_websocket_max_size():
    message = _largest_message()
    size = len(json.dumps(message, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
    assert 64 * 1024 * 6 < size < 400 * 1024
    msg, reason = receive_mod.validate_inbound(message, ME, receive_mod.DEFAULT_MAX_ENVELOPE_BYTES)
    assert reason == "" and msg is not None and msg["body"] == message["body"]
    frame = json.dumps({"type": "message", "version": 1, "message": message}, separators=(",", ":"), ensure_ascii=False)
    # The WebSocket client's max_size is twice the envelope cap (receive.py dial).
    assert len(frame.encode("utf-8")) < 2 * receive_mod.DEFAULT_MAX_ENVELOPE_BYTES
