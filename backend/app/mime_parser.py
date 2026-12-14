"""RFC 5322 MIME parser for Cloudflare Email Worker raw email webhooks."""

from dataclasses import dataclass
from email import policy
from email.message import Message
from email.parser import BytesParser
from typing import Optional


@dataclass
class ParsedMimeEmail:
    """Normalized fields extracted from a raw RFC 5322 email."""

    from_addr: str
    to_addr: str
    cc_addr: str
    reply_to: str
    subject: str
    body_text: str
    body_html: str
    message_id: str
    in_reply_to: str
    references_header: str
    raw_headers: str
    attachments: list[tuple[str, bytes, str]]


def _safe_header(msg: Message, name: str, default: str = "") -> str:
    try:
        val = msg.get(name)
        return str(val).strip() if val else default
    except Exception:
        return default


def _decode_part_text(part: Message) -> str:
    try:
        content = part.get_content()
        if isinstance(content, bytes):
            charset = part.get_content_charset() or "utf-8"
            return content.decode(charset, errors="replace")
        return str(content)
    except Exception:
        payload = part.get_payload(decode=True)
        if isinstance(payload, (bytes, bytearray)):
            return bytes(payload).decode("utf-8", errors="replace")
        raw = part.get_payload()
        return str(raw) if raw is not None else ""


def parse_raw_mime_email(
    raw_bytes: bytes,
    *,
    envelope_from: str = "",
    envelope_to: str = "",
    max_attachment_bytes: int = 15 * 1024 * 1024,
) -> ParsedMimeEmail:
    """Parse raw RFC 5322 email bytes into headers, text/html bodies, and attachments."""
    msg = BytesParser(policy=policy.default).parsebytes(raw_bytes)

    from_addr = _safe_header(msg, "From") or envelope_from or "unknown@unknown"
    to_addr = _safe_header(msg, "To") or envelope_to
    cc_addr = _safe_header(msg, "Cc")
    reply_to = _safe_header(msg, "Reply-To")
    subject = _safe_header(msg, "Subject") or "(No Subject)"
    message_id = _safe_header(msg, "Message-Id")
    in_reply_to = _safe_header(msg, "In-Reply-To")
    references_header = _safe_header(msg, "References")

    header_lines: list[str] = []
    for k in msg.keys():
        header_lines.append(f"{k}: {_safe_header(msg, k)}")
    raw_headers = "\n".join(header_lines)

    body_text = ""
    body_html = ""
    attachments: list[tuple[str, bytes, str]] = []

    if msg.is_multipart():
        plain_part: Optional[Message] = msg.get_body(preferencelist=("plain",))
        html_part: Optional[Message] = msg.get_body(preferencelist=("html",))
        if plain_part is not None:
            body_text = _decode_part_text(plain_part)
        if html_part is not None:
            body_html = _decode_part_text(html_part)

        for part in msg.iter_attachments():
            filename = part.get_filename() or "attachment"
            payload = part.get_payload(decode=True)
            if payload is None:
                try:
                    raw_content = part.get_content()
                    if isinstance(raw_content, Message):
                        payload = raw_content.as_bytes()
                    elif isinstance(raw_content, str):
                        payload = raw_content.encode("utf-8", errors="replace")
                    else:
                        payload = bytes(raw_content)
                except Exception:
                    payload = part.as_bytes()
            if len(payload) > max_attachment_bytes:
                continue
            attachments.append((filename, payload, part.get_content_type()))
    else:
        ctype = msg.get_content_type()
        decoded = _decode_part_text(msg)
        if ctype == "text/html":
            body_html = decoded
        else:
            body_text = decoded

    return ParsedMimeEmail(
        from_addr=from_addr,
        to_addr=to_addr,
        cc_addr=cc_addr,
        reply_to=reply_to,
        subject=subject,
        body_text=body_text,
        body_html=body_html,
        message_id=message_id,
        in_reply_to=in_reply_to,
        references_header=references_header,
        raw_headers=raw_headers,
        attachments=attachments,
    )
