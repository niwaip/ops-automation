"""Keep PDF output authorization and page requirements separate from source metadata."""

import re


from .analysis_request_text import user_instruction


def pdf_user_instruction(prompt):
    """Extract trusted user instruction text without transport envelope or attachment previews."""
    return user_instruction(prompt)


def pdf_page_requirement_text(prompt):
    # Numbers in either input or output filenames are never page-count clauses.
    text = pdf_user_instruction(prompt)
    return re.sub(
        r'[^\s，。；：:、\n\"\'“”‘’《》`]+\.(?:pdf|docx?|pptx?|xlsx?|txt|md)(?![a-zA-Z0-9])',
        '<FILE_REF>', text, flags=re.I)


def requests_pdf_output(prompt, expected_deliverables=None):
    from .intent_contract import extract_source_and_target_artifacts, is_term_negated
    from .skill_router import is_text_only_request

    request = pdf_user_instruction(prompt)
    if is_text_only_request(request) or is_term_negated(request, 'pdf'):
        return False
    if any(str(ext).lower() == '.pdf' for ext in (expected_deliverables or [])):
        return True
    _, targets, _ = extract_source_and_target_artifacts(request)
    return '.pdf' in targets
