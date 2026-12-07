"""上传 → 地址解析 → 生成请求 链路测试。

不依赖真实 Agnes 服务：通过 monkeypatch 替换 AgnesBaseService._post 请求层，
捕获最终发往 Agnes 的 payload 进行断言。

覆盖：
1. 上传自造小图片 → 图生图（edit）：image 字段为 data URL 且 MIME 与压缩后格式（JPEG）一致
2. 上传两张自造小图片 → 多图合成（compose）：逐张内联为 data URL
3. 本机地址但文件不存在：返回可诊断的失败，且不会向 Agnes 发起请求
4. 外部 http/https 地址：原样透传
"""

import base64
import io

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.main import app
from app.services.agnes_image import AgnesImageService
from app.services.base import AgnesBaseService


class _FakeAgnesResponse:
    """模拟 Agnes 图像接口的成功响应。"""

    status_code = 200
    text = '{"data": [{"url": "https://cdn.example.com/generated.png"}]}'

    def json(self):
        return {"data": [{"url": "https://cdn.example.com/generated.png"}]}


@pytest.fixture
def captured_payloads(monkeypatch):
    """替换请求层：不真正发 HTTP 请求，记录所有 payload。"""
    calls = []

    async def fake_post(self, url, json=None, timeout=None):
        calls.append({"url": url, "json": json})
        return _FakeAgnesResponse()

    monkeypatch.setattr(AgnesBaseService, "_post", fake_post)
    return calls


@pytest.fixture
def client():
    # 不使用 with 语句，避免触发 lifespan（init_db / 打开浏览器）
    return TestClient(app)


def _make_image_bytes(width=800, height=600, fmt="PNG", color=(123, 222, 64)) -> bytes:
    img = Image.new("RGB", (width, height), color)
    buf = io.BytesIO()
    img.save(buf, format=fmt)
    return buf.getvalue()


def _upload(client, fmt="PNG", color=(123, 222, 64)) -> str:
    """上传一张自造图片（>512px，会触发压缩并统一转为 JPEG），返回服务端 URL。"""
    resp = client.post(
        "/api/image/upload",
        files={"file": (f"ref.{fmt.lower()}", _make_image_bytes(fmt=fmt, color=color), f"image/{fmt.lower()}")},
    )
    assert resp.status_code == 200, resp.text
    url = resp.json()["url"]
    assert url.startswith("http://localhost:5180/api/image/local/")
    return url


def _assert_jpeg_data_url(value: str):
    assert value.startswith("data:image/jpeg;base64,"), value[:80]
    raw = base64.b64decode(value.split(",", 1)[1])
    # JPEG SOI 魔数：与落盘后的真实格式一致
    assert raw[:3] == b"\xff\xd8\xff"


def test_upload_then_edit_inlines_jpeg_data_url(client, captured_payloads):
    url = _upload(client, fmt="PNG")

    resp = client.post(
        "/api/image/edit",
        json={"image_url": url, "prompt": "把背景换成蓝色", "size": "1024x768"},
    )
    assert resp.status_code == 200, resp.text

    assert len(captured_payloads) == 1
    image_field = captured_payloads[0]["json"]["extra_body"]["image"]
    assert len(image_field) == 1
    _assert_jpeg_data_url(image_field[0])


def test_upload_then_compose_inlines_each_image(client, captured_payloads):
    url_a = _upload(client, fmt="PNG", color=(255, 0, 0))
    url_b = _upload(client, fmt="PNG", color=(0, 0, 255))

    resp = client.post(
        "/api/image/compose",
        json={"image_urls": [url_a, url_b], "prompt": "把两张图合成一张", "size": "1024x768"},
    )
    assert resp.status_code == 200, resp.text

    assert len(captured_payloads) == 1
    image_field = captured_payloads[0]["json"]["extra_body"]["image"]
    assert len(image_field) == 2
    for value in image_field:
        _assert_jpeg_data_url(value)
    # 逐张处理：两张图内容不同，内联结果也应不同
    assert image_field[0] != image_field[1]


def test_local_url_with_missing_file_fails_diagnosably(client, captured_payloads):
    missing = "http://localhost:5180/api/image/local/does-not-exist.jpg"
    resp = client.post(
        "/api/image/edit",
        json={"image_url": missing, "prompt": "改一下", "size": "1024x768"},
    )
    assert resp.status_code == 404, resp.text
    detail = resp.json()["detail"]
    assert "does-not-exist.jpg" in detail
    # 不得静默透传给模型：请求层不应被调用
    assert captured_payloads == []


def test_external_url_is_passed_through(client, captured_payloads):
    external = "https://example.com/some/image.png"
    resp = client.post(
        "/api/image/edit",
        json={"image_url": external, "prompt": "改一下", "size": "1024x768"},
    )
    assert resp.status_code == 200, resp.text

    assert len(captured_payloads) == 1
    image_field = captured_payloads[0]["json"]["extra_body"]["image"]
    assert image_field == [external]


def test_compose_with_external_url_passes_it_through(client, captured_payloads):
    local_url = _upload(client, fmt="PNG")
    external = "https://example.com/other.webp"

    resp = client.post(
        "/api/image/compose",
        json={"image_urls": [local_url, external], "prompt": "合成", "size": "1024x768"},
    )
    assert resp.status_code == 200, resp.text

    image_field = captured_payloads[0]["json"]["extra_body"]["image"]
    _assert_jpeg_data_url(image_field[0])
    assert image_field[1] == external


# ---------------------------------------------------------------------------
# _resolve_image_url 单元级覆盖：本机主机名变体、端口、缺失文件、外部地址
# ---------------------------------------------------------------------------

def test_resolve_recognizes_all_local_hosts(tmp_path, monkeypatch):
    from app.services import agnes_image as agnes_image_module

    payload = _make_image_bytes(width=64, height=64, fmt="JPEG")
    (tmp_path / "pic.jpg").write_bytes(payload)
    monkeypatch.setattr(agnes_image_module, "UPLOAD_DIR", tmp_path)

    svc = AgnesImageService()
    for host in ("localhost", "127.0.0.1", "0.0.0.0"):
        for port in ("", ":5180"):
            resolved = svc._resolve_image_url(f"http://{host}{port}/api/image/local/pic.jpg")
            assert resolved.startswith("data:image/jpeg;base64,"), host + port
            assert base64.b64decode(resolved.split(",", 1)[1]) == payload


def test_resolve_missing_file_raises():
    from app.core.exceptions import LocalImageNotFoundException

    svc = AgnesImageService()
    with pytest.raises(LocalImageNotFoundException):
        svc._resolve_image_url("http://127.0.0.1:5180/api/image/local/nope.png")


def test_resolve_external_url_untouched():
    svc = AgnesImageService()
    external = "https://cdn.example.com/a/b.png?x=1"
    assert svc._resolve_image_url(external) == external
