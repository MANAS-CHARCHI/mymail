"""FastAPI application for the lightweight Mailgun + SQLite domain mailbox."""

from contextlib import asynccontextmanager
from datetime import datetime, timezone
from email.utils import parseaddr
import base64
import hashlib
import hmac
import html as html_lib
import mimetypes
from pathlib import Path
import re
import sqlite3
from typing import Optional
import uuid

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from starlette.datastructures import UploadFile

from .config import Settings, get_settings
from .database import get_connection, init_db
from .mailgun import MailgunError, send_via_mailgun, verify_mailgun_signature
from .mime_parser import parse_raw_mime_email
from .outbound import send_via_resend, send_via_smtp
from .models import (
    AttachmentMeta,
    BulkEmailRequest,
    EmailDetail,
    EmailListResponse,
    EmailSummary,
    FolderCounts,
    FolderName,
    LoginRequest,
    SendEmailRequest,
    SimulateInboundRequest,
    UpdateEmailRequest,
)

MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024  # 15 MB per file


def utc_now_iso() -> str:
    """Return current UTC time in ISO-8601 format."""
    return datetime.now(timezone.utc).isoformat()


def make_snippet(body_text: str, body_html: str, limit: int = 140) -> str:
    """Build a single-line preview snippet from plain text or HTML body."""
    source = body_text.strip()
    if not source and body_html:
        stripped = re.sub(r"(?is)<(script|style).*?>.*?</\1>", " ", body_html)
        stripped = re.sub(r"(?s)<[^>]+>", " ", stripped)
        source = html_lib.unescape(stripped)
    collapsed = re.sub(r"\s+", " ", source).strip()
    if len(collapsed) <= limit:
        return collapsed
    return collapsed[: limit - 1].rstrip() + "…"


def derive_session_token(password: str) -> str:
    """Derive deterministic bearer token from configured dashboard password."""
    return hmac.new(
        password.encode("utf-8"),
        b"manascharchi-mailbox-session-v1",
        hashlib.sha256,
    ).hexdigest()


def require_dashboard_auth(
    authorization: Optional[str] = Header(default=None),
    settings: Settings = Depends(get_settings),
) -> None:
    """Verify dashboard bearer token when DASHBOARD_PASSWORD is set."""
    if not settings.dashboard_password:
        return

    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Authentication required.")

    provided = authorization.removeprefix("Bearer ").strip()
    expected_token = derive_session_token(settings.dashboard_password)
    if not (
        hmac.compare_digest(provided, expected_token)
        or hmac.compare_digest(provided, settings.dashboard_password)
    ):
        raise HTTPException(status_code=401, detail="Invalid authentication token.")


def get_folder_counts(conn: sqlite3.Connection) -> FolderCounts:
    """Compute message counts for Inbox, Outbox, and Trash."""
    rows = conn.execute(
        """
        SELECT
            folder,
            COUNT(*) AS total,
            SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread
        FROM emails
        GROUP BY folder
        """
    ).fetchall()
    counts = {"inbox": 0, "inbox_unread": 0, "outbox": 0, "trash": 0}
    for row in rows:
        folder = row["folder"]
        counts[folder] = int(row["total"] or 0)
        if folder == "inbox":
            counts["inbox_unread"] = int(row["unread"] or 0)
    return FolderCounts(**counts)


def row_to_summary(row: sqlite3.Row) -> EmailSummary:
    """Convert SQLite row with attachment_count to EmailSummary."""
    return EmailSummary(
        id=int(row["id"]),
        folder=row["folder"],
        previous_folder=row["previous_folder"],
        direction=row["direction"],
        message_id=row["message_id"] or "",
        from_addr=row["from_addr"],
        to_addr=row["to_addr"],
        subject=row["subject"] or "(No Subject)",
        snippet=row["snippet"] or "",
        is_read=bool(row["is_read"]),
        is_starred=bool(row["is_starred"]),
        delivery_status=row["delivery_status"],
        attachment_count=int(row["attachment_count"] or 0),
        created_at=row["created_at"],
    )


def get_email_detail_or_404(conn: sqlite3.Connection, email_id: int) -> EmailDetail:
    """Fetch a single email and its attachment metadata or raise 404."""
    row = conn.execute("SELECT * FROM emails WHERE id = ?", (email_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Email not found.")

    att_rows = conn.execute(
        "SELECT id, filename, content_type, size_bytes FROM attachments WHERE email_id = ? ORDER BY id ASC",
        (email_id,),
    ).fetchall()
    attachments = [
        AttachmentMeta(
            id=int(a["id"]),
            filename=a["filename"],
            content_type=a["content_type"],
            size_bytes=int(a["size_bytes"]),
        )
        for a in att_rows
    ]

    return EmailDetail(
        id=int(row["id"]),
        folder=row["folder"],
        previous_folder=row["previous_folder"],
        direction=row["direction"],
        message_id=row["message_id"] or "",
        in_reply_to=row["in_reply_to"] or "",
        references_header=row["references_header"] or "",
        from_addr=row["from_addr"],
        to_addr=row["to_addr"],
        cc_addr=row["cc_addr"] or "",
        bcc_addr=row["bcc_addr"] or "",
        reply_to=row["reply_to"] or "" if "reply_to" in row.keys() else "",
        subject=row["subject"] or "(No Subject)",
        body_text=row["body_text"] or "",
        body_html=row["body_html"] or "",
        snippet=row["snippet"] or "",
        is_read=bool(row["is_read"]),
        is_starred=bool(row["is_starred"]),
        delivery_status=row["delivery_status"],
        raw_headers=row["raw_headers"] or "",
        attachment_count=len(attachments),
        attachments=attachments,
        created_at=row["created_at"],
    )


def insert_email(
    conn: sqlite3.Connection,
    *,
    folder: FolderName,
    direction: str,
    from_addr: str,
    to_addr: str,
    cc_addr: str = "",
    bcc_addr: str = "",
    reply_to: str = "",
    subject: str = "(No Subject)",
    body_text: str = "",
    body_html: str = "",
    message_id: str = "",
    in_reply_to: str = "",
    references_header: str = "",
    is_read: bool = False,
    delivery_status: str = "received",
    raw_headers: str = "",
    attachments: Optional[list[tuple[str, bytes, str]]] = None,
) -> int:
    """Insert an email and optional attachments into SQLite and return its ID."""
    clean_subject = (subject or "").strip() or "(No Subject)"
    snippet = make_snippet(body_text, body_html)
    created_at = utc_now_iso()

    cursor = conn.execute(
        """
        INSERT INTO emails (
            folder, previous_folder, direction, message_id, in_reply_to,
            references_header, from_addr, to_addr, cc_addr, bcc_addr, reply_to,
            subject, body_text, body_html, snippet, is_read, is_starred,
            delivery_status, raw_headers, created_at
        )
        VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
        """,
        (
            folder,
            direction,
            message_id,
            in_reply_to,
            references_header,
            from_addr,
            to_addr,
            cc_addr,
            bcc_addr,
            reply_to,
            clean_subject,
            body_text,
            body_html,
            snippet,
            1 if is_read else 0,
            delivery_status,
            raw_headers,
            created_at,
        ),
    )
    email_id = int(cursor.lastrowid)

    for filename, data, content_type in attachments or []:
        safe_name = Path(filename).name or "attachment"
        conn.execute(
            """
            INSERT INTO attachments (email_id, filename, content_type, size_bytes, data)
            VALUES (?, ?, ?, ?, ?)
            """,
            (email_id, safe_name, content_type or "application/octet-stream", len(data), data),
        )

    return email_id


def validate_sender_address(from_email: Optional[str], settings: Settings) -> str:
    """Ensure outgoing From address belongs to the configured domain."""
    candidate = (from_email or "").strip() or settings.mailgun_default_from
    _, email_part = parseaddr(candidate)
    addr = email_part or candidate
    domain = settings.mailgun_domain.lower().strip()
    if "@" not in addr:
        addr = f"{addr}@{domain}"
        if "<" not in candidate:
            candidate = addr
    addr_domain = addr.split("@", 1)[-1].lower().strip()
    if domain and addr_domain != domain:
        raise HTTPException(
            status_code=400,
            detail=f"From address must belong to @{domain}.",
        )
    return candidate


@asynccontextmanager
async def lifespan(_app: FastAPI):
    settings = get_settings()
    init_db(settings.resolved_database_path)
    yield


def create_app() -> FastAPI:
    """Build and configure the FastAPI application."""
    settings = get_settings()
    init_db(settings.resolved_database_path)

    app = FastAPI(
        title="mymail",
        description="Lightweight FastAPI + SQLite + Cloudflare/Resend/Mailgun domain mailbox",
        version="1.0.0",
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/api/health")
    def health(cfg: Settings = Depends(get_settings)) -> dict:
        provider = cfg.active_outbound_provider
        return {
            "status": "ok",
            "domain": cfg.mailgun_domain,
            "outbound_provider": provider,
            "mailgun_configured": bool(cfg.mailgun_api_key),
            "resend_configured": bool(cfg.resend_api_key),
            "smtp_configured": bool(cfg.smtp_host),
            "webhook_signing_configured": bool(cfg.mailgun_webhook_signing_key),
            "cloudflare_webhook_configured": bool(cfg.cloudflare_webhook_secret),
            "dry_run": provider == "dry_run",
            "auth_required": bool(cfg.dashboard_password),
        }

    @app.post("/api/auth/login")
    def login(body: LoginRequest, cfg: Settings = Depends(get_settings)) -> dict:
        if not cfg.dashboard_password:
            return {"auth_required": False, "token": ""}
        if not hmac.compare_digest(body.password, cfg.dashboard_password):
            raise HTTPException(status_code=401, detail="Incorrect password.")
        return {
            "auth_required": True,
            "token": derive_session_token(cfg.dashboard_password),
        }

    @app.get("/api/config/setup", dependencies=[Depends(require_dashboard_auth)])
    def get_setup_info(request: Request, cfg: Settings = Depends(get_settings)) -> dict:
        base_url = str(request.base_url).rstrip("/")
        provider = cfg.active_outbound_provider
        mx_host = "mxa.eu.mailgun.org" if cfg.mailgun_region.lower() == "eu" else "mxa.mailgun.org"
        mx_host_b = "mxb.eu.mailgun.org" if cfg.mailgun_region.lower() == "eu" else "mxb.mailgun.org"
        spf_include = (
            "include:eu.mailgun.org" if cfg.mailgun_region.lower() == "eu" else "include:mailgun.org"
        )
        return {
            "domain": cfg.mailgun_domain,
            "region": cfg.mailgun_region.lower(),
            "default_from": cfg.mailgun_default_from,
            "outbound_provider": provider,
            "mailgun_configured": bool(cfg.mailgun_api_key),
            "resend_configured": bool(cfg.resend_api_key),
            "smtp_configured": bool(cfg.smtp_host),
            "webhook_signing_configured": bool(cfg.mailgun_webhook_signing_key),
            "cloudflare_webhook_configured": bool(cfg.cloudflare_webhook_secret),
            "dry_run": provider == "dry_run",
            "allow_simulate_inbound": cfg.allow_simulate_inbound,
            "cloudflare_webhook_url": f"{base_url}/api/webhooks/cloudflare/inbound",
            "webhook_url": f"{base_url}/api/webhooks/mailgun/inbound",
            "dns_records": [
                {"type": "MX", "name": "@", "value": mx_host, "priority": 10},
                {"type": "MX", "name": "@", "value": mx_host_b, "priority": 10},
                {
                    "type": "TXT (SPF)",
                    "name": "@",
                    "value": f"v=spf1 {spf_include} ~all",
                },
                {
                    "type": "TXT (DKIM)",
                    "name": f"smtp._domainkey.{cfg.mailgun_domain}",
                    "value": "Copy exact public key from Mailgun -> Sending -> Domain settings -> DNS records",
                },
                {
                    "type": "TXT (DMARC)",
                    "name": "_dmarc",
                    "value": f"v=DMARC1; p=quarantine; rua=mailto:postmaster@{cfg.mailgun_domain}",
                },
            ],
        }

    @app.post("/api/webhooks/cloudflare/inbound")
    async def cloudflare_inbound_webhook(
        request: Request,
        x_webhook_secret: Optional[str] = Header(default=None),
        x_envelope_from: Optional[str] = Header(default=None),
        x_envelope_to: Optional[str] = Header(default=None),
        cfg: Settings = Depends(get_settings),
    ) -> dict:
        if cfg.cloudflare_webhook_secret:
            if not x_webhook_secret or not hmac.compare_digest(
                x_webhook_secret.strip(), cfg.cloudflare_webhook_secret.strip()
            ):
                raise HTTPException(status_code=401, detail="Invalid Cloudflare webhook secret.")
        elif not cfg.allow_unsigned_webhooks:
            raise HTTPException(
                status_code=403,
                detail="CLOUDFLARE_WEBHOOK_SECRET is not configured and unsigned webhooks are disabled.",
            )

        raw_bytes = await request.body()
        if not raw_bytes:
            raise HTTPException(status_code=400, detail="Empty email payload.")

        parsed = parse_raw_mime_email(
            raw_bytes,
            envelope_from=x_envelope_from or "",
            envelope_to=x_envelope_to or cfg.mailgun_default_from,
            max_attachment_bytes=MAX_ATTACHMENT_BYTES,
        )

        with get_connection(cfg.resolved_database_path) as conn:
            if parsed.message_id:
                existing = conn.execute(
                    "SELECT id FROM emails WHERE message_id = ? AND direction = 'inbound'",
                    (parsed.message_id,),
                ).fetchone()
                if existing:
                    return {"status": "duplicate", "id": int(existing["id"])}

            email_id = insert_email(
                conn,
                folder="inbox",
                direction="inbound",
                from_addr=parsed.from_addr,
                to_addr=parsed.to_addr or cfg.mailgun_default_from,
                cc_addr=parsed.cc_addr,
                reply_to=parsed.reply_to,
                subject=parsed.subject,
                body_text=parsed.body_text,
                body_html=parsed.body_html,
                message_id=parsed.message_id,
                in_reply_to=parsed.in_reply_to,
                references_header=parsed.references_header,
                is_read=False,
                delivery_status="received",
                raw_headers=parsed.raw_headers,
                attachments=parsed.attachments,
            )

        return {"status": "stored", "id": email_id}

    @app.post("/api/webhooks/mailgun/inbound")
    async def mailgun_inbound_webhook(
        request: Request,
        cfg: Settings = Depends(get_settings),
    ) -> dict:
        form = await request.form()

        timestamp = str(form.get("timestamp") or "")
        token = str(form.get("token") or "")
        signature = str(form.get("signature") or "")

        if cfg.mailgun_webhook_signing_key:
            if not verify_mailgun_signature(
                cfg.mailgun_webhook_signing_key, timestamp, token, signature
            ):
                raise HTTPException(status_code=401, detail="Invalid Mailgun signature.")
        elif not cfg.allow_unsigned_webhooks:
            raise HTTPException(
                status_code=403,
                detail="Webhook signing key is not configured and unsigned webhooks are disabled.",
            )

        from_addr = str(form.get("from") or form.get("From") or form.get("sender") or "").strip()
        to_addr = str(form.get("To") or form.get("to") or form.get("recipient") or "").strip()
        cc_addr = str(form.get("Cc") or form.get("cc") or "").strip()
        reply_to = str(form.get("Reply-To") or form.get("reply-to") or "").strip()
        subject = str(form.get("subject") or form.get("Subject") or "(No Subject)").strip()
        body_text = str(form.get("body-plain") or form.get("stripped-text") or "")
        body_html = str(form.get("body-html") or form.get("stripped-html") or "")
        message_id = str(form.get("Message-Id") or form.get("message-id") or "").strip()
        in_reply_to = str(form.get("In-Reply-To") or "").strip()
        references_header = str(form.get("References") or "").strip()
        raw_headers = str(form.get("message-headers") or "")

        if not from_addr:
            from_addr = "unknown@unknown"
        if not to_addr:
            to_addr = cfg.mailgun_default_from

        parsed_attachments: list[tuple[str, bytes, str]] = []
        for _key, value in form.multi_items():
            if isinstance(value, UploadFile) and value.filename:
                content = await value.read(MAX_ATTACHMENT_BYTES + 1)
                if len(content) > MAX_ATTACHMENT_BYTES:
                    continue
                parsed_attachments.append(
                    (value.filename, content, value.content_type or "application/octet-stream")
                )

        with get_connection(cfg.resolved_database_path) as conn:
            if message_id:
                existing = conn.execute(
                    "SELECT id FROM emails WHERE message_id = ? AND direction = 'inbound'",
                    (message_id,),
                ).fetchone()
                if existing:
                    return {"status": "duplicate", "id": int(existing["id"])}

            email_id = insert_email(
                conn,
                folder="inbox",
                direction="inbound",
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
                is_read=False,
                delivery_status="received",
                raw_headers=raw_headers,
                attachments=parsed_attachments,
            )

        return {"status": "stored", "id": email_id}

    @app.get(
        "/api/emails",
        response_model=EmailListResponse,
        dependencies=[Depends(require_dashboard_auth)],
    )
    def list_emails(
        folder: FolderName = Query(default="inbox"),
        q: str = Query(default=""),
        filter_mode: str = Query(default="all"),
        limit: int = Query(default=50, ge=1, le=200),
        offset: int = Query(default=0, ge=0),
        cfg: Settings = Depends(get_settings),
    ) -> EmailListResponse:
        where_clauses = ["e.folder = ?"]
        params: list[object] = [folder]

        if filter_mode == "unread":
            where_clauses.append("e.is_read = 0")
        elif filter_mode == "starred":
            where_clauses.append("e.is_starred = 1")

        search = q.strip()
        if search:
            like = f"%{search}%"
            where_clauses.append(
                "(e.subject LIKE ? OR e.from_addr LIKE ? OR e.to_addr LIKE ? OR e.body_text LIKE ?)"
            )
            params.extend([like, like, like, like])

        where_sql = " AND ".join(where_clauses)

        with get_connection(cfg.resolved_database_path) as conn:
            total_row = conn.execute(
                f"SELECT COUNT(*) AS cnt FROM emails e WHERE {where_sql}",
                params,
            ).fetchone()
            total = int(total_row["cnt"] if total_row else 0)

            rows = conn.execute(
                f"""
                SELECT
                    e.*,
                    (SELECT COUNT(*) FROM attachments a WHERE a.email_id = e.id) AS attachment_count
                FROM emails e
                WHERE {where_sql}
                ORDER BY e.created_at DESC, e.id DESC
                LIMIT ? OFFSET ?
                """,
                [*params, limit, offset],
            ).fetchall()

            counts = get_folder_counts(conn)

        return EmailListResponse(
            items=[row_to_summary(r) for r in rows],
            total=total,
            counts=counts,
        )

    @app.get(
        "/api/emails/{email_id}",
        response_model=EmailDetail,
        dependencies=[Depends(require_dashboard_auth)],
    )
    def get_email(
        email_id: int,
        mark_read: bool = Query(default=True),
        cfg: Settings = Depends(get_settings),
    ) -> EmailDetail:
        with get_connection(cfg.resolved_database_path) as conn:
            detail = get_email_detail_or_404(conn, email_id)
            if mark_read and not detail.is_read:
                conn.execute("UPDATE emails SET is_read = 1 WHERE id = ?", (email_id,))
                detail.is_read = True
            return detail

    @app.patch(
        "/api/emails/{email_id}",
        response_model=EmailDetail,
        dependencies=[Depends(require_dashboard_auth)],
    )
    def update_email(
        email_id: int,
        body: UpdateEmailRequest,
        cfg: Settings = Depends(get_settings),
    ) -> EmailDetail:
        with get_connection(cfg.resolved_database_path) as conn:
            row = conn.execute("SELECT * FROM emails WHERE id = ?", (email_id,)).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="Email not found.")

            updates: list[str] = []
            params: list[object] = []

            if body.is_read is not None:
                updates.append("is_read = ?")
                params.append(1 if body.is_read else 0)
            if body.is_starred is not None:
                updates.append("is_starred = ?")
                params.append(1 if body.is_starred else 0)

            if body.folder is not None:
                current_folder = row["folder"]
                if body.folder == "restore":
                    target_folder = row["previous_folder"] or (
                        "outbox" if row["direction"] == "outbound" else "inbox"
                    )
                    updates.append("folder = ?")
                    params.append(target_folder)
                    updates.append("previous_folder = NULL")
                elif body.folder == "trash":
                    if current_folder != "trash":
                        updates.append("previous_folder = ?")
                        params.append(current_folder)
                    updates.append("folder = 'trash'")
                else:
                    updates.append("folder = ?")
                    params.append(body.folder)
                    updates.append("previous_folder = NULL")

            if updates:
                conn.execute(
                    f"UPDATE emails SET {', '.join(updates)} WHERE id = ?",
                    [*params, email_id],
                )

            return get_email_detail_or_404(conn, email_id)

    @app.delete(
        "/api/emails/{email_id}",
        dependencies=[Depends(require_dashboard_auth)],
    )
    def delete_email(
        email_id: int,
        permanent: bool = Query(default=False),
        cfg: Settings = Depends(get_settings),
    ) -> dict:
        with get_connection(cfg.resolved_database_path) as conn:
            row = conn.execute("SELECT folder FROM emails WHERE id = ?", (email_id,)).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="Email not found.")

            if permanent or row["folder"] == "trash":
                conn.execute("DELETE FROM emails WHERE id = ?", (email_id,))
                return {"status": "deleted", "id": email_id}

            conn.execute(
                "UPDATE emails SET previous_folder = folder, folder = 'trash' WHERE id = ?",
                (email_id,),
            )
            return {"status": "trashed", "id": email_id}

    @app.post(
        "/api/emails/bulk",
        dependencies=[Depends(require_dashboard_auth)],
    )
    def bulk_update_emails(
        body: BulkEmailRequest,
        cfg: Settings = Depends(get_settings),
    ) -> dict:
        placeholders = ",".join("?" for _ in body.ids)
        with get_connection(cfg.resolved_database_path) as conn:
            if body.action == "mark_read":
                conn.execute(
                    f"UPDATE emails SET is_read = 1 WHERE id IN ({placeholders})",
                    body.ids,
                )
            elif body.action == "mark_unread":
                conn.execute(
                    f"UPDATE emails SET is_read = 0 WHERE id IN ({placeholders})",
                    body.ids,
                )
            elif body.action == "trash":
                conn.execute(
                    f"""
                    UPDATE emails
                    SET previous_folder = CASE WHEN folder != 'trash' THEN folder ELSE previous_folder END,
                        folder = 'trash'
                    WHERE id IN ({placeholders})
                    """,
                    body.ids,
                )
            elif body.action == "restore":
                conn.execute(
                    f"""
                    UPDATE emails
                    SET folder = COALESCE(
                            previous_folder,
                            CASE WHEN direction = 'outbound' THEN 'outbox' ELSE 'inbox' END
                        ),
                        previous_folder = NULL
                    WHERE id IN ({placeholders})
                    """,
                    body.ids,
                )
            elif body.action == "delete_forever":
                conn.execute(
                    f"DELETE FROM emails WHERE id IN ({placeholders})",
                    body.ids,
                )
        return {"status": "ok", "count": len(body.ids)}

    @app.post(
        "/api/emails/send",
        response_model=EmailDetail,
        dependencies=[Depends(require_dashboard_auth)],
    )
    async def send_email(
        body: SendEmailRequest,
        cfg: Settings = Depends(get_settings),
    ) -> EmailDetail:
        from_addr = validate_sender_address(body.from_email, cfg)

        decoded_attachments: list[tuple[str, bytes, str]] = []
        for att in body.attachments:
            try:
                raw = base64.b64decode(att.content_base64, validate=True)
            except Exception as exc:
                raise HTTPException(
                    status_code=400, detail=f"Invalid base64 for attachment '{att.filename}'."
                ) from exc
            if len(raw) > MAX_ATTACHMENT_BYTES:
                raise HTTPException(
                    status_code=400,
                    detail=f"Attachment '{att.filename}' exceeds 15 MB limit.",
                )
            decoded_attachments.append((att.filename, raw, att.content_type))

        provider = cfg.active_outbound_provider
        if provider == "dry_run":
            message_id = f"<dry-run-{uuid.uuid4().hex}@{cfg.mailgun_domain}>"
            delivery_status = "dry_run"
        else:
            sender_fn = {
                "mailgun": send_via_mailgun,
                "resend": send_via_resend,
                "smtp": send_via_smtp,
            }[provider]
            try:
                message_id = await sender_fn(
                    cfg,
                    from_addr=from_addr,
                    to_addr=body.to.strip(),
                    cc_addr=body.cc.strip(),
                    bcc_addr=body.bcc.strip(),
                    subject=body.subject.strip(),
                    text=body.text,
                    html=body.html,
                    in_reply_to=body.in_reply_to,
                    references=body.references,
                    attachments=decoded_attachments,
                )
                delivery_status = "sent"
            except MailgunError as exc:
                raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

        with get_connection(cfg.resolved_database_path) as conn:
            email_id = insert_email(
                conn,
                folder="outbox",
                direction="outbound",
                from_addr=from_addr,
                to_addr=body.to.strip(),
                cc_addr=body.cc.strip(),
                bcc_addr=body.bcc.strip(),
                subject=body.subject.strip(),
                body_text=body.text,
                body_html=body.html,
                message_id=message_id,
                in_reply_to=body.in_reply_to,
                references_header=body.references,
                is_read=True,
                delivery_status=delivery_status,
                attachments=decoded_attachments,
            )
            return get_email_detail_or_404(conn, email_id)

    @app.post(
        "/api/emails/simulate-inbound",
        response_model=EmailDetail,
        dependencies=[Depends(require_dashboard_auth)],
    )
    def simulate_inbound(
        body: SimulateInboundRequest,
        cfg: Settings = Depends(get_settings),
    ) -> EmailDetail:
        if not cfg.allow_simulate_inbound:
            raise HTTPException(
                status_code=403,
                detail="Inbound simulation is disabled in this environment.",
            )
        message_id = f"<sim-{uuid.uuid4().hex}@example.com>"
        with get_connection(cfg.resolved_database_path) as conn:
            email_id = insert_email(
                conn,
                folder="inbox",
                direction="inbound",
                from_addr=body.from_addr.strip(),
                to_addr=body.to_addr.strip(),
                cc_addr=body.cc_addr.strip(),
                subject=body.subject.strip(),
                body_text=body.body_text,
                body_html=body.body_html,
                message_id=message_id,
                is_read=False,
                delivery_status="received",
            )
            return get_email_detail_or_404(conn, email_id)

    @app.get(
        "/api/attachments/{attachment_id}",
        dependencies=[Depends(require_dashboard_auth)],
    )
    def download_attachment(
        attachment_id: int,
        cfg: Settings = Depends(get_settings),
    ) -> Response:
        with get_connection(cfg.resolved_database_path) as conn:
            row = conn.execute(
                "SELECT filename, content_type, data FROM attachments WHERE id = ?",
                (attachment_id,),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="Attachment not found.")

        filename = str(row["filename"]).replace('"', "")
        return Response(
            content=bytes(row["data"]),
            media_type="application/octet-stream",
            headers={
                "Content-Disposition": f'attachment; filename="{filename}"',
                "X-Content-Type-Options": "nosniff",
            },
        )

    mimetypes.add_type("application/manifest+json", ".webmanifest")
    mimetypes.add_type("application/javascript", ".js")

    frontend_dist = Path(__file__).resolve().parents[2] / "frontend" / "dist"
    if frontend_dist.is_dir():
        assets_dir = frontend_dist / "assets"
        if assets_dir.is_dir():
            app.mount("/assets", StaticFiles(directory=assets_dir), name="assets")

        @app.get("/{full_path:path}", include_in_schema=False)
        def serve_spa(full_path: str):
            if full_path.startswith("api/"):
                raise HTTPException(status_code=404, detail="Not found")
            candidate = (frontend_dist / full_path).resolve()
            if full_path and candidate.is_file() and str(candidate).startswith(str(frontend_dist.resolve())):
                headers = (
                    {"Cache-Control": "no-cache"}
                    if candidate.name in {"sw.js", "index.html", "manifest.webmanifest"}
                    else None
                )
                media_type = (
                    "application/manifest+json"
                    if candidate.suffix == ".webmanifest"
                    else None
                )
                return FileResponse(candidate, media_type=media_type, headers=headers)
            return FileResponse(
                frontend_dist / "index.html",
                headers={"Cache-Control": "no-cache"},
            )

    return app


app = create_app()
