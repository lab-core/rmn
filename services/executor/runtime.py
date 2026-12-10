"""What the executor needs wherever it works.

The clients are passed to the tasks explicitly; these are the pieces that
have no state of their own -- the timestamped print, the heartbeat that keeps
a long job from looking idle, the batch sizes, and the template boxes.
"""

import datetime as dt
import threading
import os
from python.process_copy.parser import grade_box, matricule_box


MAX_RETRY = int(os.getenv("MAX_RETRY", "5"))


MAX_IDLE_TIME = 120


BATCH_SIZE = 500


# override print
old_print = print


def timestamped_print(*args, **kwargs):
  old_print(dt.datetime.now(), *args, **kwargs)


print = timestamped_print


class Heartbeat:
    """Refresh a job's ``alive_time`` from a background thread while it is being
    processed.

    Grading and finalization can run far longer than ``MAX_IDLE_TIME`` without
    otherwise touching ``alive_time``; without a heartbeat the idle checker
    treats the job as dead and requeues it, so a second executor processes it
    concurrently and ``retry`` climbs until a healthy job is flipped to ERROR.
    If the executor really dies, the thread dies with it and the job is
    correctly requeued.
    """

    def __init__(self, db, job_id, interval=MAX_IDLE_TIME // 3):
        self._db = db
        self._job_id = job_id
        self._interval = max(5, interval)
        self._stop = threading.Event()
        self._thread = None

    def _touch(self):
        try:
            self._db.eval_jobs_collection().update_one(
                {"job_id": self._job_id},
                {"$set": {"alive_time": dt.datetime.now(dt.UTC)}},
            )
        except Exception as e:
            print("Heartbeat failed:", e)

    def _beat(self):
        while not self._stop.wait(self._interval):
            self._touch()

    def __enter__(self):
        # beat once before the job is touched: the thread only writes after a
        # full interval, and a job set to FINALIZING with the alive_time of an
        # old run was requeued by the idle sweep of any executor starting in
        # the meantime, then finalized by several executors at once (job
        # a119c7b2: four runs, one overwrote the zips with 17 of 59 copies)
        self._touch()
        self._thread = threading.Thread(target=self._beat, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5)
        return False


def apply_template_boxes(box_grade_list, box_matricule_list, regular_box_matricule_list,
                         later_pages=True):
    """Point the recogniser at the boxes of this job's templates.

    The boxes are module globals of ``config``, all three set for every job
    (one process handles many jobs outside production): a job never inherits
    the previous job's.

    A zone a template does not have is not read: its box is None. A cover
    template without an identification zone skips the cover, a later-pages
    template without one skips the later pages, and ``later_pages`` False
    (the job's ``matricule_on_later_pages``) skips them too. The job used to
    fall back on default boxes, regions of a page they were not drawn for,
    and their digits were mixed with the real ones.
    """
    def rounded(values):
        return tuple(round(x, 2) for x in values) if values is not None else None

    matricule_box['exam']['regular'] = (
        rounded(regular_box_matricule_list) if later_pages else None)
    matricule_box['exam']['front'] = rounded(box_matricule_list)
    grade_box['exam']['grade'] = rounded(box_grade_list)
