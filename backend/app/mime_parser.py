"""RFC 5322 MIME parser for Cloudflare Email Worker raw email webhooks."""

from dataclasses import dataclass
from email import policy
from email.parser import BytesParser
from typing import Optional


@dataclass
class ParsedMimeEmail:
    """Normalized fields extracted from a raw RFC 5322 email."""

    from_addr: str
    to_addr: str
    cc_addr: str
    subject: str
    body_text: str
    body_html: str
    message_id: str
    in_reply_to: str
    references_header: str
    raw_headers: str
    attachments: list[tuple[str, bytes, str]]


def _decode_part_text(part) -> str:
    content = part.get_content()
    if isinstance(content, bytes):
        charset = part.get_content_charset() or "utf-8"
        return content.decode(charset, errors="replace")
    return str(content)


def parse_raw_mime_email(
    raw_bytes: bytes,
    *,
    envelope_from: str = "",
    envelope_to: str = "",
    max_attachment_bytes: int = 15 * 1024 * 1024,
) -> ParsedMimeEmail:
    """Parse raw RFC 5322 email bytes into headers, text/html bodies, and attachments."""
    msg = BytesParser(policy=policy.default).parsebytes(raw_bytes)

    from_addr = str(msg.get("From") or envelope_from or "unknown@unknown").strip()
    to_addr = str(msg.get("To") or envelope_to or "").strip()
    cc_addr = str(msg.get("Cc") or "").strip()
    subject = str(msg.get("Subject") or "(No Subject)").strip()
    message_id = str(msg.get("Message-Id") or "").strip()
    in_reply_to = str(msg.get("In-Reply-To") or "").strip()
    references_header = str(msg.get("References") or "").strip()
    raw_headers = "\n".join(f"{k}: {v}" for k, v in msg.items())

    body_text = ""
    body_html = ""
    attachments: list[tuple[str, bytes, str]] = []

    if msg.is_multipart():
        plain_part: Optional[object] = msg.get_body(preferencelist=("plain",))
        html_part: Optional[object] = msg.get_body(preferencelist=("html",))
        if plain_part is not None:
            body_text = _decode_part_text(plain_part)
        if html_part is not None:
            body_html = _decode_part_text(html_part)

        for part in msg.iter_attachments():
            filename = part.get_filename() or "attachment"
            payload = part.get_payload(decode=True)
            if payload is None:
                raw_content = part.get_content()
                payload = (
                    raw_content.encode("utf-8")
                    if isinstance(raw_content, str)
                    else bytes(raw_content)
                )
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
        subject=subject,
        body_text=body_text,
        body_html=body_html,
        message_id=message_id,
        in_reply_to=in_reply_to,
        references_header=references_header,
        raw_headers=raw_headers,
        attachments=attachments,
    )
