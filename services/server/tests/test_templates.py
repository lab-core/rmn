"""Template listing, details, edition and deletion (no pdf rendering involved)."""

import json
import os

import pytest

import service.template_service as template_service


def _template(mongo, template_id, user_id, name, locked=False, **extra):
    doc = {
        "template_id": template_id,
        "user_id": user_id,
        "template_name": name,
        "template_file_id": f"templates/{template_id}.pdf",
        "n_questions": 3,
        "locked": locked,
    }
    doc.update(extra)
    mongo["RMN"]["template"].insert_one(doc)
    return doc


def _auth(token, user="alice", **extra):
    return {"user_id": user, "token": token, **extra}


@pytest.fixture
def alice(client, user_factory, login):
    user_factory("alice")
    return login("alice")


def test_listing_merges_own_and_default_templates(client, alice, app_module_fixture):
    mongo = app_module_fixture.mongo
    _template(mongo, "t1", "alice", "Mine")
    _template(mongo, "t2", "bob", "Bobs")
    _template(mongo, "d1", "root", "Example: Exam", locked=True, src="/srv/default/exam.tex")

    resp = client.post("/templates/user", data=_auth(alice))

    assert resp.status_code == 200
    templates = resp.get_json(force=True)["response"]
    assert [(t["template_name"], t["locked"]) for t in templates] == [("Example: Exam", True), ("Mine", False)]
    assert templates[0]["src_name"] == "exam.tex"
    assert templates[1]["n_questions"] == 3 and "src_name" not in templates[1]


def test_own_copy_of_a_default_template_is_shown_unlocked(client, alice, app_module_fixture):
    mongo = app_module_fixture.mongo
    _template(mongo, "d1", "root", "Example: Exam", locked=True, src="/srv/default/exam.tex")
    _template(mongo, "t1", "alice", "Example: Exam")
    templates = client.post("/templates/user", data=_auth(alice)).get_json(force=True)["response"]
    assert len(templates) == 1
    assert templates[0]["template_id"] == "t1" and templates[0]["locked"] is False
    assert templates[0]["src_name"] == "exam.tex"


def test_template_info_converts_boxes_and_lock(client, alice, app_module_fixture):
    mongo = app_module_fixture.mongo
    _template(mongo, "t1", "alice", "Mine", grade_box=[0.1, 0.9, 0.6, 0.9], matricule_box=None)
    _template(mongo, "d1", "root", "Default", locked=True)
    _template(mongo, "l1", "alice", "My locked", locked=True)

    info = client.post("/templates/info", data=_auth(alice, template_id="t1")).get_json(force=True)["response"]
    assert info["grade_box"] == pytest.approx({"x1": 10.0, "x2": 90.0, "y1": 60.0, "y2": 90.0})
    assert info["matricule_box"] is None
    assert info["n_questions"] == 3
    assert not info["locked"]

    info = client.post("/templates/info", data=_auth(alice, template_id="d1")).get_json(force=True)["response"]
    assert info["locked"] is True
    info = client.post("/templates/info", data=_auth(alice, template_id="l1")).get_json(force=True)["response"]
    assert not info["locked"]  # locked, but mine

    assert client.post("/templates/info", data=_auth(alice, template_id="nope")).status_code == 404
    assert client.post("/templates/info", data=_auth(alice)).status_code == 400


def test_modify_updates_name_and_boxes_and_requeues_the_render(client, alice, app_module_fixture):
    mongo = app_module_fixture.mongo
    _template(mongo, "t1", "alice", "Mine")

    resp = client.post(
        "/templates/modify",
        data=_auth(
            alice,
            template_id="t1",
            template_name="Renamed",
            grade_box=json.dumps({"x1": 10, "x2": 90, "y1": 60, "y2": 90}),
            matricule_box=json.dumps({"x1": None, "x2": None, "y1": None, "y2": None}),
        ),
    )

    assert resp.status_code == 200
    template = mongo["RMN"]["template"].find_one({"template_id": "t1"})
    assert template["template_name"] == "Renamed"
    assert template["grade_box"] == pytest.approx([0.1, 0.9, 0.6, 0.9])
    assert template["matricule_box"] is None
    # the service keeps its own Redis connection (the executor renders the template)
    queue = [json.loads(p) for p in template_service.redis.lrange("job_queue", 0, -1)]
    assert queue == [{"template_id": "t1"}]

    assert client.post("/templates/modify", data=_auth(alice, template_id="t1")).status_code == 400


_NO_ZONE = json.dumps({"x1": None, "x2": None, "y1": None, "y2": None})


def test_modify_clears_an_erased_questions_zone(client, alice, app_module_fixture):
    # the editor sends an erased zone as empty coordinates: the old box must
    # go, or the render draws it again on the page
    mongo = app_module_fixture.mongo
    _template(mongo, "t1", "alice", "Mine", grade_box=[0.1, 0.9, 0.6, 0.9],
              matricule_box=[0.2, 0.8, 0.1, 0.3])

    resp = client.post(
        "/templates/modify",
        data=_auth(alice, template_id="t1", template_name="Mine",
                   grade_box=_NO_ZONE,
                   matricule_box=json.dumps({"x1": 20, "x2": 80, "y1": 10, "y2": 30})),
    )

    assert resp.status_code == 200
    template = mongo["RMN"]["template"].find_one({"template_id": "t1"})
    assert template["grade_box"] is None
    assert template["matricule_box"] == pytest.approx([0.2, 0.8, 0.1, 0.3])


def test_modify_refuses_a_template_without_any_zone(client, alice, app_module_fixture):
    mongo = app_module_fixture.mongo
    _template(mongo, "t1", "alice", "Mine", grade_box=[0.1, 0.9, 0.6, 0.9])
    before = template_service.redis.lrange("job_queue", 0, -1)

    resp = client.post(
        "/templates/modify",
        data=_auth(alice, template_id="t1", template_name="Mine",
                   grade_box=_NO_ZONE, matricule_box=_NO_ZONE),
    )

    assert resp.status_code == 400
    template = mongo["RMN"]["template"].find_one({"template_id": "t1"})
    assert template["grade_box"] == [0.1, 0.9, 0.6, 0.9]
    assert template_service.redis.lrange("job_queue", 0, -1) == before

    # a rename keeps the zone it has
    resp = client.post(
        "/templates/modify",
        data=_auth(alice, template_id="t1", template_name="Renamed"),
    )
    assert resp.status_code == 200


def test_an_old_template_without_any_zone_can_still_be_renamed(
        client, alice, app_module_fixture):
    mongo = app_module_fixture.mongo
    _template(mongo, "t1", "alice", "Old", grade_box=None, matricule_box=None)

    resp = client.post(
        "/templates/modify",
        data=_auth(alice, template_id="t1", template_name="Renamed"),
    )

    assert resp.status_code == 200
    template = mongo["RMN"]["template"].find_one({"template_id": "t1"})
    assert template["template_name"] == "Renamed"


def test_a_modified_template_is_rendering_until_the_executor_is_done(
        client, alice, app_module_fixture):
    # its number of questions is the one of its old zones until then
    mongo = app_module_fixture.mongo
    _template(mongo, "t1", "alice", "Mine", grade_box=[0.1, 0.9, 0.6, 0.9])

    def rendering():
        listing = client.post("/templates/user", data=_auth(alice))
        templates = listing.get_json(force=True)["response"]
        return {t["template_id"]: t["rendering"] for t in templates}

    assert rendering() == {"t1": False}
    client.post(
        "/templates/modify",
        data=_auth(alice, template_id="t1", template_name="Mine",
                   grade_box=json.dumps({"x1": 10, "x2": 90, "y1": 50, "y2": 90})),
    )
    assert rendering() == {"t1": True}

    # the executor clears it once rendered
    mongo["RMN"]["template"].update_one(
        {"template_id": "t1"}, {"$unset": {"render_queued_at": ""}})
    assert rendering() == {"t1": False}


def test_a_render_lost_for_too_long_is_not_waited_on_forever():
    now = template_service.dt.datetime.now(template_service.dt.UTC)
    recent = {"render_queued_at": now - template_service.dt.timedelta(minutes=1)}
    lost = {"render_queued_at": now - template_service.RENDER_TIMEOUT
            - template_service.dt.timedelta(minutes=1)}
    # pymongo hands back naive UTC datetimes
    naive = {"render_queued_at": now.replace(tzinfo=None)}

    assert template_service.render_pending(recent)
    assert not template_service.render_pending(lost)
    assert template_service.render_pending(naive)
    assert not template_service.render_pending({})


def test_listing_says_whether_a_template_has_an_identification_zone(
        client, alice, app_module_fixture):
    mongo = app_module_fixture.mongo
    _template(mongo, "t1", "alice", "With", matricule_box=[0.2, 0.8, 0.1, 0.3])
    _template(mongo, "t2", "alice", "Without", matricule_box=None)

    listing = client.post("/templates/user", data=_auth(alice))
    templates = listing.get_json(force=True)["response"]

    assert {t["template_name"]: t["has_matricule_box"] for t in templates} == {
        "With": True, "Without": False}


def test_modify_cannot_touch_another_users_template(client, alice, app_module_fixture):
    mongo = app_module_fixture.mongo
    _template(mongo, "t2", "bob", "Bobs")
    before = template_service.redis.lrange("job_queue", 0, -1)
    resp = client.post(
        "/templates/modify",
        data=_auth(alice, template_id="t2", template_name="Hijacked"),
    )
    assert resp.status_code == 404
    assert resp.get_json(force=True) == {"response": "Error: template not found."}
    assert mongo["RMN"]["template"].find_one({"template_id": "t2"})["template_name"] == "Bobs"
    # nothing written, so nothing to render: bob's template is not queued
    assert template_service.redis.lrange("job_queue", 0, -1) == before


def test_modify_of_an_unknown_template_is_404(client, alice, app_module_fixture):
    before = template_service.redis.lrange("job_queue", 0, -1)
    resp = client.post(
        "/templates/modify", data=_auth(alice, template_id="nope", template_name="X")
    )
    assert resp.status_code == 404
    assert template_service.redis.lrange("job_queue", 0, -1) == before


def test_delete_removes_the_files_and_the_record(client, alice, app_module_fixture):
    mongo = app_module_fixture.mongo
    storage = app_module_fixture.storage
    _template(mongo, "t1", "alice", "Mine", template_rendered_file_id="templates/t1.png")
    for rel in ("templates/t1.pdf", "templates/t1.png", "templates/t2.pdf"):
        path = storage.abs_path(rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        open(path, "w").close()

    resp = client.post("/templates/delete", data=_auth(alice, template_id="t1"))

    assert resp.status_code == 200
    assert mongo["RMN"]["template"].find_one({"template_id": "t1"}) is None
    assert not os.path.exists(storage.abs_path("templates/t1.pdf"))
    assert not os.path.exists(storage.abs_path("templates/t1.png"))
    assert os.path.exists(storage.abs_path("templates/t2.pdf"))
    os.remove(storage.abs_path("templates/t2.pdf"))

    assert client.post("/templates/delete", data=_auth(alice, template_id="t1")).status_code == 404
    assert client.post("/templates/delete", data=_auth(alice)).status_code == 400


def test_delete_cannot_touch_another_users_template(client, alice, app_module_fixture):
    mongo = app_module_fixture.mongo
    storage = app_module_fixture.storage
    _template(mongo, "t2", "bob", "Bobs")
    path = storage.abs_path("templates/t2.pdf")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, "w").close()

    resp = client.post("/templates/delete", data=_auth(alice, template_id="t2"))

    assert resp.status_code == 404
    assert mongo["RMN"]["template"].find_one({"template_id": "t2"})["template_name"] == "Bobs"
    assert os.path.exists(path)
    os.remove(path)


def test_delete_cannot_remove_a_default_template(client, alice, app_module_fixture):
    mongo = app_module_fixture.mongo
    _template(mongo, "d1", "alice", "Example: Exam", locked=True)
    assert client.post("/templates/delete", data=_auth(alice, template_id="d1")).status_code == 404
    assert mongo["RMN"]["template"].find_one({"template_id": "d1"}) is not None


def test_another_users_template_cannot_be_read(client, alice, app_module_fixture):
    # info, download and source used to look the id up alone; ids come back
    # from /template/info and travel in share links
    mongo = app_module_fixture.mongo
    _template(mongo, "t2", "bob", "Bobs", src="/nonexistent/src.tex")
    for route in ("/templates/info", "/templates/download", "/templates/download/src"):
        assert client.post(route, data=_auth(alice, template_id="t2")).status_code == 404, route


def test_locked_default_template_is_readable_by_everyone(client, alice, app_module_fixture):
    mongo = app_module_fixture.mongo
    storage = app_module_fixture.storage
    _template(mongo, "d1", "admin", "Default", locked=True)
    path = storage.abs_path("templates/d1.pdf")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(b"%PDF-1.4 default")
    try:
        assert client.post("/templates/info", data=_auth(alice, template_id="d1")).status_code == 200
        resp = client.post("/templates/download", data=_auth(alice, template_id="d1"))
        assert resp.status_code == 200
        assert resp.data == b"%PDF-1.4 default"
    finally:
        os.remove(path)


def test_unknown_template_download_is_a_404_not_a_500(client, alice):
    assert client.post("/templates/download", data=_auth(alice, template_id="nope")).status_code == 404
    assert client.post("/templates/download/src", data=_auth(alice, template_id="nope")).status_code == 404


def test_a_missing_rendered_image_falls_back_to_the_upload_and_renders_again(
        client, alice, app_module_fixture):
    # the storage sweep deleted every rendered image as an orphan, and the
    # download answered 500: the template could not be opened any more
    mongo = app_module_fixture.mongo
    storage = app_module_fixture.storage
    _template(mongo, "d1", "admin", "Default", locked=True,
              template_rendered_file_id="templates/d1-rendered.png")
    path = storage.abs_path("templates/d1.pdf")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(b"%PDF-1.4 default")
    try:
        resp = client.post("/templates/download", data=_auth(alice, template_id="d1"))
        assert resp.status_code == 200
        assert resp.data == b"%PDF-1.4 default"
        doc = mongo["RMN"]["template"].find_one({"template_id": "d1"})
        assert "template_rendered_file_id" not in doc
        queue = [json.loads(p) for p in template_service.redis.lrange("job_queue", 0, -1)]
        assert {"template_id": "d1"} in queue
    finally:
        os.remove(path)


def test_a_template_without_any_image_is_a_404_not_a_500(client, alice, app_module_fixture):
    _template(app_module_fixture.mongo, "t1", "alice", "Mine")
    assert client.post("/templates/download", data=_auth(alice, template_id="t1")).status_code == 404
