import hashlib
from dataclasses import dataclass
from datetime import UTC
from enum import StrEnum
from typing import ClassVar, Final, Literal, assert_never
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, HttpUrl


class NoticeKind(StrEnum):
    SHARE_ACCESS_REQUEST = "share_access_request"
    RECORDING_DELETION_WARNING = "recording_deletion_warning"
    HOSTED_EVICTION = "hosted_eviction"
    PROCESSING_FINISHED = "processing_finished"
    PROCESSING_FAILED = "processing_failed"
    REGISTRATION_LINK = "registration_link"
    RESET_LINK = "password_reset"
    SIGN_IN_REMINDER = "sign_in_reminder"
    INVITATION_LINK = "invitation_link"


class Locale(StrEnum):
    ENGLISH = "en"


# Notices hold metadata only; refusing unknown fields keeps meeting content out (threat model R-11).
_NOTICE_CONFIG: Final = ConfigDict(frozen=True, extra="forbid")


class ShareAccessRequest(BaseModel):
    model_config: ClassVar[ConfigDict] = _NOTICE_CONFIG

    kind: Literal[NoticeKind.SHARE_ACCESS_REQUEST] = Field(
        default=NoticeKind.SHARE_ACCESS_REQUEST, description="Kind of the notice"
    )
    share_id: UUID = Field(description="Share the access is requested through")
    requester_name: str = Field(min_length=1, description="Display name of the requesting account")
    requester_email: str = Field(min_length=1, description="Email of the requesting account")


class RecordingDeletionWarning(BaseModel):
    model_config: ClassVar[ConfigDict] = _NOTICE_CONFIG

    kind: Literal[NoticeKind.RECORDING_DELETION_WARNING] = Field(
        default=NoticeKind.RECORDING_DELETION_WARNING, description="Kind of the notice"
    )
    meeting_id: UUID = Field(description="Meeting whose recording is deleted")
    meeting_name: str = Field(min_length=1, description="Name of the meeting")
    deletes_at: AwareDatetime = Field(description="When the recording is deleted")


class HostedEviction(BaseModel):
    model_config: ClassVar[ConfigDict] = _NOTICE_CONFIG

    kind: Literal[NoticeKind.HOSTED_EVICTION] = Field(
        default=NoticeKind.HOSTED_EVICTION, description="Kind of the notice"
    )
    meeting_name: str | None = Field(
        description="Name of the deleted meeting; None when the recipient could not read it "
        "immediately before the deletion (NFR-003)"
    )


class ProcessingFinished(BaseModel):
    model_config: ClassVar[ConfigDict] = _NOTICE_CONFIG

    kind: Literal[NoticeKind.PROCESSING_FINISHED] = Field(
        default=NoticeKind.PROCESSING_FINISHED, description="Kind of the notice"
    )
    meeting_id: UUID = Field(description="Meeting that was processed")
    meeting_name: str = Field(min_length=1, description="Name of the meeting")


class ProcessingFailed(BaseModel):
    model_config: ClassVar[ConfigDict] = _NOTICE_CONFIG

    kind: Literal[NoticeKind.PROCESSING_FAILED] = Field(
        default=NoticeKind.PROCESSING_FAILED, description="Kind of the notice"
    )
    meeting_id: UUID = Field(description="Meeting whose processing finally failed")
    meeting_name: str = Field(min_length=1, description="Name of the meeting")


class _IssuedLink(BaseModel):
    """A link whose token is created only when the mail is sent, so no token waits in the outbox."""

    model_config: ClassVar[ConfigDict] = _NOTICE_CONFIG

    issued_at: AwareDatetime = Field(
        description="When the link was issued; once it is issued again, this notice is stale"
    )
    expires_at: AwareDatetime = Field(description="When the link stops working")


class _AddressLimitedLink(_IssuedLink):
    address_key: str = Field(
        pattern=r"^[0-9a-f]{64}$",
        description="Key of the address the mail goes to, from `address_key`; NFR-018 limits "
        "registration and reset email per address with it",
    )


def address_key(email: str) -> str:
    """Look up an address's account-link email by this, without storing the address."""
    return hashlib.sha256(email.lower().encode()).hexdigest()


class RegistrationLinkNotice(_AddressLimitedLink):
    kind: Literal[NoticeKind.REGISTRATION_LINK] = Field(
        default=NoticeKind.REGISTRATION_LINK, description="Kind of the notice"
    )
    registration_id: UUID = Field(description="Pending registration the link completes")


class PasswordResetNotice(_AddressLimitedLink):
    kind: Literal[NoticeKind.RESET_LINK] = Field(
        default=NoticeKind.RESET_LINK, description="Kind of the notice"
    )
    reset_id: UUID = Field(description="Pending password reset the link completes")


class SignInReminderNotice(_AddressLimitedLink):
    kind: Literal[NoticeKind.SIGN_IN_REMINDER] = Field(
        default=NoticeKind.SIGN_IN_REMINDER, description="Kind of the notice"
    )
    reset_id: UUID = Field(description="Pending password reset the reminder offers")


class InvitationLinkNotice(_IssuedLink):
    kind: Literal[NoticeKind.INVITATION_LINK] = Field(
        default=NoticeKind.INVITATION_LINK, description="Kind of the notice"
    )
    invitation_id: UUID = Field(description="Pending invitation the link answers")


type ActivityNotice = (
    ShareAccessRequest
    | RecordingDeletionWarning
    | HostedEviction
    | ProcessingFinished
    | ProcessingFailed
)
type AccountLinkNotice = RegistrationLinkNotice | PasswordResetNotice | SignInReminderNotice
type Notice = ActivityNotice | AccountLinkNotice | InvitationLinkNotice


@dataclass(frozen=True, slots=True)
class MailContent:
    subject: str
    body: str


@dataclass(frozen=True, slots=True)
class AppLinks:
    public_url: HttpUrl

    def meeting(self, meeting_id: UUID) -> str:
        return f"{self._base}/meetings/{meeting_id}"

    def meetings(self) -> str:
        return f"{self._base}/meetings"

    def share_access_requests(self, share_id: UUID) -> str:
        return f"{self._base}/shares/{share_id}/access-requests"

    def sign_in(self) -> str:
        return f"{self._base}/sign-in"

    @property
    def _base(self) -> str:
        return str(self.public_url).rstrip("/")


def render(notice: ActivityNotice, links: AppLinks, locale: Locale) -> MailContent:
    match locale:
        case Locale.ENGLISH:
            return _render_english(notice, links)
        case _:
            assert_never(locale)


def render_account_link(
    notice: AccountLinkNotice, url: str, links: AppLinks, locale: Locale
) -> MailContent:
    match locale:
        case Locale.ENGLISH:
            return _render_english_account_link(notice, url, links)
        case _:
            assert_never(locale)


def render_invitation_link(
    notice: InvitationLinkNotice,
    url: str,
    *,
    workspace_name: str,
    inviter_name: str,
    locale: Locale,
) -> MailContent:
    match locale:
        case Locale.ENGLISH:
            return _render_english_invitation(notice, url, workspace_name, inviter_name)
        case _:
            assert_never(locale)


def _render_english_invitation(
    notice: InvitationLinkNotice, url: str, workspace_name: str, inviter_name: str
) -> MailContent:
    inviter, workspace = _one_line(inviter_name), _one_line(workspace_name)
    return MailContent(
        subject=f"{inviter} invited you to “{workspace}” on Whadio",
        body=(
            f"{inviter} invited you to join the Whadio workspace “{workspace}”. To accept or "
            f"decline, open this link by {_until(notice)}:\n\n{url}\n\n"
            "If you do not want to join, ignore this email: you join only if you accept.\n"
        ),
    )


def _until(notice: _IssuedLink) -> str:
    expires_at = notice.expires_at.astimezone(UTC)
    return f"{expires_at:%Y-%m-%d} at {expires_at:%H:%M} UTC"


def _render_english_account_link(
    notice: AccountLinkNotice, url: str, links: AppLinks
) -> MailContent:
    until = _until(notice)
    match notice:
        case RegistrationLinkNotice():
            return MailContent(
                subject="Finish creating your Whadio account",
                body=(
                    "Someone asked to create a Whadio account for this address. To create it, "
                    f"open this link by {until} and choose your name and password:\n\n{url}\n\n"
                    "If it was not you, ignore this email: no account exists until the link is "
                    "opened.\n"
                ),
            )
        case PasswordResetNotice():
            return MailContent(
                subject="Reset your Whadio password",
                body=(
                    "Someone asked to reset the password of your Whadio account. To choose a new "
                    f"one, open this link by {until}:\n\n{url}\n\n"
                    "A new password signs you out everywhere. If it was not you, ignore this "
                    "email: your password stays the same.\n"
                ),
            )
        case SignInReminderNotice():
            return MailContent(
                subject="You already have a Whadio account",
                body=(
                    "Someone asked to create a Whadio account for this address, but it already "
                    f"has one. Sign in: {links.sign_in()}\n\n"
                    f"If you forgot your password, open this link by {until} to choose a new "
                    f"one:\n\n{url}\n\n"
                    "If it was not you, ignore this email: nothing changes.\n"
                ),
            )
        case _:
            assert_never(notice)


def _render_english(notice: ActivityNotice, links: AppLinks) -> MailContent:
    match notice:
        case ShareAccessRequest():
            return MailContent(
                subject="Access request for a meeting you shared",
                body=(
                    f"{notice.requester_name} <{notice.requester_email}> asked for access to a "
                    "meeting you shared by link. Until you approve the request, they see none "
                    "of the meeting.\n\n"
                    f"Approve or decline it: {links.share_access_requests(notice.share_id)}\n"
                ),
            )
        case RecordingDeletionWarning():
            name = _one_line(notice.meeting_name)
            deletes_at = notice.deletes_at.astimezone(UTC)
            return MailContent(
                subject=f"The recording of “{name}” will be deleted on {deletes_at:%Y-%m-%d}",
                body=(
                    f"The recording of the meeting “{name}” will be deleted on "
                    f"{deletes_at:%Y-%m-%d} at {deletes_at:%H:%M} UTC. Its transcript and notes "
                    "are kept.\n\n"
                    f"Open the meeting: {links.meeting(notice.meeting_id)}\n"
                ),
            )
        case HostedEviction():
            return _english_eviction(notice.meeting_name, links)
        case ProcessingFinished():
            name = _one_line(notice.meeting_name)
            return MailContent(
                subject=f"“{name}” is ready",
                body=(
                    f"The meeting “{name}” has been processed; its transcript and notes are "
                    "ready.\n\n"
                    f"Open the meeting: {links.meeting(notice.meeting_id)}\n"
                ),
            )
        case ProcessingFailed():
            name = _one_line(notice.meeting_name)
            return MailContent(
                subject=f"Processing failed for “{name}”",
                body=(
                    f"Whadio could not process the meeting “{name}”.\n\n"
                    f"Open the meeting for details: {links.meeting(notice.meeting_id)}\n"
                ),
            )
        case _:
            assert_never(notice)


def _english_eviction(meeting_name: str | None, links: AppLinks) -> MailContent:
    if meeting_name is None:
        subject = "A meeting was deleted to stay within the meeting limit"
        deleted = "A meeting was deleted"
    else:
        name = _one_line(meeting_name)
        subject = f"“{name}” was deleted to stay within the meeting limit"
        deleted = f"The meeting “{name}” was deleted"
    return MailContent(
        subject=subject,
        body=(
            f"{deleted} because the workspaces of its owner reached their meeting limit. When a "
            "new meeting would exceed the limit, the earliest created one is deleted.\n\n"
            f"Your meetings: {links.meetings()}\n"
        ),
    )


def _one_line(text: str) -> str:
    return " ".join(text.split())
