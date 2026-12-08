import asyncio
import logging
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Annotated, Protocol
from uuid import UUID

from fastapi import Depends, FastAPI
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from ..access_policy.contracts import IMeetingAccessSource
from ..access_policy.repositories import AccessRepository
from ..access_policy.services import (
    AccessCollaborators,
    AccessPolicy,
    AccessService,
    IShareRequestNotifier,
    MemberAccessRelease,
)
from ..accounts.administrators import AdministratorRepository, AdministratorService
from ..accounts.contracts import UserProfile
from ..accounts.enums import NotesTemplate, RegistrationMode
from ..accounts.member_repository import MemberRepository
from ..accounts.members import MemberService
from ..accounts.password_resets import (
    AddressMailHistory,
    IPasswordResetMailQueue,
    PasswordResetMail,
    PasswordResetMailKind,
    PasswordResetRequestService,
    PasswordResetService,
)
from ..accounts.passwords import Argon2PasswordHasher
from ..accounts.redemption import RedemptionService
from ..accounts.redemption_repository import InvitationLink, RedemptionRepository
from ..accounts.registration_requests import (
    IRegistrationMailQueue,
    RegistrationMail,
    RegistrationRequestService,
)
from ..accounts.repositories import (
    InvitationRepository,
    McpKeyRepository,
    MembershipRepository,
    RegistrationRepository,
    SessionRepository,
    WorkspaceRepository,
    WorkspaceSettingsRepository,
)
from ..accounts.reset_repository import PasswordResetRepository
from ..accounts.services import (
    IInvitationMailQueue,
    InvitationMail,
    InvitationService,
    McpKeyService,
    RegistrationService,
    SignInService,
    WorkspaceMembershipService,
    WorkspaceService,
    WorkspaceSettingsService,
)
from ..admin.services import AdminService
from ..audit.contracts import IContentAuditWriter
from ..audit.services import AuditWriter
from ..capture.repositories import CaptureRepository
from ..capture.services import (
    CaptureCollaborators,
    CaptureService,
    CaptureSpeakerTimeline,
    IChunkStorage,
)
from ..export.services import ExportService
from ..meetings.contracts import EvictionNotice, IEvictionNotifier, QueuedNotes
from ..meetings.monitoring import MeetingMetadata
from ..meetings.persistence import MeetingPersistence, PersistenceDependencies
from ..meetings.processing import IMeetingProcessing
from ..meetings.recordings import RecordingObjects
from ..meetings.repositories import FolderRepository, MeetingRepository
from ..meetings.services import FolderService, MeetingService, WorkspaceContent
from ..meetings.settings import MeetingSettings
from ..notifications.repositories import (
    IAccountLinkHistory,
    INotificationOutbox,
    NotificationOutboxRepository,
)
from ..notifications.settings import NotificationSettings, load_notification_settings
from ..notifications.templates import (
    HostedEviction,
    InvitationLinkNotice,
    NoticeKind,
    PasswordResetNotice,
    ProcessingFailed,
    ProcessingFinished,
    RegistrationLinkNotice,
    ShareAccessRequest,
    SignInReminderNotice,
    address_key,
)
from ..processing.consumer import (
    ProcessingTransactions,
    ResultSource,
    WorkerUsers,
    job_publisher,
    serve_publishing,
    serve_results,
)
from ..processing.enums import ProcessingOutcome
from ..processing.monitoring import IJobMonitoring, JobMonitoring
from ..processing.repositories import JobRepository
from ..processing.services import ProcessingCollaborators, ProcessingNotice, ProcessingService
from ..shared.database import Database, DatabaseSettings, IUseCaseTransactions
from ..shared.errors import Failure, UseCaseError
from ..shared.notes_llm import NotesLlm, load_notes_llm
from ..shared.settings import PublicUrlSettings
from ..shared.storage import IObjectStorage, connect_s3_storage
from .settings import WebSettings

logger = logging.getLogger(__name__)


def api_version() -> str:
    raise RuntimeError("API version dependency has not been configured")


def registration_mode() -> RegistrationMode:
    raise RuntimeError("Registration mode dependency has not been configured")


def notes_llm() -> NotesLlm:
    raise RuntimeError("Notes model dependency has not been configured")


ConfiguredNotesLlm = Annotated[NotesLlm, Depends(notes_llm)]


def validate_registration_startup(
    settings: WebSettings, notifications: NotificationSettings
) -> None:
    if settings.registration_mode is RegistrationMode.VERIFIED and notifications.smtp is None:
        raise ValueError("verified registration requires an SMTP relay")


class CompositionRoot:
    def __init__(
        self,
        database: Database | None = None,
        *,
        public_settings: PublicUrlSettings | None = None,
        web_settings: WebSettings | None = None,
    ) -> None:
        settings = (
            public_settings if public_settings is not None else PublicUrlSettings.model_validate({})
        )
        self.public_url: str = str(settings.public_url or "http://localhost:3000")
        self.invitation_url: str | None = (
            str(settings.public_url) if settings.public_url is not None else None
        )
        self.api_public_url: str = str(settings.api_public_url or self.public_url)
        self._web_settings: WebSettings = (
            web_settings if web_settings is not None else WebSettings.model_validate({})
        )
        self.registration_mode: RegistrationMode = self._web_settings.registration_mode
        self._notes_llm: NotesLlm | None = None
        self._database: Database | None = database
        self._storage: IObjectStorage | None = None
        # Present while jobs are being published; setting it publishes the ones just committed.
        self._queued: asyncio.Event | None = None

    def database(self) -> Database:
        if self._database is None:
            try:
                self._database = Database(DatabaseSettings.model_validate({}))
            except ValidationError:
                raise UseCaseError(Failure.INTEGRATION_UNAVAILABLE) from None
        return self._database

    def notes_llm(self) -> NotesLlm:
        if self._notes_llm is None:
            raise UseCaseError(Failure.INTEGRATION_UNAVAILABLE)
        return self._notes_llm

    async def transaction(self) -> AsyncGenerator[AsyncSession]:
        async with self.database().transaction() as session:
            yield session
        # Reached only after the commit, which may have queued a job.
        if self._queued is not None:
            self._queued.set()

    def processing(self, session: AsyncSession) -> IMeetingProcessing:
        if self._queued is None:
            return UnavailableMeetingProcessing()
        return self._processing_service(session)

    def _processing_service(self, session: AsyncSession) -> ProcessingService:
        if self._storage is None:
            raise UseCaseError(Failure.INTEGRATION_UNAVAILABLE)
        return processing_service(
            session,
            self._storage,
            self.notes_llm(),
            self._web_settings.notes_regeneration_limit,
        )

    @asynccontextmanager
    async def lifespan(self, _app: FastAPI) -> AsyncGenerator[None]:
        settings, storage = self._web_settings, MeetingSettings().storage
        validate_registration_startup(settings, load_notification_settings())
        self._notes_llm = load_notes_llm()
        stop = asyncio.Event()
        tasks: list[asyncio.Task[None]] = []
        try:
            async with AsyncExitStack() as stack:
                if settings.broker is not None and storage is not None:
                    self._storage = connect_s3_storage(storage)
                    queued = asyncio.Event()
                    transactions = ProcessingTransactions(
                        self.database(),
                        self._processing_service,
                        await stack.enter_async_context(job_publisher(settings.broker)),
                        queued,
                    )
                    tasks = [
                        asyncio.create_task(serve_publishing(transactions, queued, stop)),
                        asyncio.create_task(
                            serve_results(
                                settings.broker,
                                transactions,
                                ResultSource(
                                    WorkerUsers(
                                        transcription=settings.asr_broker_user
                                        or settings.broker.user
                                        or "",
                                        notes=settings.notes_broker_user
                                        or settings.broker.user
                                        or "",
                                    )
                                ),
                                stop,
                            )
                        ),
                    ]
                    for task in tasks:
                        task.add_done_callback(_log_failure)
                    self._queued = queued
                try:
                    yield
                finally:
                    stop.set()
                    await asyncio.gather(*tasks, return_exceptions=True)
                    self._queued = None
        finally:
            if self._database is not None:
                await self._database.close()


def _log_failure(task: asyncio.Task[None]) -> None:
    if not task.cancelled() and task.exception() is not None:
        logger.error("A processing task stopped", exc_info=task.exception())


async def transaction() -> AsyncSession:
    raise UseCaseError(Failure.INTEGRATION_UNAVAILABLE)


Session = Annotated[AsyncSession, Depends(transaction, scope="function")]


def content_audit(session: Session) -> IContentAuditWriter:
    return AuditWriter(session)


ContentAudit = Annotated[IContentAuditWriter, Depends(content_audit)]


def meeting_service(session: Session, audit: ContentAudit) -> MeetingService:
    return MeetingService(
        MeetingRepository(session),
        AccessPolicy(
            AccessRepository(session), WorkspaceMembershipService(MembershipRepository(session))
        ),
        audit,
    )


Meetings = Annotated[MeetingService, Depends(meeting_service)]


class UnavailableMeetingProcessing:
    async def queue_transcription(self, meeting_id: UUID) -> None:
        del meeting_id
        raise UseCaseError(Failure.INTEGRATION_UNAVAILABLE)

    async def queue_notes(
        self,
        meeting_id: UUID,
        requester_id: UUID,
        preset: NotesTemplate | None,
        *,
        use_builtin_model: bool,
        now: datetime,
    ) -> QueuedNotes:
        del meeting_id, requester_id, preset, use_builtin_model, now
        raise UseCaseError(Failure.INTEGRATION_UNAVAILABLE)


def meeting_processing(session: Session) -> IMeetingProcessing:
    del session
    return UnavailableMeetingProcessing()


Processing = Annotated[IMeetingProcessing, Depends(meeting_processing)]


class OutboxEvictionNotices:
    """Meetings' `IEvictionNotifier`, answered by the notification outbox."""

    def __init__(self, outbox: INotificationOutbox) -> None:
        self._outbox: INotificationOutbox = outbox

    async def enqueue(self, notice: EvictionNotice) -> None:
        await self._outbox.reserve(
            notice.recipient_id,
            f"{NoticeKind.HOSTED_EVICTION}:{notice.meeting_id}:{notice.recipient_id}",
            HostedEviction(meeting_name=notice.meeting_name),
        )


class OutboxProcessingNotices:
    """Processing's `IProcessingNotifier`, answered by the notification outbox."""

    def __init__(self, outbox: INotificationOutbox) -> None:
        self._outbox: INotificationOutbox = outbox

    async def notify(self, notice: ProcessingNotice) -> None:
        match notice.outcome:
            case ProcessingOutcome.FINISHED:
                model = ProcessingFinished(
                    meeting_id=notice.meeting_id, meeting_name=notice.meeting_name
                )
            case ProcessingOutcome.FAILED:
                model = ProcessingFailed(
                    meeting_id=notice.meeting_id, meeting_name=notice.meeting_name
                )
        await self._outbox.reserve(
            notice.recipient_id, f"{model.kind}:{notice.meeting_id}:{notice.recipient_id}", model
        )


class PolicyMeetingReaders:
    """Processing's `IMeetingReaders`, answered by Access Policy."""

    def __init__(self, meetings: IMeetingAccessSource, policy: AccessPolicy) -> None:
        self._meetings: IMeetingAccessSource = meetings
        self._policy: AccessPolicy = policy

    async def can_read(self, user_id: UUID, meeting_id: UUID) -> bool:
        try:
            await self._policy.authorize(await self._meetings.scope(meeting_id), user_id)
        except UseCaseError as error:
            if error.code == Failure.NOT_FOUND:
                return False
            raise
        return True


def eviction_notifications(session: Session) -> IEvictionNotifier:
    return OutboxEvictionNotices(NotificationOutboxRepository(session))


def processing_service(
    session: AsyncSession, storage: IObjectStorage, notes_llm: NotesLlm, regeneration_limit: int
) -> ProcessingService:
    meetings = meeting_service(session, AuditWriter(session))
    memberships = WorkspaceMembershipService(MembershipRepository(session))
    return ProcessingService(
        ProcessingCollaborators(
            JobRepository(session),
            meetings,
            MeetingPersistence(
                PersistenceDependencies(
                    meetings,
                    MeetingRepository(session),
                    memberships,
                    AuditWriter(session),
                    AccessPolicy(AccessRepository(session), memberships),
                    OutboxEvictionNotices(NotificationOutboxRepository(session)),
                )
            ),
            WorkspaceSettingsService(WorkspaceSettingsRepository(session)),
            storage,
            CaptureSpeakerTimeline(CaptureRepository(session)),
            OutboxProcessingNotices(NotificationOutboxRepository(session)),
            PolicyMeetingReaders(
                MeetingRepository(session), AccessPolicy(AccessRepository(session), memberships)
            ),
        ),
        notes_llm=notes_llm,
        regeneration_limit=regeneration_limit,
    )


def meeting_persistence(
    session: Session,
    meetings: Meetings,
    audit: ContentAudit,
    notifications: Annotated[IEvictionNotifier, Depends(eviction_notifications)],
) -> MeetingPersistence:
    settings = MeetingSettings()
    return MeetingPersistence(
        PersistenceDependencies(
            meetings,
            MeetingRepository(session),
            WorkspaceMembershipService(MembershipRepository(session)),
            audit,
            AccessPolicy(
                AccessRepository(session), WorkspaceMembershipService(MembershipRepository(session))
            ),
            notifications,
        ),
        hosted_limit=1000 if settings.meetings_hosted else None,
    )


Persistence = Annotated[MeetingPersistence, Depends(meeting_persistence)]


def recording_objects() -> RecordingObjects:
    settings = MeetingSettings()
    if settings.storage is None:
        raise UseCaseError(Failure.INTEGRATION_UNAVAILABLE)
    return RecordingObjects(connect_s3_storage(settings.storage))


Recordings = Annotated[RecordingObjects, Depends(recording_objects)]


def runtime_database() -> IUseCaseTransactions:
    raise UseCaseError(Failure.INTEGRATION_UNAVAILABLE)


class UploadProtection:
    def __init__(self, database: IUseCaseTransactions, repository: MeetingRepository) -> None:
        self._database: IUseCaseTransactions = database
        self._repository: MeetingRepository = repository

    async def reserve(self, key: str) -> None:
        async with self._database.transaction() as session:
            await MeetingRepository(session).reserve_upload(key)
        await self._repository.lock_upload(key)

    async def release(self, key: str) -> None:
        await self._repository.release_upload(key)


def upload_protection(
    session: Session,
    database: Annotated[IUseCaseTransactions, Depends(runtime_database)],
) -> UploadProtection:
    return UploadProtection(database, MeetingRepository(session))


UploadGuard = Annotated[UploadProtection, Depends(upload_protection)]


class IProfiles(Protocol):
    async def profile(self, user_id: UUID, /) -> UserProfile | None: ...


class OutboxShareNotices:
    """Access Policy's `IShareRequestNotifier`, answered by the notification outbox."""

    def __init__(self, outbox: INotificationOutbox, profiles: IProfiles) -> None:
        self._outbox: INotificationOutbox = outbox
        self._profiles: IProfiles = profiles

    async def enqueue(self, share_id: UUID, creator_id: UUID, requester_id: UUID) -> None:
        requester = await self._profiles.profile(requester_id)
        if requester is None:
            raise UseCaseError(Failure.NOT_FOUND)
        await self._outbox.reserve(
            creator_id,
            f"{NoticeKind.SHARE_ACCESS_REQUEST}:{share_id}:{requester_id}",
            ShareAccessRequest(
                share_id=share_id, requester_name=requester.name, requester_email=requester.email
            ),
        )


def share_notifications(session: Session) -> IShareRequestNotifier:
    return OutboxShareNotices(
        NotificationOutboxRepository(session),
        WorkspaceMembershipService(MembershipRepository(session)),
    )


def access_service(
    session: Session,
    audit: ContentAudit,
    notifications: Annotated[IShareRequestNotifier, Depends(share_notifications)],
) -> AccessService:
    return AccessService(
        AccessCollaborators(
            AccessRepository(session),
            MeetingRepository(session),
            WorkspaceMembershipService(MembershipRepository(session)),
            audit,
            notifications,
        )
    )


Access = Annotated[AccessService, Depends(access_service)]


def folder_service(session: Session) -> FolderService:
    return FolderService(
        FolderRepository(session),
        WorkspaceMembershipService(MembershipRepository(session)),
        AuditWriter(session),
    )


Folders = Annotated[FolderService, Depends(folder_service)]


def sign_in_service(session: Session) -> SignInService:
    return SignInService(SessionRepository(session), Argon2PasswordHasher())


SignIns = Annotated[SignInService, Depends(sign_in_service)]


def registration_service(session: Session) -> RegistrationService:
    return RegistrationService(
        RegistrationRepository(session),
        SessionRepository(session),
        Argon2PasswordHasher(),
        WorkspaceContent(MeetingRepository(session)),
        WorkspaceRepository(session),
    )


Registrations = Annotated[RegistrationService, Depends(registration_service)]


def password_reset_service(session: Session) -> PasswordResetService:
    return PasswordResetService(
        PasswordResetRepository(session), SessionRepository(session), Argon2PasswordHasher()
    )


PasswordResets = Annotated[PasswordResetService, Depends(password_reset_service)]


type PasswordResetMailFactory = Callable[[AsyncSession], IPasswordResetMailQueue]


async def _address_history(
    sent: IAccountLinkHistory, email: str, now: datetime
) -> AddressMailHistory:
    found = await sent.account_link_history(address_key(email), now)
    return AddressMailHistory(found.waiting, found.last_sent_at)


class OutboxPasswordResetMail:
    """Accounts' `IPasswordResetMailQueue`, answered by the notification outbox.

    Only the reset ID is kept: the scheduler gives the link a new token when it sends the mail.
    The outbox is also the record of what was sent, and when the relay accepted it.
    """

    def __init__(self, outbox: INotificationOutbox, sent: IAccountLinkHistory) -> None:
        self._outbox: INotificationOutbox = outbox
        self._sent: IAccountLinkHistory = sent

    async def history(self, email: str, now: datetime) -> AddressMailHistory:
        return await _address_history(self._sent, email, now)

    async def reserve(self, mail: PasswordResetMail) -> None:
        reset_id, issued_at, key = mail.reset_id, mail.issued_at, address_key(mail.email)
        match mail.kind:
            case PasswordResetMailKind.RESET:
                notice = PasswordResetNotice(
                    reset_id=reset_id,
                    issued_at=issued_at,
                    expires_at=mail.expires_at,
                    address_key=key,
                )
            case PasswordResetMailKind.SIGN_IN_REMINDER:
                notice = SignInReminderNotice(
                    reset_id=reset_id,
                    issued_at=issued_at,
                    expires_at=mail.expires_at,
                    address_key=key,
                )
        await self._outbox.reserve(
            mail.user_id, f"{notice.kind}:{reset_id}:{issued_at.isoformat()}", notice
        )


def outbox_password_reset_mail(session: AsyncSession) -> IPasswordResetMailQueue:
    outbox = NotificationOutboxRepository(session)
    return OutboxPasswordResetMail(outbox, outbox)


def password_reset_mail() -> PasswordResetMailFactory | None:
    return None


def require_password_reset_mail(
    mode: Annotated[RegistrationMode, Depends(registration_mode)],
    factory: Annotated[PasswordResetMailFactory | None, Depends(password_reset_mail)],
) -> PasswordResetMailFactory:
    if mode is RegistrationMode.INVITE_ONLY:
        raise UseCaseError(Failure.INVITE_ONLY_INSTANCE)
    if factory is None:
        raise UseCaseError(Failure.INTEGRATION_UNAVAILABLE)
    return factory


async def _queue_quietly(
    database: IUseCaseTransactions, queue: Callable[[AsyncSession], Awaitable[None]], failure: str
) -> None:
    # Recover after rollback, including a failed commit. An error response here can reveal
    # that an account exists, and the exception may contain the address or a token.
    with suppress(Exception):
        async with database.transaction() as session:
            await queue(session)
        return
    logger.error(failure)


def _password_reset_requests(
    session: AsyncSession, mail: PasswordResetMailFactory
) -> PasswordResetRequestService:
    return PasswordResetRequestService(
        PasswordResetRepository(session),
        SessionRepository(session),
        mail(session),
        lambda: datetime.now(UTC),
    )


class PasswordResetEmailRequests:
    def __init__(self, database: IUseCaseTransactions, mail: PasswordResetMailFactory) -> None:
        self._database: IUseCaseTransactions = database
        self._mail: PasswordResetMailFactory = mail

    async def request(self, email: str, *, kind: PasswordResetMailKind) -> None:
        async def queue(session: AsyncSession) -> None:
            await _password_reset_requests(session, self._mail).request(email, kind=kind)

        await _queue_quietly(self._database, queue, "Could not queue a password reset email")


def password_reset_request_service(
    mail: Annotated[PasswordResetMailFactory, Depends(require_password_reset_mail)],
    database: Annotated[IUseCaseTransactions, Depends(runtime_database)],
) -> PasswordResetEmailRequests:
    return PasswordResetEmailRequests(database, mail)


PasswordResetRequests = Annotated[
    PasswordResetEmailRequests, Depends(password_reset_request_service)
]


type RegistrationMailFactory = Callable[[AsyncSession], IRegistrationMailQueue]


class OutboxRegistrationMail:
    """Accounts' `IRegistrationMailQueue`, answered by the notification outbox.

    Only the registration ID is kept, and no recipient account, which does not exist yet: the
    scheduler takes the address from the pending registration when it sends the mail.
    """

    def __init__(self, outbox: INotificationOutbox, sent: IAccountLinkHistory) -> None:
        self._outbox: INotificationOutbox = outbox
        self._sent: IAccountLinkHistory = sent

    async def history(self, email: str, now: datetime) -> AddressMailHistory:
        return await _address_history(self._sent, email, now)

    async def reserve(self, mail: RegistrationMail) -> None:
        notice = RegistrationLinkNotice(
            registration_id=mail.registration_id,
            issued_at=mail.issued_at,
            expires_at=mail.expires_at,
            address_key=address_key(mail.email),
        )
        await self._outbox.reserve(
            None, f"{notice.kind}:{mail.registration_id}:{mail.issued_at.isoformat()}", notice
        )


def outbox_registration_mail(session: AsyncSession) -> IRegistrationMailQueue:
    outbox = NotificationOutboxRepository(session)
    return OutboxRegistrationMail(outbox, outbox)


def registration_mail() -> RegistrationMailFactory | None:
    return None


def require_registration_mail(
    factory: Annotated[RegistrationMailFactory | None, Depends(registration_mail)],
) -> RegistrationMailFactory:
    if factory is None:
        raise UseCaseError(Failure.INTEGRATION_UNAVAILABLE)
    return factory


class RegistrationEmailRequests:
    def __init__(
        self,
        database: IUseCaseTransactions,
        resets: PasswordResetMailFactory,
        mail: RegistrationMailFactory,
    ) -> None:
        self._database: IUseCaseTransactions = database
        self._resets: PasswordResetMailFactory = resets
        self._mail: RegistrationMailFactory = mail

    async def request(self, email: str) -> None:
        async def queue(session: AsyncSession) -> None:
            await RegistrationRequestService(
                RegistrationRepository(session),
                SessionRepository(session),
                _password_reset_requests(session, self._resets),
                self._mail(session),
                lambda: datetime.now(UTC),
            ).request(email)

        await _queue_quietly(self._database, queue, "Could not queue a registration email")


def registration_request_service(
    resets: Annotated[PasswordResetMailFactory, Depends(require_password_reset_mail)],
    mail: Annotated[RegistrationMailFactory, Depends(require_registration_mail)],
    database: Annotated[IUseCaseTransactions, Depends(runtime_database)],
) -> RegistrationEmailRequests:
    return RegistrationEmailRequests(database, resets, mail)


RegistrationRequests = Annotated[RegistrationEmailRequests, Depends(registration_request_service)]


def mcp_key_service(session: Session) -> McpKeyService:
    return McpKeyService(McpKeyRepository(session), AuditWriter(session))


McpKeys = Annotated[McpKeyService, Depends(mcp_key_service)]


def workspace_service(session: Session) -> WorkspaceService:
    return WorkspaceService(
        WorkspaceRepository(session),
        WorkspaceMembershipService(MembershipRepository(session)),
        WorkspaceContent(MeetingRepository(session)),
        AuditWriter(session),
    )


Workspaces = Annotated[WorkspaceService, Depends(workspace_service)]


class IInvitationLinks(Protocol):
    async def find(self, invitation_id: UUID, /) -> InvitationLink | None: ...


class OutboxInvitationMail:
    """Accounts' `IInvitationMailQueue`, answered by the notification outbox.

    The notice keeps the names the email shows and no recipient account: the scheduler takes the
    address from the invitation when it sends the mail.
    """

    def __init__(
        self, outbox: INotificationOutbox, invitations: IInvitationLinks, profiles: IProfiles
    ) -> None:
        self._outbox: INotificationOutbox = outbox
        self._invitations: IInvitationLinks = invitations
        self._profiles: IProfiles = profiles

    async def reserve(self, mail: InvitationMail) -> None:
        link = await self._invitations.find(mail.invitation_id)
        inviter = (
            None
            if link is None
            else await self._profiles.profile(link.invitation.invited_by_user_id)
        )
        if link is None or inviter is None:
            raise UseCaseError(Failure.NOT_FOUND)
        notice = InvitationLinkNotice(
            invitation_id=mail.invitation_id,
            issued_at=mail.issued_at,
            expires_at=mail.expires_at,
            workspace_name=link.workspace_name,
            inviter_name=inviter.name,
        )
        await self._outbox.reserve(
            None, f"{notice.kind}:{mail.invitation_id}:{mail.issued_at.isoformat()}", notice
        )


def outbox_invitation_mail(session: AsyncSession) -> IInvitationMailQueue:
    return OutboxInvitationMail(
        NotificationOutboxRepository(session),
        RedemptionRepository(session),
        WorkspaceMembershipService(MembershipRepository(session)),
    )


def invitation_service(session: Session) -> InvitationService:
    return InvitationService(
        InvitationRepository(session),
        WorkspaceMembershipService(MembershipRepository(session)),
        AuditWriter(session),
        outbox_invitation_mail(session),
    )


Invitations = Annotated[InvitationService, Depends(invitation_service)]


def member_service(session: Session) -> MemberService:
    return MemberService(
        MemberRepository(session),
        WorkspaceMembershipService(MembershipRepository(session)),
        MemberAccessRelease(AccessRepository(session), MeetingRepository(session)),
        AuditWriter(session),
    )


Members = Annotated[MemberService, Depends(member_service)]


def redemption_service(session: Session, registrations: Registrations) -> RedemptionService:
    return RedemptionService(
        RedemptionRepository(session),
        RegistrationRepository(session),
        SessionRepository(session),
        registrations,
        AuditWriter(session),
    )


Redemptions = Annotated[RedemptionService, Depends(redemption_service)]


def capture_storage() -> IChunkStorage:
    settings = MeetingSettings()
    if settings.storage is None:
        raise UseCaseError(Failure.INTEGRATION_UNAVAILABLE)
    return connect_s3_storage(settings.storage)


def capture_service(
    session: Session,
    storage: Annotated[IChunkStorage, Depends(capture_storage)],
    workspaces: Workspaces,
    meetings: Meetings,
    persistence: Persistence,
    processing: Processing,
) -> CaptureService:
    return CaptureService(
        CaptureCollaborators(
            CaptureRepository(session),
            storage,
            workspaces,
            meetings,
            persistence,
            meetings,
            persistence,
            processing,
        )
    )


Captures = Annotated[CaptureService, Depends(capture_service)]


@dataclass(frozen=True)
class RuntimeIntegrations:
    processing: Callable[[AsyncSession], IMeetingProcessing] | None = None
    password_reset_mail: PasswordResetMailFactory | None = None
    registration_mail: RegistrationMailFactory | None = None


def connect_integrations(app: FastAPI, integrations: RuntimeIntegrations) -> None:
    def processing(session: Session) -> IMeetingProcessing:
        factory = integrations.processing
        return UnavailableMeetingProcessing() if factory is None else factory(session)

    app.dependency_overrides[meeting_processing] = processing
    app.dependency_overrides[password_reset_mail] = lambda: integrations.password_reset_mail
    app.dependency_overrides[registration_mail] = lambda: integrations.registration_mail


def export_public_url() -> str:
    raise UseCaseError(Failure.INTEGRATION_UNAVAILABLE)


def invitation_public_url() -> str:
    raise UseCaseError(Failure.INTEGRATION_UNAVAILABLE)


def export_api_public_url() -> str:
    raise UseCaseError(Failure.INTEGRATION_UNAVAILABLE)


def export_service(
    meetings: Meetings,
    public_url: Annotated[str, Depends(export_public_url)],
    api_public_url: Annotated[str, Depends(export_api_public_url)],
) -> ExportService:
    return ExportService(meetings, public_url, api_public_url)


Exports = Annotated[ExportService, Depends(export_service)]


def administrator_service(session: Session) -> AdministratorService:
    return AdministratorService(AdministratorRepository(session))


Administrators = Annotated[AdministratorService, Depends(administrator_service)]


def job_monitoring(session: Session) -> IJobMonitoring:
    return JobMonitoring(session, MeetingMetadata(session))


MonitoredJobs = Annotated[IJobMonitoring, Depends(job_monitoring)]


def admin_service(jobs: MonitoredJobs) -> AdminService:
    return AdminService(jobs)


Administration = Annotated[AdminService, Depends(admin_service)]
