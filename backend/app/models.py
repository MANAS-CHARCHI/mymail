"""Pydantic schemas for mailbox API requests and responses."""

from typing import Literal, Optional
from pydantic import BaseModel, Field


FolderName = Literal["inbox", "outbox", "trash"]
BulkActionName = Literal["mark_read", "mark_unread", "trash", "restore", "delete_forever"]


class AttachmentMeta(BaseModel):
    id: int
    filename: str
    content_type: str
    size_bytes: int


class EmailSummary(BaseModel):
    id: int
    folder: FolderName
    previous_folder: Optional[str] = None
    direction: Literal["inbound", "outbound"]
    message_id: str
    from_addr: str
    to_addr: str
    subject: str
    snippet: str
    is_read: bool
    is_starred: bool
    delivery_status: str
    attachment_count: int = 0
    created_at: str


class EmailDetail(EmailSummary):
    in_reply_to: str = ""
    references_header: str = ""
    cc_addr: str = ""
    bcc_addr: str = ""
    reply_to: str = ""
    body_text: str = ""
    body_html: str = ""
    raw_headers: str = ""
    attachments: list[AttachmentMeta] = Field(default_factory=list)


class FolderCounts(BaseModel):
    inbox: int
    inbox_unread: int
    outbox: int
    trash: int


class EmailListResponse(BaseModel):
    items: list[EmailSummary]
    total: int
    counts: FolderCounts


class OutboundAttachmentInput(BaseModel):
    filename: str = Field(min_length=1, max_length=255)
    content_type: str = "application/octet-stream"
    content_base64: str


class SendEmailRequest(BaseModel):
    from_email: Optional[str] = None
    to: str = Field(min_length=1)
    cc: str = ""
    bcc: str = ""
    subject: str = ""
    text: str = ""
    html: str = ""
    in_reply_to: str = ""
    references: str = ""
    attachments: list[OutboundAttachmentInput] = Field(default_factory=list)


class UpdateEmailRequest(BaseModel):
    is_read: Optional[bool] = None
    is_starred: Optional[bool] = None
    folder: Optional[Literal["inbox", "outbox", "trash", "restore"]] = None


class BulkEmailRequest(BaseModel):
    ids: list[int] = Field(min_length=1)
    action: BulkActionName


class SimulateInboundRequest(BaseModel):
    from_addr: str = "Alice Example <alice@example.com>"
    to_addr: str = "m@manascharchi.com"
    cc_addr: str = ""
    subject: str = "Welcome to your manascharchi.com mailbox"
    body_text: str = (
        "Hi Manas,\n\n"
        "This is a simulated inbound email demonstrating how Mailgun routes "
        "incoming messages into your FastAPI + SQLite mailbox.\n\n"
        "Best,\nAlice"
    )
    body_html: str = ""


class LoginRequest(BaseModel):
    password: str
