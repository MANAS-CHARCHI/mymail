"""Mailgun webhook signature verification and outbound message client."""

import hashlib
import hmac
import time
from typing import Optional

import httpx

from .config import Settings


class MailgunError(Exception):
    """Raised when Mailgun API rejects or fails to send a message."""

    def __init__(self, message: str, status_code: int = 502) -> None:
        super().__init__(message)
        self.status_code = status_code


def verify_mailgun_signature(
    signing_key: str,
    timestamp: str,
    token: str,
    signature: str,
    max_age_seconds: Optional[int] = 900,
) -> bool:
    """Verify Mailgun webhook HMAC-SHA256 signature."""
    if not signing_key or not timestamp or not token or not signature:
        return False

    if max_age_seconds is not None:
        try:
            ts_int = int(timestamp)
        except ValueError:
            return False
        if abs(time.time() - ts_int) > max_age_seconds:
            return False

    digest = hmac.new(
        signing_key.encode("utf-8"),
        f"{timestamp}{token}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(digest, signature.strip().lower())


async def send_via_mailgun(
    settings: Settings,
    *,
    from_addr: str,
    to_addr: str,
    cc_addr: str = "",
    bcc_addr: str = "",
    subject: str = "",
    text: str = "",
    html: str = "",
    in_reply_to: str = "",
    references: str = "",
    attachments: Optional[list[tuple[str, bytes, str]]] = None,
) -> str:
    """Send an email using the Mailgun HTTP Messages API and return message ID."""
    if not settings.mailgun_api_key:
        raise MailgunError("MAILGUN_API_KEY is not configured.", status_code=400)
    if not settings.mailgun_domain:
        raise MailgunError("MAILGUN_DOMAIN is not configured.", status_code=400)

    url = f"{settings.mailgun_base_url}/{settings.mailgun_domain}/messages"

    form_data: dict[str, str] = {
        "from": from_addr,
        "to": to_addr,
        "subject": subject or "(No Subject)",
    }
    if cc_addr.strip():
        form_data["cc"] = cc_addr.strip()
    if bcc_addr.strip():
        form_data["bcc"] = bcc_addr.strip()
    if text:
        form_data["text"] = text
    if html:
        form_data["html"] = html
    if not text and not html:
        form_data["text"] = ""
    if in_reply_to.strip():
        form_data["h:In-Reply-To"] = in_reply_to.strip()
    if references.strip():
        form_data["h:References"] = references.strip()

    files = []
    for filename, content_bytes, content_type in attachments or []:
        files.append(("attachment", (filename, content_bytes, content_type)))

    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            response = await client.post(
                url,
                auth=("api", settings.mailgun_api_key),
                data=form_data,
                files=files or None,
            )
    except httpx.HTTPError as exc:
        raise MailgunError(f"Network error contacting Mailgun: {exc}", status_code=502) from exc

    if response.status_code >= 400:
        detail = response.text.strip()
        try:
            payload = response.json()
            detail = payload.get("message", detail)
        except ValueError:
            pass
        raise MailgunError(
            f"Mailgun API error ({response.status_code}): {detail}",
            status_code=502 if response.status_code >= 500 else 400,
        )

    try:
        payload = response.json()
        return str(payload.get("id", ""))
    except ValueError:
        return ""
