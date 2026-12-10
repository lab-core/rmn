from flask import json, send_file

from utils.responses import Response
from pathlib import Path
from pypdf import PdfWriter, PdfReader
from pdf2image import convert_from_path
from werkzeug.utils import secure_filename
import datetime as dt
import uuid
import os

from rmn_common.storage import TEMPLATE_DIR
from utils.box_converter import convert_box_to_dict, convert_box_to_list
from utils.clients import redis_client


TEMP_FOLDER = Path(__file__).resolve().parent.joinpath("temp")

redis = redis_client()

# a render queued longer ago than this is taken as lost (an executor that
# died on it): the template is not shown as being rendered forever
RENDER_TIMEOUT = dt.timedelta(minutes=10)


def render_pending(template: dict) -> bool:
    """Whether the executor has not drawn ``template``'s zones yet.

    Its ``n_questions`` is the one of its previous zones until then: the task
    form waits for the render instead of taking it.

    Args:
        template: The template document.

    Returns:
        True while a render queued less than ``RENDER_TIMEOUT`` ago is not
        done.
    """
    queued = template.get("render_queued_at")
    if queued is None:
        return False
    if queued.tzinfo is None:  # pymongo hands back naive UTC datetimes
        queued = queued.replace(tzinfo=dt.UTC)
    return dt.datetime.now(dt.UTC) - queued < RENDER_TIMEOUT


class TemplateService():

    def create_user_template(request, db, storage):
        print(request.files)
        if not request.files:
            return Response(
                response=json.dumps({"response": f"Error: No file provided."}),
                status=400,
            )
        if "template_file" not in request.files:
            return Response(
                response=json.dumps({"response": f"Error: Template file not provided."}),
                status=400,
            )

        if not os.path.exists(TEMP_FOLDER):
            os.makedirs(TEMP_FOLDER)
        template_file = request.files.get("template_file")
        template_file_name = secure_filename(template_file.filename) or "template.pdf"
        # unique: two users uploading "template.pdf" at once shared the path
        temp_template_file_name = str(TEMP_FOLDER.joinpath(f"{uuid.uuid4()}_{template_file_name}"))
        # create_template renders the page to a png beside the pdf and moves
        # only the png to the storage: both are removed here whatever happens,
        # they used to pile up in the temp folder, on success as on failure
        temp_files = [temp_template_file_name, temp_template_file_name.rsplit(".", 1)[0] + ".png"]
        try:
            try:
                # closed before create_template reads it back: the bare FileIO
                # this replaces was never closed
                with open(temp_template_file_name, "wb") as f:
                    template_file.save(f)
            except Exception as e:
                print(e)
                return Response(response=json.dumps({"response": "Error: Failed to download files."}), status=500)

            response, code = TemplateService.create_template(request.form, temp_template_file_name, db, storage)
        finally:
            for temp_file in temp_files:
                if os.path.exists(temp_file):
                    os.remove(temp_file)
        # create_template answers an error with a bare message and a success
        # with the template: both belong in the usual envelope
        return Response(response=json.dumps({"response": response}), status=code)

    def create_template(request_form, template_file_name, db, storage, locked=False, dpi=300):

        if "user_id" not in request_form:
            return f"Error: user_id not provided.", 400

        template_name = request_form['template_name'] if "template_name" in request_form else ""
        user_id = str(request_form["user_id"])

        # Define db and collection used
        collection = db["template"]

        template_id = str(uuid.uuid4())

        try:
            # keep only the page needed
            infile = PdfReader(template_file_name)
            output = PdfWriter()
            page = int(request_form.get("template_page", '0'))
            output.add_page(infile.pages[page])
            with open(template_file_name, 'wb') as f:
                output.write(f)
            # transform to image
            img = convert_from_path(template_file_name, dpi=dpi, first_page=0, last_page=1)[0]
            img_filepath = template_file_name.rsplit(".", 1)[0] + ".png"
            print("save image to", img_filepath)
            img.save(img_filepath)
            # move png to storage
            template_file_id = os.path.join(TEMPLATE_DIR, f'{template_id}.png')
            storage.move_to(img_filepath, template_file_id)

        except Exception as e:
            print(e)
            return f"Error: Failed to upload files to storage.", 500

        template = {
            "user_id": user_id,
            "template_id": template_id,
            "template_name": str(template_name),
            "template_file_id": template_file_id,
            "locked": locked
        }

        if "grade_box" in request_form:
            grade_box = request_form['grade_box']
            if not locked:
                grade_box = convert_box_to_list(json.loads(grade_box))
            template["grade_box"] = grade_box
        if "matricule_box" in request_form:
            matricule_box = request_form['matricule_box']
            if not locked:
                matricule_box = convert_box_to_list(json.loads(matricule_box))
            template["matricule_box"] = matricule_box

        if locked:
            template["src"] = request_form['src']

        render = "grade_box" in request_form or "matricule_box" in request_form
        if render:
            template["render_queued_at"] = dt.datetime.now(dt.UTC)

        try:
            print(template)
            collection.insert_one(template)
        except Exception as e:
            print(e)
            return f"Error: Failed to insert in MongoDB.", 500

        if render:
            redis.lpush("job_queue", json.dumps({"template_id": template_id}))

        temp = {
            "template_id": template_id,
            "template_name": str(template_name)
        }
        return temp, 200

    def delete_template(user_id, request, db, storage):
        request_form = request.form

        if "template_id" not in request_form:
            return Response(
                response=json.dumps({"response": f"Error: template_id not provided."}),
                status=400,
            )

        template_id = str(request_form["template_id"])
        collection = db["template"]
        # scoped to the owner: a template id is not a secret (it comes back
        # from /template/info), and the locked default templates are shared
        template = collection.find_one({"template_id": template_id, "user_id": user_id, "locked": {"$ne": True}})
        if template is None:
            return Response(response=json.dumps({"error": f"Cannot delete template {template_id}"}), status=404)

        storage.remove(template["template_file_id"])
        if "template_rendered_file_id" in template:
            storage.remove(template["template_rendered_file_id"])
        collection.delete_one({"template_id": template_id, "user_id": user_id})

        return Response(response=json.dumps({"response": "OK"}), status=200)

    def delete_templates(user_id, db, storage):
        collection = db["template"]
        templates = collection.find({"user_id": user_id, "locked": {"$ne": True}})
        for t in templates:
            storage.remove(t["template_file_id"])
            if "template_rendered_file_id" in t:
                storage.remove(t["template_rendered_file_id"])
        collection.delete_many({"user_id": user_id})

    def get_all_template_info(request, db):
        request_form = request.form

        if "user_id" not in request_form:
            return Response(
                response=json.dumps({"response": f"Error: user_id not provided."}),
                status=400,
            )


        user_id = str(request_form["user_id"])

        if not os.path.exists(TEMP_FOLDER):
            os.makedirs(TEMP_FOLDER)


        # Define db and collection used

        collection = db["template"]

        templates = collection.find({"user_id": user_id})

        user_templates = {
            template['template_name']: {
                "template_name": template['template_name'],
                "template_id": template['template_id'],
                "n_questions": template.get('n_questions'),
                "has_matricule_box": bool(template.get('matricule_box')),
                "rendering": render_pending(template),
                "locked": False
            }
            for template in templates
        }

        def_templates = collection.find({"locked": True})
        for template in def_templates:
            src_name = os.path.basename(template['src'])
            if template['template_name'] in user_templates:
                user_templates[template['template_name']]['src_name'] = src_name
            else:
                user_templates[template['template_name']] = {
                    "template_name": template['template_name'],
                    "template_id": template['template_id'],
                    "n_questions": template.get('n_questions'),
                    "has_matricule_box": bool(template.get('matricule_box')),
                    "rendering": render_pending(template),
                    "locked": True,
                    "src_name": src_name
                }

        user_templates_list = list(sorted(user_templates.values(), key=lambda d: (not d.get('locked'), d['template_name'])))

        return Response(response=json.dumps({"response": user_templates_list}), status=200)

    # fields of a template document that belong to its row, not to its layout:
    # a copy gets its own
    _OWN_FIELDS = ("_id", "user_id", "template_id", "template_name", "template_file_id",
                   "template_rendered_file_id", "locked", "copied_from",
                   "render_queued_at")

    @staticmethod
    def copy_for_user(template_id, user_id, db, storage):
        """A template of ``user_id``'s own with the layout of ``template_id``.

        A task shared with a colleague points at its owner's templates, which
        the colleague can neither list nor edit; duplicating it gives them a
        copy instead: the image, the rendered image and the boxes, under a new
        id. The copy remembers its source (``copied_from``), so duplicating
        another task with the same template reuses it rather than piling up
        copies. The user's own templates and the locked defaults are returned
        as they are.

        Args:
            template_id: The template the task was created with.
            user_id: The user who will own the new task.
            db: The ``RMN`` database.
            storage: The storage tree holding the template images.

        Returns:
            ``(template_id, template_name)`` to create the task with, or
            ``None`` when ``template_id`` does not exist any more.
        """
        collection = db["template"]
        source = collection.find_one({"template_id": template_id})
        if source is None:
            return None
        if source.get("locked") or source.get("user_id") == user_id:
            return source["template_id"], source["template_name"]
        copy = collection.find_one({"user_id": user_id, "copied_from": template_id})
        if copy is not None:
            return copy["template_id"], copy["template_name"]

        # the template list is keyed by name: a copy must not hide one of theirs
        taken = {
            t["template_name"]
            for t in collection.find({"user_id": user_id}, {"template_name": 1})
        }
        name = source["template_name"]
        if name in taken:
            name = f"{source['template_name']} ({source['user_id']})"
            n = 2
            while name in taken:
                name = f"{source['template_name']} ({source['user_id']} {n})"
                n += 1

        new_id = str(uuid.uuid4())
        extension = os.path.splitext(source["template_file_id"])[1] or ".png"
        template = {
            k: v for k, v in source.items() if k not in TemplateService._OWN_FIELDS
        }
        template.update({
            "user_id": user_id,
            "template_id": new_id,
            "template_name": name,
            "locked": False,
            "copied_from": template_id,
            # same extension: an old template may be a pdf, which the executor
            # reads too
            "template_file_id": os.path.join(TEMPLATE_DIR, new_id + extension),
        })
        storage.copy_inside(source["template_file_id"], template["template_file_id"])
        rendered = source.get("template_rendered_file_id")
        if rendered and os.path.isfile(storage.abs_path(rendered)):
            template["template_rendered_file_id"] = os.path.join(
                TEMPLATE_DIR, f"{new_id}-rendered.png"
            )
            storage.copy_inside(rendered, template["template_rendered_file_id"])
        render = "template_rendered_file_id" not in template and (
            "grade_box" in template or "matricule_box" in template)
        if render:
            template["render_queued_at"] = dt.datetime.now(dt.UTC)
        collection.insert_one(template)
        if render:
            # the source was never rendered: let the executor draw the boxes
            redis.lpush("job_queue", json.dumps({"template_id": new_id}))
        return new_id, name

    @staticmethod
    def task_zones_error(
        db, front_template_id: str, regular_template_id: str | None, correcting: bool
    ) -> str | None:
        """Why a task on these templates would read nothing, None when fine.

        A zone a template does not have is not read (the executor has no
        default box any more): the matricule needs an identification zone on
        the cover or on the later-pages template, and the correction needs
        the questions zone of the cover. A template that cannot be found is
        not judged here.

        Args:
            db: The RMN database.
            front_template_id: The cover template.
            regular_template_id: The later-pages template, None when the
                later pages are not read.
            correcting: Whether the task grades the copies.

        Returns:
            The reason, in French for the user; None when nothing is missing.
        """
        def find(template_id):
            if not template_id:
                return None
            return db["template"].find_one(
                {"template_id": template_id},
                {"matricule_box": 1, "grade_box": 1, "template_name": 1},
            )

        front = find(front_template_id)
        regular = find(regular_template_id)
        if front is None or (regular_template_id and regular is None):
            return None
        if not front.get("matricule_box") and not (regular or {}).get("matricule_box"):
            return ("le matricule ne peut être lu nulle part : aucun des templates "
                    "n'a de zone d'identification.")
        if correcting and not front.get("grade_box"):
            return (f"le template {front.get('template_name', '')} n'a pas de zone "
                    "de questions : ajoutez-en une pour corriger.")
        return None

    @staticmethod
    def readable_by(template_id, user_id):
        """The query for a template ``user_id`` may read: own, or a locked default.

        Info, download and source used to look the id up alone, so any user
        could read any template (ids come back from /template/info and travel
        in share links).
        """
        return {"template_id": template_id, "$or": [{"user_id": user_id}, {"locked": True}]}

    def get_template_info(user_id, request, db):
        request_form = request.form

        if "user_id" not in request_form:
            return Response(
                response=json.dumps({"response": f"Error: user_id not provided."}),
                status=400,
            )
        if "template_id" not in request_form:
            return Response(
                response=json.dumps({"response": f"Error: template_id not provided."}),
                status=400,
            )

        template_id = str(request_form["template_id"])
        collection = db["template"]

        template = collection.find_one(TemplateService.readable_by(template_id, user_id))
        if template is None:
            return Response(response=json.dumps({"response": "Error: template not found."}), status=404)

        template_resp = {
            "template_name": template['template_name'],
            "template_id": template['template_id'],
            "matricule_box": convert_box_to_dict(template.get('matricule_box')),
            "grade_box": convert_box_to_dict(template.get('grade_box')),
            "n_questions": template.get('n_questions'),
            "locked": template.get('locked') and template['user_id'] != user_id,
        }

        return Response(response=json.dumps({"response": template_resp}), status=200)

    def download_template_file(user_id, request, db, storage):
        request_form = request.form

        #
        if "template_id" not in request_form:
            return Response(
                response=json.dumps({"response": f"Error: template_id not provided."}),
                status=400,
            )

        template_id = str(request_form["template_id"])
        template = db["template"].find_one(TemplateService.readable_by(template_id, user_id))
        if template is None:
            return Response(response=json.dumps({"response": "Error: template not found."}), status=404)
        spath = template.get("template_rendered_file_id")
        if spath and not os.path.isfile(storage.abs_path(spath)):
            # the rendered image is gone (the storage sweep used to delete
            # them all): show the upload and draw the boxes again, instead of
            # a 500 that left the template impossible to open
            print(f"Rendered image {spath} of template {template_id} is missing: render it again.")
            db["template"].update_one(
                {"template_id": template_id}, {"$unset": {"template_rendered_file_id": ""}}
            )
            redis.lpush("job_queue", json.dumps({"template_id": template_id}))
            spath = None
        spath = spath or template["template_file_id"]
        if not os.path.isfile(storage.abs_path(spath)):
            print(f"Image {spath} of template {template_id} is missing.")
            return Response(response=json.dumps({"response": "Error: template image not found."}), status=404)
        print("template file path:", spath)

        # Save file to local (unique name: a concurrent download removed the
        # file under the first request)
        os.makedirs(TEMP_FOLDER, exist_ok=True)
        filepath = str(TEMP_FOLDER.joinpath(f"{uuid.uuid4()}_{template_id}"))
        # # convert to image if pdf
        # if spath.endswith(".pdf"):
        #     img = convert_from_path(storage.abs_path(spath), dpi=300, first_page=0, last_page=1)[0]
        #     filepath = filepath.rsplit(".", 1)[0] + ".png"
        #     print("save image to", filepath)
        #     img.save(filepath)
        # else:
        storage.copy_from(spath, filepath)

        file_send = send_file(filepath)

        os.remove(filepath)

        return file_send

    def download_template_source(user_id, request, db):
        request_form = request.form

        #
        if "template_id" not in request_form:
            return Response(
                response=json.dumps({"response": f"Error: template_id not provided."}),
                status=400,
            )

        template_id = str(request_form["template_id"])
        template = db["template"].find_one(TemplateService.readable_by(template_id, user_id))
        if template is None:
            return Response(response=json.dumps({"response": "Error: template not found."}), status=404)

        if 'src' not in template:
            return Response(
                response=json.dumps({"response": f"Error: source not found."}),
                status=400,
            )

        return send_file(template['src'])

    def change_template_info(request, db):
        request_form = request.form

        required_fields = {"template_id", "template_name", "user_id"}
        if not set(request_form.keys()) >= required_fields:
            return Response(
                response=json.dumps({"response": "Error: Missing value in request form"}),
                status=400,
            )

        user_id = request_form['user_id']
        template_name = request_form['template_name']
        template_id = str(request_form["template_id"])
        update_fields = {"template_name": template_name}

        if "matricule_box" in request_form:
            matricule_box = convert_box_to_list(json.loads(request_form['matricule_box']))
            update_fields["matricule_box"] = matricule_box

        if "grade_box" in request_form:
            grade_box = convert_box_to_list(json.loads(request_form['grade_box']))
            update_fields["grade_box"] = grade_box

        collection = db["template"]

        # scoped to the owner, so another user's template matches nothing:
        # that used to answer "OK" and still queue a render of it
        current = collection.find_one({"template_id": template_id, "user_id": user_id})
        if current is None:
            return Response(
                response=json.dumps({"response": "Error: template not found."}),
                status=404,
            )

        # a template without any zone reads nothing: the recogniser fell back
        # on default boxes that have nothing to do with the uploaded page. Only
        # checked when zones are sent: an old template without any must still
        # be renamed
        boxes = {**current, **update_fields}
        zones_sent = "matricule_box" in request_form or "grade_box" in request_form
        if zones_sent and not boxes.get("matricule_box") and not boxes.get("grade_box"):
            return Response(
                response=json.dumps({
                    "response": "Error: a template needs an identification "
                                "or a questions zone."
                }),
                status=400,
            )
        # its number of questions is stale until the executor drew the zones
        update_fields["render_queued_at"] = dt.datetime.now(dt.UTC)

        result = collection.update_one(
            {"template_id": template_id, "user_id": user_id},
            {
                "$set": update_fields
            })
        if result.matched_count == 0:
            return Response(response=json.dumps({"response": "Error: template not found."}), status=404)

        redis.lpush("job_queue", json.dumps({"template_id": template_id}))

        return Response(response=json.dumps({"response": "OK"}), status=200)

    def add_default_templates(user_id, db, storage):
        from default_templates.config import default_templates

        # get default templates already defined
        collection = db["template"]
        def_templates_docs = {t['template_name']: t for t in collection.find({"locked": True})}
        print("Default templates:", def_templates_docs)

        # check templates to add
        template_added = []
        print("Default templates to add:", default_templates)
        for name, template in default_templates.items():
            name = f"Example: {name}"
            if name in def_templates_docs:
                print('Remove', name)
                temp = def_templates_docs[name]
                storage.remove(temp["template_file_id"])
                if "template_rendered_file_id" in temp:
                    storage.remove(temp["template_rendered_file_id"])
                collection.delete_one({"template_name": name, "locked": True})

            req = {
                'user_id': user_id,
                'template_name': name,
                'src': template['src']
            }
            if template.get('grade_box'):
                req['grade_box'] = template.get('grade_box')
            if template.get('matricule_box'):
                req['matricule_box'] = template.get('matricule_box')

            filename = template['src'].rsplit('.', 1)[0] + ".pdf"

            resp, code = TemplateService.create_template(req, filename, db, storage, True)
            if code != 200:
                return Response(response=json.dumps({"response": resp}), status=code)

            template_added.append(resp)

        return Response(response=json.dumps({"response": template_added}), status=200)
