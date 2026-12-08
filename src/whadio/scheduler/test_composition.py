import asyncio
from collections.abc import AsyncGenerator
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
from pydantic import HttpUrl
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import AsyncDatabase, Mailpit

from ..accounts.contracts import UserProfile
from ..accounts.enums import InvitationRole, SessionKind, WorkspaceRole
from ..accounts.models import (
    Invitation,
    PasswordReset,
    PendingRegistration,
    Session,
    User,
    Workspace,
    WorkspaceMembership,
)
from ..accounts.password_resets import (
    PasswordResetLink,
    PasswordResetService,
    RenewedPasswordReset,
)
from ..accounts.passwords import Argon2PasswordHasher
from ..accounts.repositories import (
    InvitationIssue,
    InvitationNames,
    InvitationRepository,
    RegistrationRepository,
    SessionRepository,
    WorkspaceInvitation,
    WorkspaceRepository,
)
from ..accounts.reset_repository import PasswordResetRepository
from ..accounts.services import (
    RegistrationDetails,
    RegistrationIssuer,
    RegistrationLink,
    RegistrationService,
    RenewedInvitation,
    RenewedRegistration,
)
from ..accounts.tokens import generated_token_hash
from ..meetings.models import Meeting
from ..meetings.repositories import MeetingRepository
from ..meetings.services import WorkspaceContent
from ..notifications.fakes import InMemoryNotificationOutbox, RecordingMailSender
from ..notifications.models import NotificationOutbox
from ..notifications.repositories import NotificationOutboxRepository
from ..notifications.services import (
    AccountLinkMail,
    InvitationLinkMail,
    NotificationDrainer,
    Recipient,
)
from ..notifications.settings import NotificationSettings, OutboxSettings, SmtpSettings
from ..notifications.smtp import IMailSender, OutgoingMail, SmtpMailSender
from ..notifications.templates import (
    AccountLinkNotice,
    AppLinks,
    InvitationLinkNotice,
    NoticeKind,
    PasswordResetNotice,
    RecordingDeletionWarning,
    RegistrationLinkNotice,
    address_key,
)
from ..processing.enums import JobStatus, JobType
from ..processing.models import ProcessingJob
from ..processing.repositories import JobRepository
from ..processing.settings import JobRecoverySettings
from ..retention.services import RetentionService
from .composition import (
    AccountLinkRenewal,
    AccountRecipients,
    DeliveryTransactions,
    JobRecoveryJobs,
    LinkRenewals,
    OutboxRetentionNotices,
    RegistrationCleanupJobs,
    RetentionTransactions,
    notification_drainer,
)

ADDRESS_KEY = address_key("alice@example.com")

DEADLINE = datetime(2026, 5, 4, 9, 30, tzinfo=UTC)
PUBLIC_URL = "https://whadio.example.com"
ISSUED_AT = datetime(2026, 11, 22, 12, 0, tzinfo=UTC)
LINK_ID = UUID("7a1e5c3b-2f4d-4e6a-9b8c-0d1e2f3a4b5c")


class UnusedDatabase:
    def transaction(self) -> AbstractAsyncContextManager[AsyncSession]:
        raise AssertionError("composing the drainer opens no transaction")


class Profiles:
    def __init__(self, profiles: dict[UUID, UserProfile]) -> None:
        self._profiles: dict[UUID, UserProfile] = profiles

    async def profile(self, user_id: UUID) -> UserProfile | None:
        return self._profiles.get(user_id)


def settings(smtp: SmtpSettings | None) -> NotificationSettings:
    return NotificationSettings(smtp=smtp, public_url=HttpUrl("https://whadio.example.com"))


def test_scheduler_without_a_relay_has_no_drainer() -> None:
    # Act
    drainer = notification_drainer(settings(None), UnusedDatabase())
    # Assert
    assert drainer is None


def test_scheduler_with_a_relay_drains_the_outbox() -> None:
    # Arrange
    relay = SmtpSettings(host="127.0.0.1", port=1025, starttls=False, from_address="w@localhost")
    # Act
    drainer = notification_drainer(settings(relay), UnusedDatabase())
    # Assert
    assert isinstance(drainer, NotificationDrainer)


def test_recipient_is_the_name_and_email_of_the_account() -> None:
    # Arrange
    user_id = uuid4()
    recipients = AccountRecipients(
        Profiles({user_id: UserProfile("Olena Koval", "olena@example.com")})
    )
    # Act
    found = asyncio.run(recipients.recipient(user_id))
    # Assert
    assert found == Recipient("Olena Koval", "olena@example.com")


def test_recipient_without_an_account_is_missing() -> None:
    # Arrange
    recipients = AccountRecipients(Profiles({}))
    # Act
    found = asyncio.run(recipients.recipient(uuid4()))
    # Assert
    assert found is None


class FixedRenewal[T]:
    def __init__(self, renewed: T | None) -> None:
        self._renewed: T | None = renewed

    async def renew(self, link_id: UUID, issued_at: datetime, now: datetime) -> T | None:
        del link_id, issued_at, now
        return self._renewed


def account_links(
    *,
    registration: RenewedRegistration | None = None,
    reset: RenewedPasswordReset | None = None,
    invitation: RenewedInvitation | None = None,
    profiles: dict[UUID, UserProfile] | None = None,
) -> AccountLinkRenewal:
    return AccountLinkRenewal(
        LinkRenewals(
            FixedRenewal[RenewedRegistration](registration),
            FixedRenewal[RenewedPasswordReset](reset),
            FixedRenewal[RenewedInvitation](invitation),
        ),
        AccountRecipients(Profiles(profiles or {})),
        PUBLIC_URL,
        lambda: ISSUED_AT,
    )


def renewed(
    notice: AccountLinkNotice,
    *,
    registration: RenewedRegistration | None = None,
    reset: RenewedPasswordReset | None = None,
    profiles: dict[UUID, UserProfile] | None = None,
) -> AccountLinkMail | None:
    links = account_links(registration=registration, reset=reset, profiles=profiles)
    return asyncio.run(links.renew(notice))


REGISTRATION_NOTICE = RegistrationLinkNotice(
    registration_id=LINK_ID,
    issued_at=ISSUED_AT,
    expires_at=ISSUED_AT + timedelta(hours=24),
    address_key=ADDRESS_KEY,
)
RESET_NOTICE = PasswordResetNotice(
    reset_id=LINK_ID,
    issued_at=ISSUED_AT,
    expires_at=ISSUED_AT + timedelta(hours=1),
    address_key=ADDRESS_KEY,
)


def test_registration_link_is_mailed_to_its_pending_address() -> None:
    # Arrange
    registration = RenewedRegistration("new@example.com", RegistrationLink(LINK_ID, "fresh"))
    # Act
    mail = renewed(REGISTRATION_NOTICE, registration=registration)
    # Assert
    assert mail == AccountLinkMail(
        Recipient("", "new@example.com"), f"{PUBLIC_URL}/registrations/{LINK_ID}#token=fresh"
    )


def test_reset_link_is_mailed_to_its_account() -> None:
    # Arrange
    user_id = uuid4()
    reset = RenewedPasswordReset(user_id, PasswordResetLink(LINK_ID, "fresh"))
    profiles = {user_id: UserProfile("Olena Koval", "olena@example.com")}
    # Act
    mail = renewed(RESET_NOTICE, reset=reset, profiles=profiles)
    # Assert
    assert mail == AccountLinkMail(
        Recipient("Olena Koval", "olena@example.com"),
        f"{PUBLIC_URL}/password-resets/{LINK_ID}#token=fresh",
    )


def test_invitation_link_is_mailed_to_the_invited_address_with_its_names() -> None:
    # Arrange
    notice = InvitationLinkNotice(
        invitation_id=LINK_ID, issued_at=ISSUED_AT, expires_at=ISSUED_AT + timedelta(days=7)
    )
    links = account_links(
        invitation=RenewedInvitation(
            "new@example.com", LINK_ID, "fresh", InvitationNames("Product team", "Olena Koval")
        )
    )
    # Act
    mail = asyncio.run(links.renew_invitation(notice))
    # Assert
    assert mail == InvitationLinkMail(
        Recipient("", "new@example.com"),
        f"{PUBLIC_URL}/invitations/{LINK_ID}#token=fresh",
        "Product team",
        "Olena Koval",
    )


def test_reset_link_of_a_deleted_account_is_not_mailed() -> None:
    # Arrange
    reset = RenewedPasswordReset(uuid4(), PasswordResetLink(LINK_ID, "fresh"))
    # Act
    mail = renewed(RESET_NOTICE, reset=reset)
    # Assert
    assert mail is None


class MeetingRecords:
    def __init__(self, *meetings: Meeting) -> None:
        self._meetings: dict[UUID, Meeting] = {meeting.meeting_id: meeting for meeting in meetings}

    async def get(self, meeting_id: UUID) -> Meeting:
        return self._meetings[meeting_id]


def test_retention_warning_names_the_meeting_and_its_deadline() -> None:
    # Arrange
    meeting, recipient = Meeting(meeting_id=uuid4(), name="Planning"), uuid4()
    outbox = InMemoryNotificationOutbox(lambda: datetime.now(UTC))
    notices = OutboxRetentionNotices(outbox, MeetingRecords(meeting))
    # Act
    asyncio.run(notices.enqueue(meeting.meeting_id, recipient, DEADLINE))
    # Assert
    assert [
        (stored.recipient_id, stored.dedupe_key, stored.kind, stored.payload)
        for stored in outbox.notices.values()
    ] == [
        (
            recipient,
            f"recording_deletion_warning:{meeting.meeting_id}:{recipient}",
            NoticeKind.RECORDING_DELETION_WARNING,
            {
                "meeting_id": str(meeting.meeting_id),
                "meeting_name": "Planning",
                "deletes_at": "2026-05-04T09:30:00Z",
            },
        )
    ]


def test_repeated_retention_warning_is_reserved_once() -> None:
    # Arrange
    meeting, recipient = Meeting(meeting_id=uuid4(), name="Planning"), uuid4()
    outbox = InMemoryNotificationOutbox(lambda: datetime.now(UTC))
    notices = OutboxRetentionNotices(outbox, MeetingRecords(meeting))
    asyncio.run(notices.enqueue(meeting.meeting_id, recipient, DEADLINE))
    # Act
    asyncio.run(notices.enqueue(meeting.meeting_id, recipient, DEADLINE + timedelta(days=1)))
    # Assert
    assert len(outbox.notices) == 1


class SavepointTransactions:
    def __init__(self, session: AsyncSession) -> None:
        self._session: AsyncSession = session

    @asynccontextmanager
    async def transaction(self) -> AsyncGenerator[AsyncSession]:
        async with self._session.begin_nested():
            yield self._session


@pytest.mark.slow
def test_scheduler_registration_job_deletes_expired_links(async_database: AsyncDatabase) -> None:
    # Arrange
    async def scenario(session: AsyncSession) -> bool:
        now = datetime.now(UTC)
        registration_id = await RegistrationRepository(session).issue(
            f"{uuid4()}@example.com", uuid4().hex, now - timedelta(days=2), now
        )
        jobs = RegistrationCleanupJobs(SavepointTransactions(session))
        # Act
        await jobs.remove_expired(now)
        return await session.get(PendingRegistration, registration_id) is None

    # Assert
    assert async_database.run(scenario)


@pytest.mark.slow
def test_scheduler_registration_job_deletes_expired_password_reset_links(
    async_database: AsyncDatabase,
) -> None:
    # Arrange
    async def scenario(session: AsyncSession) -> bool:
        now = datetime.now(UTC)
        user = await AsyncDatabase.add_account(session, "OriginalPassword1")
        reset_id = await PasswordResetRepository(session).issue(
            user.user_id, uuid4().hex, now - timedelta(hours=2), now
        )
        live_user = await AsyncDatabase.add_account(session, "OriginalPassword1")
        live_id = await PasswordResetRepository(session).issue(
            live_user.user_id, uuid4().hex, now, now + timedelta(hours=1)
        )
        jobs = RegistrationCleanupJobs(SavepointTransactions(session))
        # Act
        await jobs.remove_expired_password_resets(now)
        return (
            await session.get(PasswordReset, reset_id) is None
            and await session.get(PasswordReset, live_id) is not None
        )

    # Assert
    assert async_database.run(scenario)


@pytest.mark.slow
def test_scheduler_session_job_deletes_an_expired_session_in_its_own_transaction(
    async_database: AsyncDatabase,
) -> None:
    # Arrange
    now = datetime(1992, 6, 8, 14, tzinfo=UTC)

    async def scenario(session: AsyncSession) -> tuple[bool, bool]:
        user = await AsyncDatabase.add_account(session, "OriginalPassword1")
        expired, live = (
            Session(
                user_id=user.user_id,
                kind=SessionKind.EXTENSION,
                token_hash=uuid4().hex,
                created_at=now - timedelta(hours=24),
                expires_at=now + lifetime_left,
            )
            for lifetime_left in (timedelta(0), timedelta(hours=1))
        )
        session.add_all((expired, live))
        await session.flush()
        # Act
        await RegistrationCleanupJobs(SavepointTransactions(session)).remove_expired_sessions(now)
        return (
            await session.get(Session, expired.session_id, populate_existing=True) is None,
            await session.get(Session, live.session_id, populate_existing=True) is not None,
        )

    # Assert
    assert async_database.run(scenario) == (True, True)


async def owned_workspace(session: AsyncSession) -> tuple[UUID, UUID]:
    """The Owner and the workspace."""
    actor, _ = await AsyncDatabase.add_workspace(session)
    workspace = await session.scalar(
        select(WorkspaceMembership.workspace_id).where(WorkspaceMembership.user_id == actor)
    )
    assert workspace is not None
    return actor, workspace


async def issue_invitation(
    session: AsyncSession, owned: tuple[UUID, UUID], email: str, now: datetime
) -> WorkspaceInvitation:
    actor, workspace = owned
    invitation, _ = await InvitationRepository(session).issue(
        InvitationIssue(
            workspace,
            email,
            InvitationRole.MEMBER,
            actor,
            uuid4().hex,
            now,
            now + timedelta(days=7),
            WorkspaceRole.OWNER,
        )
    )
    return invitation


@pytest.mark.slow
def test_scheduler_cleans_expired_invitations(async_database: AsyncDatabase) -> None:
    # Arrange
    async def scenario(session: AsyncSession) -> bool:
        now = datetime.now(UTC)
        invitation = await issue_invitation(
            session,
            await owned_workspace(session),
            f"{uuid4()}@example.com",
            now - timedelta(days=7),
        )
        # Act
        await RegistrationCleanupJobs(SavepointTransactions(session)).remove_expired(now)
        return await session.get(Invitation, invitation.invitation_id) is None

    # Assert
    assert async_database.run(scenario)


class KeptRecordings:
    async def delete(self, key: str) -> None:
        del key


async def expiring_meeting(session: AsyncSession, now: datetime) -> tuple[UUID, UUID]:
    """The workspace owner, and a meeting of theirs whose recording is deleted in three days."""
    place = await AsyncDatabase.add_workspace(session)
    meeting_id = await AsyncDatabase.add_meeting(session, place)
    meeting = await session.get_one(Meeting, meeting_id)
    meeting.recording_delete_after = now + timedelta(days=3)
    await session.flush()
    return place[0], meeting_id


type Warnings = list[tuple[str, RecordingDeletionWarning]]


async def warnings_for(session: AsyncSession, recipient: UUID) -> Warnings:
    rows = await session.execute(
        select(NotificationOutbox.dedupe_key, NotificationOutbox.payload).where(
            NotificationOutbox.recipient_user_id == recipient,
            NotificationOutbox.kind == NoticeKind.RECORDING_DELETION_WARNING,
        )
    )
    return [(key, RecordingDeletionWarning.model_validate(payload)) for key, payload in rows]


@pytest.mark.slow
def test_retention_reserves_a_warning_for_an_expiring_recording(
    async_database: AsyncDatabase,
) -> None:
    # Arrange
    now = datetime.now(UTC)

    async def scenario(session: AsyncSession) -> tuple[Warnings, Warnings]:
        owner, meeting_id = await expiring_meeting(session, now)
        retention = RetentionService(
            RetentionTransactions(SavepointTransactions(session)), KeptRecordings()
        )
        # Act
        await retention.run(now)
        expected = RecordingDeletionWarning(
            meeting_id=meeting_id, meeting_name="Planning", deletes_at=now + timedelta(days=3)
        )
        return await warnings_for(session, owner), [
            (f"recording_deletion_warning:{meeting_id}:{owner}", expected)
        ]

    warnings, expected = async_database.run(scenario)
    # Assert
    assert warnings == expected


@pytest.mark.slow
def test_failed_retention_transaction_rolls_back_its_warning(
    async_database: AsyncDatabase,
) -> None:
    # Arrange
    now = datetime.now(UTC)

    async def scenario(session: AsyncSession) -> Warnings:
        owner, meeting_id = await expiring_meeting(session, now)
        transactions = RetentionTransactions(SavepointTransactions(session))

        # Act
        async def warn() -> None:
            async with transactions.transaction() as meetings:
                recording = await meetings.claim(meeting_id)
                if recording is None:
                    raise LookupError(meeting_id)
                await meetings.notify(recording)
                raise RuntimeError

        with pytest.raises(RuntimeError):
            await warn()
        return await warnings_for(session, owner)

    warnings = async_database.run(scenario)
    # Assert
    assert warnings == []


@pytest.mark.slow
def test_warned_recording_is_not_warned_again_after_its_notice_is_removed(
    async_database: AsyncDatabase,
) -> None:
    # Arrange
    now = datetime.now(UTC)

    async def scenario(session: AsyncSession) -> Warnings:
        owner, _ = await expiring_meeting(session, now)
        retention = RetentionService(
            RetentionTransactions(SavepointTransactions(session)), KeptRecordings()
        )
        await retention.run(now)
        await session.execute(
            delete(NotificationOutbox).where(NotificationOutbox.recipient_user_id == owner)
        )
        # Act
        await retention.run(now + timedelta(days=1))
        return await warnings_for(session, owner)

    warnings = async_database.run(scenario)
    # Assert
    assert warnings == []


@pytest.mark.slow
def test_job_recovery_returns_a_lost_job_to_the_queue_in_its_own_transaction(
    async_database: AsyncDatabase,
) -> None:
    # Arrange
    published_at = datetime(1990, 4, 1, tzinfo=UTC)
    limits = JobRecoverySettings(unstarted_limit=timedelta(days=2))

    async def scenario(session: AsyncSession) -> tuple[JobStatus, datetime | None]:
        meeting = await AsyncDatabase.add_meeting(
            session, await AsyncDatabase.add_workspace(session)
        )
        jobs = JobRepository(session)
        job_id = await jobs.add(meeting, JobType.TRANSCRIPTION)
        await jobs.mark_published(job_id, published_at, ())
        recovery = JobRecoveryJobs(SavepointTransactions(session), limits)
        # Act
        await recovery.recover(published_at + timedelta(days=2, microseconds=1))
        job = await session.get_one(ProcessingJob, job_id, populate_existing=True)
        return job.status, job.published_at

    found = async_database.run(scenario)
    # Assert
    assert found == (JobStatus.QUEUED, None)


async def drain_link(
    session: AsyncSession,
    recipient_id: UUID | None,
    notice: AccountLinkNotice | InvitationLinkNotice,
    sender: IMailSender,
) -> None:
    # The test database may hold unsent notices; the rollback restores them.
    await session.execute(
        update(NotificationOutbox)
        .where(NotificationOutbox.sent_at.is_(None))
        .values(sent_at=DEADLINE)
    )
    await NotificationOutboxRepository(session).reserve(recipient_id, f"test:{uuid4()}", notice)
    drainer = NotificationDrainer(
        DeliveryTransactions(SavepointTransactions(session), PUBLIC_URL),
        sender,
        AppLinks(HttpUrl(PUBLIC_URL)),
        OutboxSettings(),
    )
    await drainer.drain()


async def mailed_link(
    session: AsyncSession,
    recipient_id: UUID | None,
    notice: AccountLinkNotice | InvitationLinkNotice,
) -> OutgoingMail:
    sender = RecordingMailSender(timedelta(minutes=1))
    await drain_link(session, recipient_id, notice, sender)
    return sender.sent[0]


def mailed_token(body: str) -> str:
    return body.split("#token=")[1].split(maxsplit=1)[0]


@pytest.mark.slow
def test_mailed_registration_link_carries_the_only_valid_token(
    async_database: AsyncDatabase,
) -> None:
    # Arrange
    async def scenario(session: AsyncSession) -> bool:
        email, now = f"{uuid4()}@example.com", datetime.now(UTC)
        issued = await RegistrationIssuer(
            RegistrationRepository(session), SessionRepository(session)
        ).issue(email, now)
        notice = RegistrationLinkNotice(
            registration_id=issued.registration_id,
            issued_at=now,
            expires_at=now + timedelta(hours=24),
            address_key=ADDRESS_KEY,
        )
        # Act
        mail = await mailed_link(session, None, notice)
        pending = await session.get(
            PendingRegistration, issued.registration_id, populate_existing=True
        )
        return (
            mail.recipient == email
            and pending is not None
            and pending.token_hash == generated_token_hash(mailed_token(mail.body))
        )

    # Assert
    assert async_database.run(scenario)


@pytest.mark.slow
def test_registration_link_sent_through_mailpit_creates_the_account(
    async_database: AsyncDatabase,
) -> None:
    # Arrange
    email = f"{uuid4()}@example.com"
    mailpit = Mailpit()
    relay = SmtpMailSender(
        SmtpSettings(
            host="127.0.0.1",
            port=mailpit.mailpit_smtp_port,
            starttls=False,
            from_address="whadio@localhost",
        )
    )

    async def scenario(session: AsyncSession) -> str | None:
        now = datetime.now(UTC)
        issued = await RegistrationIssuer(
            RegistrationRepository(session), SessionRepository(session)
        ).issue(email, now)
        notice = RegistrationLinkNotice(
            registration_id=issued.registration_id,
            issued_at=now,
            expires_at=now + timedelta(hours=24),
            address_key=address_key(email),
        )
        registrations = RegistrationService(
            RegistrationRepository(session),
            SessionRepository(session),
            Argon2PasswordHasher(),
            WorkspaceContent(MeetingRepository(session)),
            WorkspaceRepository(session),
        )
        # Act
        await drain_link(session, None, notice, relay)
        received = mailpit.wait_for(lambda message: [to.address for to in message.to] == [email])
        if received is None:
            return None
        signed_in = await registrations.complete(
            issued.registration_id,
            mailed_token(mailpit.text(received)),
            RegistrationDetails(
                name="Mailpit Test", password=f"A1{uuid4().hex}", accept_terms=True
            ),
            now,
        )
        return signed_in.user.email

    # Assert
    assert async_database.run(scenario) == email


@pytest.mark.slow
def test_mailed_reset_link_completes_the_reset(async_database: AsyncDatabase) -> None:
    # Arrange
    password = f"A1{uuid4().hex}"

    async def scenario(session: AsyncSession) -> bool:
        user = await AsyncDatabase.add_account(session, password)
        now = datetime.now(UTC)
        resets = PasswordResetService(
            PasswordResetRepository(session), SessionRepository(session), Argon2PasswordHasher()
        )
        issued = await resets.issue(user.email, now)
        notice = PasswordResetNotice(
            reset_id=issued.reset_id,
            issued_at=now,
            expires_at=now + timedelta(hours=1),
            address_key=ADDRESS_KEY,
        )
        # Act
        mail = await mailed_link(session, user.user_id, notice)
        await resets.complete(issued.reset_id, mailed_token(mail.body), password, now)
        return await session.get(PasswordReset, issued.reset_id) is None

    # Assert
    assert async_database.run(scenario)


def invitation_notice(invitation: WorkspaceInvitation) -> InvitationLinkNotice:
    return InvitationLinkNotice(
        invitation_id=invitation.invitation_id,
        issued_at=invitation.created_at,
        expires_at=invitation.expires_at,
    )


@pytest.mark.slow
def test_mailed_invitation_link_carries_the_only_valid_token(
    async_database: AsyncDatabase,
) -> None:
    # Arrange
    async def scenario(session: AsyncSession) -> bool:
        email = f"{uuid4()}@example.com"
        invitation = await issue_invitation(
            session, await owned_workspace(session), email, datetime.now(UTC)
        )
        # Act
        mail = await mailed_link(session, None, invitation_notice(invitation))
        stored = await session.get(Invitation, invitation.invitation_id, populate_existing=True)
        return (
            mail.recipient == email
            and stored is not None
            and stored.token_hash == generated_token_hash(mailed_token(mail.body))
        )

    # Assert
    assert async_database.run(scenario)


@pytest.mark.slow
def test_invitation_issued_again_before_the_send_is_not_mailed(
    async_database: AsyncDatabase,
) -> None:
    # Arrange
    async def scenario(session: AsyncSession) -> list[OutgoingMail]:
        email, now, owned = (
            f"{uuid4()}@example.com",
            datetime.now(UTC),
            await owned_workspace(session),
        )
        first = await issue_invitation(session, owned, email, now)
        await issue_invitation(session, owned, email, now + timedelta(minutes=5))
        sender = RecordingMailSender(timedelta(minutes=1))
        # Act
        await drain_link(session, None, invitation_notice(first), sender)
        return sender.sent

    # Assert
    assert async_database.run(scenario) == []


@pytest.mark.slow
def test_mailed_invitation_names_the_workspace_and_inviter_as_they_are_when_sent(
    async_database: AsyncDatabase,
) -> None:
    # Arrange
    async def scenario(session: AsyncSession) -> str:
        actor, workspace = owned = await owned_workspace(session)
        invitation = await issue_invitation(
            session, owned, f"{uuid4()}@example.com", datetime.now(UTC)
        )
        await session.execute(
            update(Workspace).where(Workspace.workspace_id == workspace).values(name="Product team")
        )
        await session.execute(update(User).where(User.user_id == actor).values(name="Olena Koval"))
        # Act
        mail = await mailed_link(session, None, invitation_notice(invitation))
        return mail.subject

    # Assert
    assert async_database.run(scenario) == "Olena Koval invited you to “Product team” on Whadio"
