import logging
import base64
import re
from pathlib import Path

from ..core.config import settings
from ..core.exceptions import AgnesAPIException, LocalImageNotFoundException
from .base import AgnesBaseService

logger = logging.getLogger("baimo")

UPLOAD_DIR = Path(__file__).resolve().parent.parent.parent / "data" / "uploads"

# 仅 localhost / 127.0.0.1 / 0.0.0.0（可带端口）的 http(s) 地址视为本机地址
_LOCAL_URL_RE = re.compile(
    r"^https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?(/[^\s]*)$",
    re.IGNORECASE,
)


def _sniff_image_mime(file_path: Path) -> str:
    """按文件真实内容（魔数）识别 MIME，与落盘后的实际格式保持一致。"""
    with open(file_path, "rb") as f:
        header = f.read(16)
    if header.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if header.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if header[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if header[:4] == b"RIFF" and header[8:12] == b"WEBP":
        return "image/webp"
    raise AgnesAPIException(f"无法识别的图片格式: {file_path.name}")


class AgnesImageService(AgnesBaseService):
    """Agnes AI 图像生成服务。

    官方文档：image 参数统一放在 extra_body 中（2.0-flash 和 2.1-flash 相同）。
    response_format 也必须在 extra_body 中。
    """
    BASE_URL = f"{settings.agnes_api_base}/v1/images/generations"
    MODEL_2_1_FLASH = "agnes-image-2.1-flash"
    MODEL_2_0_FLASH = "agnes-image-2.0-flash"

    async def _post_and_extract_url(self, payload: dict) -> str:
        logger.info(f"Calling image API: {self.BASE_URL}")
        logger.info(f"Payload size: {len(str(payload))} bytes")
        try:
            resp = await self._post(self.BASE_URL, json=payload)
            logger.info(f"Image API response: {resp.status_code}")
            
            if resp.status_code != 200:
                logger.error(f"Image API error: {resp.status_code} - {resp.text[:500]}")
                raise AgnesAPIException(f"Image API returned error ({resp.status_code})")
            
            data = resp.json()
            logger.info(f"Image API data: {data}")
            
            return data["data"][0]["url"]
        except AgnesAPIException:
            raise
        except (KeyError, IndexError, TypeError) as e:
            logger.error(f"Agnes Image API response parse error: {e}, response: {resp.text[:500]}")
            raise AgnesAPIException("Agnes API returned unparseable response")
        except Exception as e:
            logger.error(f"Image API exception: {e}")
            raise AgnesAPIException(str(e))

    def _resolve_image_url(self, image_url: str) -> str:
        """把图片地址解析为可交给模型的形式。

        - 本机地址（localhost/127.0.0.1/0.0.0.0，可带端口）：定位到上传目录中的
          文件并内联为 data URL，MIME 按文件真实格式识别；文件不存在时抛出
          LocalImageNotFoundException，绝不静默透传坏地址。
        - 其他 http/https 外部地址：原样透传。
        """
        m = _LOCAL_URL_RE.match(image_url)
        if not m:
            return image_url

        # 只取 URL 路径的文件名部分，在上传目录中查找（防止目录穿越）
        filename = Path(m.group(1)).name
        file_path = UPLOAD_DIR / filename
        if not file_path.is_file():
            logger.error(f"Image file not found: {file_path} (url: {image_url})")
            raise LocalImageNotFoundException(image_url, str(file_path))

        mime = _sniff_image_mime(file_path)
        raw_bytes = file_path.read_bytes()
        b64 = base64.b64encode(raw_bytes).decode()

        logger.info(
            f"Inlined local image: {file_path}, size: {len(raw_bytes)} bytes, "
            f"mime: {mime}, base64 length: {len(b64)}"
        )

        return f"data:{mime};base64,{b64}"

    async def generate(self, prompt: str, size: str = "1024x768", model: str = MODEL_2_1_FLASH, negative_prompt: str | None = None) -> str:
        """文生图 — model + prompt + size，response_format 在 extra_body 中。"""
        payload = {
            "model": model,
            "prompt": prompt,
            "size": size,
            "extra_body": {"response_format": "url"},
        }
        return await self._post_and_extract_url(payload)

    async def edit(self, image_url: str, prompt: str, size: str = "1024x768", model: str = MODEL_2_1_FLASH, negative_prompt: str | None = None) -> str:
        """图生图 — image 放在 extra_body 中（2.0-flash 和 2.1-flash 相同）。

        官方文档原文：
        - 2.0-flash: "image 数组放在 extra_body 中"
        - 2.1-flash: "请将输入图片放在 extra_body 的 image 数组中"
        """
        resolved_url = self._resolve_image_url(image_url)
        payload = {
            "model": model,
            "prompt": prompt,
            "size": size,
            "extra_body": {
                "image": [resolved_url],
                "response_format": "url",
            },
        }
        return await self._post_and_extract_url(payload)

    async def compose(self, image_urls: list[str], prompt: str, size: str = "1024x768", model: str = MODEL_2_0_FLASH) -> str:
        """多图合成 — image 数组放在 extra_body 中。"""
        resolved_urls = [self._resolve_image_url(u) for u in image_urls]
        payload = {
            "model": model,
            "prompt": prompt,
            "size": size,
            "extra_body": {
                "image": resolved_urls,
                "response_format": "url",
            },
        }
        return await self._post_and_extract_url(payload)
