"""Free outbound transport adapters (Resend HTTP API and standard SMTP)."""

import asyncio
import base64
from email.message import EmailMessage
from email.utils import formataddr, getaddresses, make_msgid
import smtplib
import ssl
from typing import Optional

import httpx

from .config import Settings
from .mailgun import MailgunError


def _split_addrs(value: str) -> list[str]:
    """Parse comma-separated RFC 5322 addresses while preserving quoted display names."""
    parsed = getaddresses([value])
    result: list[str] = []
    for name, addr in parsed:
        clean_addr = addr.strip()
        if not clean_addr:
            continue
        result.append(formataddr((name.strip(), clean_addr)) if name.strip() else clean_addr)
    return result


async def send_via_resend(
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
    """Send an email using the Resend HTTP API and return message ID."""
    if not settings.resend_api_key:
        raise MailgunError("RESEND_API_KEY is not configured.", status_code=400)

    payload: dict[str, object] = {
        "from": from_addr,
        "to": _split_addrs(to_addr),
        "subject": subject or "(No Subject)",
    }
    if cc_addr.strip():
        payload["cc"] = _split_addrs(cc_addr)
    if bcc_addr.strip():
        payload["bcc"] = _split_addrs(bcc_addr)
    if text:
        payload["text"] = text
    if html:
        payload["html"] = html
    if not text and not html:
        payload["text"] = ""

    headers_map: dict[str, str] = {}
    if in_reply_to.strip():
        headers_map["In-Reply-To"] = in_reply_to.strip()
    if references.strip():
        headers_map["References"] = references.strip()
    if headers_map:
        payload["headers"] = headers_map

    if attachments:
        payload["attachments"] = [
            {
                "filename": filename,
                "content": base64.b64encode(content_bytes).decode("ascii"),
                "content_type": content_type,
            }
            for filename, content_bytes, content_type in attachments
        ]

    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            response = await client.post(
                "https://api.resend.com/emails",
                headers={"Authorization": f"Bearer {settings.resend_api_key}"},
                json=payload,
            )
    except httpx.HTTPError as exc:
        raise MailgunError(f"Network error contacting Resend: {exc}", status_code=502) from exc

    if response.status_code >= 400:
        detail = response.text.strip()
        try:
            err_json = response.json()
            detail = err_json.get("message", detail)
        except ValueError:
            pass
        raise MailgunError(
            f"Resend API error ({response.status_code}): {detail}",
            status_code=502 if response.status_code >= 500 else 400,
        )

    try:
        res_json = response.json()
        msg_id = str(res_json.get("id", "")).strip()
        return f"<{msg_id}@resend.dev>" if msg_id and not msg_id.startswith("<") else msg_id
    except ValueError:
        return ""


def _send_smtp_sync(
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
    if not settings.smtp_host:
        raise MailgunError("SMTP_HOST is not configured.", status_code=400)

    msg = EmailMessage()
    msg_id = make_msgid(domain=settings.mailgun_domain or None)
    msg["Message-ID"] = msg_id
    msg["From"] = from_addr
    msg["To"] = to_addr
    if cc_addr.strip():
        msg["Cc"] = cc_addr.strip()
    msg["Subject"] = subject or "(No Subject)"
    if in_reply_to.strip():
        msg["In-Reply-To"] = in_reply_to.strip()
    if references.strip():
        msg["References"] = references.strip()

    if html and text:
        msg.set_content(text)
        msg.add_alternative(html, subtype="html")
    elif html:
        msg.set_content(html, subtype="html")
    else:
        msg.set_content(text or "")

    for filename, content_bytes, content_type in attachments or []:
        if "/" in content_type:
            maintype, subtype = content_type.split("/", 1)
        else:
            maintype, subtype = "application", "octet-stream"
        msg.add_attachment(
            content_bytes,
            maintype=maintype,
            subtype=subtype,
            filename=filename,
        )

    recipients = _split_addrs(to_addr) + _split_addrs(cc_addr) + _split_addrs(bcc_addr)
    context = ssl.create_default_context()

    try:
        if settings.smtp_port == 465:
            with smtplib.SMTP_SSL(settings.smtp_host, settings.smtp_port, context=context, timeout=20) as server:
                if settings.smtp_user:
                    server.login(settings.smtp_user, settings.smtp_password)
                server.send_message(msg, to_addrs=recipients)
        else:
            with smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=20) as server:
                if settings.smtp_use_tls:
                    server.starttls(context=context)
                if settings.smtp_user:
                    server.login(settings.smtp_user, settings.smtp_password)
                server.send_message(msg, to_addrs=recipients)
    except (smtplib.SMTPException, OSError) as exc:
        raise MailgunError(f"SMTP error: {exc}", status_code=502) from exc

    return msg_id


async def send_via_smtp(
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
    """Send an email via SMTP in a worker thread."""
    return await asyncio.to_thread(
        _send_smtp_sync,
        settings,
        from_addr=from_addr,
        to_addr=to_addr,
        cc_addr=cc_addr,
        bcc_addr=bcc_addr,
        subject=subject,
        text=text,
        html=html,
        in_reply_to=in_reply_to,
        references=references,
        attachments=attachments,
    )
