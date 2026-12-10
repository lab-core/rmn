import os

DIR = os.path.abspath(os.path.dirname(__file__))

default_templates = {
    "Page de couverture": {
        "src": os.path.join(DIR, 'couverture', 'page_couverture_exam.docx'),
        'grade_box': [0.82, .96, 0.15, 0.55],
        'matricule_box': [0.05, 0.85, 0.15, 0.35]
    },
    # the cover of the Polytechnique "Cahier de réponses" (MTH1007, final
    # exam A26): the grades in the "Réservé" table, the identification rows
    "Cahier de réponses": {
        "src": os.path.join(DIR, 'cahier', 'cahier_reponses_couverture.pdf'),
        'grade_box': [0.82, 0.97, 0.16, 0.37],
        'matricule_box': [0.09, 0.82, 0.16, 0.24]
    },
    "Page intérieure": {
        "src": os.path.join(DIR, 'interieur', 'template_exam.tex'),
        'matricule_box': [0.55, 0.95, 0.05, 0.13]
    }
}
