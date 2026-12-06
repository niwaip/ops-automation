"""Environment and path resolution with zero host-runtime coupling."""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Optional


@dataclass(frozen=True)
class VlmConfig:
    """OpenAI-compatible multimodal endpoint configuration."""

    base_url: str
    api_key: str
    reasoning_model: str
    ocr_model: str


def resolve_vlm_config(
    *,
    ocr_model: Optional[str] = None,
    reasoning_model: Optional[str] = None,
) -> VlmConfig:
    """Resolves VLM endpoint, key, and dual-model slots from standard env vars."""
    base_url = (
        os.environ.get("REPORT_VLM_BASE_URL")
        or os.environ.get("OPENAI_BASE_URL")
        or os.environ.get("DEEPSEEK_BASE_URL")
        or "http://ops-ai-orchestrator:3007/ai/proxy/v1"
    ).rstrip("/")
    api_key = (
        os.environ.get("REPORT_VLM_API_KEY")
        or os.environ.get("OPENAI_API_KEY")
        or os.environ.get("DEEPSEEK_API_KEY")
        or "sandbox-user-token-local"
    )
    default_model = os.environ.get("DSH_MODEL") or "default"
    r_model = reasoning_model or os.environ.get("REPORT_REASONING_MODEL") or default_model
    o_model = ocr_model or os.environ.get("REPORT_OCR_MODEL") or r_model
    return VlmConfig(
        base_url=base_url,
        api_key=api_key,
        reasoning_model=r_model,
        ocr_model=o_model,
    )


def get_skill_root() -> Path:
    return Path(__file__).resolve().parent.parent.parent


def get_skill_profiles_dir() -> Path:
    return get_skill_root() / "profiles"


def get_workspace_store_dir(workspace: Optional[str] = None) -> Path:
    ws = workspace or os.environ.get("WORKSPACE") or os.getcwd() or "/workspace"
    return Path(ws).resolve() / ".report-analyst"
