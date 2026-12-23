"""界面契约测试：内置示例文档、工作台关键控件、静态资源与状态耗时字段。"""
from __future__ import annotations

import io
import time

import pytest

from src.app_factory import create_app

SAMPLE_MD = """# 产品说明

这是一个示例段落，用于演示翻译流程。

| 组件 | 要求 |
| --- | --- |
| 内存 | 8 GB |

```python
print("hi")
```
"""


@pytest.fixture()
def app(tmp_path):
    app = create_app(data_dir=tmp_path / "data", start_cleanup=False)
    app.config.update(TESTING=True)
    return app


@pytest.fixture()
def client(app):
    return app.test_client()


def _upload(client, markdown: str = SAMPLE_MD) -> dict:
    response = client.post(
        "/api/uploads",
        data={"type": "file", "file": (io.BytesIO(markdown.encode("utf-8")), "guide.md")},
        content_type="multipart/form-data",
    )
    assert response.status_code == 200, response.data
    return response.get_json()


def _wait(client, task_id: str, timeout: float = 60.0) -> dict:
    deadline = time.time() + timeout
    last = {}
    while time.time() < deadline:
        last = client.get(f"/api/tasks/{task_id}/status").get_json()
        if last["state"] in ("SUCCESS", "FAILURE", "STOPPED"):
            return last
        time.sleep(0.15)
    raise AssertionError(f"任务超时未结束: {last}")


# ------------------------------------------------------------------ 示例文档
def test_meta_exposes_sample_document_and_it_is_served(client):
    payload = client.get("/api/meta").get_json()
    sample = payload["sample"]
    assert sample["available"] is True
    assert sample["filename"].endswith(".md")
    assert sample["url"].startswith("/static/")
    response = client.get(sample["url"])
    assert response.status_code == 200
    text = response.data.decode("utf-8")
    # 示例文档需覆盖标题、表格、代码块，才能体现完整排版能力
    assert text.startswith("# ")
    assert "| --- |" in text
    assert "```" in text


def test_index_page_contains_workspace_controls(client):
    html = client.get("/").data.decode("utf-8")
    for marker in (
        'id="language-grid"',
        'id="use-sample"',
        'id="result-summary"',
        'id="log-copy"',
        'id="preview-open"',
        'id="preview-chips"',
        'id="history-meta"',
        'id="history-more"',
    ):
        assert marker in html, f"缺少界面控件: {marker}"
    # 目标语言由卡片网格承载，不再是下拉选择
    assert 'id="target-language"' not in html


def test_static_scripts_served_with_new_modules(client):
    workspace = client.get("/static/js/workspace.js")
    assert workspace.status_code == 200
    script = workspace.data.decode("utf-8")
    assert "renderLanguages" in script
    assert "useSample" in script
    conversion = client.get("/static/js/conversion.js").data.decode("utf-8")
    assert "renderSummary" in conversion
    css = client.get("/static/css/app.css").data.decode("utf-8")
    assert ".lang-grid" in css and ".theme-thumb" in css


def test_bilingual_preview_actually_translates(client):
    """双语预览必须渲染译文配对：回归「bilingual 模式误退化为原文」的缺陷。"""
    from pypdf import PdfReader

    client.put("/api/settings", json={"mock_enabled": True})
    payload = _upload(client, "# Title\n\nThis is a sample paragraph used to demonstrate the translation workflow.\n")
    response = client.post(
        f"/api/tasks/{payload['task_id']}/preview",
        json={
            "file": "guide.md",
            "mode": "bilingual",
            "target_language": "French",
            "bilingual_layout": "side_by_side",
            "theme": "default",
            "document": {"cover": False, "toc": False, "header": False, "page_number": False},
        },
    )
    assert response.status_code == 200, response.data
    assert response.data.startswith(b"%PDF")
    reader = PdfReader(io.BytesIO(response.data))
    text = "\n".join((page.extract_text() or "") for page in reader.pages)
    assert "【FR】" in text  # 离线引擎对法语译文加的前缀，证明译文的块被渲染进了预览
    assert "sample paragraph" in text  # 原文块同样存在（双语对照）


# ------------------------------------------------------------------ 状态耗时
def test_status_reports_elapsed_ms_without_breaking_contract(client):
    client.put("/api/settings", json={"mock_enabled": True})
    task_id = _upload(client)["task_id"]
    before = client.get(f"/api/tasks/{task_id}/status").get_json()
    assert before["elapsed_ms"] == 0  # 未启动的任务耗时为 0

    response = client.post(f"/api/tasks/{task_id}/start", json={"export_mode": "original", "theme": "default"})
    assert response.status_code == 202
    status = _wait(client, task_id)
    assert status["state"] == "SUCCESS", status
    assert isinstance(status["elapsed_ms"], int)
    assert status["elapsed_ms"] > 0

    detail = client.get(f"/api/tasks/{task_id}").get_json()["task"]
    assert detail["elapsed_ms"] >= status["elapsed_ms"]
