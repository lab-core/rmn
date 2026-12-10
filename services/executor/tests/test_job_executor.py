"""Worker-side helpers of the executor: heartbeat, digit images and the idle-job sweep."""

import datetime as dt
import json
import os
import subprocess
import sys
import time
from unittest.mock import MagicMock

import fakeredis

import job_executor
import runtime
from sweep import check_for_idle_jobs_to_requeue
from runtime import Heartbeat
from process_copy.database import Database


def _touch(path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(b"png")


# ------------------------------------------------------------------ heartbeat


def test_heartbeat_refreshes_alive_time_until_stopped(mongo_db):
    mongo_db["eval_jobs"].insert_one({"job_id": "job", "alive_time": dt.datetime(2000, 1, 1)})
    heartbeat = Heartbeat(Database(), "job")
    heartbeat._interval = 0.05  # the constructor floors it at 5 s

    with heartbeat:
        time.sleep(0.3)

    alive = mongo_db["eval_jobs"].find_one({"job_id": "job"})["alive_time"]
    assert alive > dt.datetime(2000, 1, 2)
    assert not heartbeat._thread.is_alive()


def test_heartbeat_beats_before_the_job_is_processed(mongo_db):
    # a job left with the alive_time of an old run and set to FINALIZING must
    # not look idle to another executor's sweep while the first interval runs
    stale = dt.datetime(2000, 1, 1)
    mongo_db["eval_jobs"].insert_one({"job_id": "job", "user_id": "u", "job_status": "FINALIZING",
                                      "alive_time": stale})
    redis, sio = _fake_backends()

    with Heartbeat(Database(), "job"):  # 40 s interval: only the first beat runs
        check_for_idle_jobs_to_requeue(Database(), redis, sio, sleep=False)

    job = mongo_db["eval_jobs"].find_one({"job_id": "job"})
    assert job["job_status"] == "FINALIZING"
    assert job.get("retry", 0) == 0
    assert _queue(redis) == []


def test_heartbeat_interval_has_a_floor():
    assert Heartbeat(MagicMock(), "job", interval=1)._interval == 5
    assert Heartbeat(MagicMock(), "job")._interval == runtime.MAX_IDLE_TIME // 3


def test_heartbeat_survives_a_failing_database():
    db = MagicMock()
    db.eval_jobs_collection.side_effect = RuntimeError("mongo down")
    heartbeat = Heartbeat(db, "job")
    heartbeat._interval = 0.05
    with heartbeat:
        time.sleep(0.2)
    assert db.eval_jobs_collection.called


# -------------------------------------------------------------- idle-job sweep


def _fake_backends():
    """The queue and the socket the sweep is given."""
    return fakeredis.FakeStrictRedis(), MagicMock()


def _queue(redis):
    return sorted(json.loads(p)["job_id"] for p in redis.lrange("job_queue", 0, -1))


def test_idle_jobs_are_requeued_and_the_lock_released(mongo_db):
    redis, sio = _fake_backends()
    now = dt.datetime.now(dt.UTC)
    stale = now - dt.timedelta(seconds=runtime.MAX_IDLE_TIME + 60)
    mongo_db["eval_jobs"].insert_many(
        [
            {"job_id": "run-idle", "user_id": "alice", "job_status": "RUN", "alive_time": stale, "retry": 0},
            {"job_id": "fin-idle", "user_id": "alice", "job_status": "FINALIZING", "alive_time": stale},
            {"job_id": "run-alive", "user_id": "alice", "job_status": "RUN", "alive_time": now},
            {"job_id": "done", "user_id": "alice", "job_status": "VALIDATION", "alive_time": stale},
        ]
    )

    check_for_idle_jobs_to_requeue(Database(), redis, sio, sleep=False)

    jobs = {j["job_id"]: j for j in mongo_db["eval_jobs"].find()}
    assert jobs["run-idle"]["job_status"] == "QUEUED"
    assert jobs["run-idle"]["retry"] == 1
    # VALIDATED, the status the executor finalizes on: VALIDATION was a no-op
    assert jobs["fin-idle"]["job_status"] == "VALIDATED"
    assert jobs["run-alive"]["job_status"] == "RUN"
    assert jobs["done"]["job_status"] == "VALIDATION"
    assert _queue(redis) == ["fin-idle", "run-idle"]
    assert mongo_db["check"].find_one()["locked"] is False


def test_a_job_out_of_retries_fails_instead_of_being_requeued(mongo_db):
    redis, sio = _fake_backends()
    stale = dt.datetime.now(dt.UTC) - dt.timedelta(seconds=runtime.MAX_IDLE_TIME + 60)
    mongo_db["eval_jobs"].insert_one(
        {
            "job_id": "stuck",
            "user_id": "alice",
            "job_status": "RUN",
            "alive_time": stale,
            "retry": runtime.MAX_RETRY,
        }
    )

    check_for_idle_jobs_to_requeue(Database(), redis, sio, sleep=False)

    job = mongo_db["eval_jobs"].find_one({"job_id": "stuck"})
    assert job["job_status"] == "ERROR"
    assert str(runtime.MAX_RETRY) in job["job_infos"]
    assert redis.llen("job_queue") == 0
    event, payload = sio.emit.call_args.args
    assert event == "job_status" and json.loads(payload)["status"] == "ERROR"
    assert mongo_db["check"].find_one()["locked"] is False


def test_ignored_job_goes_back_to_validation(mongo_db):
    redis, sio = _fake_backends()
    mongo_db["eval_jobs"].insert_one({"job_id": "ign", "user_id": "alice", "job_status": "IGNORED"})

    check_for_idle_jobs_to_requeue(Database(), redis, sio, sleep=False)

    assert mongo_db["eval_jobs"].find_one({"job_id": "ign"})["job_status"] == "VALIDATION"
    event, payload = sio.emit.call_args.args
    assert event == "job_status"
    assert json.loads(payload) == {"user_id": "alice", "job_id": "ign", "status": "VALIDATION"}
    assert redis.llen("job_queue") == 0


def test_nothing_to_do_leaves_the_queue_alone(mongo_db):
    redis, sio = _fake_backends()
    mongo_db["eval_jobs"].insert_one(
        {"job_id": "live", "user_id": "alice", "job_status": "RUN", "alive_time": dt.datetime.now(dt.UTC)}
    )
    check_for_idle_jobs_to_requeue(Database(), redis, sio, sleep=False)
    assert redis.llen("job_queue") == 0
    assert not sio.emit.called
    assert mongo_db["check"].find_one()["locked"] is False


# ------------------------------------------------------- idle sweep lock (X16)


def test_a_pod_that_did_not_get_the_lock_leaves_it_alone(mongo_db):
    # the finally used to unlock unconditionally, so the pod that lost the race
    # released the holder's lock and two executors swept concurrently
    redis, sio = _fake_backends()
    mongo_db["check"].insert_one({"locked": True})

    check_for_idle_jobs_to_requeue(Database(), redis, sio, sleep=False)

    assert mongo_db["check"].find_one()["locked"] is True


# --------------------------------------------------- template boxes (X11)


def test_template_boxes_fall_back_to_the_defaults():
    from process_copy.config import DEFAULT_GRADE_BOX, DEFAULT_MATRICULE_BOX

    runtime.apply_template_boxes([0.1, 0.9, 0.6, 0.9], [0.2, 0.8, 0.1, 0.3], None)
    assert runtime.grade_box["exam"]["grade"] == (0.1, 0.9, 0.6, 0.9)
    assert runtime.matricule_box["exam"]["front"] == (0.2, 0.8, 0.1, 0.3)
    assert runtime.matricule_box["exam"]["regular"] == DEFAULT_MATRICULE_BOX["exam"]["regular"]

    # the next job has no boxes: it must not inherit the previous job's
    runtime.apply_template_boxes(None, None, None)
    assert runtime.grade_box["exam"]["grade"] == DEFAULT_GRADE_BOX["exam"]["grade"]
    # a cover template without identification zone: the cover is skipped,
    # not read at the default box
    assert runtime.matricule_box["exam"]["front"] is None


def test_a_job_without_later_pages_template_has_no_later_pages_box():
    from process_copy.config import DEFAULT_MATRICULE_BOX

    runtime.apply_template_boxes(None, [0.2, 0.8, 0.1, 0.3], [0.5, 0.9, 0.0, 0.1],
                                 later_pages=False)
    assert runtime.matricule_box["exam"]["regular"] is None
    assert runtime.matricule_box["exam"]["front"] == (0.2, 0.8, 0.1, 0.3)

    # the next job reads its later pages again, with the default box
    runtime.apply_template_boxes(None, None, None)
    default = DEFAULT_MATRICULE_BOX["exam"]["regular"]
    assert runtime.matricule_box["exam"]["regular"] == default


# ------------------------------------------------------------ job ids (X20)


def test_job_ids_from_the_queue_must_look_like_ids():
    assert job_executor.valid_job_id("6667a9b4-21b8-4450-ab6c-1e9e89537e38")
    assert job_executor.valid_job_id("template_12")
    for bad in ("../etc", "a/b", "", None, 12, "x" * 65, "-leading", "sp ace"):
        assert not job_executor.valid_job_id(bad), bad


def test_defused_grades_csv_survives_the_pandas_round_trip(tmp_path):
    # the finalize step reads back the csv it wrote after the first run: the
    # apostrophe must stay on the hostile name and off the grades and index
    import pandas as pd
    from rmn_common.moodle import MoodleFields as MF
    from rmn_common.spreadsheet import defuse_csv

    path = tmp_path / "notes.csv"
    df = pd.DataFrame(
        {
            MF.mat: ["1234567", "2345678"],
            MF.name: ['=HYPERLINK("http://evil")', "Dupont, Marie"],
            MF.grade: [12.5, None],
            MF.mdate: ["-", "-"],
        }
    ).set_index(MF.mat)
    df.to_csv(path)
    assert defuse_csv(path) == 1

    back = pd.read_csv(path, index_col=MF.mat, dtype={MF.mat: str})
    assert list(back.index) == ["1234567", "2345678"]
    assert back[MF.name].tolist() == ["'=HYPERLINK(\"http://evil\")", "Dupont, Marie"]
    assert back[MF.grade].fillna(0).tolist() == [12.5, 0]
    assert (back[MF.mdate] == "-").all()
    assert defuse_csv(path) == 0


# -------------------------------------------------- what start-up loads


def test_the_executor_claims_a_job_before_loading_what_runs_it():
    """Importing the recognition stack takes seconds, and the queue shows the
    job for all of them -- long enough for the scaler to start a second
    executor for work this one has already taken."""
    executor_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    env = dict(os.environ)
    env["PYTHONPATH"] = os.pathsep.join([executor_dir, os.path.join(executor_dir, "python"),
                                         env.get("PYTHONPATH", "")])
    heavy = ("cv2", "process_copy.recognize", "tasks.dispatch")
    probe = ("import job_executor, sys; "
             f"print([m for m in {heavy!r} if m in sys.modules])")

    loaded = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True,
                            env=env, cwd=executor_dir, timeout=120)

    assert loaded.returncode == 0, loaded.stderr
    assert loaded.stdout.strip() == "[]", f"start-up loaded {loaded.stdout.strip()}"
