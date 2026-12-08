from datetime import UTC, datetime, timedelta, timezone
from uuid import UUID, uuid4

import pytest
from pydantic import HttpUrl, ValidationError

from .templates import (
    AccountLinkNotice,
    ActivityNotice,
    AppLinks,
    HostedEviction,
    InvitationLinkNotice,
    Locale,
    MailContent,
    Notice,
    PasswordResetNotice,
    ProcessingFailed,
    ProcessingFinished,
    RecordingDeletionWarning,
    RegistrationLinkNotice,
    ShareAccessRequest,
    SignInReminderNotice,
    address_key,
    render,
    render_account_link,
    render_invitation_link,
)

ADDRESS_KEY = address_key("alice@example.com")

MEETING_ID = UUID("6f1c2b1e-4d1a-4c4e-9a59-2f7d0c3b8e11")
SHARE_ID = UUID("0b8f4e6a-2c3d-4e5f-8a9b-1c2d3e4f5a6b")
LINKS = AppLinks(HttpUrl("https://whadio.example.com"))
MEETING_LINK = f"https://whadio.example.com/meetings/{MEETING_ID}"

SHARE_REQUEST = ShareAccessRequest(
    share_id=SHARE_ID, requester_name="Olena Koval", requester_email="olena@example.com"
)
DELETION_WARNING = RecordingDeletionWarning(
    meeting_id=MEETING_ID,
    meeting_name="Weekly sync",
    deletes_at=datetime(2026, 11, 1, 9, 30, tzinfo=UTC),
)
NAMED_EVICTION = HostedEviction(meeting_name="Weekly sync")
UNNAMED_EVICTION = HostedEviction(meeting_name=None)
FINISHED = ProcessingFinished(meeting_id=MEETING_ID, meeting_name="Weekly sync")
FAILED = ProcessingFailed(meeting_id=MEETING_ID, meeting_name="Weekly sync")


ISSUED_AT = datetime(2026, 11, 22, 14, 5, tzinfo=UTC)
EXPIRES_AT = datetime(2026, 11, 23, 14, 5, tzinfo=UTC)
ACCOUNT_LINK_URL = "https://whadio.example.com/password-resets/0b8f#token=fresh"
REGISTRATION_LINK = RegistrationLinkNotice(
    registration_id=MEETING_ID, issued_at=ISSUED_AT, expires_at=EXPIRES_AT, address_key=ADDRESS_KEY
)
PASSWORD_RESET = PasswordResetNotice(
    reset_id=MEETING_ID, issued_at=ISSUED_AT, expires_at=EXPIRES_AT, address_key=ADDRESS_KEY
)
SIGN_IN_REMINDER = SignInReminderNotice(
    reset_id=MEETING_ID, issued_at=ISSUED_AT, expires_at=EXPIRES_AT, address_key=ADDRESS_KEY
)
INVITATION_LINK = InvitationLinkNotice(
    invitation_id=MEETING_ID, issued_at=ISSUED_AT, expires_at=EXPIRES_AT
)
ACCOUNT_LINKS = [
    pytest.param(REGISTRATION_LINK, id="registration-link"),
    pytest.param(PASSWORD_RESET, id="password-reset"),
    pytest.param(SIGN_IN_REMINDER, id="sign-in-reminder"),
]


def _english(notice: ActivityNotice) -> MailContent:
    return render(notice, LINKS, Locale.ENGLISH)


def _english_account_link(notice: AccountLinkNotice) -> MailContent:
    return render_account_link(notice, ACCOUNT_LINK_URL, LINKS, Locale.ENGLISH)


def _english_invitation(
    inviter_name: str = "Olena Koval", workspace_name: str = "Product team"
) -> MailContent:
    return render_invitation_link(
        INVITATION_LINK,
        ACCOUNT_LINK_URL,
        workspace_name=workspace_name,
        inviter_name=inviter_name,
        locale=Locale.ENGLISH,
    )


@pytest.mark.parametrize(
    ("notice", "link"),
    [
        pytest.param(
            SHARE_REQUEST,
            f"https://whadio.example.com/shares/{SHARE_ID}/access-requests",
            id="share-access-request",
        ),
        pytest.param(DELETION_WARNING, MEETING_LINK, id="recording-deletion-warning"),
        pytest.param(NAMED_EVICTION, "https://whadio.example.com/meetings", id="eviction-named"),
        pytest.param(
            UNNAMED_EVICTION, "https://whadio.example.com/meetings", id="eviction-unnamed"
        ),
        pytest.param(FINISHED, MEETING_LINK, id="processing-finished"),
        pytest.param(FAILED, MEETING_LINK, id="processing-failed"),
    ],
)
def test_mail_body_carries_the_link_of_its_notice(notice: ActivityNotice, link: str) -> None:
    # Act
    mail = _english(notice)

    # Assert
    assert f": {link}\n" in mail.body


@pytest.mark.parametrize(
    ("notice", "metadata"),
    [
        pytest.param(
            ShareAccessRequest,
            {"share_id": str(SHARE_ID), "requester_name": "Olena", "requester_email": "o@x.com"},
            id="share-access-request",
        ),
        pytest.param(
            RecordingDeletionWarning,
            {
                "meeting_id": str(MEETING_ID),
                "meeting_name": "Weekly sync",
                "deletes_at": "2026-11-01T09:30:00Z",
            },
            id="recording-deletion-warning",
        ),
        pytest.param(HostedEviction, {"meeting_name": None}, id="hosted-eviction"),
        pytest.param(
            ProcessingFinished,
            {"meeting_id": str(MEETING_ID), "meeting_name": "Weekly sync"},
            id="processing-finished",
        ),
        pytest.param(
            ProcessingFailed,
            {"meeting_id": str(MEETING_ID), "meeting_name": "Weekly sync"},
            id="processing-failed",
        ),
    ],
)
def test_notice_refuses_fields_beyond_its_metadata(
    notice: type[Notice], metadata: dict[str, str | None]
) -> None:
    # Arrange
    payload = {**metadata, "transcript": "We agreed to cut the budget."}

    # Act / Assert
    with pytest.raises(ValidationError, match="transcript"):
        notice.model_validate(payload)


def test_share_access_request_names_the_requesting_account() -> None:
    # Act
    mail = _english(SHARE_REQUEST)

    # Assert
    assert "Olena Koval <olena@example.com> asked for access" in mail.body


def test_deletion_warning_subject_names_the_meeting_and_the_date() -> None:
    # Act
    mail = _english(DELETION_WARNING)

    # Assert
    assert mail.subject == "The recording of “Weekly sync” will be deleted on 2026-11-01"


def test_deletion_warning_states_the_deletion_time_in_utc() -> None:
    # Arrange
    kyiv = timezone(timedelta(hours=2))
    notice = RecordingDeletionWarning(
        meeting_id=MEETING_ID,
        meeting_name="Weekly sync",
        deletes_at=datetime(2026, 11, 1, 1, 30, tzinfo=kyiv),
    )

    # Act
    mail = _english(notice)

    # Assert
    assert "deleted on 2026-10-31 at 23:30 UTC" in mail.body


def test_deletion_warning_without_a_timezone_is_refused() -> None:
    # Act / Assert
    with pytest.raises(ValidationError, match="deletes_at"):
        RecordingDeletionWarning.model_validate(
            {
                "meeting_id": str(MEETING_ID),
                "meeting_name": "Weekly sync",
                "deletes_at": "2026-11-01T09:30:00",
            }
        )


def test_eviction_names_the_meeting_to_a_recipient_who_could_read_it() -> None:
    # Act
    mail = _english(NAMED_EVICTION)

    # Assert
    assert mail.subject == "“Weekly sync” was deleted to stay within the meeting limit"


def test_eviction_names_no_meeting_to_a_recipient_who_could_not_read_it() -> None:
    # Act
    mail = _english(UNNAMED_EVICTION)

    # Assert
    assert "“" not in mail.subject + mail.body


def test_eviction_without_a_name_does_not_print_none() -> None:
    # Act
    mail = _english(UNNAMED_EVICTION)

    # Assert
    assert "None" not in mail.subject + mail.body


def test_processing_finished_subject_names_the_meeting() -> None:
    # Act
    mail = _english(FINISHED)

    # Assert
    assert mail.subject == "“Weekly sync” is ready"


def test_processing_failed_subject_names_the_meeting() -> None:
    # Act
    mail = _english(FAILED)

    # Assert
    assert mail.subject == "Processing failed for “Weekly sync”"


def test_meeting_name_with_line_breaks_stays_on_one_subject_line() -> None:
    # Arrange
    notice = ProcessingFinished(
        meeting_id=MEETING_ID, meeting_name="Weekly\r\nBcc: someone@example.com"
    )

    # Act
    mail = _english(notice)

    # Assert
    assert mail.subject == "“Weekly Bcc: someone@example.com” is ready"


def test_links_keep_the_path_of_the_public_url() -> None:
    # Arrange
    links = AppLinks(HttpUrl("https://example.com/whadio/"))

    # Act
    link = links.meeting(MEETING_ID)

    # Assert
    assert link == f"https://example.com/whadio/meetings/{MEETING_ID}"


@pytest.mark.parametrize("notice", ACCOUNT_LINKS)
def test_account_link_mail_carries_the_link_it_was_given(notice: AccountLinkNotice) -> None:
    # Act
    mail = _english_account_link(notice)

    # Assert
    assert f"\n\n{ACCOUNT_LINK_URL}\n\n" in mail.body


@pytest.mark.parametrize("notice", ACCOUNT_LINKS)
def test_account_link_mail_states_when_the_link_stops_working(notice: AccountLinkNotice) -> None:
    # Act
    mail = _english_account_link(notice)

    # Assert
    assert "by 2026-11-23 at 14:05 UTC" in mail.body


def test_sign_in_reminder_points_to_the_sign_in_page() -> None:
    # Act
    mail = _english_account_link(SIGN_IN_REMINDER)

    # Assert
    assert "Sign in: https://whadio.example.com/sign-in\n" in mail.body


def test_invitation_mail_carries_its_link_and_when_it_stops_working() -> None:
    # Act
    mail = _english_invitation()

    # Assert
    assert f"by 2026-11-23 at 14:05 UTC:\n\n{ACCOUNT_LINK_URL}\n\n" in mail.body


def test_invitation_subject_names_the_inviter_and_the_workspace() -> None:
    # Act
    mail = _english_invitation()

    # Assert
    assert mail.subject == "Olena Koval invited you to “Product team” on Whadio"


def test_invitation_names_with_line_breaks_stay_on_one_subject_line() -> None:
    # Act
    mail = _english_invitation("Olena\r\nBcc: someone@example.com", "A\nB")

    # Assert
    assert mail.subject == "Olena Bcc: someone@example.com invited you to “A B” on Whadio"


def test_invitation_notice_refuses_to_hold_the_names_it_mails() -> None:
    # Arrange
    payload = {
        **INVITATION_LINK.model_dump(mode="json", exclude={"kind"}),
        "workspace_name": "Product team",
    }

    # Act / Assert
    with pytest.raises(ValidationError, match="workspace_name"):
        InvitationLinkNotice.model_validate(payload)


@pytest.mark.parametrize(
    "notice",
    [RegistrationLinkNotice, PasswordResetNotice, SignInReminderNotice, InvitationLinkNotice],
)
def test_account_link_notice_refuses_to_hold_a_token(
    notice: type[AccountLinkNotice | InvitationLinkNotice],
) -> None:
    # Arrange
    payload = {
        "registration_id": str(MEETING_ID),
        "reset_id": str(MEETING_ID),
        "issued_at": ISSUED_AT.isoformat(),
        "expires_at": EXPIRES_AT.isoformat(),
        "token": uuid4().hex,
    }

    # Act / Assert
    with pytest.raises(ValidationError, match="token"):
        notice.model_validate(payload)
